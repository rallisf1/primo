import { PUBLIC_SUPABASE_PUBLIC_KEY, PUBLIC_SUPABASE_URL } from '$env/static/public'
import { createClient } from '@supabase/supabase-js'
import { browser } from '$app/environment'
import browser_client from '$lib/supabase'
import { redirect } from '@sveltejs/kit'

/** @type {import('@sveltejs/kit').Load} */
export async function load(event) {
  event.depends('supabase:auth')
  event.depends('app:data')

  const session = browser ? (await browser_client.auth.getSession()).data.session : event.data?.session
  const supabase = browser ? browser_client : createClient(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_PUBLIC_KEY, {
    global: { fetch: event.fetch },
    accessToken: async () => session?.access_token ?? null,
  })

  if (!session && !event.url.pathname.startsWith('/auth')) {
    throw redirect(303, '/auth')
  } else if (session) {
    // const site = event.params['site']
    const { sites, user } = await Promise.all([
      supabase
        .from('sites')
        .select('id, name, url, active_deployment, updated_at, collaborators (user)')
        .order('updated_at', { ascending: false })
        .order('id', { ascending: true }),
      supabase
        .from('users')
        .select('*, server_members (admin, role), collaborators (role)')
        .eq('id', session.user.id)
        .single(),
    ]).then(([{ data: sites }, { data: user }]) => {
      if (!user) return { sites: [], user: null }
      // A unique user grant makes the embedded server membership a to-one relationship.
      const server_member = Array.isArray(user.server_members) ? user.server_members[0] : user.server_members
      const [collaborator] = user.collaborators

      const user_final = server_member
        ? {
            ...user,
            server_member: true,
            admin: server_member.admin,
            role: server_member.role,
          }
        : {
            ...user,
            server_member: false,
            admin: false,
            role: collaborator?.role ?? null,
          }

      return {
        sites: sites || [],
        user: user_final,
      }
    })

    // TODO: do this w/ sql
    const user_sites = user ? sites?.filter(
      (site) =>
        /*user is server member*/ user.server_member ||
        /*user is site collaborator*/ site.collaborators.some(
          (collaborator) => collaborator.user === user.id
        )
    ) : []

    return {
      supabase,
      session,
      user,
      sites: user_sites,
    }
  }
  return { supabase, session }
}
