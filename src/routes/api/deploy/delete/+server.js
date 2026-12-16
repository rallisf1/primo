import { randomUUID } from 'node:crypto'
import { error, json } from '@sveltejs/kit'
import admin from '$lib/supabase/admin'
import { validSiteId } from '$lib/server/build/request.js'
import { assertServerAdmin, releaseRepositoryOperation, removeRepository, repositoryDestination } from '$lib/server/build/site-deletion.js'

export async function POST({ request, locals }) {
  await assertServerAdmin(locals)
  const { site_id } = await request.json()
  if (!validSiteId(site_id)) throw error(400, 'Invalid site ID')
  const getDeployment = async () => {
    const { data, error: failure } = await admin.from('sites').select('active_deployment').eq('id', site_id).single()
    if (failure) throw error(404, 'Site not found')
    return data.active_deployment
  }
  const deployment = await getDeployment()
  const { provider, name } = repositoryDestination(deployment)
  const build_id = randomUUID()
  const { data: acquired, error: failure } = await admin.rpc('acquire_repository_operation', {
    site: site_id, build: build_id, target_destination: `${provider}:${name}`,
  })
  if (failure) throw error(502, 'Could not reserve the publishing destination')
  if (!acquired) throw error(409, 'This site or repository is in use')
  try {
    const latest = repositoryDestination(await getDeployment())
    if (latest.provider !== provider || latest.name !== name) throw error(409, 'The publishing destination changed')
    await removeRepository({ provider, name }, AbortSignal.timeout(60_000))
    const { data: saved, error: saveError } = await admin.rpc('save_repository_result', {
      site: site_id, build: build_id, deployment: null,
    })
    if (saveError || !saved) throw error(502, 'The repository was deleted, but Primo could not clear the publishing destination')
    return json({ success: true })
  } finally {
    await releaseRepositoryOperation(site_id, build_id)
  }
}
