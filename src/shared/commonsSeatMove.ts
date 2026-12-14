// Evani.commons: where a Workshop seat moves when its Claude account has no room left for its model (4 Dec 2026). The
// owner's words, typed in Evani.Dev's chat after a Distance fog (Gothic) designer stopped on Fable allowance while Account #2
// still had Fable allowance: "Okay, if Evani Commons runs out of usage, it can switch to another account that has usage
// automatically". Pure (no Electron): src/main/commonsFlow.ts hands it the Claude bundle's readings and the project's runs;
// the starter (src/main/commons/starter.ts moveSeat) does the move.
//
// - The same model, always: a Fable seat moves only to another account's Fable allowance, so the maker and reviewer records
//   stay one model (commonsAttestCore.ts reads the model Evani.App started each run of the seat's line on).
// - Only the owner's Claude bundle: a Claude subscription that is signed in, has room for that very model under the safe
//   pause and is under the bundle's move line (modelFallback.ts accountRoomFor: SWITCH_AT). Never an OpenAI account, a model
//   provider or a paid API key (autoPickable), and never an account that is paused for usage: moving spends nothing.
// - None has room: the column waits for credit until the first reset of that model's allowance (or the bundle's week).

import { autoPickable, providerOf, type AccountReading } from './accountPolicy'
import { accountRoomFor, modelOnlyReset } from './modelFallback'
import { claudeModelIdOf } from './commonsSceneModel'
import { isLimitHit } from './limitHit'

// An account the seat moves to (`account`: its id, as the helper host takes it; `name`: as the owner reads it), the one it
// leaves (`from`: its id, '' when Evani.App can't say; `fromName`), and the model in the owner's words ("Fable 5.2").
// Or why none can take it (`none`, in plain words) and when the first one is expected to have room again (ms, or null).
export type SeatMove = { account: string; name: string; from: string; fromName: string; model: string } | { none: string; until: number | null }

// "fable@5.2" -> "Fable 5.2".
export function seatModelWords(model: string): string {
  const s = String(model ?? '').trim()
  const at = s.indexOf('@')
  const family = (at < 0 ? s : s.slice(0, at)).replace(/^claude[-_ ]?/i, '')
  const version = at < 0 ? '' : s.slice(at + 1)
  const name = family ? family[0].toUpperCase() + family.slice(1) : 'its model'
  return version ? `${name} ${version}` : name
}

const nameOf = (a: AccountReading | undefined, id: string): string => (a?.label && a.label.trim() ? a.label.trim() : id)
// How full an account is for this move, lowest first: its highest weekly figure, then its session's.
const fullness = (a: AccountReading): number => Math.max(a.weeklyPercent ?? 0, a.sessionPercent ?? 0)

export interface SeatMoveInput {
  // The column's model for the seat, as Evani.App keeps it ("fable@5.2").
  model: string
  readings: readonly AccountReading[]
  // The account the cut helper ran on ('' or null when not known): never the one it moves to.
  from: string | null
  // Accounts the seat moved away from a short while ago: not moved back to yet (a reading can lag behind a refusal).
  avoid?: readonly string[]
  now: number
  pauseAt?: number
}

// null: nothing can say (not a Claude model with a version, no Claude reading at all): the start goes on as before.
export function pickSeatMove(i: SeatMoveInput): SeatMove | null {
  const id = claudeModelIdOf(i.model)
  if (!id) return null
  const claude = i.readings.filter((a) => providerOf(a) === 'claude' && autoPickable(a))
  if (!claude.length) return null
  const from = i.from ?? ''
  const avoid = new Set([from, ...(i.avoid ?? [])].filter((x) => x !== ''))
  const words = seatModelWords(i.model)
  const fromName = from === '' ? '' : nameOf(i.readings.find((a) => a.id === from), from)
  const room = claude
    .filter((a) => !avoid.has(a.id) && a.paused !== true && accountRoomFor(a, id, i.now, i.pauseAt) === 'room')
    .sort((x, y) => fullness(x) - fullness(y))
  const to = room[0]
  if (to !== undefined) return { account: to.id, name: nameOf(to, to.id), from, fromName, model: words }
  // None: until the first account that is out only for want of room gets it back: its share of that model resetting, or its
  // week (the move line). A paused account, or one that can't take work for another reason, says nothing about when.
  const backAt = claude.filter((a) => a.paused !== true).map((a): number | null => {
    const r = accountRoomFor(a, id, i.now, i.pauseAt)
    if (r === 'model') return modelOnlyReset(id, [a], i.now) ?? null
    if (r === 'account') return typeof a.weeklyResetsAt === 'number' && a.weeklyResetsAt > i.now ? a.weeklyResetsAt : null
    return null
  }).filter((t): t is number => t !== null)
  const until = backAt.length ? Math.min(...backAt) : null
  return { none: `${words} allowance is used up on every account in the Claude bundle`, until }
}

// The runs of a project as Evani.App records them (activity.ts), as far as this reads them.
export interface SeatRun {
  id: string
  account?: string
  continues?: string
  startedAt?: number
  endedAt?: number
  summary?: string
  carriedOnBy?: { id: string }
}

// The run that holds a seat's helper's work now: the helper's own run, or the newest that carries its thread on.
export function seatRunNow(runs: readonly SeatRun[], agent: string, cap = 50): SeatRun | null {
  const first = runs.find((r) => r.id === agent)
  if (first === undefined) return null
  let cur: SeatRun = first
  const seen = new Set([cur.id])
  for (let n = 0; n < cap; n++) {
    const id = cur.id
    const linked = cur.carriedOnBy?.id
    const byLink: SeatRun | undefined = linked ? runs.find((r) => r.id === linked) : undefined
    const next: SeatRun | undefined = byLink ?? runs.filter((r) => r.continues === id).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
    if (next === undefined || seen.has(next.id)) break
    seen.add(next.id)
    cur = next
  }
  return cur
}

// Did the seat's helper's last turn end on a usage or model allowance limit, by Evani.App's own record of its run (its
// closing words: "You've reached your Fable limit", "usage limit reached")? Read only; never the helper's word alone.
export function seatRunCut(run: SeatRun | null): boolean {
  return run !== null && typeof run.summary === 'string' && isLimitHit(run.summary.slice(0, 600))
}
