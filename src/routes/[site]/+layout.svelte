<script>
	import Primo, { database_subscribe, storage_subscribe, deploy_subscribe, locale } from '@primocms/builder'
	import EditorRealtime from '$lib/components/EditorRealtime.svelte'
	import { onDestroy } from 'svelte'
	import { browser } from '$app/environment'
	import { writable } from 'svelte/store'
	import BaseManager from '$lib/components/BaseManager.svelte'
	import BaseRecordPicker from '$lib/components/BaseRecordPicker.svelte'
	import { loadBases, baseURL } from '$lib/bases-client'
	import AssetManagerDialog from '$lib/components/AssetManagerDialog.svelte'
	import { requestAssets } from '$lib/site-assets-client'
	import { invalidate } from '$app/navigation'
	import DeploymentProgress from '$lib/components/DeploymentProgress.svelte'

	export let data

	const { supabase } = data
	const bases = writable({ bases: [] })
	const collectionPreview = writable(null)
	let managingBases = false
	let selectedRecord = null
	let contextRequest
	let contextFailure = ''
	let currentPage
	let previewRefresh = 0
	$: $bases = { bases: data.bases, findRecords: (base, search) => loadBases(data.site.id, { view: 'records', base, search }) }
	$: if (data.page.id !== currentPage) {
		currentPage = data.page.id
		selectedRecord = null
		managingBases = false
	}
	$: needsContext = Boolean(data.base_template || data.sections?.some((section) =>
		data.symbols?.find(({ id }) => id === section.symbol)?.fields.some(({ type }) => type === 'base-records')))
	$: if (browser) loadContext(data, $locale, selectedRecord, needsContext, previewRefresh)
	onDestroy(() => contextRequest?.abort())

	async function loadContext(snapshot, lang, record, needed, _revision) {
		contextRequest?.abort()
		contextFailure = ''
		if (!needed) { collectionPreview.set(null); return }
		collectionPreview.update((previous) => previous?.page === snapshot.page.id ? previous : null)
		const request = new AbortController()
		contextRequest = request
		try {
			const context = await loadBases(snapshot.site.id, { view: 'context', page: snapshot.page.id, record, locale: lang }, request.signal)
			if (!request.signal.aborted) collectionPreview.set({ ...context, page: snapshot.page.id })
		} catch (error) {
			if (!request.signal.aborted) { collectionPreview.set(null); contextFailure = error.message }
		}
	}

	function basesChanged() {
		previewRefresh++
		void invalidate('app:data')
	}
	let assetDialog
	let resolveAsset
	$: if (assetDialog && assetDialog.siteId !== data.site.id) closeAssets(null)
	onDestroy(() => closeAssets(null))

	function openAssets(picker = false) {
		closeAssets(null)
		assetDialog = { siteId: data.site.id, picker }
		return new Promise((resolve) => { resolveAsset = resolve })
	}

	function closeAssets(selected) {
		resolveAsset?.(selected)
		resolveAsset = null
		assetDialog = null
	}

	deploy_subscribe(async (payload, create_new) => {
		const downloading = payload.mode === 'zip'
		let response = await fetch(downloading ? '/api/deploy/zip' : '/api/deploy', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Accept: downloading ? 'application/zip, application/json' : 'application/json' },
			body: JSON.stringify({ ...payload, create_new })
		})
		if (response.status === 202) {
			const { jobId } = await response.json()
			let failures = 0
			while (true) {
				await new Promise((resolve) => setTimeout(resolve, 1000 * Math.min(2 ** failures, 8)))
				try {
					response = await fetch(`/api/deploy/jobs/${jobId}`, {
						headers: { Accept: downloading ? 'application/zip, application/json' : 'application/json' }
					})
				} catch (error) {
					if (++failures > 5) throw error
					continue
				}
				if ([429, 502, 504].includes(response.status) ||
					(response.status === 503 && !response.headers.get('x-primo-build-id'))) {
					if (++failures <= 5) continue
				}
				if (response.status !== 202) break
				failures = 0
			}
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
		if (['save_block', 'save_editor_record', 'edit_page_blocks', 'reorder_editor_symbols', 'change_site_language', 'remove_editor_pages', 'restore_editor_pages', 'remove_editor_symbol', 'restore_editor_symbol', 'copy_editor_symbol', 'undo_editor_symbol_copy'].includes(action)) {
			res = await supabase.rpc(action, data)
		} else if (action === 'insert') {
			if (Array.isArray(data) && !data.length) return []
			res = await supabase.from(table).insert(data)
		} else if (action === 'update') {
			res = await supabase.from(table).update(data).eq('id', id).select('id').single()
		} else if (action === 'delete') {
			const query = supabase.from(table).delete()
			res = id ? await query.eq('id', id).select() : await query.match(match).select()
			if (id && !res.error && !res.data.length) throw new Error('This record is no longer available')
		} else if (action === 'upsert') {
			if (Array.isArray(data) && !data.length) return []
			res = await supabase.from(table).upsert(data)
		} else if (action === 'select') {
			const query = supabase.from(table).select(data).match(match)
			res = await (order ? query.order(...order) : query)
		}
		if (res?.error) {
			void invalidate('app:data').catch(console.error)
			throw new Error(res.error.code === '23505' && table === 'pages'
				? 'That page URL is already in use.' : res.error.message)
		}
		if (needsContext && action !== 'select' && ['symbols','sections','pages'].includes(table)) previewRefresh++
		return res?.data
	})

	storage_subscribe(async ({ bucket, action, key, file, options }) => {
		if (action !== 'upload') return
		if (bucket === 'images') {
			const slash = key.indexOf('/')
			const siteId = key.slice(0, slash)
			const name = key.slice(slash + 1)
			return (await requestAssets(siteId, { bucket, action, name, file })).url
		}
		const { error } = await supabase.storage.from(bucket).upload(key, file, options)
		if (error) throw new Error(error.message)
	})
