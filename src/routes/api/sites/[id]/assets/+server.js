import { error, json } from '@sveltejs/kit'
import {
  assetAccess, assetBucket, deleteAssets, downloadAsset, listAssets, readUpload, renameAsset, uploadAsset, withSiteAssets,
} from '$lib/server/site-assets'

export async function GET({ locals, params, url, request }) {
  const access = await assetAccess(locals, params.id)
  const bucket = assetBucket(url.searchParams.get('bucket'))
  const path = url.searchParams.get('path') ?? ''
  if (url.searchParams.get('action') === 'download') return downloadAsset(bucket, params.id, path, request.signal)
  return json({ ...access, entries: await listAssets(bucket, params.id, path) },
    { headers: { 'cache-control': 'private, no-store' } })
}

export async function POST({ locals, params, request, url }) {
  const { id } = params
  const name = url.searchParams.get('bucket')
  const { canDelete } = await assetAccess(locals, id)
  const bucket = assetBucket(name)
  const path = url.searchParams.get('path') ?? ''
  const action = url.searchParams.get('action')
  if (action === 'upload') {
    const mime = request.headers.get('content-type')?.split(';')[0] || 'application/octet-stream'
    if (name === 'images' && !mime.startsWith('image/')) throw error(415, 'Choose an image file')
    if (/^(text\/html|application\/(xhtml\+xml|javascript)|text\/javascript)$/i.test(mime)) {
      throw error(415, 'This file type cannot be published through the file manager')
    }
    const bytes = await readUpload(request)
    return json(await withSiteAssets(id, (checkLease) => uploadAsset(bucket, id, path, url.searchParams.get('name'), bytes, mime, checkLease)))
  }
  if (action === 'folder') {
    return json(await withSiteAssets(id, (checkLease) => uploadAsset(bucket, id, path, url.searchParams.get('name'),
      new Uint8Array(), 'application/octet-stream', checkLease, true)))
  }
  if (action === 'rename') {
    return json(await withSiteAssets(id, (checkLease) => renameAsset(bucket, name, id, path, url.searchParams.get('name'), checkLease)))
  }
  if (action === 'delete') {
    if (!canDelete) throw error(403, 'Only owners and developers can delete files')
    await withSiteAssets(id, async (checkLease) => {
      if (!(await assetAccess(locals, id)).canDelete) throw error(403, 'Only owners and developers can delete files')
      await deleteAssets(bucket, name, id, path, checkLease)
    })
    return json({})
  }
  throw error(400, 'Unknown asset operation')
}
