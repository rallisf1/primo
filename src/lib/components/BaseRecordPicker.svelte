<script>
  import { tick } from 'svelte'
  import { loadBases } from '$lib/bases-client'

  let { site, base, label = 'Choose a record', selected = null, exclude, onPick } = $props()
  let open = $state(false)
  let search = $state('')
  let searchInput = $state()
  let offset = $state(0)
  let data = $state(null)
  let failure = $state('')
  let current = $state(null)

  $effect(() => {
    const controller = new AbortController()
    current = null
    if (selected) loadBases(site, { view: 'record', record: selected }, controller.signal)
      .then((record) => { if (!controller.signal.aborted) current = record })
      .catch(() => {})
    return () => controller.abort()
  })

  $effect(() => {
    if (!open || !base) return
    const controller = new AbortController()
    const params = { view: 'records', base, search, offset }
    data = null
    failure = ''
    const timer = setTimeout(() => {
      loadBases(site, params, controller.signal).then((result) => {
        if (!controller.signal.aborted) data = result
      }).catch((error) => { if (!controller.signal.aborted) failure = error.message })
    }, 140)
    return () => { clearTimeout(timer); controller.abort() }
  })

  async function toggle() {
    open = !open
    if (!open) return
    offset = 0
    await tick()
    searchInput?.focus()
  }

  function choose(record) {
    onPick(record)
    open = false
  }
</script>

<div class="record-picker">
  <button type="button" aria-expanded={open} onclick={toggle}>{label}{current ? ' · ' + current.name : ''}</button>
  {#if open}
    <div class="picker-options">
      <label>Search records <input bind:this={searchInput} bind:value={search} oninput={() => offset = 0} /></label>
      {#if selected}<button type="button" onclick={() => choose(null)}>Clear selection</button>{/if}
      {#if failure}
        <p role="alert">{failure}</p>
      {:else if data}
        {#each data.rows.filter(({ id }) => id !== exclude) as row (row.id)}
          <button type="button" onclick={() => choose(row)}>{row.name}{row.published ? '' : ' · Draft'}</button>
        {:else}
          <p>No matching records.</p>
        {/each}
        <div class="pagination">
          {#if offset > 0}<button type="button" onclick={() => offset -= 25}>Previous</button>{/if}
          {#if data.next !== null}<button type="button" onclick={() => offset = data.next}>Next</button>{/if}
        </div>
      {:else}
        <p role="status">Loading records…</p>
      {/if}
    </div>
  {/if}
</div>

<style>
  .record-picker { position: relative; }
  button, input { border: 1px solid #6b7280; border-radius: .25rem; padding: .3rem .55rem; }
  .picker-options { position: absolute; z-index: 20; top: 100%; left: 0; width: min(22rem, 80vw); max-height: 45vh; overflow: auto; display: grid; gap: .35rem; padding: .65rem; background: #25272d; border: 1px solid #6b7280; border-radius: .35rem; }
  .picker-options button { text-align: left; }
  input { width: 100%; background: #16181c; }
  .pagination { display: flex; gap: .35rem; }
</style>
