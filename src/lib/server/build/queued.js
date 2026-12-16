import { error } from '@sveltejs/kit'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { readPublishFiles } from './archive.js'
import admin from '$lib/supabase/admin'
import { artifactBucket, renderLimits } from './limits.js'
import { publish, resolvePublishingDestination } from './providers.js'
import { ProviderHTTPError } from './provider-request.js'

export const queuedRendering = () => process.env.PRIMO_QUEUED_RENDERING === '1'
const bucket = admin.storage.from(artifactBucket)
const jobs = () => admin.from('primo_render_jobs')

async function rpc(name, args) {
  const { data, error: failure } = await admin.rpc(name, args)
  if (failure) throw failure
  return data
}

/** @param {{id: string, site: string | null, requester: string | null, kind: string, input: object, options?: object, timeoutMs?: number}} request */
export async function enqueueBuild({ id, site, requester, kind, input, options = {}, timeoutMs }) {
  const limits = renderLimits()
  const path = `${id}/input.json`
  const content = Buffer.from(JSON.stringify({ kind, ...input }))
  if (content.length > limits.inputBytes) throw error(413, 'Build exceeded the configured input limit')
  const { error: uploadError } = await bucket.upload(path, content, { contentType: 'application/json' })
  if (uploadError) throw error(502, 'Could not save the render input')
  try {
    await rpc('primo_enqueue_render', {
      job_id: id, site, requester, job_kind: kind, job_options: options,
      timeout_ms: timeoutMs ?? limits.queueMs,
    })
  } catch (failure) {
    // A disconnected RPC may have committed the job. The cleanup worker removes abandoned input.
    if (failure && typeof failure === 'object' && 'code' in failure && failure.code === '23505') {
      await bucket.remove([path])
      throw error(kind === 'publish' ? 409 : 429, kind === 'publish'
        ? 'This site is already publishing' : 'A preview is already running')
    }
    throw error(502, 'Could not queue the site build')
  }
}

export async function buildJob(id) {
  const { data, error: failure } = await jobs().select('*').eq('id', id).maybeSingle()
  if (failure) throw error(502, 'Could not read the render job')
  if (!data) throw error(404, 'Build job not found')
  return data
}

