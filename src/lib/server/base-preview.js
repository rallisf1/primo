import { error } from '@sveltejs/kit'
import { get_content_with_static, collectionQuery, prepareCollectionPreview } from '@primocms/builder/compiler'
import { validSiteId } from '$lib/server/build/request.js'

function checked(result) {
  if (result.error) throw error(502, 'Could not load Base Page preview data')
  return result.data
}

export async function loadBasePreview(client, site, pageId, locale, recordId) {
  const [normal, bases, templates] = await Promise.all([
    client.rpc('site_build_snapshot', { site_id: site }),
    client.from('bases').select('id, name, fields, parent_base').eq('site', site),
    client.from('base_pages').select('page, base, prefix, slug_field').eq('site', site),
  ])
  const snapshot = checked(normal)
  if (!snapshot) throw error(404, 'Site not found')
  snapshot.bases = checked(bases)
  snapshot.base_pages = checked(templates)
  const page = snapshot.pages.find(({ id }) => id === pageId)
  if (!page || (locale !== 'en' && !Object.hasOwn(page.content ?? {}, locale))) throw error(404, 'Page or language not found')
  const template = snapshot.base_pages.find(({ page }) => page === pageId)
  let record
  if (template) {
    record = recordId
      ? checked(await client.from('base_records').select('*').eq('site', site).eq('base', template.base).eq('id', recordId).maybeSingle())
      : { id: null, base: template.base, name: '', content: {}, parent: null }
    if (!record) throw error(404, 'Record not found')
  }
  const symbols = new Map(snapshot.symbols.map((symbol) => [symbol.id, symbol]))
  const queryCache = new Map()
  function fetchQuery(config) {
    const { base, scope, parent, order, direction, limit, filter } = collectionQuery(config, record)
    if (!validSiteId(base) || (scope === 'children' && !validSiteId(parent))) return []
    const key = JSON.stringify([base, scope, parent, order, direction, limit, filter])
    if (!queryCache.has(key)) {
      queryCache.set(key, Promise.resolve(client.rpc('preview_base_query', {
        site_id: site, base_id: base, lang: locale, scope, parent_id: parent, sort_key: order,
        ascend: direction === 'asc', row_limit: limit, filter_key: filter?.field ?? null,
        filter_op: filter?.operator ?? null, filter_value: filter?.value ?? null,
      })).then(checked))
    }
    return queryCache.get(key)
  }
  const entries = await Promise.all(snapshot.sections.filter((section) => section.page === pageId).map(async (section) => {
    const symbol = symbols.get(section.symbol)
    const fields = symbol?.fields.filter(({ type }) => type === 'base-records') ?? []
    const values = fields.length ? get_content_with_static({ component: section, symbol, loc: locale }) : {}
    return [section.id, Object.fromEntries(await Promise.all(fields.map(async ({ key }) => [key, await fetchQuery(values[key])])))]
  }))
  const rows = entries.flatMap(([, results]) => Object.values(results).flat())
  const roots = [...new Set([record?.parent, ...rows.map(({ parent }) => parent)].filter(Boolean))]
  snapshot.base_records = roots.length
    ? checked(await client.rpc('preview_base_ancestors', { site_id: site, roots })) : []
  return prepareCollectionPreview(snapshot, page, locale, record, Object.fromEntries(entries))
}
