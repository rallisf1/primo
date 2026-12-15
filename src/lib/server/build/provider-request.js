export class ProviderHTTPError extends Error {
  /** @param {number} status */
  constructor(status) {
    super(`Publishing provider returned HTTP ${status}`)
    this.status = status
  }
}

/**
 * @param {string | URL} url
 * @param {{method?: string, headers?: HeadersInit, body?: object, signal?: AbortSignal}} options
 * @param {typeof fetch} transport
 */
export async function requestProvider(url, { method, headers, body, signal } = {}, transport = fetch) {
  const timeout = AbortSignal.timeout(15_000)
  const requestHeaders = new Headers(headers)
  if (body !== undefined) requestHeaders.set('Content-Type', 'application/json')
  const response = await transport(url, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    // Inspect redirect statuses without forwarding authorization to the redirected URL.
    redirect: 'manual',
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new ProviderHTTPError(response.status)
  }
  return response
}

/** @param {string | URL} url @param {Parameters<typeof requestProvider>[1]} options */
export async function readProviderJSON(url, options) {
  const response = await requestProvider(url, options)
  return { data: await response.json(), headers: response.headers }
}
