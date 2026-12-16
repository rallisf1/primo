import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { dirname } from 'node:path'
import { rollup } from 'rollup'
import { VERSION } from 'svelte/compiler'
import { cacheStyles, compileBlocks, componentProps, npmOrigin } from '@primocms/builder/compiler'
export { buildPage, buildSite } from '@primocms/builder/compiler'
import postcss from 'postcss'
import nested from 'postcss-nested'
import autoprefixer from 'autoprefixer'

const require = createRequire(import.meta.url)
const runtimeRoot = pathToFileURL(dirname(require.resolve('svelte/package.json')) + '/')
const localRuntime = `/npm/svelte@${VERSION}/`
const localPackages = new Map([
  [localRuntime, runtimeRoot],
  ['/npm/clsx/', new URL('../', import.meta.resolve('clsx'))],
  ['/npm/devalue/', new URL('./', import.meta.resolve('devalue'))],
])
// Serve the pinned dependencies used by imported v2 sites without a CDN round trip.
for (const name of ['@iconify/svelte', 'svelte-scrollto-element', 'slug']) {
  const manifestPath = require.resolve(name + '/package.json')
  const root = pathToFileURL(dirname(manifestPath) + '/')
  const { version } = require(manifestPath)
  localPackages.set(`/npm/${name}/`, root)
  localPackages.set(`/npm/${name}@${version}/`, root)
}
const maxModuleBytes = 2 * 1024 * 1024
const maxRenderBytes = 8 * 1024 * 1024
const defaultImage = 'node:24-bookworm-slim'
const renderer = `
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { bundles, jobs } = JSON.parse(Buffer.concat(chunks).toString());
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) console[method] = () => {};
  const result = [];
  for (const { bundleId, props, label } of jobs) {
    try {
      const bundle = await import('data:text/javascript;base64,' + Buffer.from(bundles[bundleId]).toString('base64') + '#' + result.length);
      const { head, body } = await bundle.renderBlock(props);
      result.push({ head, body });
    } catch (error) {
      result.push({ error: label + ': ' + (error?.message || String(error)) });
      break;
    }
  }
  process.stdout.write(JSON.stringify(result));
`

export async function processStyle(css) {
  return css ? (await postcss([nested, autoprefixer]).process(css, { from: undefined })).css : ''
}

export class RendererFailure extends Error {
  /** @param {{stage: string, code: string, exitCode?: number | null, signal?: string | null, cause?: unknown}} details */
  constructor(message, details) {
    super(message, { cause: details.cause })
    const { stage, code, exitCode, signal } = details
    this.name = new.target.name
    this.stage = stage
    this.code = code
    this.exitCode = exitCode
    this.signal = signal
  }
}

export class RendererUnavailable extends RendererFailure {}

function rendererSettings() {
  return {
    runtime: process.env.PRIMO_BUILD_CONTAINER_RUNTIME || 'docker',
    image: process.env.PRIMO_BUILD_IMAGE || defaultImage,
  }
}

/** @type {[RegExp, string, string][]} */
const runtimeErrors = [
  [/unauthorized|authentication required|pull access denied/i, 'REGISTRY_ACCESS_DENIED', 'The image registry denied access'],
  [/permission denied|access denied|operation not permitted/i, 'RUNTIME_PERMISSION_DENIED', 'The Primo service account was denied access'],
  [/failed to connect|cannot connect|connection refused|is the docker daemon running|error during connect/i, 'ENGINE_UNREACHABLE', 'The container engine could not be reached'],
  [/no such (image|object)|image not known|image .*not found|unable to find image/i, 'IMAGE_NOT_FOUND', 'The build image is missing from the container engine'],
  [/executable file .*not found|exec.*no such file/i, 'IMAGE_ENTRYPOINT_NOT_FOUND', 'Node could not be started in the build image'],
  [/no such host|network is unreachable|i\/o timeout|tls|certificate/i, 'REGISTRY_CONNECTION_FAILED', 'The runtime reported a network or TLS error'],
]

/** @param {{code?: unknown, killed?: boolean, exitCode?: number | null, signal?: string | null, cause?: unknown}} details */
function runtimeFailure(stage, message, stderr, details) {
  const { code, killed, exitCode, signal, cause } = details
  // CLI stderr can contain host details and output supplied by authored blocks.
  let summary
  let reason = typeof code === 'string' ? code : 'RUNTIME_COMMAND_FAILED'
  if (killed) {
    reason = 'RUNTIME_TIMEOUT'
    summary = 'The runtime command timed out'
  } else if (code === 'ENOENT') {
    reason = 'RUNTIME_NOT_FOUND'
    summary = 'The configured container runtime executable was not found'
  } else if (code === 'EACCES') {
    reason = 'RUNTIME_PERMISSION_DENIED'
    summary = 'The Primo service account was denied access'
  } else {
    const match = runtimeErrors.find(([pattern]) => pattern.test(stderr))
    if (match) [, reason, summary] = match
  }
  return new RendererUnavailable(summary ? `${message}. ${summary}.` : message, {
    stage, code: reason, exitCode, signal, cause,
  })
}

