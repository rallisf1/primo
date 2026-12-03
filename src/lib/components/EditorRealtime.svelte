<script>
  import { invalidate } from '$app/navigation'
  import { locked_blocks, realtime_subscribe } from '@primocms/builder'
  import { onMount } from 'svelte'
  import { createUniqueID } from '$lib/utils'

  /** @type {import('@supabase/supabase-js').SupabaseClient} */
  export let supabase
  export let siteId
  export let pageId
  export let email

  const presenceKey = createUniqueID()
  let mounted = false
  let changes
  let subscription = 0

  onMount(() => {
    const presence = supabase.channel(`locked-blocks:${siteId}`, {
      config: { presence: { key: presenceKey } },
    })
    let activeBlock = null
    let connected = false
    const track = () => presence.track({ active_block: activeBlock, user: { email } })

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
      unsubscribe()
      $locked_blocks = []
      void supabase.removeChannel(presence)
      if (changes) void supabase.removeChannel(changes)
    }
  })

  $: if (mounted) watchSections(pageId)

  function watchSections(id) {
    if (changes) void supabase.removeChannel(changes)
    changes = supabase
      .channel(`section-changes:${presenceKey}:${++subscription}`)
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'sections', filter: `page=eq.${id}`,
      }, () => { void invalidate('app:data') })
      .subscribe()
  }
</script>
