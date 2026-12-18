import { error, isHttpError } from '@sveltejs/kit'
import { randomUUID } from 'node:crypto'
import { prepareRenderer, RendererFailure, RendererUnavailable } from './render.js'
import { buildSite } from '@primocms/builder/compiler'

/** @param {unknown} failure */
export function rendererFallback(failure) {
  for (let reason = failure, depth = 0; reason instanceof Error && depth < 8; reason = reason.cause, depth++) {
    if (reason instanceof RendererUnavailable) return reason
  }
}

/** @param {unknown} failure */
function describeFailure(failure) {
  if (isHttpError(failure)) return { status: failure.status }
  const causes = []
  for (let reason = failure; reason instanceof Error && causes.length < 6; reason = reason.cause) {
    if (reason instanceof RendererFailure) {
      return {
        rendererStage: reason.stage,
        code: reason.code,
        exitCode: reason.exitCode,
        signal: reason.signal,
        reason: reason instanceof RendererUnavailable ? reason.message : undefined,
      }
    }
    const code = 'code' in reason && typeof reason.code === 'string' && /^[a-zA-Z0-9_-]{1,60}$/.test(reason.code)
      ? reason.code : undefined
    const status = 'status' in reason && typeof reason.status === 'number' ? reason.status : undefined
    causes.push({ name: reason.name, code, status })
  }
  return { causes }
}

/** @param {string} siteId @param {'publish' | 'zip'} mode */
export function deploymentLog(siteId, mode) {
  const buildId = randomUUID()
  const started = Date.now()
  let stage = 'request'
  const context = (details = {}) => ({ buildId, siteId, mode, stage, durationMs: Date.now() - started, ...details })
  return {
    buildId,
    start(nextStage, details = {}) {
      stage = nextStage
      console.info('Primo deployment stage', context(details))
    },
    complete(details = {}) {
      console.info('Primo deployment completed', context(details))
    },
    failure(failure) {
      const details = context(describeFailure(failure))
      if (isHttpError(failure) && failure.status < 500) console.warn('Primo deployment stopped', details)
      else console.error('Primo deployment failed', details)
    },
    fallback(failure) {
      console.warn('Primo ZIP export falling back to browser compilation', context(describeFailure(failure)))
    },
  }
}

export async function buildSnapshot(client, siteId, { drafts = false } = {}) {
  const { data, error: failure } = await client.rpc('site_collection_snapshot', { site_id: siteId, include_drafts: drafts })
  if (failure) throw error(500, 'Could not load the saved site')
  if (!data) throw error(404, 'Site not found')
  return data
}

/**
 * @param {ReturnType<typeof deploymentLog>} diagnostics
 * @param {Parameters<typeof buildSite>[0]} [savedSnapshot]
 */
export async function buildForRequest(client, siteId, origin, signal, diagnostics, savedSnapshot = undefined) {
  const deadline = AbortSignal.timeout(120_000)
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline
  if (!savedSnapshot) diagnostics.start('load-snapshot')
  const snapshot = savedSnapshot ?? await buildSnapshot(client, siteId)
  const render = await prepareRenderer(active, diagnostics.start)
  diagnostics.start('compile-site', { pages: snapshot.pages.length })
  const files = await buildSite(snapshot, origin, render)
  return { files, site: snapshot.site }
}

export function validSiteId(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
}