function runRuntime(runtime, args, signal, timeout, stage, message) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    execFile(runtime, args, { signal, timeout, windowsHide: true }, (failure, _stdout, stderr) => {
      if (signal?.aborted) reject(signal.reason)
      else if (failure) {
        const { code, killed, signal } = failure
        const exitCode = typeof code === 'number' ? code : undefined
        reject(runtimeFailure(stage, message, stderr, { code, killed, exitCode, signal, cause: failure }))
      } else resolve(undefined)
    })
  })
}

export async function checkRenderer(signal, runtime = rendererSettings().runtime) {
  await runRuntime(runtime, ['info'], signal, 5000, 'engine-check', 'Could not query the container engine')
}

/** @param {(stage: string, details?: object) => void} [onStage] */
async function prepareImage(runtime, image, signal, onStage) {
  try {
    onStage?.('image-inspect')
    await runRuntime(runtime, ['image', 'inspect', image], signal, 5000, 'image-inspect', 'Could not inspect the build image')
  } catch (failure) {
    if (!(failure instanceof RendererUnavailable) || image !== defaultImage
      || !['IMAGE_NOT_FOUND', 'RUNTIME_COMMAND_FAILED'].includes(failure.code)) throw failure
    if (!onStage) await checkRenderer(signal, runtime)
    onStage?.('image-pull', { reason: failure.code })
    await runRuntime(runtime, ['pull', image], signal, 90_000, 'image-pull', 'Could not pull the default build image')
  }
}

/** @param {AbortSignal} signal @param {(stage: string, details?: object) => void} onStage */
export async function prepareRenderer(signal, onStage) {
  const { runtime, image } = rendererSettings()
  onStage('engine-check', { runtime, image })
  await checkRenderer(signal, runtime)
  await prepareImage(runtime, image, signal, onStage)
  return createRenderer(signal, (jobs) => renderInContainer(runtime, image, jobs, signal))
}

