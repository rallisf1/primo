import { error, json } from '@sveltejs/kit'
import { validSiteId } from '$lib/server/build/request.js'
import { buildJob, discardCompletedZip, jobResult, queuedRendering } from '$lib/server/build/queued.js'

async function ownedDeploymentJob({ locals, params }) {
  if (!queuedRendering() || !validSiteId(params.id)) throw error(404, 'Build job not found')
  const session = await locals.getSession()
  if (!session) throw error(401, 'Sign in to view this deployment')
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
    return new Response(new Uint8Array(result), {
      headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename*=UTF-8''${name}.zip` },
    })
  }
  return json(result, { status: result.jobId ? 202 : 200 })
}

export async function DELETE({ locals, params }) {
  const job = await ownedDeploymentJob({ locals, params })
  await discardCompletedZip(job)
  return new Response(null, { status: 204 })
}
