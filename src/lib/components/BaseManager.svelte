<script>
  import { onMount } from 'svelte'
  import { BaseFields, getEmptyValue } from '@primocms/builder'
  import BaseRecordPicker from './BaseRecordPicker.svelte'
  import { loadBases, changeBase } from '$lib/bases-client'

  let { site, page, locales, onClose, onChanged } = $props()
  let dialog = $state()
  let metadata = $state(null)
  let selected = $state('')
  let mode = $state('records')
  let branch = $state([])
  let childBase = $state('')
  let offset = $state(0)
  let search = $state('')
  let listing = $state(null)
  let record = $state(null)
  let original = $state(null)
  let draftBase = $state(null)
  let fieldsTab = $state('schema')
  let template = $state(null)
  let language = $state('en')
  let fields = $state([])
  let notice = $state('')
  let failure = $state('')
  let busy = $state(false)
  let listVersion = $state(0)
  let revision = 0
  let alive = true
  const base = $derived(metadata?.bases.find(({ id }) => id === selected))
  const recordBase = $derived(metadata?.bases.find(({ id }) => id === record?.base))
  const branchRecord = $derived(branch.at(-1))
  const childBases = $derived(metadata?.bases.filter((item) => item.parent_base === branchRecord?.base) ?? [])
  const alreadyReserved = $derived(metadata?.templates.some((item) => item.base === template?.base && item.page !== page.id))

  async function refresh() {
    const data = await loadBases(site.id)
    if (!alive) return
    metadata = data
    if (!data.bases.some(({ id }) => id === selected)) selected = data.bases[0]?.id ?? ''
    listVersion++
    if (mode === 'template') resetTemplate()
  }

  onMount(() => {
    const opener = document.activeElement
    dialog.showModal()
    void refresh().catch((error) => { failure = error.message })
    return () => { alive = false; opener?.focus() }
  })

  $effect(() => {
    if (!selected || mode !== 'records') return
    const controller = new AbortController()
    const params = { view: 'records', base: branchRecord ? null : selected, parent: branchRecord?.id ?? (search ? null : 'root'), search, offset }
    listVersion
    listing = null
    failure = ''
    const timer = setTimeout(() => {
      loadBases(site.id, params, controller.signal).then((payload) => {
        if (!controller.signal.aborted) listing = payload
      }).catch((error) => { if (!controller.signal.aborted) failure = error.message })
    }, 120)
    return () => { clearTimeout(timer); controller.abort() }
  })

  function browse(root = []) {
    branch = root
    const parent = root.at(-1)
    childBase = parent ? metadata?.bases.find((item) => item.parent_base === parent.base && item.id === selected)?.id
      ?? metadata?.bases.find((item) => item.parent_base === parent.base)?.id ?? '' : ''
    offset = 0
    search = ''
    record = null
    revision++
    notice = ''
    mode = 'records'
  }

  function schema(item) {
    draftBase = item ? structuredClone($state.snapshot(item)) : { name: '', fields: [], parent_base: null }
    draftBase.fields = draftBase.fields.map((field) => ({ ...field, value: getEmptyValue(field) }))
    fieldsTab = 'schema'
    mode = 'schema'
    failure = ''
  }

  function resetTemplate() {
    const item = metadata.templates.find((entry) => entry.page === page.id)
    template = item ? { ...item } : { page: page.id, base: selected, prefix: page.url, slug_field: '' }
  }

  function editTemplate() {
    resetTemplate()
    mode = 'template'
    failure = ''
  }

  function setRecord(item) {
    const next = structuredClone(item)
    const source = metadata.bases.find(({ id }) => id === next.base)
    original = structuredClone(next)
    record = next
    language = 'en'
    fields = contentFields(source, next, 'en')
    failure = ''
  }

  async function editRecord(row) {
    const ticket = ++revision
    try {
      const result = await loadBases(site.id, { view: 'record', record: row.id })
      if (ticket === revision && alive) setRecord(result)
    } catch (error) {
      if (ticket === revision) failure = error.message
    }
  }

  function newRecord() {
    const target = branchRecord ? childBases.find((item) => item.id === childBase) : base
    if (!target) return
    revision++
    setRecord({ base: target.id, name: '', published: false, parent: branchRecord?.id ?? null, content: {} })
  }

  function contentFields(source, item, lang) {
    return source.fields.map((field) => ({
      ...structuredClone($state.snapshot(field)), is_static: false,
      value: item.content?.[lang]?.[field.key] ?? structuredClone(getEmptyValue($state.snapshot(field))),
    }))
  }

  function collect() {
    record.content[language] = Object.fromEntries($state.snapshot(fields).filter(({ key }) => key).map(({ key, value }) => [key, value]))
  }

  function switchLanguage(event) {
    collect()
    language = event.currentTarget.value
    fields = contentFields(recordBase, record, language)
  }

  async function mutate(kind, item, action = 'save') {
    if (busy) return
    busy = true
    failure = ''
    notice = ''
    try {
      const result = await changeBase(site.id, kind, item, action)
      if (!alive) return
      if (kind === 'record') {
        record = null
        listVersion++
      } else {
        if (kind === 'base' && action !== 'remove') selected = result.id
        await refresh()
        if (kind === 'base') browse()
      }
      notice = action === 'remove' ? 'Deleted.' : 'Saved.'
      onChanged()
    } catch (error) {
      if (alive) failure = error.message
    } finally {
      busy = false
    }
  }

  function saveSchema(event) {
    event.preventDefault()
    if (!event.submitter?.hasAttribute('data-save')) return
    const item = $state.snapshot(draftBase)
    item.fields = item.fields.map(({ value, ...field }) => ({ ...field, default: value }))
    void mutate('base', item)
  }

  function saveRecord(event) {
    event.preventDefault()
    if (!event.submitter?.hasAttribute('data-save')) return
    collect()
    const rule = metadata.templates.find(({ base }) => base === record.base)
    if (rule && original.published && original.content.en?.[rule.slug_field] !== record.content.en?.[rule.slug_field]) {
      const old = '/' + rule.prefix + '/' + original.content.en?.[rule.slug_field] + '/'
      const next = '/' + rule.prefix + '/' + record.content.en?.[rule.slug_field] + '/'
      if (!window.confirm('The next publish changes ' + old + ' to ' + next + '. Existing links may break.')) return
    }
    void mutate('record', $state.snapshot(record))
  }
