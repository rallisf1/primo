import { randomUUID } from 'node:crypto'
import { remapCollections } from '@primocms/builder/compiler'
import { listSiteFiles, siteBuckets } from './site-files.js'

export function cloneSiteSnapshot(snapshot, { id, name, url }, createId = randomUUID) {
  const oldSiteId = snapshot.site.id
  const pageIds = new Map(snapshot.pages.map((page) => [page.id, createId()]))
  const symbolIds = new Map(snapshot.symbols.map((symbol) => [symbol.id, createId()]))
  const sitePattern = new RegExp(oldSiteId, 'gi')
  const pagePathPattern = new RegExp(oldSiteId + '/([a-f0-9-]{36})(?=/)', 'gi')

  function rewriteText(value) {
    return value.replace(pagePathPattern, (_, pageId) => id + '/' + (pageIds.get(pageId.toLowerCase()) ?? pageId))
      .replace(sitePattern, id)
  }

  function rewriteValue(value) {
    if (typeof value === 'string') return rewriteText(value)
    if (Array.isArray(value)) return value.map(rewriteValue)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [rewriteText(key), rewriteValue(entry)]))
    }
    return value
  }

  const { transformContent, ...collections } = remapCollections(snapshot, id, pageIds, createId, rewriteValue)

  function rewriteRecord({ code, content, ...record }) {
    const fields = record.fields?.map((field) => field.type === 'base-records'
      ? { ...field, default: transformContent(field.default) } : field)
    return { ...record, fields, code: rewriteValue(code), content: transformContent(content) }
  }

  function copyPath(source) {
    const parts = source.slice(oldSiteId.length + 1).split('/')
    if (parts.length > 1) parts[0] = pageIds.get(parts[0]) ?? parts[0]
    return id + '/' + rewriteText(parts.join('/'))
  }

  return {
    copyPath,
    data: {
      ...collections,
      site: { ...rewriteRecord(snapshot.site), id, name, url },
      pages: snapshot.pages.map((page) => ({
        ...rewriteRecord(page), id: pageIds.get(page.id), site: id,
        parent: page.parent ? pageIds.get(page.parent) : null,
      })),
      symbols: snapshot.symbols.map((symbol) => ({
        ...rewriteRecord(symbol), id: symbolIds.get(symbol.id), site: id,
      })),
      sections: snapshot.sections.map((section) => ({
        ...section, id: createId(), page: pageIds.get(section.page), symbol: symbolIds.get(section.symbol),
        content: transformContent(section.content),
      })),
    },
  }
}

export async function copySiteFiles(storage, sourceId, copyPath, checkLease) {
  for (const name of siteBuckets) {
    const bucket = storage.from(name)
    for (const source of await listSiteFiles(bucket, sourceId)) {
      await checkLease?.()
      const { error } = await bucket.copy(source, copyPath(source))
      if (error) throw error
    }
  }
}
