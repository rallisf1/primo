import { error } from '@sveltejs/kit'
import admin from '$lib/supabase/admin'
import { validDestination } from './providers.js'
import { ProviderHTTPError, requestProvider } from './provider-request.js'

export async function assertServerAdmin(locals) {
  if (!await locals.getSession()) throw error(401, 'Sign in to manage sites')
  const { data: allowed, error: failure } = await locals.supabase.rpc('is_server_admin')
  if (failure) throw error(502, 'Could not verify access')
  if (!allowed) throw error(403, 'Only server administrators can perform this operation')
}

export async function releaseRepositoryOperation(site_id, build_id) {
  const { error: failure } = await admin.from('site_publish_leases').delete().eq('site_id', site_id).eq('build_id', build_id)
  if (failure) console.error('Could not release repository lease', { siteId: site_id, buildId: build_id })
}

export function repositoryDestination(deployment) {
  const provider = deployment?.provider || (deployment?.repo?.html_url ? 'github' : 'gitlab')
  const name = deployment?.repo?.full_name
  if (!validDestination(provider, name)) throw error(404, 'Publishing destination not found')
  return { provider, name }
}

export async function removeRepository({ provider, name }, signal) {
  const { data: credential } = await admin.from('config').select('value').eq('id', provider + '_token').maybeSingle()
  if (!credential?.value) throw error(422, 'Publishing account is disconnected')
  const [url, headers] = provider === 'github'
    ? [`https://api.github.com/repos/${name}`, { Authorization: `Bearer ${credential.value}` }]
    : [`https://gitlab.com/api/v4/projects/${encodeURIComponent(name)}`, { 'PRIVATE-TOKEN': credential.value }]
  try {
    const response = await requestProvider(url, { method: 'DELETE', headers, signal })
    await response.body?.cancel().catch(() => {})
  } catch (failure) {
    throw error(502, failure instanceof ProviderHTTPError ? failure.message : 'The publishing provider could not delete the repository')
  }
}

async function listSiteFiles(bucket, path) {
  const files = []
  for (let offset = 0; ; offset += 100) {
    const { data, error: failure } = await bucket.list(path, { limit: 100, offset, sortBy: { column: 'name', order: 'asc' } })
    if (failure) throw failure
    for (const entry of data) {
      const key = `${path}/${entry.name}`
      if (entry.id) files.push(key)
      else files.push(...await listSiteFiles(bucket, key))
    }
    if (data.length < 100) return files
  }
}

export async function cleanupSiteFiles(id) {
  for (const name of ['sites', 'images']) {
    const bucket = admin.storage.from(name)
    const files = await listSiteFiles(bucket, id)
    for (let offset = 0; offset < files.length; offset += 100) {
      const { error } = await bucket.remove(files.slice(offset, offset + 100))
      if (error) throw error
    }
  }
  const { error } = await admin.from('site_file_cleanup').delete().eq('site_id', id)
  if (error) throw error
}

let started = false
export function startSiteFileCleanup() {
  if (started) return
  started = true
  async function poll() {
    try {
      const { data, error } = await admin.from('site_file_cleanup').select('site_id').order('created_at').limit(20)
      if (error) throw error
      for (const { site_id } of data) {
        await cleanupSiteFiles(site_id).catch(() => console.warn('Site file cleanup will retry', { siteId: site_id }))
      }
    } catch (failure) {
      console.warn('Could not check for deleted site files', { code: failure?.code })
    } finally {
      setTimeout(poll, 30_000).unref()
    }
  }
  void poll()
}
