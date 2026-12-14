import supabase_admin from '$lib/supabase/admin'
import { redirect } from '@sveltejs/kit'

/** @type {import('./$types').Actions} */
export const actions = {
  default: async ({ request, locals: { supabase } }) => {
    const form_data = await request.formData()
    const password = form_data.get('password')
    if (typeof password !== 'string' || !password) return { success: false, error: 'Enter a password.' }

    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { success: false, error: 'Open your invitation link to finish signing up.' }
    const { error } = await supabase.auth.updateUser({ password })
    if (error) return { success: false, error: error.message }

    await supabase_admin.from('invitations').delete().eq('email', user.email)
    throw redirect(303, '/')
  },
}
