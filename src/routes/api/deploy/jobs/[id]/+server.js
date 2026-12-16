import { error, json } from '@sveltejs/kit'
import { validSiteId } from '$lib/server/build/request.js'
import { buildJob, dismissZip, jobResult, queuedRendering } from '$lib/server/build/queued.js'

async function deploymentSession({ locals, params }) {
  if (!queuedRendering() || !validSiteId(params.id)) throw error(404, 'Build job not found')
  const session = await locals.getSession()
  if (!session) throw error(401, 'Sign in to view this deployment')
  return session
}

async function ownedDeploymentJob(event) {
  const { locals, params } = event
  const session = await deploymentSession(event)
  const job = await buildJob(params.id)
  if (job.requester_id !== session.user.id || !job.site_id || !['zip', 'publish'].includes(job.kind)) {
    throw error(404, 'Build job not found')
  }
  const { data: allowed } = await locals.supabase.rpc('can_access_site', { site_id: job.site_id })
  if (!allowed) throw error(404, 'Build job not found')
  return job
}

export async function GET({ locals, params, request, setHeaders }) {
  const job = await ownedDeploymentJob({ locals, params })
  setHeaders({ 'x-primo-build-id': job.id, 'Cache-Control': 'private, no-store' })
  const result = await jobResult(job, request.signal)
  if (Buffer.isBuffer(result)) {
    const name = encodeURIComponent(job.options.name || 'site')
    const bytes = new Uint8Array(result.buffer, result.byteOffset, result.byteLength)
    return new Response(bytes, {
      headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename*=UTF-8''${name}.zip` },
    })
  }
  return json(result, { status: result.jobId ? 202 : 200 })
}

export async function DELETE(event) {
  const { locals, params } = event
  const session = await deploymentSession(event)
  const { data: notice, error: failure } = await locals.supabase.from('primo_deployment_progress')
    .select('id, site_id, requester_id, state, updated_at')
    .eq('id', params.id).eq('requester_id', session.user.id).eq('kind', 'zip').maybeSingle()
  if (failure) throw error(502, 'Could not read the ZIP notification')
  if (!notice) throw error(404, 'ZIP notification not found')
  await dismissZip(notice)
  return new Response(null, { status: 204 })
}
