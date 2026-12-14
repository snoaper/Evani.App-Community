// At start, before anything loads its records: what the app saved again from memory about a shredded project after
// the shred (shredCore.ts sweepShredded; the rule is the Evani Bible's SAFE-28). Imported by index.ts straight after
// health.ts, which has settled the data folder; only the first Evani.App of a profile does it.
// Also before anything starts work: the gate (shredGate.ts) is shut for every project shredded lately and every one
// whose shred stopped part way (or was cut short by Evani.App closing), so no resume, pick-up, scheduled run, take-back
// or merge starts anything for it after a restart; a part-way one waits for the owner's Try again or Leave it.
// And the reference pictures a shred kept for now are removed (SAFE-50; shredLaterCore.ts removeLater).

import { app } from 'electron'
import { afterHealthReport, isFirstInstance } from './health'
import { progressIds, shreddedIds, sweepShreddedLater, sweepShreddedNow } from './shredCore'
import { shutForShred } from './shredGate'
import { removeLater } from './shredLaterCore'

// The rest of a cut-short start-up sweep: this long after the healthy report, once the start's own work has settled.
const SWEEP_LATER_MS = 30_000

try {
  const data = app.getPath('userData')
  for (const id of [...shreddedIds(data), ...progressIds(data)]) shutForShred(id)
} catch (e) {
  console.error(`[shred] couldn't read which projects are being shredded: ${(e as Error)?.message ?? e}`)
}

if (isFirstInstance) {
  // Reference pictures a shred kept for now (SAFE-50): they go now, before anything loads, once their project's shred is
  // over and nothing else shows them (shredLaterCore.ts); before the sweep below, which leaves them alone.
  try {
    const data = app.getPath('userData')
    const pending = new Set(progressIds(data))
    removeLater(data, { pending: (id) => pending.has(id), log: (line) => console.log(line) })
  } catch (e) {
    console.error(`[shred] the kept reference pictures couldn't be removed at start: ${(e as Error)?.message ?? e}`)
  }
  // One walk for every shredded project, cut at START_SWEEP_WALK_MS: this runs before the app's code has loaded, so
  // before it can report healthy to Restart & update (10 Dec 2026, shredCore.ts). What the walk didn't reach goes after
  // the healthy report, without holding the main thread.
  try {
    const data = app.getPath('userData')
    const log = (line: string) => console.log(line)
    const r = sweepShreddedNow(data, Date.now(), { log })
    if (r.ms >= 1000 || !r.complete) console.log(`[shred] the start-up sweep took ${(r.ms / 1000).toFixed(1)} s${r.complete ? '' : ': its walk ran out of time, the rest follows after the start'}`)
    if (!r.complete) {
      afterHealthReport(SWEEP_LATER_MS, () => {
        void sweepShreddedLater(data, log).then(
          (later) => console.log(`[shred] the rest of the start-up sweep took ${(later.ms / 1000).toFixed(1)} s${later.complete ? '' : ' and ran out of time (the next start goes on)'}`),
          (e) => console.error(`[shred] the rest of the start-up sweep couldn't run: ${(e as Error)?.message ?? e}`)
        )
      })
    }
  } catch (e) {
    console.error(`[shred] the start-up sweep couldn't run: ${(e as Error)?.message ?? e}`)
  }
}
