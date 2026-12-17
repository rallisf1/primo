import { randomUUID } from 'node:crypto'
import { error } from '@sveltejs/kit'
import JSZip from 'jszip'
import admin from '$lib/supabase/admin'
import { releaseRepositoryOperation } from '$lib/server/build/site-deletion.js'
import { listSiteFiles } from '$lib/server/build/site-files.js'
import { validSiteId } from '$lib/server/build/request.js'

export const assetBuckets = ['files', 'images']
const marker = '.primo-folder'
const configuredUploadLimit = Number(process.env.PRIMO_ASSET_MAX_BYTES)
const uploadLimit = configuredUploadLimit > 0 ? configuredUploadLimit : 10 * 1024 * 1024

function checked(result, message) {
  if (result.error) {
    const status = Number(result.error.statusCode ?? result.error.status)
    if (status === 409 || result.error.code === '23505') throw error(409, 'That name is already in use')
    if (status === 413) throw error(413, 'The file exceeds the upload limit')
    throw error(502, message)
  }
  return result.data
}

export function assetName(value) {
  if (typeof value !== 'string' || value.length > 255 || !value.trim() ||
    value === '.' || value === '..' || value === marker || /[/\\\u0000-\u001f\u007f]/u.test(value)) {
    throw error(400, 'Enter a valid file or folder name')
  }
  return value
}

export function assetKey(siteId, path) {
  if (typeof path !== 'string' || path.length > 768) throw error(400, 'Invalid asset path')
  return path ? [siteId, ...path.split('/').map(assetName)].join('/') : siteId
}

export async function assetAccess(locals, siteId) {
  if (!validSiteId(siteId)) throw error(404, 'Site not found')
  if (!await locals.getSession()) throw error(401, 'Sign in to manage files')
  const [site, permissions] = await Promise.all([
    locals.supabase.from('sites').select('id').eq('id', siteId).maybeSingle(),
    locals.supabase.rpc('can_author_block_code', { site_id: siteId }),
  ])
  if (!checked(site, 'Could not verify access to this site')) throw error(404, 'Site not found')
  return { canDelete: checked(permissions, 'Could not verify file permissions') === true }
}

export function assetBucket(name) {
  if (!assetBuckets.includes(name)) throw error(400, 'Invalid asset folder')
  return admin.storage.from(name)
}

async function listDirectory(bucket, key) {
  const entries = []
  for (let offset = 0; ; offset += 100) {
    const page = checked(await bucket.list(key, {
      limit: 100, offset, sortBy: { column: 'name', order: 'asc' },
    }), 'Could not list files')
    entries.push(...page)
    if (page.length < 100) return entries
  }
}

export async function downloadAsset(bucket, siteId, path, signal) {
  const key = validateFolder(siteId, path)
  const entry = await existingEntry(bucket, key)
  if (!entry) throw error(404, 'File or folder not found')
  const source = async (objectKey) => {
    const response = await fetch(bucket.getPublicUrl(objectKey).data.publicUrl, { signal, redirect: 'error' })
    if (!response.ok) throw error(response.status === 404 ? 404 : 502, 'Could not download the file')
    return response
  }
  let content, name
  if (entry.id) {
    content = (await source(key)).body
    name = entry.name
  } else {
    const zip = new JSZip()
    let remaining = 50 * 1024 * 1024
    for (const objectKey of await listSiteFiles(bucket, key)) {
      const relative = objectKey.slice(key.length + 1)
      const parts = relative.split('/')
      const leaf = parts.pop()
      parts.forEach(assetName)
      remaining -= Buffer.byteLength(relative) * 2 + 128
      if (remaining < 0) throw error(413, 'The folder exceeds the download ZIP limit')
      if (leaf === marker) {
        if (parts.length) zip.folder(parts.join('/'))
      } else {
        assetName(leaf)
        const bytes = await readBytes(await source(objectKey), remaining, 'The folder exceeds the download ZIP limit')
        remaining -= bytes.length
        zip.file(relative, bytes)
      }
    }
    content = await zip.generateAsync({ type: 'uint8array' })
    name = entry.name + '.zip'
  }
  return new Response(content, { headers: {
    'content-type': 'application/octet-stream',
    'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name).replaceAll("'", '%27'),
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-store',
  } })
}

export async function listAssets(bucket, siteId, path) {
  const key = assetKey(siteId, path)
  return (await listDirectory(bucket, key)).filter(({ name }) => name !== marker).map((entry) => {
    const path = key.slice(siteId.length + 1)
    return {
      path: path ? path + '/' + entry.name : entry.name,
      name: entry.name, directory: !entry.id, date: entry.updated_at ?? entry.created_at,
      size: entry.metadata?.size, mime: entry.metadata?.mimetype,
      url: entry.id ? bucket.getPublicUrl(key + '/' + entry.name).data.publicUrl : undefined,
    }
  })
}

async function recoverAssets(siteId, checkLease) {
  const pending = checked(await admin.from('site_asset_cleanup').select('bucket, paths')
    .eq('site_id', siteId).maybeSingle(), 'Could not check pending file operations')
  if (!pending) return
  const bucket = assetBucket(pending.bucket)
  for (let offset = 0; offset < pending.paths.length; offset += 100) {
    await checkLease()
    checked(await bucket.remove(pending.paths.slice(offset, offset + 100)), 'Some files could not be removed. Cleanup will retry.')
  }
  await checkLease()
  checked(await admin.from('site_asset_cleanup').delete().eq('site_id', siteId), 'Could not complete file cleanup')
}

