import { json, error as server_error } from '@sveltejs/kit'
import supabase_admin from '$lib/supabase/admin'
import { ProviderHTTPError, readProviderJSON } from '$lib/server/build/provider-request.js'

export async function GET({ locals, url, request }) {
  const session = await locals.getSession()
  if (!session) {
    // the user is not signed in
    throw server_error(401, { message: 'Unauthorized' })
  }

  const provider = url.searchParams.get('provider')
  if (provider !== 'github' && provider !== 'gitlab') throw server_error(400, 'Unknown provider')
  const { data: admin } = await locals.supabase.rpc('is_server_admin')
  if (!admin) throw server_error(403, 'Only server administrators can list repositories')

  const { data: token } = await supabase_admin
    .from('config')
    .select('value')
    .eq('id', `${provider}_token`)
    .single()

  let repos = null
  try {
    if (provider === 'github' && token) {
      const headers = {
        Authorization: `Bearer ${token.value}`,
        Accept: 'application/vnd.github.v3+json',
      }

      const res = await Promise.all([
        readProviderJSON(`https://api.github.com/user/repos?per_page=100`, {
          headers, signal: request.signal,
        }),
        readProviderJSON(`https://api.github.com/user/repos?per_page=100&page=2`, {
          headers, signal: request.signal,
        }),
      ]).then((res) => res.map(({ data }) => data))

      repos = res.flat().map((repo) => ({
        id: repo.full_name,
        label: repo.name,
      }))
    } else if (provider === 'gitlab' && token) {
      const projects = new URL('https://gitlab.com/api/v4/projects')
      projects.search = new URLSearchParams({ owned: 'true', per_page: '100' }).toString()
      const res = await readProviderJSON(projects, {
        headers: { Authorization: `Bearer ${token.value}` },
        signal: request.signal,
      })

      repos = res.data?.map((project) => ({
        id: project.path_with_namespace,
        label: project.name,
      }))
    }
  } catch (failure) {
    throw server_error(502, failure instanceof ProviderHTTPError
      ? failure.message
      : 'Could not reach the publishing provider')
  }

  return json(repos)
}
