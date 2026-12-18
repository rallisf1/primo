import supabase from '$lib/supabase'
import { postJSON } from '$lib/fetch-json'
import { invalidate } from '$app/navigation'

export const sites = {
  create: async (data, preview = null) => {
    const { error } = await supabase.rpc('import_collection_site', { site_data: data })
    if (error) throw new Error(error.message)
    if (preview) {
      const { error: uploadError } = await supabase.storage
        .from('sites')
        .upload(`${data.site.id}/preview.html`, preview)
      return uploadError?.message
    }
  },
  update: async (id, props) => {
    const { error } = await supabase.from('sites').update(props).eq('id', id).select('id').single()
    if (error) throw new Error(error.message)
    await invalidate('app:data')
  },
  duplicate: async (site_id, details) => {
    await postJSON('/api/sites/duplicate', { site_id, ...details })
    await invalidate('app:data')
  },
  delete: async (site, { delete_repo, delete_files }) => {
    await postJSON('/api/sites/delete', { site_id: site.id, delete_repo, delete_files })
    await invalidate('app:data')
  },
}