async function scheduleCleanup(siteId, bucket, paths) {
  checked(await admin.from('site_asset_cleanup').upsert({ site_id: siteId, bucket, paths }),
    'Could not record pending file cleanup')
}

export async function withSiteAssets(siteId, operation) {
  const token = randomUUID()
  const held = checked(await admin.rpc('acquire_repository_operation', {
    site: siteId, build: token, target_destination: null,
  }), 'Could not reserve the site for file changes')
  if (!held) throw error(409, 'Another site operation is in progress. Try again shortly.')
  let renewAfter = Date.now() + 60_000
  async function checkLease() {
    if (Date.now() < renewAfter) return
    const renewed = checked(await admin.rpc('renew_site_asset_operation', { site: siteId, operation: token }),
      'Could not renew the site file reservation')
    if (!renewed) throw error(409, 'The site file reservation expired. Try again shortly.')
    renewAfter = Date.now() + 60_000
  }
  try {
    const site = checked(await admin.from('sites').select('id').eq('id', siteId).maybeSingle(), 'Could not check the site')
    if (!site) throw error(404, 'Site not found')
    await recoverAssets(siteId, checkLease)
    return await operation(checkLease)
  } finally {
    await releaseRepositoryOperation(siteId, token).catch(console.error)
  }
}

export async function retryAssetCleanup() {
  const pending = checked(await admin.from('site_asset_cleanup').select('site_id').limit(20), 'Could not check asset cleanup')
  for (const { site_id } of pending) {
    await withSiteAssets(site_id, () => {}).catch((failure) => {
      if (failure?.status === 404) {
        return admin.from('site_asset_cleanup').delete().eq('site_id', site_id)
      }
      if (failure?.status !== 409) console.warn('Site asset cleanup will retry', { siteId: site_id })
    })
  }
}

async function existingEntry(bucket, key) {
  const directory = key.slice(0, key.lastIndexOf('/'))
  const name = key.slice(key.lastIndexOf('/') + 1)
  return (await listDirectory(bucket, directory)).find((entry) => entry.name === name)
}

function validateFolder(siteId, path) {
  if (!path) throw error(400, 'Choose a file or folder')
  return assetKey(siteId, path)
}

async function requireFolder(bucket, siteId, path) {
  const key = assetKey(siteId, path)
  if (path) {
    const entry = await existingEntry(bucket, key)
    if (!entry || entry.id) throw error(404, 'Folder not found')
  }
  return key
}

async function available(bucket, key) {
  if (await existingEntry(bucket, key)) throw error(409, 'That name is already in use')
}

export async function uploadAsset(bucket, siteId, path, name, file, mime, checkLease, directory = false) {
  const key = assetKey(siteId, path ? path + '/' + assetName(name) : assetName(name))
  await requireFolder(bucket, siteId, path)
  await available(bucket, key)
  await checkLease()
  checked(await bucket.upload(directory ? key + '/' + marker : key, file, {
    contentType: mime, upsert: false,
  }), 'Could not upload the file')
  return { url: directory ? undefined : bucket.getPublicUrl(key).data.publicUrl }
}

export async function renameAsset(bucket, name, siteId, path, newName, checkLease) {
  const source = validateFolder(siteId, path)
  const destination = source.slice(0, source.lastIndexOf('/') + 1) + assetName(newName)
  const entry = await existingEntry(bucket, source)
  if (!entry) throw error(404, 'File or folder not found')
  const result = () => ({ url: entry.id ? bucket.getPublicUrl(destination).data.publicUrl : undefined })
  if (source === destination) return result()
  await available(bucket, destination)
  const originals = entry.id ? [source] : await listSiteFiles(bucket, source)
  const targets = originals.map((key) => destination + key.slice(source.length))
  const staged = []
  try {
    for (let index = 0; index < originals.length; index++) {
      await checkLease()
      staged.push(targets[index])
      await scheduleCleanup(siteId, name, staged)
      try {
        checked(await bucket.copy(originals[index], targets[index]), 'Could not rename the file or folder')
      } catch (failure) {
        if (failure?.status === 409) {
          staged.pop()
          await scheduleCleanup(siteId, name, staged)
        }
        throw failure
      }
    }
  } catch (failure) {
    await recoverAssets(siteId, checkLease)
    throw failure
  }
  await checkLease()
  await scheduleCleanup(siteId, name, originals)
  await recoverAssets(siteId, checkLease)
  return result()
}

export async function deleteAssets(bucket, name, siteId, path, checkLease) {
  const key = validateFolder(siteId, path)
  const entry = await existingEntry(bucket, key)
  if (!entry) return
  const paths = entry.id ? [key] : await listSiteFiles(bucket, key)
  await checkLease()
  await scheduleCleanup(siteId, name, paths)
  await recoverAssets(siteId, checkLease)
}

export function readUpload(request) {
  return readBytes(request, uploadLimit, 'The file exceeds the upload limit')
}

async function readBytes(message, limit, failure) {
  if (Number(message.headers.get('content-length')) > limit) throw error(413, failure)
  const reader = message.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, length)
      length += value.length
      if (length > limit) {
        await reader.cancel()
        throw error(413, failure)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
}
