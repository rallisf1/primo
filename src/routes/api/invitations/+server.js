import { error, json } from '@sveltejs/kit'
import supabase_admin from '$lib/supabase/admin'

export async function POST({ request, locals, url }) {
  const { data: { user } } = await locals.supabase.auth.getUser()
  if (!user) throw error(401, 'Sign in to invite people')
  const { data: admin } = await locals.supabase.rpc('is_server_admin')
  if (!admin) throw error(403, 'Only server administrators can invite people')

  const { site = null, role, email: address } = await request.json()
  const email = address?.trim().toLowerCase()
  if (!email || !['DEV', 'EDITOR'].includes(role)) throw error(400, 'Enter an email and select a role')

  if (site) {
    const { data: target } = await supabase_admin.from('sites').select('id').eq('id', site).maybeSingle()
    if (!target) throw error(404, 'Site not found')
  }

  const table = site ? 'collaborators' : 'server_members'
  const lookup = () => supabase_admin.rpc('find_primo_invitee', { email_address: email })
  const { data: existing, error: lookup_error } = await lookup()
  if (lookup_error) throw error(500, lookup_error.message)

  let invitee = existing
  let invitation_sent = false
  if (!invitee) {
    const redirect = new URL('/auth/set-password', url.origin)
    redirect.searchParams.set('email', email)
    const { data, error: invite_error } = await supabase_admin.auth.admin.inviteUserByEmail(
      email, { redirectTo: redirect.toString() }
    )
    if (invite_error) {
      const { data: concurrent, error: retry_error } = await lookup()
      if (retry_error) throw error(500, retry_error.message)
      if (!concurrent) throw error(400, invite_error.message)
      invitee = concurrent
    } else {
      invitee = data.user.id
      invitation_sent = true
    }
  }

  const { error: profile_error } = await supabase_admin.from('users').upsert({ id: invitee, email }, {
    onConflict: 'id', ignoreDuplicates: true,
  })
  if (profile_error) throw error(500, profile_error.message)

  const grant = { user: invitee, role, ...(site ? { site } : {}) }
  const { error: grant_error } = await supabase_admin.from(table).upsert(grant, {
    onConflict: site ? 'site,user' : 'user', ignoreDuplicates: true,
  })
  if (grant_error) throw error(500, grant_error.message)

  if (invitation_sent) {
    const { error: record_error } = await supabase_admin.from('invitations').insert({
      site, role, email, inviter_email: user.email, server_invitation: !site,
    })
    if (record_error) throw error(500, record_error.message)
  }
  return json({ success: true })
}
