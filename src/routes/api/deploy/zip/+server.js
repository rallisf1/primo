import { error, isHttpError, json } from '@sveltejs/kit'
import JSZip from 'jszip'
import { buildForRequest, buildSnapshot, validSiteId } from '$lib/server/build/request.js'
import { checkRenderer, RendererUnavailable } from '$lib/server/build/render.js'

export async function POST({ locals, request, url }) {
  if (!await locals.getSession()) throw error(401, 'Sign in to download a site')
  const { site_id } = await request.json()
  if (!validSiteId(site_id)) throw error(400, 'Invalid site ID')

  const snapshot = await buildSnapshot(locals.supabase, site_id)
  try {
    await checkRenderer(request.signal)
    const { files, site } = await buildForRequest(locals.supabase, site_id, url.origin, request.signal, snapshot)
    const zip = new JSZip()
    for (const { path, content } of files) zip.file(path, content)
    const archive = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
    return new Response(archive, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(site.name || 'site')}.zip`,
        'Cache-Control': 'private, no-store',
      }
    })
  } catch (failure) {
    for (let reason = failure; reason instanceof Error; reason = reason.cause) {
      if (reason instanceof RendererUnavailable) {
        console.warn('Primo ZIP export using browser renderer', { siteId: site_id, reason: reason.message })
        return json({ snapshot }, { headers: { 'Cache-Control': 'private, no-store' } })
      }
    }
    if (isHttpError(failure)) throw failure
    throw error(422, failure instanceof Error ? failure.message : String(failure))
  }
}
