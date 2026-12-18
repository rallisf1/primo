import { fetchJSON, postJSON } from '$lib/fetch-json'

export function baseURL(site, params = {}) {
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value != null && value !== ''))
  return '/api/sites/' + encodeURIComponent(site) + '/bases?' + query
}

export function loadBases(site, params, signal) {
  return fetchJSON(baseURL(site, params), { signal })
}

export function changeBase(site, kind, item, action = 'save') {
  return postJSON(baseURL(site), { kind, item, revision: item.revision, action })
}
