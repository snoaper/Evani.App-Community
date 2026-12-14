// The one tracker of workers waiting on their own background checks (workerInterimCore.ts).
// addinHooks.ts feeds it (steps, stops); attention.ts reads it before raising a "ready to check" card.
// Imports nothing from addinHooks or chat, so both can use it.

import { createInterimTracker } from './workerInterimCore'

export const interim = createInterimTracker()
