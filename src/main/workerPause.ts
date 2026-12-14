// The one tracker of workers paused on their own background work (workerPauseCore.ts).
// addinHooks.ts feeds it (each step's background task), activity.ts asks it at each stop and
// wake, workerResume.ts ends a pause that ran out. Imports nothing from activity, addinHooks or
// chat, so all of them can use it.

import { createPauseTracker } from './workerPauseCore'

export const workerPauses = createPauseTracker()
