<script>
  import { onMount } from 'svelte'

  export let siteId
  /** @type {import('@supabase/supabase-js').SupabaseClient} */
  export let supabase

  let publish = null
  let zip = null
  let revision = 0
  let discardingZip = false
  let discardError = null
  const stages = {
    queued: 'Queued',
    compile: 'Building',
    package: 'Creating ZIP',
    'awaiting-publisher': 'Waiting to publish',
    'prepare-upload': 'Preparing upload',
    upload: 'Publishing',
    completed: 'Complete',
    failed: 'Failed',
  }

  async function discardZip(id) {
    discardingZip = true
    discardError = null
    try {
      const response = await fetch(`/api/deploy/jobs/${id}`, { method: 'DELETE' })
      if (!response.ok && response.status !== 404) throw new Error('Could not discard the ZIP')
      revision++
      if (zip?.id === id) zip = null
    } catch (error) {
      discardError = { id, message: error.message }
    } finally {
      discardingZip = false
    }
  }

  onMount(() => {
    let active = true

    async function refresh() {
      const current = ++revision
      const latest = (kind) => supabase.from('primo_deployment_progress')
        .select('id, kind, state, stage, message').eq('site_id', siteId).eq('kind', kind)
        .order('updated_at', { ascending: false }).limit(1)
      const [publishing, download] = await Promise.all([
        latest('publish').maybeSingle(),
        latest('zip').gt('updated_at', new Date(Date.now() - 86_400_000).toISOString()).maybeSingle(),
      ])
      if (!active || current !== revision) return
      if (!publishing.error) publish = publishing.data
      if (!download.error) zip = download.data
    }

    const channel = supabase.channel(`deployment-progress:${siteId}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'primo_deployment_progress',
        filter: `site_id=eq.${siteId}` }, refresh)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'primo_deployment_progress',
        filter: `site_id=eq.${siteId}` }, refresh)
      .subscribe((status) => { if (status === 'SUBSCRIBED') void refresh() })
    void refresh()
    const timer = setInterval(refresh, 8000)
    return () => {
      active = false
      clearInterval(timer)
      void supabase.removeChannel(channel)
    }
  })
</script>

{#if publish || zip}
  <aside class="deployment-progress" aria-live="polite">
    {#each [publish, zip].filter(Boolean) as job (job.id)}
      <div class="notification" class:discardable={job.kind === 'zip' && job.state === 'completed'}>
        {#if job.kind === 'zip' && job.state === 'completed'}
          <button
            type="button"
            class="discard"
            title="Discard ZIP and dismiss notification"
            aria-label="Discard ZIP and dismiss notification"
            disabled={discardingZip}
            on:click={() => discardZip(job.id)}
          ><span aria-hidden="true">×</span></button>
        {/if}
        <p>
          <strong>{job.kind === 'publish' ? 'Publish' : 'Site ZIP'}</strong>
          <span>{job.state === 'failed' ? job.message || 'Build failed' : stages[job.stage] || job.state}</span>
          {#if job.kind === 'zip' && job.state === 'completed'}
            <a href={`/api/deploy/jobs/${job.id}`} download>Download ZIP</a>
          {/if}
        </p>
        {#if discardError?.id === job.id}
          <p role="alert">{discardError.message}. Try again.</p>
        {/if}
      </div>
    {/each}
  </aside>
{/if}

<style>
  .deployment-progress {
    position: fixed;
    right: 1rem;
    bottom: 1rem;
    z-index: 20;
    max-width: min(28rem, calc(100vw - 2rem));
    display: grid;
    gap: 0.375rem;
  }

  .notification {
    position: relative;
    background: #222;
    color: #fff;
    border: 1px solid #444;
    border-radius: 0.375rem;
    padding: 0.5rem 0.75rem;
    font-size: 0.875rem;
  }

  .discardable { padding-left: 2.25rem; }

  .discard {
    position: absolute;
    top: 0.25rem;
    left: 0.25rem;
    display: grid;
    place-items: center;
    width: 1.5rem;
    height: 1.5rem;
    border-radius: 0.25rem;
    color: inherit;
    font-size: 1.125rem;
    line-height: 1;
  }

  .discard:not(:disabled):hover { background: #444; }
  .discard:focus-visible { outline: 2px solid currentColor; }
  .discard:disabled { opacity: 0.5; }

  p { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0.25rem 0; }
  a { color: inherit; text-decoration: underline; }
</style>
