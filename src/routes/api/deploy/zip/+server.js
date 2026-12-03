import { error, isHttpError } from '@sveltejs/kit'
import JSZip from 'jszip'
import { buildForRequest, validSiteId } from '$lib/server/build/request.js'

export async function POST({ locals, request, url }) {
  if (!await locals.getSession()) throw error(401, 'Sign in to download a site')
  const { site_id } = await request.json()
  if (!validSiteId(site_id)) throw error(400, 'Invalid site ID')

  try {
    const { files, site } = await buildForRequest(locals.supabase, site_id, url.origin, request.signal)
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
    if (isHttpError(failure)) throw failure
    throw error(422, failure instanceof Error ? failure.message : String(failure))
  }
}
