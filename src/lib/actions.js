import supabase from '$lib/supabase'
import { getFiles } from '$lib/supabase/storage'
import axios from 'axios'
import { invalidate } from '$app/navigation'

export const sites = {
  create: async (data, preview = null) => {
    await supabase.from('sites').insert(data.site)

    // create symbols and root pages
    const { pages, symbols, sections } = data
    const home_page = pages.find((page) => page.url === 'index')
    const root_pages = pages.filter(
      (page) => page.parent === null && page.id !== home_page.id
    )
    const child_pages = pages.filter((page) => page.parent !== null)

    // create home page first (to ensure it appears first)
    await supabase.from('pages').insert(home_page)

    await Promise.all([
      symbols.length ? supabase.from('symbols').insert(symbols) : null,
      root_pages.length ? supabase.from('pages').insert(root_pages) : null,
    ])

    // upload preview to supabase storage
    if (preview) {
      await supabase.storage
        .from('sites')
        .upload(`${data.site.id}/preview.html`, preview)
    }

    // create child pages (dependant on parent page IDs)
    if (child_pages.length) await supabase.from('pages').insert(child_pages)

    // create sections (dependant on page IDs)
    if (sections.length) await supabase.from('sections').insert(sections)
  },
  update: async (id, props) => {
    const { error } = await supabase.from('sites').update(props).eq('id', id).select('id').single()
    if (error) throw new Error(error.message)
    await invalidate('app:data')
  },
  delete: async (site, { delete_repo, delete_files }) => {
    const { data: snapshot, error: snapshotError } = await supabase.rpc('site_build_snapshot', { site_id: site.id })
    if (snapshotError || !snapshot) throw new Error('Could not back up the saved site')

    const { error: backupError } = await supabase.storage
      .from('sites')
      .upload(`backups/${site.url}-${site.id}.json`, JSON.stringify({ ...snapshot, version: 2 }), { upsert: true })
    if (backupError) throw new Error(backupError.message)

    if (delete_files) {
      let siteFiles = await getFiles('sites', site.id)
      if (siteFiles.length)
        await supabase.storage.from('sites').remove(siteFiles)

      let imageFiles = await getFiles('images', site.id)
      if (imageFiles.length)
        await supabase.storage.from('images').remove(imageFiles)
    }
    if (delete_repo) {
      const { data } = await axios.post('/api/deploy/delete', { site_id: site.id }).catch(() => ({ data: null }))
      if (!data?.success) {
        alert(
          `Could not delete repo. Ensure Personal Access Token has the 'delete_repo' permission`
        )
        return
      }
    }
    const { error } = await supabase.rpc('delete_site_records', { site_id: site.id })
    if (error) throw new Error(error.message)
    invalidate('app:data')
  },
}
