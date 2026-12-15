import { error, json } from '@sveltejs/kit'
import supabase_admin from '$lib/supabase/admin'
import { validSiteId } from '$lib/server/build/request.js'
import { validDestination } from '$lib/server/build/providers.js'
import { ProviderHTTPError, requestProvider } from '$lib/server/build/provider-request.js'

export async function POST({ request, locals }) {
  if (!await locals.getSession()) throw error(401, 'Sign in to delete a repository')
  const { data: admin } = await locals.supabase.rpc('is_server_admin')
  if (!admin) throw error(403, 'Only server administrators can delete a repository')
  const { site_id } = await request.json()
  if (!validSiteId(site_id)) throw error(400, 'Invalid site ID')

  const { data: site } = await locals.supabase.from('sites').select('active_deployment').eq('id', site_id).maybeSingle()
  const deployment = site?.active_deployment
  const provider = deployment?.provider || (deployment?.repo?.html_url ? 'github' : 'gitlab')
  const name = deployment?.repo?.full_name
  if (!validDestination(provider, name)) throw error(404, 'Publishing destination not found')
  const { data: credential } = await supabase_admin
    .from('config').select('value').eq('id', provider + '_token').maybeSingle()
  if (!credential?.value) throw error(422, 'Publishing account is disconnected')

  try {
    const [url, headers] = provider === 'github'
      ? [`https://api.github.com/repos/${name}`, { Authorization: `Bearer ${credential.value}` }]
      : [`https://gitlab.com/api/v4/projects/${encodeURIComponent(name)}`, { 'PRIVATE-TOKEN': credential.value }]
    const response = await requestProvider(url, { method: 'DELETE', headers, signal: request.signal })
    await response.body?.cancel().catch(() => {})
    return json({ success: true })
  } catch (failure) {
    const message = failure instanceof ProviderHTTPError
      ? failure.message
      : 'The publishing provider could not delete the repository'
    throw error(502, message)
  }
}
