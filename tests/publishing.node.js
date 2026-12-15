import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { buildSite, compileBlocks } from '@primocms/builder/compiler'
import { checkRenderer, createRenderer, RendererUnavailable } from '../src/lib/server/build/render.js'
import { publish } from '../src/lib/server/build/providers.js'
import { buildForRequest, deploymentLog, rendererFallback } from '../src/lib/server/build/request.js'
import { ProviderHTTPError, requestProvider } from '../src/lib/server/build/provider-request.js'

const site = { id: 'site', url: 'fixture', name: 'Fixture', code: {}, content: {} }
const pages = [
  { id: 'home', url: 'index', code: {}, content: { en: {}, fr: {} } },
  { id: 'team', url: 'team', code: {}, content: { en: {}, fr: {} } },
  { id: 'staff', url: 'staff', parent: 'team', code: {}, content: { en: {}, fr: {} } },
]
const symbols = [{
  id: 'counter', name: 'Counter',
  code: {
    html: '<button on:click={() => count += 1}>{title} {count}</button>',
    css: 'button { color: red }',
    js: 'let count = 0;',
  },
  fields: [{ key: 'title', is_static: true, type: 'text' }],
  content: { en: { title: 'Saved' }, fr: { title: 'Enregistré' } },
}]
symbols.push({
  ...symbols[0],
  id: 'other',
  code: { ...symbols[0].code, css: 'button { color: blue }' },
})
const sections = [
  { id: 'first', page: 'staff', symbol: 'counter', index: 0, content: {} },
  { id: 'second', page: 'staff', symbol: 'counter', index: 1, content: {} },
  { id: 'third', page: 'staff', symbol: 'other', index: 2, content: {} },
]

// Evaluate only fixed fixtures. Production rendering always runs separately in a container.
const render = createRenderer(undefined, (jobs) => Promise.all(jobs.map(async ({ code, props }) => {
  const { renderBlock } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  return renderBlock(props)
})))
let build
const bundle = () => build ??= buildSite({ site, pages, sections, symbols }, 'https://primo.test', render)

test('reports an unavailable container runtime as a ZIP fallback condition', async () => {
  const runtime = process.env.PRIMO_BUILD_CONTAINER_RUNTIME
  process.env.PRIMO_BUILD_CONTAINER_RUNTIME = 'primo-test-missing-container-runtime'
  try {
    await assert.rejects(checkRenderer(undefined), (failure) => {
      assert.ok(failure instanceof RendererUnavailable)
      assert.equal(failure.stage, 'engine-check')
      assert.equal(failure.code, 'RUNTIME_NOT_FOUND')
      return true
    })
  } finally {
    if (runtime === undefined) delete process.env.PRIMO_BUILD_CONTAINER_RUNTIME
    else process.env.PRIMO_BUILD_CONTAINER_RUNTIME = runtime
  }
})

test('preflights the engine and image once and correlates deployment stages and fallback reasons', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'primo-deploy-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runtime = join(dir, 'renderer.cjs')
  await writeFile(runtime, "#!/usr/bin/env node\nconst fs = require('node:fs')\nconst [action] = process.argv.slice(2)\nfs.appendFileSync(process.argv[1] + '.calls', action + '\\n')\nif (action === 'image') {\n  console.error('Error: No such image in fixture registry')\n  process.exitCode = 1\n} else if (action === 'run') {\n  const { jobs } = JSON.parse(fs.readFileSync(0, 'utf8'))\n  console.log(JSON.stringify(jobs.map(() => ({ head: '', body: '<p>Rendered</p>' }))))\n}\n", { mode: 0o700 })
  const originalRuntime = process.env.PRIMO_BUILD_CONTAINER_RUNTIME
  const originalImage = process.env.PRIMO_BUILD_IMAGE
  t.after(() => {
    if (originalRuntime === undefined) delete process.env.PRIMO_BUILD_CONTAINER_RUNTIME
    else process.env.PRIMO_BUILD_CONTAINER_RUNTIME = originalRuntime
    if (originalImage === undefined) delete process.env.PRIMO_BUILD_IMAGE
    else process.env.PRIMO_BUILD_IMAGE = originalImage
  })
  process.env.PRIMO_BUILD_CONTAINER_RUNTIME = runtime
  delete process.env.PRIMO_BUILD_IMAGE

  const info = t.mock.method(console, 'info', () => {})
  const warn = t.mock.method(console, 'warn', () => {})
  const diagnostics = deploymentLog(site.id, 'zip')
  const snapshot = { site, pages: [pages[0]], sections: [], symbols: [] }
  const { files } = await buildForRequest(undefined, site.id, 'https://primo.test', undefined, diagnostics, snapshot)
  assert.ok(files.some(({ content }) => content.includes('<p>Rendered</p>')))
  assert.deepEqual((await readFile(runtime + '.calls', 'utf8')).trim().split('\n'), ['info', 'image', 'pull', 'run', 'run'])
  assert.deepEqual(info.mock.calls.map(({ arguments: [, event] }) => event.stage), [
    'engine-check', 'image-inspect', 'image-pull', 'compile-site',
  ])
  assert.ok(info.mock.calls.every(({ arguments: [, event] }) => event.buildId === diagnostics.buildId))

  process.env.PRIMO_BUILD_IMAGE = 'custom-node:missing'
  await assert.rejects(buildForRequest(undefined, site.id, 'https://primo.test', undefined, diagnostics, snapshot), (failure) => {
    const fallback = rendererFallback(new Error('Page wrapper', { cause: failure }))
    assert.ok(fallback)
    assert.equal(fallback.stage, 'image-inspect')
    assert.equal(fallback.code, 'IMAGE_NOT_FOUND')
    assert.ok(!fallback.message.includes('fixture registry'))
    diagnostics.fallback(fallback)
    return true
  })
  const [, warning] = warn.mock.calls[0].arguments
  assert.equal(warning.buildId, diagnostics.buildId)
  assert.equal(warning.code, 'IMAGE_NOT_FOUND')
})

