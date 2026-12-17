<script>
  import { hide } from '$lib/components/Modal.svelte'
  import { sites } from '$lib/actions'
  import { validate_url } from '$lib/utils'
  import TextField from '$lib/ui/TextField.svelte'
  import PrimaryButton from '$lib/ui/PrimaryButton.svelte'

  export let site
  export let suggestedUrl

  let name = (site.name || site.url) + ' (copy)'
  let url = suggestedUrl
  let pending = false
  let failure = ''

  async function duplicateSite() {
    if (pending || !name.trim() || !url) return
    pending = true
    failure = ''
    try {
      await sites.duplicate(site.id, { name: name.trim(), url })
      hide()
    } catch (error) {
      failure = error.message
    } finally {
      pending = false
    }
  }
</script>

<main class="primo-reset primo-modal">
  <h2>Duplicate {site.name || site.url}</h2>
  <form on:submit|preventDefault={duplicateSite}>
    <TextField label="Site Name" bind:value={name} />
    <TextField label="Site URL" bind:value={url} on:input={() => (url = validate_url(url))} />
    {#if failure}<p role="alert">{failure}</p>{/if}
    <div class="actions">
      <button type="button" disabled={pending} on:click={hide}>Cancel</button>
      <PrimaryButton type="submit" label="Duplicate Site" loading={pending} disabled={pending || !name.trim() || !url} />
    </div>
  </form>
</main>

<style>
  form { display: grid; gap: 1rem; }
  .actions { display: flex; justify-content: flex-end; gap: 1rem; }
</style>
