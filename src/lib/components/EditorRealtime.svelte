<script>
  import { invalidate } from '$app/navigation'
  import { createUUID, locked_blocks, realtime_subscribe } from '@primocms/builder'
  import { onMount } from 'svelte'

  /** @type {import('@supabase/supabase-js').SupabaseClient} */
  export let supabase
  export let siteId
  export let pageId
  export let email
  export let recordIds
  let refreshTimer

  const presenceKey = createUUID()
  let mounted = false
  let changes
  let subscription = 0

  onMount(() => {
    const presence = supabase.channel(`locked-blocks:${siteId}`, {
      config: { presence: { key: presenceKey } },
    })
    let activeBlock = null
    let connected = false
    let pending = Promise.resolve()
    const track = () => {
      const block = activeBlock
      pending = pending.then(async () => {
        if (connected && block === activeBlock) {
          await presence.track({ active_block: block, user: { email } })
        }
      }).catch(console.error)
      return pending
    }

    presence
      .on('presence', { event: 'sync' }, () => {
        const state = /** @type {Record<string, { active_block?: string, user?: { email?: string } }[]>} */ (
          presence.presenceState()
        )
        $locked_blocks = Object.entries(state).flatMap(([key, entries]) =>
          key === presenceKey ? [] : entries.filter((entry) => entry.active_block).map((entry) => ({
            block_id: entry.active_block,
            user: entry.user?.email,
          }))
        )
      })
      .subscribe((status) => {
        connected = status === 'SUBSCRIBED'
        if (connected) void track()
      })

    const unsubscribe = realtime_subscribe(({ active_block }) => {
      activeBlock = active_block
      if (connected) return track()
    })
    mounted = true

    return () => {
      connected = false
      clearTimeout(refreshTimer)
      unsubscribe()
      $locked_blocks = []
      void supabase.removeChannel(presence)
      if (changes) void supabase.removeChannel(changes)
    }
  })

  $: if (mounted) watchChanges(siteId, pageId)

  function refresh() {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      void invalidate('app:data').catch(console.error)
    }, 75)
  }

  function watchChanges(site, page) {
    if (changes) void supabase.removeChannel(changes)
    const channel = supabase.channel(`editor-changes:${presenceKey}:${++subscription}`)
    changes = channel
    const tables = [['sections', 'page', page], ['pages', 'site', site],
      ['symbols', 'site', site], ['sites', 'id', site]]
    for (const [table, column, value] of tables) {
      for (const event of ['INSERT', 'UPDATE']) {
        channel.on('postgres_changes', {
          event, schema: 'public', table, filter: `${column}=eq.${value}`,
        }, refresh)
      }
      // Delete events only include the primary key. Ignore records outside this editor.
      channel.on('postgres_changes', { event: 'DELETE', schema: 'public', table }, ({ old }) => {
        if (table === 'sites' ? old.id === site : recordIds[table]?.includes(old.id)) refresh()
      })
    }
    channel.subscribe((status) => {
      if (changes === channel && status === 'SUBSCRIBED') refresh()
    })
  }
</script>
