import supabase_admin from '$lib/supabase/admin'
import { createServerClient } from '@supabase/ssr'
import { PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_PUBLIC_KEY } from '$env/static/public'
import { startQueuedPublisher } from '$lib/server/build/queued.js'

import { retryAssetCleanup } from '$lib/server/site-assets.js'
import { startSiteFileCleanup } from '$lib/server/build/site-deletion.js'

export function init() {
  startQueuedPublisher()
  startSiteFileCleanup()
  const assetCleanup = setInterval(() => void retryAssetCleanup().catch(console.warn), 30_000)
  assetCleanup.unref()
}

/** @type {import('@sveltejs/kit').Handle} */
export async function handle({ resolve, event }) {
  const cache_headers = new Headers()
  event.locals.supabase = createServerClient(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_PUBLIC_KEY, {
    global: { fetch: event.fetch },
    cookies: {
      getAll: () => event.cookies.getAll(),
      setAll(cookies, headers = {}) {
        for (const { name, value, options } of cookies) event.cookies.set(name, value, { ...options, path: '/' })
        for (const [name, value] of Object.entries(headers)) cache_headers.set(name, value)
      },
    },
  })

  let session_request
  event.locals.getSession = () => session_request ??= verified_session()

  async function verified_session() {
    const {
      data: { session },
    } = await event.locals.supabase.auth.getSession()
    if (!session) return null
    const { data: { user }, error } = await event.locals.supabase.auth.getUser()
    return error || !user ? null : { ...session, user }
  }

  const response = await resolve(event, {
    filterSerializedResponseHeaders(name) {
      return name === 'content-range'
    },
  })
  for (const [name, value] of cache_headers) response.headers.set(name, value)

  const is_preview = event.url.searchParams.has('preview')
  if (is_preview) {
    // retrieve site and page from db
    const [{data:site}, {data:page}] = await Promise.all([
      supabase_admin.from('sites').select('id, url').eq('url', event.params.site).single(),
      supabase_admin.from('pages').select('id, url, site!inner(*)').match({      
        url: event.params.page || 'index',
        'site.url': event.params.site
      }).single()
    ])
    
    if (!site || !page) return new Response('no page found')

    const {data:file} = await supabase_admin.storage.from('sites').download(`${site.id}/${page.id}/index.html`)

    return new Response(file ||  'no preview found', {
      headers: {  
        'Content-Type': 'text/html;charset=UTF-8',
        'Access-Control-Allow-Origin': '*',
      },
    })
  }

  if(event.request.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS, DELETE',
        'Access-Control-Allow-Origin': '*',
      }
    });
  }

  response.headers.set('Access-Control-Allow-Origin', '*');

  return response;
};
