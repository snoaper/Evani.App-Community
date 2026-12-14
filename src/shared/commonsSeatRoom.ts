// Evani.commons tab 1.5.180: the Workshop row's "no allowance until …" beside a model in a column's Designer and Reviewer
// lists (the owner, 28 Nov 2026: "we need to be able to edit the model and model effort in this area"). Pure (no
// Electron): src/main/commonsFlow.ts hands it the Claude bundle's readings, tests load it alone.
//
// It only says it: a model with no room is still picked when the owner picks it, and the column's next start then waits
// for that model plainly ("Waiting for Fable 5.2 until …", starter.ts usageWords), never moved to another model. The
// reading is the one the scene composer's model list uses (commonsSceneModel.ts sceneModelProblem: modelFallback.ts).

import { providerOf, type AccountReading } from './accountPolicy'
import { modelNoRoomNow, modelOnlyOut, modelOnlyReset } from './modelFallback'
import { claudeModelIdOf } from './commonsSceneModel'

const whenWords = (t: number): string => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

// `model`: a column's model as Evani.App keeps it ("fable@5.2"). null: it has room, or nothing says it hasn't (no
// Claude reading yet, a model without a version, a paid key only).
export function seatRoomWords(model: string, o: { readings: readonly AccountReading[]; now: number; pauseAt?: number; when?: (t: number) => string }): string | null {
  const id = claudeModelIdOf(model)
  if (!id) return null
  const claude = o.readings.filter((a) => providerOf(a) === 'claude' && !a.paidKey)
  if (!claude.length) return null
  if (!modelOnlyOut(id, claude, o.now, o.pauseAt) && !modelNoRoomNow(id, claude, o.now, o.pauseAt)) return null
  const at = modelOnlyReset(id, claude, o.now)
  return at ? `no allowance until ${(o.when ?? whenWords)(at)}` : 'no allowance now'
}
