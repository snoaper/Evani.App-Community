// Lightweight bridge: activity/plan control must not import the chat engine.
import type { ParentPlanRetirementReason } from '../shared/milestones'

let retire: ((projectId: string, reason: ParentPlanRetirementReason) => void) | undefined
export function setParentPlanSessionHandler(handler: NonNullable<typeof retire>): void {
  retire = handler
}

// Called only for project orchestrators by chat's shared status path. A live
// connection alone never extends a legacy execution plan into another turn.
export function noteParentPlanSessionStatus(projectId: string, wasBusy: boolean, changes: { busy?: boolean; connected?: boolean }): void {
  if (changes.connected === false) retire?.(projectId, 'session-ended')
  else if (typeof changes.busy === 'boolean' && changes.busy !== wasBusy) retire?.(projectId, changes.busy ? 'new-turn' : 'turn-ended')
}
