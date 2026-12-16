import { error, isHttpError, json } from '@sveltejs/kit'
import supabase_admin from '$lib/supabase/admin'
import { enqueueBuild, queuedRendering } from '$lib/server/build/queued.js'
import { buildForRequest, buildSnapshot, deploymentLog, validSiteId } from '$lib/server/build/request.js'
import { publish, resolvePublishingDestination, validDestination } from '$lib/server/build/providers.js'
import { ProviderHTTPError } from '$lib/server/build/provider-request.js'

export async function POST({ request, locals, url, setHeaders }) {
  const session = await locals.getSession()
  if (!session) throw error(401, 'Sign in to publish')
  const { site_id, repo_name, create_new = false, provider } = await request.json()
  if (!validSiteId(site_id) || !validDestination(provider, repo_name) || typeof create_new !== 'boolean') {
    throw error(400, 'Invalid site or repository destination')
  }
  const diagnostics = deploymentLog(site_id, 'publish')
  const { buildId } = diagnostics
  setHeaders({ 'x-primo-build-id': buildId })
  let locked = false
  let operation = ''
  try {
    diagnostics.start('authorize-publish', { provider })
    const { data: site } = await locals.supabase.from('sites').select('active_deployment').eq('id', site_id).maybeSingle()
    if (!site) throw error(404, 'Site not found')
    const { data: admin } = await locals.supabase.rpc('is_server_admin')
    const active = site.active_deployment
    const activeProvider = active?.provider || (active?.repo?.html_url ? 'github' : 'gitlab')
    const changesDestination = create_new || activeProvider !== provider || active?.repo?.full_name !== repo_name
    if (!admin && changesDestination) {
      throw error(403, 'Only server administrators can set a publishing destination')
    }

    if (queuedRendering()) {
      diagnostics.start('queue-publish')
      const snapshot = await buildSnapshot(locals.supabase, site_id)
      await enqueueBuild({ id: buildId, site: site_id, requester: session.user.id, kind: 'publish',
        input: { snapshot, origin: url.origin }, options: { provider, repo_name, create_new } })
      return json({ jobId: buildId }, { status: 202 })
    }

    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(300_000)])

    diagnostics.start('load-provider-credential', { provider })
    const { data: credential } = await supabase_admin
      .from('config').select('value').eq('id', provider + '_token').maybeSingle()
    if (!credential?.value) throw error(422, 'Connect the publishing account first')
    diagnostics.start('reserve-publish', { provider })
    operation = 'upload'
    const destination = await resolvePublishingDestination(provider, repo_name, create_new, credential.value, signal)
    operation = ''
    const { data: acquired, error: lockError } = await supabase_admin.rpc('acquire_repository_operation', {
      site: site_id, build: buildId, target_destination: `${provider}:${destination}`,
    })
    if (lockError) throw error(500, 'Could not reserve this site for publishing')
    if (!acquired) throw error(409, 'This site or repository is already in use')
    locked = true
    operation = 'build'
    const { files } = await buildForRequest(locals.supabase, site_id, url.origin, signal, diagnostics)
    operation = ''
    diagnostics.start('recheck-publish-access')
    const { data: allowed } = await locals.supabase.rpc('can_access_site', { site_id })
    if (!allowed) throw error(403, 'Site access was removed during the build')
    const { data: latest } = await locals.supabase.from('sites').select('active_deployment').eq('id', site_id).maybeSingle()
    const latestDeployment = latest?.active_deployment
    const latestProvider = latestDeployment?.provider || (latestDeployment?.repo?.html_url ? 'github' : 'gitlab')
    if (changesDestination || latestProvider !== provider || latestDeployment?.repo?.full_name !== destination) {
      const { data: stillAdmin } = await locals.supabase.rpc('is_server_admin')
      if (!stillAdmin) throw error(403, 'Administrator access was removed during the build')
    }
    diagnostics.start('publish-repository', { provider, files: files.length })
    operation = 'upload'
    const deployment = await publish({ provider, repoName: destination, create: create_new, token: credential.value, files, signal })
    operation = ''
    diagnostics.start('save-deployment')
    const { data: saved, error: saveError } = await supabase_admin.rpc('save_repository_result', {
      site: site_id, build: buildId, deployment,
    })
    if (saveError || !saved) throw error(500, 'The site was published, but the deployment record could not be saved')
    diagnostics.complete({ provider, files: files.length })
    return json({ deployment })
  } catch (failure) {
    diagnostics.failure(failure)
    if (isHttpError(failure)) throw failure
    if (operation === 'build') throw error(422, failure instanceof Error ? failure.message : String(failure))
    if (operation === 'upload') {
      const status = failure instanceof ProviderHTTPError ? failure.status : undefined
      throw error(502, status ? `Publishing provider returned HTTP ${status}` : 'Could not reach the publishing provider')
    }
    throw failure
  } finally {
    if (locked) {
      const { error: releaseError } = await supabase_admin.from('site_publish_leases').delete()
        .eq('site_id', site_id).eq('build_id', buildId)
      if (releaseError) console.error('Could not release publishing lease', { siteId: site_id, buildId })
    }
  }
}
