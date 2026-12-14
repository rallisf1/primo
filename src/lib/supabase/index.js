import { PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_PUBLIC_KEY } from '$env/static/public';
import { createBrowserClient } from '@supabase/ssr'

export default createBrowserClient(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_PUBLIC_KEY)
