/** @param {string} url @param {RequestInit} [options] */
export async function fetchJSON(url, options) {
  const response = await fetch(url, options)
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new Error(error?.message || `Request failed (HTTP ${response.status})`)
  }
  return response.json()
}

/** @param {string} url @param {object} data */
export function postJSON(url, data) {
  return fetchJSON(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}
