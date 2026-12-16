import { randomUUID } from 'node:crypto'
import { error, json } from '@sveltejs/kit'
import admin from '$lib/supabase/admin'
import { validSiteId } from '$lib/server/build/request.js'
import { assertServerAdmin, releaseRepositoryOperation, removeRepository, repositoryDestination } from '$lib/server/build/site-deletion.js'

export async function POST({ request, locals }) {
  await assertServerAdmin(locals)
  const { site_id, delete_repo = false, delete_files = false } = await request.json()
  if (!validSiteId(site_id) || typeof delete_repo !== 'boolean' || typeof delete_files !== 'boolean') {
    throw error(400, 'Invalid site deletion request')
  }
  const build_id = randomUUID()
  const { data: prepared, error: failure } = await admin.rpc('prepare_site_deletion', {
    site: site_id, operation_id: build_id, remove_repository: delete_repo,
  })
  if (failure) throw error(502, 'Could not prepare to delete this site')
  if (prepared.status === 'missing') return json({ success: true })
  if (prepared.status === 'busy') throw error(409, 'This site or repository is in use. Try again shortly.')

  try {
    const backup = JSON.stringify({ ...prepared.snapshot, version: 2 })
    const { error: backupError } = await admin.storage.from('sites').upload(
      `backups/${prepared.snapshot.site.url}-${site_id}.json`, backup,
      { upsert: true, contentType: 'application/json' }
    )
    if (backupError) throw error(502, 'Could not back up the saved site')
    if (delete_repo && prepared.deployment) {
      await removeRepository(repositoryDestination(prepared.deployment), AbortSignal.timeout(60_000))
    }
    const { error: deleteError } = await admin.rpc('finish_site_deletion', {
      site: site_id, operation_id: build_id, remove_files: delete_files,
    })
    if (deleteError) throw error(502, 'Could not finish deleting the site. Its backup is available.')
    return json({ success: true })
  } finally {
    await releaseRepositoryOperation(site_id, build_id)
  }
}
