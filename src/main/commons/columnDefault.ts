// The default Designer, Reviewer and effort for new columns (tab 1.5.190). The owner, 1 Dec 2026, of a Workshop where
// the columns a scene's run added for its parts all showed "Pick…": "all of these different blocks came in for me to work
// on, and they don't actually have the model selected. We need to figure out a way to pre-populate the model that I would
// want", and of where it comes from: "when there's more than one thing below it, it should ask what, uh, model, etc. to
// throw them in". So one choice is kept for this PC: Fable 5.2 for both seats at High (his usual pick) until he picks
// another in the tab's "Give them" question, which is kept from then on. It only ever fills a column with no models of
// its own (commonsMachine.ts onSettingsSet, by "default"); a column he set keeps his pick.
// One small file in the ledger's folder (<ledger>/column-default.json), written whole. A file that can't be read is the
// built-in default again. No Electron here.
import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../atomicWriteCore.ts'

export interface ColumnDefault {
  model: string
  reviewer_model: string
  effort: string
}
export const BUILT_IN_DEFAULT: ColumnDefault = { model: 'fable@5.2', reviewer_model: 'fable@5.2', effort: 'high' }
const MODEL_RE = /^[a-z]{2,20}(?:@\d{1,3}\.\d{1,3})?$/
const EFFORT_RE = /^(?:low|medium|high|xhigh|max)$/

export const columnDefaultFileOf = (dir: string): string => path.join(dir, 'column-default.json')

// The kept choice when the file reads as one, else null.
export function readColumnDefault(file: string): (ColumnDefault & { at: string }) | null {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.model !== 'string' || !MODEL_RE.test(r.model)) return null
  if (typeof r.reviewer_model !== 'string' || !MODEL_RE.test(r.reviewer_model)) return null
  if (typeof r.effort !== 'string' || !EFFORT_RE.test(r.effort)) return null
  return { model: r.model, reviewer_model: r.reviewer_model, effort: r.effort, at: typeof r.at === 'string' ? r.at : '' }
}

export async function writeColumnDefault(file: string, d: ColumnDefault, at: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  await writeFileAtomic(file, Buffer.from(`${JSON.stringify({ v: 1, model: d.model, reviewer_model: d.reviewer_model, effort: d.effort, at }, null, 2)}\n`, 'utf8'))
}

// A column the default may fill: no models of its own, and never run (no round, no run, idle, not blocked).
export interface DefaultableColumn {
  settings?: unknown
  n: number
  round: string | null
  run: unknown
  step: string
  blocked: unknown
}
export const wantsDefault = (c: DefaultableColumn): boolean => c.settings === undefined && c.n === 0 && c.round === null && c.run === null && c.step === 'idle' && c.blocked === null
