import { error } from '@sveltejs/kit'
import supabase_admin from '$lib/supabase/admin'
import { loadBasePreview } from '$lib/server/base-preview.js'
import { buildPage } from '@primocms/builder/compiler'
import { queuedPreview, queuedRendering } from '$lib/server/build/queued.js'
import { createRenderer } from '$lib/server/build/render.js'

export async function GET({ params, request, locals }) {
  const { data: site } = await supabase_admin.from('sites').select('id').eq('url', params.site).maybeSingle()
  if (!site) throw error(404, 'Site not found')
  const session = await locals.getSession()
  const { data: allowed } = session ? await locals.supabase.rpc('can_access_site', { site_id: site.id }) : { data: false }
  if (!allowed) {
    // Public links can serve a saved preview without submitting an anonymous render job.
    const { data: page } = await supabase_admin.from('pages').select('id')
      .eq('site', site.id).eq('url', params.page).is('parent', null).maybeSingle()
    if (!page) throw error(404, 'Page not found')
    const { data: preview } = await supabase_admin.storage.from('sites').download(params.page === 'index'
      ? site.id + '/preview.html' : site.id + '/' + page.id + '/index.html')
    if (!preview) throw error(404, 'No saved preview found')
    return new Response(preview, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } })
  }
  const { data: page } = await locals.supabase.from('pages').select('id').eq('site', site.id).eq('url', params.page)
    .is('parent', null).maybeSingle()
  if (!page) throw error(404, 'Page not found')
  const snapshot = await loadBasePreview(locals.supabase, site.id, page.id, 'en')
  if (queuedRendering()) {
    const html = await queuedPreview({ site: site.id, requester: session.user.id, kind: 'page',
      input: { snapshot, pageId: page.id }, signal: request.signal, timeoutMs: 30_000 })
    return new Response(html, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } })
  }
  const render = createRenderer(AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]))
  try {
    const html = await buildPage(snapshot, snapshot.pages[0], 'en', render, { preview: true })
    return new Response(html, { headers: { 'Content-Type': 'text/html;charset=UTF-8' } })
  } catch (failure) {
    throw error(422, failure instanceof Error ? failure.message : String(failure))
  }
}