/** @param {AbortSignal} [signal] */
async function download(path, signal, maxBytes = renderLimits().outputBytes) {
  const { data, error: failure } = await bucket.download(path, {}, { signal }).asStream()
  if (failure || !data) throw error(502, 'Could not read the render artifact')
  let bytes = 0
  const chunks = []
  const reader = data.getReader()
  try {
    while (true) {
      signal?.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) return Buffer.concat(chunks, bytes)
      bytes += value.byteLength
      if (bytes > maxBytes) throw error(413, 'Build exceeded the configured artifact limit')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** @param {{site?: string | null, requester?: string | null, kind: string, input: object, signal: AbortSignal, timeoutMs: number}} request */
export async function queuedPreview({ site = null, requester = null, kind, input, signal, timeoutMs }) {
  const id = randomUUID()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  await enqueueBuild({ id, site, requester, kind, input, timeoutMs })
  while (!deadline.aborted) {
    const job = await buildJob(id)
    if (job.state === 'completed') return (await download(job.artifact, deadline)).toString('utf8')
    if (job.state === 'failed') throw error(422, job.message || 'The preview build failed')
    await sleep(350, undefined, { signal: deadline }).catch(() => {})
  }
  throw error(504, 'The preview renderer did not respond in time')
}

export async function jobResult(job, signal) {
  if (job.state === 'failed' && job.code === 'RENDERER_UNAVAILABLE' && job.kind === 'zip') {
    const snapshot = JSON.parse((await download(`${job.id}/input.json`, signal, renderLimits().inputBytes)).toString('utf8')).snapshot
    console.warn('Primo ZIP export falling back to browser compilation', {
      buildId: job.id, siteId: job.site_id, stage: job.stage, code: job.code, reason: job.message,
    })
    return { snapshot, fallback: { buildId: job.id, stage: job.stage, code: job.code, reason: job.message } }
  }
  if (job.state === 'failed') {
    const reason = job.message || 'The site build failed'
    console.warn('Primo queued deployment failed', {
      buildId: job.id, siteId: job.site_id, mode: job.kind, stage: job.stage, code: job.code, reason,
    })
    throw error(job.code === 'RENDERER_UNAVAILABLE' ? 503 : 422, reason)
  }
  if (job.state !== 'completed') return { jobId: job.id, state: job.state, stage: job.stage }
  if (job.kind === 'zip') return download(job.artifact, signal)
  return { deployment: job.deployment }
}

async function publishArtifact(job) {
  const context = { buildId: job.id, siteId: job.site_id, rendererId: job.worker_id }
  /** @param {string | null} [failure_code] @param {string | null} [failure_message] */
  const finish = (deployment, failure_code = null, failure_message = null) => rpc('primo_finish_publish', {
    job_id: job.id, token: job.attempt, queue_message: job.message_id, publish_result: deployment, failure_code, failure_message,
  })
  let started = false
  let phase = 'read-artifact'
  let deployment
  try {
    const signal = AbortSignal.timeout(300_000)
    const limit = renderLimits().outputBytes
    const files = await readPublishFiles(await download(job.artifact, signal), limit, signal)
    phase = 'authorize-upload'
    const { provider, repo_name, create_new } = job.options
    const { data: credential } = await admin.from('config').select('value').eq('id', provider + '_token').maybeSingle()
    if (!credential?.value) {
      await finish(null, 'PROVIDER_DISCONNECTED', 'Connect the publishing account first')
      return
    }
    const destination = await resolvePublishingDestination(provider, repo_name, create_new, credential.value, signal)
    const state = await rpc('primo_start_publish', {
      job_id: job.id, token: job.attempt, target_destination: `${provider}:${destination}`,
    })
    if (state !== 'ok') {
      if (state !== 'stale') await finish(null, 'PUBLISH_NOT_ALLOWED',
        state === 'busy' ? 'This site or repository is already in use' : 'Publishing access or destination permissions changed')
      return
    }
    started = true
    phase = 'upload'
    console.info('Primo queued publish started', { ...context, provider, files: files.length })
    deployment = await publish({ provider, repoName: destination, create: create_new, token: credential.value, files, signal })
  } catch (failure) {
    const providerStatus = failure instanceof ProviderHTTPError ? failure.status : undefined
    const code = failure && typeof failure === 'object' && 'code' in failure ? failure.code : undefined
    console.warn('Primo queued publish failed', { ...context, phase, providerStatus, code })
    await finish(null, started ? 'PUBLISH_OUTCOME_UNKNOWN' : 'PUBLISH_FAILED',
      started ? 'The repository update could not be confirmed. Check the repository before publishing again.'
        : 'Primo could not read or prepare the site archive for publishing')
    return
  }
  // Leave the job in the upload phase if recording the result fails. Recovery never reruns a provider write.
  if (await finish(deployment)) console.info('Primo queued publish completed', context)
}

async function removeJobArtifacts(id) {
  while (true) {
    const { data: objects, error: listError } = await bucket.list(id, { limit: 100 })
    if (listError) return false
    if (!objects?.length) return true
    const { error: removeError } = await bucket.remove(objects.map(({ name }) => `${id}/${name}`))
    if (removeError) return false
    if (objects.length < 100) return true
  }
}

export async function dismissZip(notice) {
  const { id, site_id, requester_id, state, updated_at } = notice
  if (state !== 'completed' && state !== 'failed') throw error(409, 'Wait for the ZIP build to finish')
  if (!await removeJobArtifacts(id)) throw error(502, 'Could not remove the ZIP build files')
  const { error: jobError } = await jobs().delete().eq('id', id)
  if (jobError) throw error(502, 'Could not remove the ZIP build job')
  // The panel shows one notice per mode. Older terminal notices are superseded by this one.
  const { error: progressError } = await admin.from('primo_deployment_progress').delete()
    .eq('site_id', site_id).eq('requester_id', requester_id).eq('kind', 'zip')
    .in('state', ['completed', 'failed'])
    .or(`updated_at.lt.${updated_at},and(updated_at.eq.${updated_at},id.lte.${id})`)
  if (progressError) throw error(502, 'Could not dismiss the ZIP notification')
}

async function cleanupJobs() {
  await rpc('primo_expire_render_jobs', {})
  const cutoff = new Date(Date.now() - 86_400_000).toISOString()
  const { data: expired, error: failure } = await jobs().select('id').lt('finished_at', cutoff).limit(50)
  if (failure) throw failure
  for (const { id } of expired || []) {
    if (!await removeJobArtifacts(id)) continue
    await jobs().delete().eq('id', id)
  }
  // Input uploads and enqueue RPCs are separate operations. Remove abandoned uploads after the same grace period.
  const { data: folders } = await bucket.list('', { limit: 50, offset: cleanupOffset })
  cleanupOffset = folders?.length === 50 ? cleanupOffset + 50 : 0
  for (const folder of folders || []) {
    const { data, error: jobError } = await jobs().select('id').eq('id', folder.name).maybeSingle()
    if (jobError || data) continue
    const { data: objects } = await bucket.list(folder.name, { limit: 100 })
    const stale = (objects || []).filter(({ created_at }) => created_at && Date.parse(created_at) < Date.parse(cutoff))
    if (stale.length) await bucket.remove(stale.map(({ name }) => `${folder.name}/${name}`))
  }
}

let started = false
let cleanupOffset = 0
export function startQueuedPublisher() {
  if (!queuedRendering() || started) return
  renderLimits()
  started = true
  async function cleanup() {
    try {
      await cleanupJobs()
    } catch (failure) {
      console.warn('Primo render queue cleanup failed', { code: failure?.code })
    } finally {
      setTimeout(cleanup, 30_000).unref()
    }
  }
  async function poll() {
    try {
      const job = await rpc('primo_claim_publish', {})
      if (job) await publishArtifact(job)
    } catch (failure) {
      console.warn('Primo publish queue operation failed', { code: failure && typeof failure === 'object' && 'code' in failure ? failure.code : undefined })
    } finally {
      setTimeout(poll, 1000).unref()
    }
  }
  void cleanup()
  void poll()
}
