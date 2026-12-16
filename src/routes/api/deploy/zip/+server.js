import { error, isHttpError, json } from '@sveltejs/kit'
import JSZip from 'jszip'
import { enqueueBuild, queuedRendering } from '$lib/server/build/queued.js'
import { buildForRequest, buildSnapshot, deploymentLog, rendererFallback, validSiteId } from '$lib/server/build/request.js'

export async function POST({ locals, request, url, setHeaders }) {
  const session = await locals.getSession()
  if (!session) throw error(401, 'Sign in to download a site')
  const { site_id } = await request.json()
  if (!validSiteId(site_id)) throw error(400, 'Invalid site ID')

  const diagnostics = deploymentLog(site_id, 'zip')
  setHeaders({ 'x-primo-build-id': diagnostics.buildId })
  let snapshot
  try {
    diagnostics.start('load-snapshot')
    snapshot = await buildSnapshot(locals.supabase, site_id)
    if (queuedRendering()) {
      await enqueueBuild({ id: diagnostics.buildId, site: site_id, requester: session.user.id, kind: 'zip',
        input: { snapshot, origin: url.origin }, options: { name: snapshot.site.name } })
      return json({ jobId: diagnostics.buildId }, { status: 202 })
    }
    const { files, site } = await buildForRequest(locals.supabase, site_id, url.origin, request.signal, diagnostics, snapshot)
    diagnostics.start('create-zip', { files: files.length })
    const zip = new JSZip()
    for (const { path, content } of files) zip.file(path, content)
    const archive = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
    diagnostics.complete({ files: files.length, bytes: archive.byteLength })
    return new Response(archive, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(site.name || 'site')}.zip`,
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (failure) {
    const unavailable = rendererFallback(failure)
    if (snapshot && unavailable) {
      diagnostics.fallback(unavailable)
      return json({
        snapshot,
        fallback: { buildId: diagnostics.buildId, stage: unavailable.stage, code: unavailable.code, reason: unavailable.message },
      }, { headers: { 'Cache-Control': 'private, no-store' } })
    }
    diagnostics.failure(failure)
    if (isHttpError(failure)) throw failure
    throw error(422, failure instanceof Error ? failure.message : String(failure))
  }
}
