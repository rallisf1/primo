import { fetchJSON } from '$lib/fetch-json'

export function requestAssets(siteId, { bucket, path = '', action, name, file, signal }) {
  const params = new URLSearchParams({ bucket, path })
  if (action) params.set('action', action)
  if (name !== undefined) params.set('name', name)
  return fetchJSON('/api/sites/' + encodeURIComponent(siteId) + '/assets?' + params, {
    method: action ? 'POST' : 'GET',
    headers: file ? { 'Content-Type': file.type || 'application/octet-stream' } : undefined,
    body: file,
    signal,
  })
}
