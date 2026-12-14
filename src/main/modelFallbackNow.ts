// The Fable→Opus extra-high fallback as the app runs it (shared/modelFallback.ts has the one decision). A leaf module:
// it reads the bundle through bundleSource.ts, so chat.ts, orchestrator.ts and claudePlacement.ts can all ask it
// without importing one another.
import { getState } from './store'
import { bundleReadingsNow } from './bundleSource'
import { autoPauseOf } from '../shared/shrink'
import { currentList, currentToggles, fallbackEffort, modelAllowed } from '../shared/modelToggles'
import { accountRoomFor, claudeModelFallback, modelOnlyOut, type ModelFallback } from '../shared/modelFallback'
import { pickUpModel, type OwnerModelChoice } from '../shared/ownerModel'

const pauseAtNow = (): number => { const pause = autoPauseOf(getState().settings); return pause.enabled ? pause.percent : 100 }

// A model's own weekly allowance used up on every Claude account (Fable's, the main case): the work runs on the best model
// with room instead, Fable on Opus at extra-high effort (OWN-10, the owner's rule of 2026-11-14). Undefined: keep the model.
// effort: the job's own, kept when a model other than Fable moves (OWN-10).
export function claudeFallbackFor(model: string | undefined, task?: string, effort?: string): ModelFallback | undefined {
  try {
    return claudeModelFallback({ model, accounts: bundleReadingsNow(), now: Date.now(), pauseAt: pauseAtNow(), task, ...(effort ? { effort } : {}),
      allowed: (m) => modelAllowed(m, false),
      effortFor: (m, wanted) => { const list = currentList(); return list ? fallbackEffort(list, currentToggles(), m, wanted as never) ?? wanted : wanted } })
  } catch { return undefined }
}
// The model a saved task's pick-up runs on: the owner's own card choice for it first (shared/ownerModel.ts), else the
// fallback above. Every pick-up path (workerResume.ts bundlePlacement, threadDirect.ts resumeClaudeHelper) asks this one.
export function runFallbackFor(run: { model?: string; task?: string; effort?: string; ownerModel?: OwnerModelChoice; claudeCheckpoint?: { effort?: string } }): ModelFallback | undefined {
  return pickUpModel(run, () => claudeFallbackFor(run.model, run.task, run.claudeCheckpoint?.effort ?? run.effort), modelMeasuredRoomNow)
}
// Has `model` measured room on some Claude account now (a fresh reading with its own share and the account's week
// below the line)? An account with no reading is no proof: the owner's switch away from Fable then still holds.
export function modelMeasuredRoomNow(model: string): boolean {
  try { const now = Date.now(); return bundleReadingsNow().some((a) => accountRoomFor(a, model, now, pauseAtNow()) === 'room') } catch { return false }
}
// The model a start really runs on now: the one asked for, or Opus when Fable has no room anywhere.
export const effectiveClaudeModel = (model: string): string => claudeFallbackFor(model)?.model ?? model
// Is Fable's own weekly allowance out on every Claude account just now (a bundle card's closing note)?
export function fableOutEverywhere(): boolean {
  try { return modelOnlyOut('fable', bundleReadingsNow(), Date.now(), pauseAtNow()) } catch { return false }
}
