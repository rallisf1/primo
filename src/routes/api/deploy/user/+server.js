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
  if (!admin) return json(null)

  const { data: token, error } = await supabase_admin
    .from('config')
    .select('value')
    .eq('id', `${provider}_token`)
    .single()

  if (error) {
    return json(null)
  }

  let data = null
  try {
    if (provider === 'github' && token) {
      const res = await readProviderJSON(`https://api.github.com/user`, {
        headers: {
          Authorization: `Bearer ${token.value}`,
          Accept: 'application/vnd.github.v3+json',
        },
        signal: request.signal,
      })
      data = res.data
    } else if (provider === 'gitlab' && token) {
      const res = await readProviderJSON(`https://gitlab.com/api/v4/user`, {
        headers: { Authorization: `Bearer ${token.value}` },
        signal: request.signal,
      })
      data = res.data
    }
  } catch (failure) {
    throw server_error(502, failure instanceof ProviderHTTPError
      ? failure.message
      : 'Could not reach the publishing provider')
  }

  return json(data)
}
