function limit(name, fallback, maximum) {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new Error(`${name} must be a positive integer no greater than ${maximum}`)
  }
  return value
}

export function renderLimits() {
  return {
    inputBytes: limit('PRIMO_RENDER_MAX_INPUT_BYTES', 16 * 1024 ** 2, 1024 ** 3),
    outputBytes: limit('PRIMO_RENDER_MAX_OUTPUT_BYTES', 64 * 1024 ** 2, 1024 ** 3),
    executionMs: limit('PRIMO_RENDER_TIMEOUT_MS', 120_000, 3_600_000),
    concurrency: limit('PRIMO_RENDER_CONCURRENCY', 2, 64),
    queueMs: limit('PRIMO_RENDER_QUEUE_TIMEOUT_MS', 900_000, 86_400_000),
  }
}

export const artifactBucket = 'primo-render-jobs'
