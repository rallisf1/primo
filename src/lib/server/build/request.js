import { error } from '@sveltejs/kit'
import { randomUUID } from 'node:crypto'
import { createRenderer } from './render.js'
import { buildSite } from '@primocms/builder/compiler'

export async function buildSnapshot(client, siteId) {
  const { data, error: failure } = await client.rpc('site_build_snapshot', { site_id: siteId })
  if (failure) throw error(500, 'Could not load the saved site')
  if (!data) throw error(404, 'Site not found')
  return data
}

export async function buildForRequest(client, siteId, origin, signal, savedSnapshot = undefined) {
  const buildId = randomUUID()
  const started = Date.now()
  const deadline = AbortSignal.timeout(120_000)
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline
  let success = false
  try {
    const snapshot = savedSnapshot ?? await buildSnapshot(client, siteId)
    const files = await buildSite(snapshot, origin, createRenderer(active))
    success = true
    return { files, site: snapshot.site }
  } finally {
    console.info('Primo site build', { buildId, siteId, durationMs: Date.now() - started, success })
  }
}

export function validSiteId(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
}
