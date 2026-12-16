import { readProviderJSON, requestProvider } from './provider-request.js'

const github = 'https://api.github.com'
const gitlab = 'https://gitlab.com/api/v4'
const http = {
  get: readProviderJSON,
  post: (url, body, options) => readProviderJSON(url, { ...options, method: 'POST', body }),
  async patch(url, body, options) {
    const response = await requestProvider(url, { ...options, method: 'PATCH', body })
    await response.body?.cancel().catch(() => {})
  },
}
const message = 'Deploy site'

export function validDestination(provider, name) {
  if (!['github', 'gitlab'].includes(provider) || typeof name !== 'string' || name.length > 255) return false
  const parts = name.split('/')
  return parts.length >= 2 && (provider === 'gitlab' || parts.length === 2)
    && parts.every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')
}

export async function resolvePublishingDestination(provider, name, create, token, signal) {
  const request = provider === 'github'
    ? { base: github, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } }
    : { base: gitlab, headers: { 'PRIVATE-TOKEN': token } }
  const path = create ? '/user' : provider === 'github' ? `/repos/${name}` : `/projects/${encodeURIComponent(name)}`
  const { data } = await readProviderJSON(request.base + path, { headers: request.headers, signal })
  const owner = provider === 'github' ? data.login : data.username
  const canonical = create && typeof owner === 'string'
    ? `${owner}/${name.split('/').at(-1)}`
    : provider === 'github' ? data.full_name : data.path_with_namespace
  if (!validDestination(provider, canonical)) throw new Error('The publishing provider returned an invalid repository')
  return canonical
}

/**
 * @typedef {{
 *   get(url: string | URL, options?: object): Promise<{ data: any, headers?: Headers }>,
 *   post(url: string, body: object, options?: object): Promise<{ data: any }>,
 *   patch(url: string, body: object, options?: object): Promise<unknown>,
 * }} PublishingClient
 * @param {{ provider: string, repoName: string, create?: boolean, token: string, files: { path: string, content: string }[], signal?: AbortSignal }} request
 * @param {PublishingClient} client
 */
export async function publish({ provider, repoName, create = false, token, files, signal }, client = http) {
  return provider === 'github'
    ? publishGitHub({ repoName, create, token, files, signal }, client)
    : publishGitLab({ repoName, create, token, files, signal }, client)
}

async function publishGitHub({ repoName, create, token, files, signal }, client) {
  const options = { signal, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } }
  const url = `${github}/repos/${repoName}`
  const { data: repo } = create
    ? await client.post(github + '/user/repos', { name: repoName.split('/').at(-1), auto_init: true }, options)
    : await client.get(url, options)
  const git = `${github}/repos/${repo.full_name}/git`
  const branch = encodeURIComponent(repo.default_branch || 'main')
  const { data: ref } = await client.get(`${git}/ref/heads/${branch}`, options)
  const tree = []
  for (let offset = 0; offset < files.length; offset += 6) {
    tree.push(...await Promise.all(files.slice(offset, offset + 6).map(async ({ path, content }) => {
      const { data } = await client.post(git + '/blobs', {
        content: Buffer.from(content).toString('base64'), encoding: 'base64',
      }, options)
      return { path, sha: data.sha, mode: '100644', type: 'blob' }
    })))
  }
  const { data: treeResult } = await client.post(git + '/trees', { tree }, options)
  const { data: commit } = await client.post(git + '/commits', {
    message, tree: treeResult.sha, parents: [ref.object.sha],
  }, options)
  await client.patch(`${git}/refs/heads/${branch}`, { sha: commit.sha }, options)
  return { deploy_id: commit.sha, repo, provider: 'github', created: Date.now() }
}

async function publishGitLab({ repoName, create, token, files, signal }, client) {
  const options = { signal, headers: { 'PRIVATE-TOKEN': token } }
  const projectUrl = `${gitlab}/projects/${encodeURIComponent(repoName)}`
  const { data: project } = create
    ? await client.post(gitlab + '/projects', { name: repoName.split('/').at(-1), path: repoName.split('/').at(-1), initialize_with_readme: true }, options)
    : await client.get(projectUrl, options)
  const repository = `${gitlab}/projects/${project.id}/repository`
  const branch = project.default_branch || 'main'
  const existing = new Set()
  let page = '1'
  while (page) {
    const tree = new URL(repository + '/tree')
    tree.search = new URLSearchParams({ ref: branch, recursive: 'true', per_page: '100', page }).toString()
    const { data, headers } = await client.get(tree, options)
    for (const item of data) if (item.type === 'blob') existing.add(item.path)
    page = headers?.get('x-next-page') || ''
  }
  const actions = files.map(({ path, content }) => ({
    action: existing.has(path) ? 'update' : 'create', file_path: path, content,
  }))
  const { data: commit } = await client.post(repository + '/commits', {
    branch, commit_message: message, actions,
  }, options)
  return {
    deploy_id: commit.id,
    repo: { ...project, full_name: project.path_with_namespace },
    provider: 'gitlab',
    created: Date.now(),
  }
}
