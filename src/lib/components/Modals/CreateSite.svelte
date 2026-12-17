<script>
	import SiteThumbnail from '$lib/components/SiteThumbnail.svelte'
	import Spinner from '$lib/ui/Spinner.svelte'
	import TextField from '$lib/ui/TextField.svelte'
	import PrimaryButton from '$lib/ui/PrimaryButton.svelte'
	import { validate_url } from '$lib/utils'
	import { createStarterSite } from '$lib/starter-site'
	import { buildStaticPage, createUUID, validate_site_structure_v2 } from '@primocms/builder'
	import Icon from '@iconify/svelte'

	export let onSuccess = (newSite, preview) => {}

	let loading = false
	let finishing = false
	let site_name = ''
	let site_url = ''
	let siteIDFocused = false
	let message = ''
	let importName = ''
	let imported = null
	let preview = null
	let importRevision = 0

	$: canCreateSite = site_name.trim() && site_url && !loading && (!importName || imported)

	async function buildPreview(site) {
		const home = site.pages.find(({ url, parent }) => url === 'index' && !parent)
		if (!home) throw new Error('The site has no home page')
		const result = await buildStaticPage({
			page: home,
			site: site.site,
			page_sections: site.sections.filter(({ page }) => page === home.id),
			page_symbols: site.symbols,
			no_js: true,
		})
		return result?.html
	}

	async function createSite() {
		if (!canCreateSite || finishing) return
		finishing = true
		message = ''
		try {
			const details = { name: site_name.trim(), url: site_url }
			const data = imported
				? { ...imported, site: { ...imported.site, ...details } }
				: createStarterSite(details, createUUID)
			await onSuccess(data, imported ? preview : null)
		} catch (error) {
			message = error.message
		} finally {
			finishing = false
		}
	}

	function validateUrl() {
		site_url = validate_url(siteIDFocused ? site_url : site_name)
	}

	function clearImport() {
		importRevision++
		importName = ''
		imported = null
		preview = null
		message = ''
		loading = false
	}

	async function readJsonFile({ currentTarget }) {
		const file = currentTarget.files?.[0]
		if (!file) return
		currentTarget.value = ''
		clearImport()
		const revision = importRevision
		importName = file.name
		loading = true
		try {
			const data = validate_site_structure_v2(JSON.parse(await file.text()))
			if (!data?.pages?.some(({ url, parent }) => url === 'index' && !parent)) {
				throw new Error('Invalid Primo site file')
			}
			if (revision !== importRevision) return
			imported = data
			void buildPreview(data).then((html) => {
				if (revision === importRevision) preview = html
			}).catch(() => {})
		} catch {
			if (revision === importRevision) message = 'Invalid Primo site file'
		} finally {
			if (revision === importRevision) loading = false
		}
	}
</script>

<main class="primo-reset primo-modal">
	{#if !finishing}
		<h1 class="primo-heading-xl">Create a site</h1>
		<form on:submit|preventDefault={createSite}>
			<div class="name-url">
				<TextField
					autofocus={true}
					label="Site Name"
					on:input={validateUrl}
					bind:value={site_name}
				/>
				<TextField
					label="Site URL"
					bind:value={site_url}
					on:input={validateUrl}
					on:focus={() => (siteIDFocused = true)}
				/>
			</div>
			{#if importName}
				<p>{importName} <button type="button" class="clear-import" on:click={clearImport}>Clear import</button></p>
				{#if preview}<div class="site-thumbnail"><SiteThumbnail {preview} /></div>{/if}
			{/if}
			<footer>
				<div id="upload-json">
					<label class="container">
						<input on:change={readJsonFile} type="file" id="primo-json" accept=".json" />
						<Icon icon="carbon:upload" />
						<span>Duplicate from primo.json</span>
					</label>
				</div>
			</footer>
			{#if message}<p role="alert">{message}</p>{/if}
			<div class="submit">
				<PrimaryButton
					type="submit"
					label={importName ? 'Duplicate Site' : 'Create Site'}
					disabled={!canCreateSite}
					{loading}
				/>
			</div>
		</form>
	{:else}
		<div class="creating-site">
			<span>{importName ? 'Duplicating' : 'Creating'} {site_name}</span>
			{#key message}
				<p>{message}</p>
			{/key}
			<Spinner />
		</div>
	{/if}
</main>

<style lang="postcss">
	.primo-modal {
		max-width: var(--primo-max-width-1);

		form {
			.name-url {
				margin-bottom: 1.5rem;
				margin-top: 0.5rem;
			}

			.submit {
				--color-link: var(--color-primored);
			}
		}
	}
	footer {
		display: flex;
		justify-content: space-between;
		align-items: center;
		.container {
			margin-bottom: 1rem;
			display: flex;
			align-items: center;
			gap: 0.25rem;
		}
		span {
			color: var(--color-gray-3);
			font-size: 0.75rem;
			text-decoration: underline;
		}
	}
	#upload-json {
		margin-bottom: 0.5rem;
		display: flex;
		justify-content: flex-start;

		label {
			cursor: pointer;

			input {
				display: none;
			}

			span {
				color: var(--color-gray-3);
				font-size: 0.75rem;
				text-decoration: underline;
			}
		}
	}

	.site-thumbnail {
		margin: 1rem 0;
		border-radius: 0.25rem;
		overflow: hidden;
		border: 1px solid var(--color-gray-8);
	}

	.clear-import { text-decoration: underline; }

	.creating-site {
		display: flex;
		align-items: center;

		& > * {
			margin: 0 1rem;
		}
	}
</style>