</script>

<dialog bind:this={dialog} aria-labelledby="bases-title"
  oncancel={(event) => { event.preventDefault(); onClose() }}
  onkeydown={(event) => { if (event.key === 'Escape') event.stopPropagation() }}>
  <header>
    <h2 id="bases-title">Bases</h2>
    <button type="button" onclick={onClose}>Close</button>
  </header>

  {#if metadata}
    <nav aria-label="Base management">
      <button type="button" onclick={() => browse()}>Records</button>
      {#if metadata.canAuthor}
        <button type="button" onclick={() => schema(null)}>New base</button>
        {#if base}<button type="button" onclick={() => schema(base)}>Base settings</button>{/if}
        {#if base && !['index','404'].includes(page.url)}<button type="button" onclick={editTemplate}>Base Page settings</button>{/if}
      {/if}
    </nav>
    {#if failure}<p role="alert">{failure}</p>{/if}
    {#if notice}<p role="status">{notice}</p>{/if}

    {#if mode === 'schema' && draftBase}
      <form onsubmit={saveSchema}>
        <label>Base name <input required maxlength="120" bind:value={draftBase.name} /></label>
        <label>Parent base
          <select bind:value={draftBase.parent_base}>
            <option value={null}>No parent field</option>
            <option value={draftBase.id ?? 'self'}>This base</option>
            {#each metadata.bases.filter(({ id }) => id !== draftBase.id) as item}
              <option value={item.id}>{item.name}</option>
            {/each}
          </select>
        </label>
        <div class="buttons">
          <button type="button" aria-pressed={fieldsTab === 'schema'} onclick={() => fieldsTab = 'schema'}>Fields</button>
          <button type="button" aria-pressed={fieldsTab === 'defaults'} onclick={() => fieldsTab = 'defaults'}>Default values</button>
        </div>
        <BaseFields bind:fields={draftBase.fields} showCode={fieldsTab === 'schema'} collectionSchema />
        <div class="buttons">
          <button data-save disabled={busy}>Save base</button>
          {#if draftBase.id}
            <button type="button" disabled={busy} onclick={() => {
              if (window.confirm('Delete this base and its records?')) void mutate('base', $state.snapshot(draftBase), 'remove')
            }}>Delete base</button>
          {/if}
        </div>
      </form>
    {:else if mode === 'template' && template}
      <form onsubmit={(event) => { event.preventDefault(); void mutate('template', $state.snapshot(template)) }}>
        <h3>Use {page.name} as a Base Page</h3>
        <label>Base
          <select bind:value={template.base} onchange={() => template.slug_field = ''} required>
            {#each metadata.bases as item}<option value={item.id}>{item.name}</option>{/each}
          </select>
        </label>
        <label>Route prefix <input required placeholder="products" bind:value={template.prefix} /></label>
        <label>Slug field
          <select required bind:value={template.slug_field}>
            <option value="">Choose a Text field</option>
            {#each (metadata.bases.find(({ id }) => id === template.base)?.fields ?? []).filter(({ type }) => type === 'text') as field}
              <option value={field.key}>{field.label || field.key}</option>
            {/each}
          </select>
        </label>
        {#if alreadyReserved}<p role="alert">This base already has a Base Page.</p>{/if}
        <div class="buttons">
          <button disabled={busy || alreadyReserved || !template.slug_field}>Save Base Page</button>
          {#if template.revision}
            <button type="button" disabled={busy} onclick={() => mutate('template', $state.snapshot(template), 'remove')}>Return to ordinary page</button>
          {/if}
        </div>
      </form>
    {:else if base}
      <label>Base
        <select bind:value={selected} onchange={() => browse()}>
          {#each metadata.bases as item}<option value={item.id}>{item.name}</option>{/each}
        </select>
      </label>
      <nav aria-label="Record path">
        <button type="button" onclick={() => browse()}>Roots</button>
        {#each branch as node, index (node.id)}
          <button type="button" onclick={() => browse(branch.slice(0, index + 1))}>{node.name}</button>
        {/each}
      </nav>
      <div class="record-layout">
        <div class="record-list">
          <label>Search by name <input bind:value={search} oninput={() => offset = 0} /></label>
          {#if branchRecord && childBases.length > 1}
            <label>New child’s base
              <select bind:value={childBase}>
                {#each childBases as item}<option value={item.id}>{item.name}</option>{/each}
              </select>
            </label>
          {/if}
          {#if !branchRecord || childBase}
            <button type="button" onclick={newRecord}>New {branchRecord ? 'child' : 'record'}</button>
          {/if}
          {#if listing}
            <ul>
              {#each listing.rows as row (row.id)}
                <li>
                  <button type="button" onclick={() => editRecord(row)}>{row.name}</button>
                  <small>{metadata.bases.find(({ id }) => id === row.base)?.name} · {row.published ? 'Published' : 'Draft'}</small>
                  {#if metadata.bases.some((item) => item.parent_base === row.base)}
                    <button type="button" onclick={() => browse([...branch, row])}>Children</button>
                  {/if}
                </li>
              {:else}
                <li>No records here.</li>
              {/each}
            </ul>
            <div class="buttons">
              {#if offset > 0}<button type="button" onclick={() => offset -= 25}>Previous</button>{/if}
              {#if listing.next !== null}<button type="button" onclick={() => offset = listing.next}>Next</button>{/if}
            </div>
          {:else if !failure}
            <p role="status">Loading records…</p>
          {/if}
        </div>
        {#if record && recordBase}
          <form onsubmit={saveRecord}>
            <h3>{record.id ? 'Edit record' : 'New record'} · {recordBase.name}</h3>
            <label>Record name <input bind:value={record.name} required maxlength="200" /></label>
            <label><input type="checkbox" bind:checked={record.published} /> Published</label>
            {#if recordBase.parent_base}
              <BaseRecordPicker site={site.id} base={recordBase.parent_base} selected={record.parent}
                exclude={record.id} label="Parent record" onPick={(item) => record.parent = item?.id ?? null} />
            {/if}
            <label>Language
              <select value={language} onchange={switchLanguage}>
                {#each locales as lang}<option value={lang}>{lang}</option>{/each}
              </select>
            </label>
            <BaseFields bind:fields showCode={false} collectionSchema />
            <div class="buttons">
              <button data-save disabled={busy}>Save record</button>
              {#if record.id}<button type="button" disabled={busy} onclick={() => {
                if (window.confirm('Delete this record? Its published page will disappear after the next build.')) {
                  void mutate('record', $state.snapshot(record), 'remove')
                }
              }}>Delete record</button>{/if}
              <button type="button" onclick={() => record = null}>Cancel</button>
            </div>
          </form>
        {/if}
      </div>
    {:else}
      <p>{metadata.canAuthor ? 'Create a base to start adding records.' : 'No bases have been created.'}</p>
    {/if}
  {:else if failure}
    <p role="alert">{failure}</p>
  {:else}
    <p role="status">Loading bases…</p>
  {/if}
</dialog>

<style>
  dialog { width: min(76rem, calc(100vw - 1rem)); max-width: none; max-height: 92dvh; margin: auto; padding: 1.15rem; color: #eee; background: #212227; border: 1px solid #5b6270; border-radius: .5rem; }
  dialog::backdrop { background: rgb(0 0 0 / 65%); }
  header, nav, .buttons { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; margin-bottom: .75rem; }
  header { justify-content: space-between; }
  h2 { font-size: 1.25rem; font-weight: 650; }
  h3 { font-weight: 650; }
  button, input, select { border: 1px solid #697181; border-radius: .25rem; padding: .35rem .55rem; color: inherit; background: #15161a; }
  button:disabled { opacity: .6; }
  form, .record-list { display: grid; gap: .65rem; min-width: 0; align-content: start; }
  .record-layout { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)); gap: 1rem; }
  li { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem; margin-block: .35rem; }
  p[role='alert'] { color: #ffb5ad; }
</style>
