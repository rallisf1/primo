import { error } from '@sveltejs/kit'
import supabase_admin from '$lib/supabase/admin'
import { buildSnapshot } from '$lib/server/build/request.js'
import { buildPage } from '@primocms/builder/compiler'
import { queuedPreview, queuedRendering } from '$lib/server/build/queued.js'
import { createRenderer } from '$lib/server/build/render.js'

export async function GET({ params, request }) {
  const { data: site } = await supabase_admin.from('sites').select('id').eq('url', params.site).maybeSingle()
  if (!site) throw error(404, 'Site not found')
  const snapshot = await buildSnapshot(supabase_admin, site.id)
  const page = snapshot.pages.find(({ url, parent }) => url === params.page && !parent)
  if (!page) throw error(404, 'Page not found')
  if (queuedRendering()) {
    const html = await queuedPreview({ site: site.id, kind: 'page',
      input: { snapshot, pageId: page.id }, signal: request.signal, timeoutMs: 30_000 })
    return new Response(html, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } })
  }
  const render = createRenderer(AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]))
  try {
    const html = await buildPage(snapshot, page, 'en', render, { preview: true })
    return new Response(html, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } })
  } catch (failure) {
    throw error(422, failure instanceof Error ? failure.message : String(failure))
  }
}
