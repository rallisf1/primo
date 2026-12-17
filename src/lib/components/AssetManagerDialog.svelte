<script>
  import { onMount } from 'svelte'

  let { siteId, picker, onClose } = $props()
  let dialog
  const browser = import('./AssetManager.svelte')

  onMount(() => {
    const opener = document.activeElement
    dialog.showModal()
    return () => {
      dialog.close()
      opener?.focus()
    }
  })
</script>

<dialog bind:this={dialog} aria-labelledby="asset-manager-title"
  oncancel={(event) => { event.preventDefault(); onClose(null) }}
  onkeydown={(event) => { if (event.key === 'Escape') event.stopPropagation() }}>
  <header>
    <h2 id="asset-manager-title">{picker ? 'Choose an image' : 'Site files'}</h2>
    <button type="button" aria-label="Close file manager" onclick={() => onClose(null)}>✕</button>
  </header>
  {#await browser}
    <p role="status">Loading file manager…</p>
  {:then { default: AssetManager }}
    <AssetManager {siteId} {picker} onSelect={onClose} />
  {:catch}
    <p role="alert">Could not load the file manager.</p>
  {/await}
</dialog>

<style>
  dialog { width: min(76rem, calc(100vw - 1rem)); max-width: none; max-height: 95dvh; margin: auto; padding: 1rem; border: 1px solid #525861; border-radius: 0.6rem; color: #f4f4f5; background: #22252a; }
  dialog::backdrop { background: rgb(0 0 0 / 65%); }
  header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-bottom: 0.75rem; }
  h2 { font-size: 1.15rem; font-weight: 650; }
  button { padding: 0.3rem 0.55rem; border: 1px solid #727984; border-radius: 0.3rem; }
</style>
