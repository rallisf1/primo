import { randomUUID } from 'node:crypto'
import { error, json } from '@sveltejs/kit'
import admin from '$lib/supabase/admin'
import { buildSnapshot, validSiteId } from '$lib/server/build/request.js'
import { assertServerAdmin } from '$lib/server/build/site-deletion.js'
import { removeSiteFiles } from '$lib/server/build/site-files.js'
import { cloneSiteSnapshot, copySiteFiles } from '$lib/server/build/site-copy.js'
import { withSiteAssets } from '$lib/server/site-assets'
import { validate_url } from '$lib/utils'

export async function POST({ request, locals }) {
  await assertServerAdmin(locals)
  const { site_id, name, url } = (await request.json().catch(() => null)) ?? {}
  if (!validSiteId(site_id) || typeof name !== 'string' || !name.trim()
    || typeof url !== 'string' || !url || url === '.' || url === '..' || url !== validate_url(url)) {
    throw error(400, 'Enter a site name and a valid site URL')
  }

  const { data: existing, error: lookupError } = await admin.from('sites').select('id').eq('url', url).maybeSingle()
  if (lookupError) throw error(502, 'Could not check the site URL')
  if (existing) throw error(409, 'That site URL is already in use.')

  return withSiteAssets(site_id, async (checkLease) => {
    const snapshot = await buildSnapshot(locals.supabase, site_id, { drafts: true })
    const id = randomUUID()
    const { data, copyPath } = cloneSiteSnapshot(snapshot, { id, name: name.trim(), url })
    const cleanup = () => removeSiteFiles(admin.storage, id).catch((failure) => {
      console.error('Could not clean up files after site duplication', { siteId: id, code: failure?.code })
    })

    try {
      await copySiteFiles(admin.storage, snapshot.site.id, copyPath, checkLease)
    } catch (failure) {
      await cleanup()
      console.error('Could not copy site files', { siteId: site_id, copyId: id, code: failure?.code })
      throw error(502, 'Could not copy the website files and images')
    }

    const { error: importError } = await locals.supabase.rpc('import_collection_site', { site_data: data })
    if (importError) {
      // Postgres errors confirm the transaction rolled back. A lost response can leave the import committed.
      if (/^[A-Z0-9]{5}$/.test(importError.code)) {
        await cleanup()
        if (importError.code === '23505') throw error(409, 'That site URL is already in use.')
        throw error(422, importError.message)
      }
      const { data: copied } = await admin.from('sites').select('id').eq('id', id).maybeSingle()
      if (!copied) throw error(502, 'Could not confirm the site copy. Refresh your site list before retrying.')
    }
    return json({ id, url }, { status: 201 })
  })
}
