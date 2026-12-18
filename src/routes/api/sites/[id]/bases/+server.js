import { randomUUID } from 'node:crypto'
import { error, json } from '@sveltejs/kit'
import { validSiteId } from '$lib/server/build/request.js'
import { createRenderer } from '$lib/server/build/render.js'
import { queuedPreview, queuedRendering } from '$lib/server/build/queued.js'
import { buildPage, collectionSlug } from '@primocms/builder/compiler'
import { loadBasePreview } from '$lib/server/base-preview'

const pageSize = 25
const headers = { 'cache-control': 'private, no-store' }
const send = (data) => json(data, { headers })

function checked(result) {
  if (result.error) {
    const { code, message } = result.error
    const status = code === '42501' ? 403 : ['23503', '23505', '40001', '55006'].includes(code) ? 409
      : ['23514', '22P02', 'P0001', '23502'].includes(code) ? 422 : 502
    throw error(status, status === 502 ? 'Could not load or save base data' : message)
  }
  return result.data
}

async function authorize({ params, locals }) {
  const { id } = params
  const session = await locals.getSession()
  if (!session) throw error(401, 'Sign in to edit this site')
  if (!validSiteId(id)) throw error(404, 'Site not found')
  const client = locals.supabase
  if (!checked(await client.from('sites').select('id').eq('id', id).maybeSingle())) throw error(404, 'Site not found')
  return { id, client, session }
}

export async function GET(event) {
  const { id, client, session } = await authorize(event)
  const { searchParams } = event.url
  const view = searchParams.get('view')
  if (view === 'context' || view === 'preview') {
    const pageId = searchParams.get('page')
    const recordId = searchParams.get('record')
    const locale = searchParams.get('locale') || 'en'
    if (!validSiteId(pageId) || (recordId && !validSiteId(recordId))) throw error(404, 'Page or record not found')
    const input = await loadBasePreview(client, id, pageId, locale, recordId)
    if (view === 'context') return send(input.collection_preview)
    const signal = AbortSignal.any([event.request.signal, AbortSignal.timeout(30_000)])
    try {
      const html = queuedRendering()
        ? await queuedPreview({ site: id, requester: session.user.id, kind: 'page',
          input: { snapshot: input, pageId, locale }, signal, timeoutMs: 30_000 })
        : await buildPage(input, input.pages[0], locale, createRenderer(signal), { preview: true })
      return new Response(html, { headers: { ...headers, 'content-type': 'text/html;charset=UTF-8' } })
    } catch (failure) {
      if (failure?.status) throw failure
      throw error(422, failure instanceof Error ? failure.message : String(failure))
    }
  }

  if (view === 'records') {
    const base = searchParams.get('base')
    const parent = searchParams.get('parent')
    let query = client.from('base_records').select('id, base, parent, name, published, revision').eq('site', id)
    if (base) {
      if (!validSiteId(base)) throw error(400, 'Invalid base')
      query = query.eq('base', base)
    }
    if (parent === 'root') query = query.is('parent', null)
    else if (parent) {
      if (!validSiteId(parent)) throw error(400, 'Invalid parent')
      query = query.eq('parent', parent)
    }
    const search = searchParams.get('search')?.trim()
    if (search) query = query.ilike('name', '%' + search.replace(/[\\%_]/g, '\\$&') + '%')
    const offset = Number(searchParams.get('offset')) || 0
    if (!Number.isSafeInteger(offset) || offset < 0) throw error(400, 'Invalid list offset')
    const rows = checked(await query.order('name').order('id').range(offset, offset + pageSize))
    return send({ rows: rows.slice(0, pageSize), next: rows.length > pageSize ? offset + pageSize : null })
  }

  if (view === 'record') {
    const record = searchParams.get('record')
    if (!validSiteId(record)) throw error(404, 'Record not found')
    const row = checked(await client.from('base_records').select('*').eq('site', id).eq('id', record).maybeSingle())
    if (!row) throw error(404, 'Record not found')
    return send(row)
  }

  const [bases, templates, author] = await Promise.all([
    client.from('bases').select('*').eq('site', id).order('name').order('id'),
    client.from('base_pages').select('*').eq('site', id),
    client.rpc('can_author_block_code', { site_id: id }),
  ])
  return send({ bases: checked(bases), templates: checked(templates), canAuthor: checked(author) })
}

const tables = { base: 'bases', record: 'base_records', template: 'base_pages' }

export async function POST(event) {
  const { id, client } = await authorize(event)
  const input = await event.request.json().catch(() => null)
  if (!input || !Object.hasOwn(tables, input.kind) || !['save', 'remove'].includes(input.action)) {
    throw error(400, 'Invalid base operation')
  }
  const { kind, action, item, revision } = input
  if (!item || typeof item !== 'object') throw error(400, 'Missing base item')
  const table = tables[kind]
  const key = kind === 'template' ? 'page' : 'id'
  const itemId = item[key]
  const existing = revision != null
  if ((existing || itemId != null) && !validSiteId(itemId)) throw error(400, 'Invalid item ID')
  if (existing && (!Number.isSafeInteger(revision) || revision < 1)) throw error(400, 'Invalid item revision')
  if (kind !== 'record' && !checked(await client.rpc('can_author_block_code', { site_id: id }))) {
    throw error(403, 'Only maintainers can change bases and templates')
  }

  let query
  if (action === 'remove') {
    if (!existing) throw error(400, 'Missing item revision')
    query = client.from(table).delete().eq('site', id).eq(key, itemId).eq('revision', revision)
  } else {
    let patch
    if (kind === 'base') {
      const base = item.id ?? randomUUID()
      patch = { id: base, name: item.name, fields: item.fields, parent_base: item.parent_base === 'self' ? base : item.parent_base || null }
    }
    if (kind === 'template') patch = { page: item.page, base: item.base, prefix: item.prefix, slug_field: item.slug_field }
    if (kind === 'record') {
      patch = { base: item.base, name: item.name, content: item.content, parent: item.parent || null, published: item.published === true }
      if (patch.published) {
        const rule = checked(await client.from('base_pages').select('slug_field').eq('site', id).eq('base', patch.base).maybeSingle())
        if (rule && !collectionSlug(patch.content?.en?.[rule.slug_field])) {
          throw error(422, 'Enter a lowercase URL slug in the English record using letters, numbers, and hyphens')
        }
      }
    }
    query = existing
      ? client.from(table).update(patch).eq('site', id).eq(key, itemId).eq('revision', revision)
      : client.from(table).insert({ ...patch, site: id })
  }
  const row = checked(await query.select().maybeSingle())
  if (!row) throw error(409, 'This item changed in another editor. Reload it before saving again.')
  return send(row)
}
