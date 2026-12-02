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
  const { data: existing, error: lookup_error } = await supabase_admin
    .from('users').select('id').eq('email', email).maybeSingle()
  if (lookup_error) throw error(500, lookup_error.message)

  let invitee = existing
  if (!invitee) {
    const redirect = new URL('/auth/set-password', url.origin)
    redirect.searchParams.set('email', email)
    const { data, error: invite_error } = await supabase_admin.auth.admin.inviteUserByEmail(
      email, { redirectTo: redirect.toString() }
    )
    if (invite_error) throw error(400, invite_error.message)
    invitee = data.user
    const { error: profile_error } = await supabase_admin.from('users').insert({ id: invitee.id, email })
    if (profile_error) throw error(500, profile_error.message)
  }

  const grant = { user: invitee.id, ...(site ? { site } : {}) }
  const { data: grants, error: read_error } = await supabase_admin
    .from(table).select('id').match(grant).limit(1)
  if (read_error) throw error(500, read_error.message)
  if (!grants.length) {
    const { error: grant_error } = await supabase_admin.from(table).insert({ ...grant, role })
    if (grant_error) throw error(500, grant_error.message)
  }

  if (!existing) {
    const { error: record_error } = await supabase_admin.from('invitations').insert({
      site, role, email, inviter_email: user.email, server_invitation: !site,
    })
    if (record_error) throw error(500, record_error.message)
  }
  return json({ success: true })
}
