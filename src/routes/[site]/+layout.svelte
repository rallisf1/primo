<script>
	import Primo, { database_subscribe, storage_subscribe, deploy_subscribe } from '@primocms/builder'
	import EditorRealtime from '$lib/components/EditorRealtime.svelte'
	import DeploymentProgress from '$lib/components/DeploymentProgress.svelte'

	export let data

	const { supabase } = data

	deploy_subscribe(async (payload, create_new) => {
		const downloading = payload.mode === 'zip'
		let response = await fetch(downloading ? '/api/deploy/zip' : '/api/deploy', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Accept: downloading ? 'application/zip, application/json' : 'application/json' },
			body: JSON.stringify({ ...payload, create_new })
		})
		if (response.status === 202) {
			const { jobId } = await response.json()
			do {
				await new Promise((resolve) => setTimeout(resolve, 1000))
				response = await fetch(`/api/deploy/jobs/${jobId}`, {
					headers: { Accept: downloading ? 'application/zip, application/json' : 'application/json' }
				})
			} while (response.status === 202)
		}
		const buildId = response.headers.get('x-primo-build-id')
		if (!response.ok) {
			const details = await response.json().catch(() => ({}))
			console.error('Primo server deployment failed', {
				buildId, siteId: payload.site_id, mode: downloading ? 'zip' : 'publish', status: response.status, reason: details.message
			})
			throw new Error(details.message || 'The site build failed')
		}
		if (downloading) {
			if (response.headers.get('Content-Type')?.startsWith('application/json')) {
				const { snapshot, fallback } = await response.json()
				const context = {
					buildId: fallback?.buildId || buildId,
					siteId: payload.site_id,
					stage: fallback?.stage,
					code: fallback?.code,
					reason: fallback?.reason || 'The server renderer was unavailable.'
				}
				console.warn('Primo ZIP export falling back to browser compilation', context)
				const { buildSiteZip } = await import('@primocms/builder/processors')
				return buildSiteZip(snapshot, window.location.origin)
			}
			return response.blob()
		}
		return (await response.json()).deployment
	})

	database_subscribe(async ({ table, action, data, id, match, order }) => {
		let res
		if (table === 'config' && action === 'upsert') {
			const { error } = await supabase.from(table).upsert(data)
			if (error) throw new Error(error.message)
			return
		} else if (action === 'save_block') {
			const { error } = await supabase.rpc('save_block', data)
			if (error) throw new Error(error.message)
			return
		} else if (action === 'insert') {
			res = await supabase.from(table).insert(data)
		} else if (action === 'update' && table === 'symbols') {
			const { error } = await supabase.from(table).update(data).eq('id', id).select('id').single()
			if (error) throw new Error(error.message)
			return
		} else if (action === 'update') {
			res = await supabase.from(table).update(data).eq('id', id)
		} else if (action === 'delete') {
			if (id) {
				res = await supabase.from(table).delete().eq('id', id).select()
			} else if (match) {
				res = await supabase.from(table).delete().match(match).select()
			}
		} else if (action === 'upsert') {
			res = await supabase.from(table).upsert(data)
		} else if (action === 'select') {
			if (order) {
				res = await supabase
					.from(table)
					.select(data)
					.match(match)
					.order(order[0], order[1])
			} else {
				res = await supabase.from(table).select(data).match(match)
			}
		}
		if (res?.error) {
			console.log('Database error: ', {
				res,
				query: { table, action, id, match, order }
			})
		}
		return res?.data
	})

	storage_subscribe(async ({ bucket, action, key, file, options }) => {
		if (action === 'upload') {
			await supabase.storage.from(bucket).upload(key, file, options)
			if (bucket === 'images') {
				const { data: res } = supabase.storage.from(bucket).getPublicUrl(key)
				if(res.publicUrl.indexOf('https://db') === 0) res.publicUrl.replace('https://db', 'https://cdn')
				return res.publicUrl
			}
		}
	})
</script>

{#key data.site.id}
	<EditorRealtime {supabase} siteId={data.site.id} pageId={data.page.id} email={data.session?.user.email} />
	{#if data.queuedRendering}
		<DeploymentProgress {supabase} siteId={data.site.id} />
	{/if}
{/key}

<Primo
	role={data.site_role}
	data={{
		site: data.site,
		pages: data.pages,
		symbols: data.symbols
	}}
>
	<slot />
</Primo>
