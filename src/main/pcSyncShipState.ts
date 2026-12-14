// Restart & update's "sending this version to GitHub first" line (the two-PC sync, pcSync.ts), kept on its own so
// "What's in this update" (updateSummary.ts) can read it without importing the sync and the pause. Also the step list
// of "Save to GitHub, then restart & update" (shipPipelineCore.ts), read by pauseControl.ts into PauseState.pipeline.

import type { ShipView } from '../shared/pcSync'
import type { ShipPipelineView } from '../shared/shipPipeline'

let state: ShipView | null = null
let pipeline: ShipPipelineView | null = null

export const shipView = (): ShipView | null => state
export function setShipView(v: ShipView | null): ShipView | null {
  state = v
  return v
}

export const pipelineView = (): ShipPipelineView | null => pipeline
export function setPipelineView(v: ShipPipelineView | null): ShipPipelineView | null {
  pipeline = v
  return v
}
