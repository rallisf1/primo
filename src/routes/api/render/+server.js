import { error, json } from '@sveltejs/kit'
import { queuedPreview, queuedRendering } from '$lib/server/build/queued.js'
import { createRenderer } from '$lib/server/build/render.js'

export async function POST({ request, locals }) {
  const session = await locals.getSession()
  if (!session) throw error(401, 'Sign in to render a block')
  const { code, content } = await request.json()
  if (!code || typeof code.html !== 'string') throw error(400, 'Invalid block source')
  if (queuedRendering()) {
    const result = await queuedPreview({ requester: session.user.id, kind: 'block',
      input: { code, content }, signal: request.signal, timeoutMs: 20_000 })
    return json(JSON.parse(result))
  }
  const render = createRenderer(AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]))
  try {
    return json(await render({ html: code.html, css: code.css, js: code.js, data: content?.en || {} }, {
      hydrated: Boolean(code.js),
    }))
  } catch (failure) {
    throw error(422, failure instanceof Error ? failure.message : String(failure))
  }
}
