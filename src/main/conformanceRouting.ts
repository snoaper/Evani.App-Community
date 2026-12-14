// Stage 6 T11 (docs/refactor/stage6-tools.md T11 (2), WORKERS-031, TOOLS-034): start routing reads the conformance records.
// Every capability record main builds (capabilitySessions.ts, workerAccount.ts's start check and its candidates) comes
// through here, so T6's start check moves a helper off a model family whose live run failed, and a newer passing run brings
// it back.
//   off     today's record (capabilities.ts capabilitiesOf, with Evani Cloud's hand-written live tests).
//   shadow  today's record decides; where the saved records would change whether a model can take helpers, a names-only line
//           goes to logs/tools-shadow.jsonl.
//   on      the newest live record of the model's family on every engine (Evani Cloud's from the records, which the
//           hand-written list seeded); a model with no live record keeps what its admission test or family proves, and its
//           record says so.

import { capabilitiesOf, type Capabilities, type RecordInput } from '../shared/capabilities'
import { familyOf, liveTestOf } from '../shared/conformanceRecords'
import { noteConformanceDifference } from '../shared/toolsShadow'
import { conformanceGateMode } from './conformanceGateMode'
import { conformanceRecords } from './conformanceStore'

export const NO_LIVE_RUN = 'no live conformance run yet'

/** The capability record of one model, with the conformance records read as the switch says. `server`: a model of the owner's own. */
export function routedCapabilities(i: RecordInput & { server?: string }): Capabilities {
  const { server, ...input } = i
  const mode = conformanceGateMode()
  if (mode === 'off') return capabilitiesOf(input)
  let live = null
  try {
    live = liveTestOf(conformanceRecords(), input.engine, input.model, server)
  } catch {
    live = null
  }
  // The records replace Evani Cloud's hand-written list (they were seeded from it): null when they hold no live run.
  const withRecords = capabilitiesOf({ ...input, proven: live })
  if (mode === 'shadow') {
    const today = capabilitiesOf(input)
    if (today.tools !== withRecords.tools) {
      noteConformanceDifference({
        at: new Date().toISOString(), kind: 'conformance', engine: input.engine, what: 'start',
        today: `${today.tools ? 'takes helpers' : 'takes no helpers'} (${input.engine}/${familyOf(input.engine, input.model, server)})`,
        records: withRecords.tools ? `takes helpers: its live run passed (${live?.at ?? 'no record'})` : `moved: its live run failed (${live?.at ?? 'no record'})`
      })
    }
    return today
  }
  return live ? withRecords : { ...withRecords, source: `${withRecords.source}; ${NO_LIVE_RUN}` }
}
