import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { dirname } from 'node:path'
import { rollup } from 'rollup'
import { VERSION } from 'svelte/compiler'
import { compileBlocks, componentProps, npmOrigin } from '@primocms/builder/compiler'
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
      const bundle = await import('data:text/javascript;base64,' + Buffer.from(bundles[bundleId]).toString('base64'));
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

export class RendererUnavailable extends Error {}

function runRuntime(runtime, args, signal, timeout, message) {
  return new Promise((resolve, reject) => {
    execFile(runtime, args, { signal, timeout, windowsHide: true }, (failure, _stdout, stderr) => {
      if (signal?.aborted) reject(signal.reason)
      else if (failure) {
        const detail = stderr.trim().split(/\r?\n/, 1)[0] || failure.code
        reject(new RendererUnavailable(detail ? `${message}: ${detail}` : message, { cause: failure }))
      }
      else resolve(undefined)
    })
  })
}

export async function checkRenderer(signal) {
  const runtime = process.env.PRIMO_BUILD_CONTAINER_RUNTIME || 'docker'
  await runRuntime(runtime, ['info'], signal, 5000, `Could not reach the ${runtime} engine`)
}

async function prepareImage(runtime, image, signal) {
  try {
    await runRuntime(runtime, ['image', 'inspect', image], signal, 5000, `Could not find build image ${image}`)
  } catch (failure) {
    if (!(failure instanceof RendererUnavailable) || image !== defaultImage) throw failure
    await checkRenderer(signal)
    await runRuntime(runtime, ['pull', image], signal, 90_000, `Could not pull build image ${image}`)
  }
}

export function createRenderer(signal, execute) {
  const cache = new Map()
  const compiled = new Map()
  let downloadedBytes = 0
  if (!execute) {
    const runtime = process.env.PRIMO_BUILD_CONTAINER_RUNTIME || 'docker'
    const image = process.env.PRIMO_BUILD_IMAGE || defaultImage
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
      const response = await fetch(url, {
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline
      })
      if (!response.ok || !response.body) {
        throw Object.assign(new Error(`Could not load ${url.pathname}`), { status: response.status })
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
    const processCss = async (block) => ({ ...block, css: await processStyle(block.css) })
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

  render.style = processStyle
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
    const timer = setTimeout(() => stop('Block rendering timed out'), 15_000)
    const abort = () => stop('Site build was canceled')
    signal?.addEventListener('abort', abort, { once: true })

    function stop(message) {
      if (failure) return
      failure = new Error(message)
      child.kill()
      const cleanup = spawn(runtime, ['rm', '-f', id], { windowsHide: true, stdio: 'ignore' })
      cleanup.on('error', () => {})
    }

    child.on('error', (error) => { failure = new RendererUnavailable(`Could not start the build container: ${error.message}`) })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    let stderr = ''
    child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk.toString().slice(0, 4000) })
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > maxRenderBytes) stop('Block exceeded the render output limit')
      else output.push(chunk)
    })
    child.on('close', (status) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure || status !== 0) {
        const detail = stderr.trim().split(/\r?\n/).find((line) => line.trim())
        const unavailable = [125, 126, 127].includes(status ?? 0)
          || /failed to connect|cannot connect|no such image|image not known/i.test(stderr)
        const message = detail || `Block rendering failed (exit code ${status})`
        reject(failure || (unavailable ? new RendererUnavailable(message) : new Error(message)))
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
        reject(new Error('Build container produced invalid output'))
      }
    })
  })
}