</script>

{#key data.site.id}
	<EditorRealtime {supabase} siteId={data.site.id} pageId={data.page.id} email={data.session?.user.email}
		recordIds={{ sections: data.sections.map(({ id }) => id), pages: data.pages.map(({ id }) => id), symbols: data.symbols.map(({ id }) => id) }} />
	{#if data.queuedRendering}
		<DeploymentProgress {supabase} siteId={data.site.id} />
	{/if}
{/key}

{#if assetDialog}
	{#key assetDialog}
		<AssetManagerDialog {...assetDialog} onClose={closeAssets} />
	{/key}
{/if}

<Primo
	{openAssets}
	{bases}
	{collectionPreview}
	role={data.site_role}
	librarySites={data.sites ?? []}
	data={{
		site: data.site,
		pages: data.pages,
		symbols: data.symbols
	}}
>
	<svelte:fragment slot="toolbar">
		<button type="button" class="base-toolbar" on:click={() => managingBases = true}>Bases</button>
		{#if data.base_template}
			<BaseRecordPicker site={data.site.id} base={data.base_template.base} selected={selectedRecord}
				label="Preview as" onPick={(item) => selectedRecord = item?.id ?? null} />
			{#if selectedRecord}
				<a class="base-toolbar" href={baseURL(data.site.id, { view: 'preview', page: data.page.id, record: selectedRecord, locale: $locale })}
					target="_blank" rel="noopener">Open preview</a>
			{/if}
		{/if}
		{#if contextFailure}<span class="base-toolbar" role="alert">{contextFailure}</span>{/if}
	</svelte:fragment>
	{#if managingBases}
		<BaseManager site={data.site} page={data.page} locales={Object.keys(data.site.content ?? { en: {} })}
			onClose={() => managingBases = false} onChanged={basesChanged} />
	{/if}
	<slot />
</Primo>

<style>
	.base-toolbar { color: inherit; padding: .35rem .5rem; border: 1px solid #6b7280; border-radius: .25rem; }
</style>
