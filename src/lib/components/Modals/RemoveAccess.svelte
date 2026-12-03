<script>
  import { invalidate } from '$app/navigation'
  import { page } from '$app/stores'
  import { createEventDispatcher } from 'svelte'

  export let grantId
  export let email
  export let siteId = null

  const dispatch = createEventDispatcher()
  let removing = false
  let message = ''

  async function remove() {
    if (!window.confirm(`Remove access for ${email}?`)) return
    removing = true
    message = ''
    try {
      const { error } = await $page.data.supabase.rpc('remove_access_grant', {
        grant_id: grantId,
        site_id: siteId,
      })
      if (error) throw new Error(error.message)
      dispatch('removed', grantId)
      await invalidate('app:data')
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    } finally {
      removing = false
    }
  }
</script>

<button type="button" on:click={remove} disabled={removing} aria-label={`Remove access for ${email}`}>
  {removing ? 'Removing…' : 'Remove'}
</button>
{#if message}<span role="alert">{message}</span>{/if}
