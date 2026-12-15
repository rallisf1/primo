import { error, isHttpError, json } from '@sveltejs/kit'
import { randomUUID } from 'node:crypto'
import supabase_admin from '$lib/supabase/admin'
import { buildForRequest, validSiteId } from '$lib/server/build/request.js'
import { publish, validDestination } from '$lib/server/build/providers.js'
import { ProviderHTTPError } from '$lib/server/build/provider-request.js'

export async function POST({ request, locals, url }) {
  if (!await locals.getSession()) throw error(401, 'Sign in to publish')
  const { site_id, repo_name, create_new = false, provider } = await request.json()
  if (!validSiteId(site_id) || !validDestination(provider, repo_name) || typeof create_new !== 'boolean') {
    throw error(400, 'Invalid site or repository destination')
  }
  const { data: site } = await locals.supabase.from('sites').select('active_deployment').eq('id', site_id).maybeSingle()
  if (!site) throw error(404, 'Site not found')
  const { data: admin } = await locals.supabase.rpc('is_server_admin')
  const active = site.active_deployment
  const activeProvider = active?.provider || (active?.repo?.html_url ? 'github' : 'gitlab')
  const changesDestination = create_new || activeProvider !== provider || active?.repo?.full_name !== repo_name
  if (!admin && changesDestination) {
    throw error(403, 'Only server administrators can set a publishing destination')
  }
  const buildId = randomUUID()
  const { data: locked, error: lockError } = await supabase_admin.rpc('acquire_site_publish', {
    site: site_id, build: buildId,
  })
  if (lockError) throw error(500, 'Could not reserve this site for publishing')
  if (!locked) throw error(409, 'This site is already publishing')
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(300_000)])

  try {
    const { data: credential } = await supabase_admin
      .from('config').select('value').eq('id', provider + '_token').maybeSingle()
    if (!credential?.value) throw error(422, 'Connect the publishing account first')
    let files
    try {
      ({ files } = await buildForRequest(locals.supabase, site_id, url.origin, signal))
    } catch (failure) {
      if (isHttpError(failure)) throw failure
      throw error(422, failure instanceof Error ? failure.message : String(failure))
    }
    const { data: allowed } = await locals.supabase.rpc('can_access_site', { site_id })
    if (!allowed) throw error(403, 'Site access was removed during the build')
    if (changesDestination) {
      const { data: stillAdmin } = await locals.supabase.rpc('is_server_admin')
      if (!stillAdmin) throw error(403, 'Administrator access was removed during the build')
    }
    let deployment
    try {
      deployment = await publish({ provider, repoName: repo_name, create: create_new, token: credential.value, files, signal })
    } catch (failure) {
      const status = failure instanceof ProviderHTTPError ? failure.status : undefined
      throw error(502, status ? `Publishing provider returned HTTP ${status}` : 'Could not reach the publishing provider')
    }
    const { error: saveError } = await supabase_admin
      .from('sites').update({ active_deployment: deployment }).eq('id', site_id).select('id').single()
    if (saveError) throw error(500, 'The site was published, but the deployment record could not be saved')
    return json({ deployment })
  } finally {
    const { error: releaseError } = await supabase_admin.from('site_publish_leases').delete()
      .eq('site_id', site_id).eq('build_id', buildId)
    if (releaseError) console.error('Could not release publishing lease', { site_id, buildId })
  }
}
