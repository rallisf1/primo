import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { chromium } from '@playwright/test'
import { compileBlocks } from '@primocms/builder/compiler'
import { createRenderer } from '../src/lib/server/build/render.js'
import { buildSite } from '../src/lib/server/build/site.js'
import { publish } from '../src/lib/server/build/providers.js'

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
const sections = [{ id: 'first', page: 'staff', symbol: 'counter', index: 0, content: {} }]

// Evaluate only fixed fixtures. Production rendering always runs separately in a container.
const render = createRenderer(undefined, (jobs) => Promise.all(jobs.map(async ({ code, props }) => {
  const { renderBlock } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  return renderBlock(props)
})))
let build
const bundle = () => build ??= buildSite({ site, pages, sections, symbols }, 'https://primo.test', render)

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
  assert.match(files['fr/team/staff/index.html'], /_symbols\/counter\.js/)
  assert.match(files['fr/team/staff/index.html'], /button\.svelte-/)
  assert.ok(files['_symbols/counter.js'])
  assert.equal(JSON.parse(files['primo.json']).version, 2)
  assert.equal(JSON.parse(files['primo.json']).sections[0].site, 'site')
})

test('generated markup hydrates an existing button and handles clicks', {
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
    await page.evaluate((path) => import(path), '/_symbols/counter.js')
    const button = page.getByRole('button', { name: 'Enregistré 0' })
    await button.click({ timeout: 5000 })
    assert.equal(await page.getByRole('button', { name: 'Enregistré 1' }).count(), 1)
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
      return url.endsWith('/tree')
        ? { data: [{ type: 'blob', path: 'index.html' }], headers: {} }
        : { data: { id: 1, path_with_namespace: 'team/site', default_branch: 'published' } }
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

test('a failed stored block reports the affected page, locale, and block', async () => {
  const invalid = { ...symbols[0], code: { html: '{#if}', js: '', css: '' } }
  await assert.rejects(
    buildSite({ site, pages, sections, symbols: [invalid] }, 'https://primo.test', render),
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