test('resolves extensionless dependencies from legacy Svelte packages', async () => {
  const entry = 'https://cdn.jsdelivr.net/npm/svelte-scrollto/src/index.js'
  const helper = new URL('./helper.js', entry).href
  const attempts = []
  await compileBlocks({ component: { data: {} }, buildStatic: false }, {
    allowRemoteUrls: false,
    async loadModule(url) {
      attempts.push(url)
      if (url === helper) return 'export const offset = 0'
      throw Object.assign(new Error('Missing fixture module'), { status: 404 })
    },
    async rollup({ plugins }) {
      const compiler = plugins.find(({ name }) => name === 'primo-blocks')
      assert.equal(await compiler.resolveId('./helper', entry), helper)
      assert.match(await compiler.load(helper), /offset/)
      return { generate: async () => ({ output: [{ code: '' }] }), close: async () => {} }
    },
  })
  assert.equal(attempts.filter((url) => url === helper).length, 1)
})

test('builds localized nested pages, bundles legacy block JS, and preserves v2 export data', async () => {
  const files = Object.fromEntries((await bundle()).map(({ path, content }) => [path, content]))
  assert.match(files['team/staff/index.html'], /Saved/)
  assert.match(files['fr/team/staff/index.html'], /Enregistré/)
  const html = files['fr/team/staff/index.html']
  assert.match(html, /_symbols\/counter\/first\.js/)
  const classes = [...html.matchAll(/<button class="(svelte-[^"]+)"/g)].map(([, scope]) => scope)
  assert.equal(classes.length, 3)
  assert.equal(new Set(classes).size, 3)
  assert.deepEqual(classes, [...files['team/staff/index.html'].matchAll(/<button class="(svelte-[^"]+)"/g)].map(([, scope]) => scope))
  for (const [index, section] of sections.entries()) {
    assert.ok(html.includes('button.' + classes[index]))
    assert.ok(files[`_symbols/${section.symbol}/${section.id}.js`].includes(classes[index]))
  }
  assert.ok(files['_symbols/counter.js'])
  assert.equal(JSON.parse(files['primo.json']).version, 2)
  assert.equal(JSON.parse(files['primo.json']).sections[0].site, 'site')
})

test('renders a localized site through the configured container engine', {
  skip: !process.env.PRIMO_TEST_CONTAINER
}, async () => {
  const files = await buildSite({ site, pages, sections, symbols }, 'https://primo.test', createRenderer())
  assert.deepEqual(files, await bundle())
})

test('scoped blocks retain their styles and behavior after hydration', {
  skip: !process.env.PRIMO_TEST_BROWSER
}, async () => {
  const files = new Map((await bundle()).map(({ path, content }) => ['/' + path, content]))
  const server = createServer((request, response) => {
    const path = request.url || '/'
    response.writeHead(files.has(path) ? 200 : 404, {
      'Content-Type': path.endsWith('.js') ? 'text/javascript' : 'text/html;charset=UTF-8',
    })
    response.end(files.get(path))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  let browser
  try {
    browser = await chromium.launch({ executablePath: process.env.PRIMO_TEST_BROWSER })
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    await page.goto(`http://127.0.0.1:${address.port}/fr/team/staff/index.html`)
    for (const section of sections) {
      await page.evaluate((path) => import(path), `/_symbols/${section.symbol}/${section.id}.js`)
    }
    const buttons = sections.map(({ id }) => page.locator(`#section-${id} button`))
    const [button] = buttons
    const colors = await Promise.all(buttons.map((target) => target.evaluate((element) => getComputedStyle(element).color)))
    assert.deepEqual(colors, ['rgb(255, 0, 0)', 'rgb(255, 0, 0)', 'rgb(0, 0, 255)'])
    await button.click({ timeout: 5000 })
    assert.equal(await page.getByRole('button', { name: 'Enregistré 1' }).count(), 1)
    assert.equal(await page.getByRole('button', { name: 'Enregistré 0' }).count(), 2)
    assert.equal(await page.locator('#section-first button').count(), 1)
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('GitHub creates from server-built contents and updates the default branch last', async () => {
  const calls = []
  const repo = { full_name: 'owner/site', default_branch: 'production' }
  const client = {
    async get(url) { calls.push(url); return { data: { object: { sha: 'old' } } } },
    async post(url, data) {
      calls.push([url, data])
      return { data: url.endsWith('/user/repos') ? repo : { sha: url.split('/').at(-1) } }
    },
    async patch(url, data) { calls.push([url, data]) },
  }
  const result = await publish({
    provider: 'github', repoName: repo.full_name, create: true,
    token: 'test-token', files: [{ path: 'index.html', content: 'fixture' }],
  }, client)
  assert.equal(result.deploy_id, 'commits')
  assert.equal(calls.find(([url]) => url.endsWith('/blobs'))[1].content, Buffer.from('fixture').toString('base64'))
  assert.match(calls.at(-1)[0], /refs\/heads\/production$/)
})

test('GitLab redeploy updates existing paths and creates missing ones', async () => {
  const client = {
    async get(url) {
      if (!(url instanceof URL)) {
        return { data: { id: 1, path_with_namespace: 'team/site', default_branch: 'published' } }
      }
      assert.match(url.pathname, /repository\/tree$/)
      assert.equal(url.searchParams.get('ref'), 'published')
      assert.equal(url.searchParams.get('recursive'), 'true')
      assert.equal(url.searchParams.get('per_page'), '100')
      if (url.searchParams.get('page') === '1') {
        return { data: [], headers: new Headers({ 'X-Next-Page': '2' }) }
      }
      assert.equal(url.searchParams.get('page'), '2')
      return { data: [{ type: 'blob', path: 'index.html' }], headers: new Headers() }
    },
    async post(url, data) {
      assert.match(url, /repository\/commits$/)
      assert.equal(data.branch, 'published')
      assert.deepEqual(data.actions.map(({ action }) => action), ['update', 'create'])
      return { data: { id: 'commit' } }
    },
    async patch() { throw new Error('GitLab should not patch its branch separately') },
  }
  const result = await publish({
    provider: 'gitlab', repoName: 'team/site', token: 'test-token',
    files: [{ path: 'index.html', content: 'first' }, { path: 'primo.json', content: 'second' }],
  }, client)
  assert.equal(result.deploy_id, 'commit')
})

test('provider requests reject redirects, propagate cancellation, and accept empty deletes', async () => {
  const upstream = new AbortController()
  const url = 'https://api.github.com/repos/owner/site'
  await assert.rejects(requestProvider(url, {
    method: 'DELETE', headers: { Authorization: 'Bearer fixture' }, signal: upstream.signal,
  }, async (input, options) => {
    assert.equal(input, url)
    assert.equal(options?.method, 'DELETE')
    assert.equal(options?.redirect, 'manual')
    assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer fixture')
    assert.equal(options?.signal?.aborted, false)
    upstream.abort()
    assert.equal(options?.signal?.aborted, true)
    return Response.redirect('https://other.example')
  }), (error) => error instanceof ProviderHTTPError && error.status === 302)
  const deleted = await requestProvider(url, { method: 'DELETE' }, async () => new Response(null, { status: 204 }))
  assert.equal(deleted.body, null)
})

test('a failed stored block reports the affected page, locale, and block', async () => {
  const invalid = { ...symbols[0], code: { html: '{#if}', js: '', css: '' } }
  await assert.rejects(
    buildSite({ site, pages, sections, symbols: [invalid, symbols[1]] }, 'https://primo.test', render),
    /Page "staff" \(en\): Block "Counter"/
  )
})

test('GitHub does not move the published branch when an upload fails', async () => {
  let published = false
  const client = {
    async get(url) {
      return url.includes('/ref/')
        ? { data: { object: { sha: 'old' } } }
        : { data: { full_name: 'owner/site', default_branch: 'main' } }
    },
    async post() { throw new Error('upload failed') },
    async patch() { published = true },
  }
  await assert.rejects(publish({
    provider: 'github', repoName: 'owner/site', token: 'test-token',
    files: [{ path: 'index.html', content: 'fixture' }],
  }, client), /upload failed/)
  assert.equal(published, false)
})
