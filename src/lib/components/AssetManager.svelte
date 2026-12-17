<script>
  import { onDestroy, untrack } from 'svelte'
  import { Filemanager, WillowDark } from '@svar-ui/svelte-filemanager'
  import { requestAssets } from '$lib/site-assets-client'

  let { siteId, picker, onSelect } = $props()
  const areas = ['files', 'images']
  const emptyFolder = (name) => ({ id: '/' + name, type: 'folder', lazy: true, date: new Date(0) })
  const roots = untrack(() => (picker ? ['images'] : areas).map(emptyFolder))
  const panels = untrack(() => [{ path: picker ? '/images' : '/files' }])
  const lifetime = new AbortController()
  let api
  let folder = $state(panels[0].path)
  let selection = $state(null)
  let canDelete = $state(false)
  let busy = $state(false)
  let loading = $state(false)
  let failure = $state('')
  let status = $state('')
  let edit = $state(null)
  let name = $state('')
  let requestNumber = 0

  onDestroy(() => lifetime.abort())

  function address(id) {
    const [, bucket, ...parts] = id.split('/')
    return { bucket, path: parts.join('/') }
  }

  function request(id, change = {}) {
    return requestAssets(siteId, { ...address(id), signal: lifetime.signal, ...change })
  }

  async function load(id) {
    if (!areas.includes(address(id).bucket)) return
    const sequence = ++requestNumber
    loading = true
    failure = ''
    try {
      const { entries, canDelete: allowed } = await request(id)
      if (sequence !== requestNumber || lifetime.signal.aborted) return
      canDelete = allowed
      api.exec('provide-data', {
        id,
        data: entries.map((entry) => ({
          ...entry, id: '/' + address(id).bucket + '/' + entry.path,
          type: entry.directory ? 'folder' : 'file', lazy: entry.directory,
          date: new Date(entry.date || 0),
        })),
      })
    } catch (error) {
      if (sequence === requestNumber && !lifetime.signal.aborted) failure = error.message
    } finally {
      if (sequence === requestNumber) loading = false
    }
  }

  function init(widget) {
    api = widget
    for (const action of ['copy-files', 'move-files', 'create-file', 'upload-file', 'rename-file', 'delete-files']) {
      api.intercept(action, () => false)
    }
    api.on('set-path', ({ id }) => {
      folder = id || '/'
      selection = null
      edit = null
    })
    api.on('select-file', () => {
      const state = api.getState()
      const chosen = state.panels[state.activePanel].selected
      selection = chosen.length === 1 ? api.getFile(chosen[0]) : null
      edit = null
    })
    api.on('request-data', ({ id }) => void load(id))
    api.on('download-file', ({ id }) => {
      const file = api.getFile(id)
      if (file?.url && !picker) download(file)
    })
    void load(folder)
  }

  const image = (file) => file?.url && (file.mime?.startsWith('image/') ||
    /\.(avif|gif|jpe?g|png|svg|webp|ico|bmp)$/i.test(file.name))

  function download(file) {
    const params = new URLSearchParams({ ...address(file.id), action: 'download' })
    const link = document.createElement('a')
    link.href = '/api/sites/' + encodeURIComponent(siteId) + '/assets?' + params
    link.click()
  }

  function begin(action) {
    edit = { action, target: action === 'folder' ? folder : selection.id }
    name = action === 'rename' ? selection.name : ''
    failure = ''
    status = ''
  }

  async function change(target, options, success) {
    if (busy) return
    busy = true
    failure = ''
    status = ''
    try {
      const result = await request(target, options)
      if (lifetime.signal.aborted) return
      selection = null
      edit = null
      status = result.url && options.action === 'rename' ? 'Renamed. New URL ' + result.url : success
      await load(folder)
    } catch (error) {
      if (!lifetime.signal.aborted) failure = error.message
    } finally {
      busy = false
    }
  }

  function submit(event) {
    event.preventDefault()
    if (!edit) return
    const action = edit.action
    void change(edit.target, { action, name: action === 'delete' ? undefined : name },
      { folder: 'Folder created.', rename: 'Renamed.', delete: 'Deleted.' }[action])
  }

  function upload(event) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (file) void change(folder, { action: 'upload', name: file.name, file }, 'File uploaded.')
  }
</script>

{#if !picker}
  <div class="actions">
    {#if folder !== '/'}
      <label class="upload">
        Upload file
        <input type="file" onchange={upload} disabled={busy} accept={address(folder).bucket === 'images' ? 'image/*' : undefined} />
      </label>
      <button type="button" disabled={busy} onclick={() => begin('folder')}>New folder</button>
    {/if}
    {#if selection?.path}
      <button type="button" disabled={busy} onclick={() => begin('rename')}>Rename</button>
      {#if canDelete}<button type="button" disabled={busy} onclick={() => begin('delete')}>Delete</button>{/if}
    {/if}
    {#if selection?.path}
      <button type="button" onclick={() => download(selection)}>Download</button>
    {/if}
    {#if selection?.url}
      <label class="url">Public URL <input readonly value={selection.url} /></label>
    {/if}
  </div>
{:else}
  <div class="actions">
    <button type="button" disabled={!image(selection)} onclick={() => onSelect(selection)}>Use image</button>
  </div>
{/if}

{#if edit}
  <form class="actions" onsubmit={submit}>
    {#if edit.action === 'delete'}
      <p>Delete {selection?.name}? Published links to these files may break.</p>
    {:else}
      <label>Name <input required maxlength="255" bind:value={name} /></label>
      {#if edit.action === 'rename'}<p>Renaming changes the public URL and may break published links.</p>{/if}
    {/if}
    <button type="submit" disabled={busy || (edit.action !== 'delete' && !name.trim())}>Confirm</button>
    <button type="button" disabled={busy} onclick={() => edit = null}>Cancel</button>
  </form>
{/if}
{#if busy || loading}<p role="status">{busy ? 'Saving changes…' : 'Loading files…'}</p>{/if}
{#if status}<p role="status" class="notice">{status}</p>{/if}
{#if failure}
  <p role="alert">{failure}</p>
  <button type="button" disabled={busy || loading || folder === '/'} onclick={async () => {
    await load(folder)
    selection = null
    edit = null
  }}>Refresh files</button>
{/if}

<div class="browser">
  <WillowDark>
    <Filemanager data={roots} {panels} {init} readonly mode="table" icons="simple"
      menuOptions={() => []} previews={(file) => image(file) ? file.url : false} />
  </WillowDark>
</div>

<style>
  .browser { height: min(58dvh, 37rem); min-height: 14rem; }
  .browser :global(.wx-willow-dark-theme) { height: 100%; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; margin: 0 0 0.65rem; }
  button, .upload { padding: 0.35rem 0.6rem; border: 1px solid #727984; border-radius: 0.3rem; }
  button:disabled { opacity: 0.5; }
  .upload { cursor: pointer; }
  .upload input { width: 10rem; margin-left: 0.4rem; }
  input:not([type='file']) { color: inherit; background: #2b3038; border: 1px solid #727984; border-radius: 0.25rem; padding: 0.25rem; }
  .url { display: flex; align-items: center; gap: 0.4rem; flex: 1; min-width: 13rem; }
  .url input { flex: 1; width: 100%; min-width: 0; }
  .notice { overflow-wrap: anywhere; }
  [role='alert'] { color: #ffb6ad; }
</style>
