import { queuedRendering } from '$lib/server/build/queued.js'

export const load = () => ({ queuedRendering: queuedRendering() })
