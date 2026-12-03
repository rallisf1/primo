import { error, json } from '@sveltejs/kit'
import { createRenderer } from '$lib/server/build/render.js'

export async function POST({ request, locals }) {
  if (!await locals.getSession()) throw error(401, 'Sign in to render a block')
  const { code, content } = await request.json()
  if (!code || typeof code.html !== 'string') throw error(400, 'Invalid block source')
  const render = createRenderer(AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]))
  try {
    return json(await render({ html: code.html, css: code.css, js: code.js, data: content?.en || {} }, {
      hydrated: Boolean(code.js),
    }))
  } catch (failure) {
    throw error(422, failure instanceof Error ? failure.message : String(failure))
  }
}