export function createRenderer(signal, execute) {
  const cache = new Map()
  const compiled = new Map()
  const style = cacheStyles(processStyle)
  let downloadedBytes = 0
  if (!execute) {
    const { runtime, image } = rendererSettings()
    let ready
    execute = async (jobs) => {
      await (ready ??= prepareImage(runtime, image, signal))
      return renderInContainer(runtime, image, jobs, signal)
    }
  }

  async function loadModule(address) {
    signal?.throwIfAborted()
    if (cache.has(address)) return cache.get(address)
    if (cache.size >= 1000) throw new Error('Build contains too many imported modules')
    const url = new URL(address)
    if (url.origin !== npmOrigin || !url.pathname.startsWith('/npm/')) {
      throw new Error('Server builds support imports from the configured npm registry')
    }

    const operation = (async () => {
      for (const [prefix, root] of localPackages) {
        if (!url.pathname.startsWith(prefix)) continue
        const path = new URL(url.pathname.slice(prefix.length), root)
        if (!path.href.startsWith(root.href)) throw new Error('Invalid runtime package path')
        return readFile(path, 'utf8')
      }
      const deadline = AbortSignal.timeout(10_000)
      let response
      try {
        response = await fetch(url, {
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline
        })
      } catch (failure) {
        signal?.throwIfAborted()
        const cause = failure instanceof Error ? failure.cause : undefined
        const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
        const detail = typeof code === 'string' ? code : failure instanceof Error ? failure.name : 'fetch failed'
        throw new Error(`Could not fetch ${url.hostname}${url.pathname} (${detail})`, { cause: failure })
      }
      if (!response.ok || !response.body) {
        throw Object.assign(new Error(`Could not load ${url.hostname}${url.pathname} (HTTP ${response.status})`), { status: response.status })
      }
      const chunks = []
      let size = 0
      const reader = response.body.getReader()
      try {
        while (true) {
          const { value: chunk, done } = await reader.read()
          if (done) break
          size += chunk.length
          downloadedBytes += chunk.length
          if (size > maxModuleBytes || downloadedBytes > maxRenderBytes) {
            await reader.cancel()
            throw new Error('Imported packages exceeded the build size limit')
          }
          chunks.push(chunk)
        }
      } finally {
        reader.releaseLock()
      }
      return Buffer.concat(chunks).toString('utf8')
    })()
    cache.set(address, operation)
    return operation
  }

  async function compileForRender(component, { buildStatic = true, hydrated = false } = {}) {
    signal?.throwIfAborted()
    const processCss = async (block) => ({ ...block, css: await style(block.css) })
    const input = Array.isArray(component)
      ? await Promise.all(component.map(processCss))
      : await processCss(component)
    const shape = ({ html, css, js, scope, data }) => ({ html, css, js, scope, data: Object.keys(data || {}).sort() })
    const key = JSON.stringify([buildStatic, hydrated, Array.isArray(input) ? input.map(shape) : shape(input)])
    if (!compiled.has(key)) {
      compiled.set(key, compileBlocks({ component: input, buildStatic, hydrated }, {
        rollup, loadModule, allowRemoteUrls: false
      }))
    }
    return { output: await compiled.get(key), props: componentProps(input) }
  }

  async function render(component, { buildStatic = true, hydrated = false } = {}) {
    const { output, props } = await compileForRender(component, { buildStatic, hydrated })
    if (!buildStatic) return { js: output.dom }
    const [{ head, body }] = await execute([{ code: output.ssr, props, label: 'Block' }], signal)
    return { html: body, head, css: output.css, js: output.dom }
  }

  render.style = style
  render.batch = async (components) => {
    const results = []
    for (const { component, label } of components) {
      try {
        const { output, props } = await compileForRender(component)
        results.push({ code: output.ssr, css: output.css, props, label })
      } catch (error) {
        throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
    }
    const rendered = await execute(results.map(({ css, ...job }) => job), signal)
    return rendered.map(({ head, body }, i) => ({ html: body, head, css: results[i].css }))
  }
  return render
}

function renderInContainer(runtime, image, jobs, signal) {
  signal?.throwIfAborted()
  const id = 'primo-build-' + randomUUID()
  const bundleIds = new Map([...new Set(jobs.map(({ code }) => code))].map((code, index) => [code, index]))
  const input = JSON.stringify({
    bundles: [...bundleIds.keys()],
    jobs: jobs.map(({ code, ...job }) => ({ ...job, bundleId: bundleIds.get(code) })),
  })
  if (Buffer.byteLength(input) > maxRenderBytes) throw new Error('Compiled block exceeded the render size limit')

  return new Promise((resolve, reject) => {
    const child = spawn(runtime, [
      'run', '--rm', '--name', id, '--pull=never', '-i', '--network=none', '--read-only',
      '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--cpus=1', '--memory=256m', '--pids-limit=32',
      '--entrypoint=node', image, '--input-type=module', '--eval', renderer,
    ], { windowsHide: true })
    const output = []
    let bytes = 0
    let failure
    const timer = setTimeout(() => stop(new RendererFailure('Block rendering timed out', {
      stage: 'container-render', code: 'RENDER_TIMEOUT',
    })), 15_000)
    const abort = () => stop(signal.reason)
    signal?.addEventListener('abort', abort, { once: true })

    function stop(reason) {
      if (failure) return
      failure = reason
      child.kill()
      const cleanup = spawn(runtime, ['rm', '-f', id], { windowsHide: true, stdio: 'ignore' })
      cleanup.on('error', () => {})
    }

    child.on('error', (error) => {
      failure ??= runtimeFailure('container-start', 'Could not start the build container', '', {
        code: 'code' in error ? error.code : undefined, cause: error,
      })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    let stderr = ''
    child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk.toString().slice(0, 4000) })
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > maxRenderBytes) stop(new RendererFailure('Block exceeded the render output limit', {
        stage: 'container-render', code: 'RENDER_OUTPUT_LIMIT',
      }))
      else output.push(chunk)
    })
    child.on('close', (status, exitSignal) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure || status !== 0) {
        const detail = stderr.trim().split(/\r?\n/).find((line) => line.trim())
        const unavailable = [125, 126, 127].includes(status ?? 0)
          || /failed to connect|cannot connect|no such image|image not known/i.test(stderr)
        const message = detail || `Block rendering failed (exit code ${status})`
        reject(failure || (unavailable
          ? runtimeFailure('container-start', 'Could not start the build container', stderr, {
            exitCode: status, signal: exitSignal,
          })
          : new RendererFailure(message, {
            stage: 'container-render', code: 'RENDER_EXIT', exitCode: status, signal: exitSignal,
          })))
        return
      }
      try {
        const result = JSON.parse(Buffer.concat(output).toString('utf8'))
        if (!Array.isArray(result)) throw new Error()
        const failure = result.find((item) => typeof item?.error === 'string')
        if (failure) return reject(new Error(failure.error))
        if (result.length !== jobs.length || result.some(({ head, body }) =>
          typeof head !== 'string' || typeof body !== 'string')) throw new Error()
        resolve(result)
      } catch {
        reject(new RendererFailure('Build container produced invalid output', {
          stage: 'container-render', code: 'INVALID_RENDER_OUTPUT',
        }))
      }
    })
  })
}
