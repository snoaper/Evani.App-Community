// Evani.commons: one press of a Workshop button acts once (tab 1.5.200). The owner, relayed by Evani.Dev's orchestrator on
// 7 Dec 2026: "I press the buttons inside of any comments (Evani.commons), like go or resolve, or submit, and it's not
// instantaneous. We need instantaneous response, even if that means it's just visual, because what we don't want is people
// button-vashing and hitting resolve 10 times, and that causing 10 actions. So, we really needed to be responsive."
// The tab shows a press on the same frame and sends one command (view/state.js CF.press). This is the main side's half,
// for a press that still arrives more than once (a tab reloaded mid-action, a second window, an agent's call):
//  - a press's key is who pressed, the project, the command and its target (the column, the draft or the block);
//  - while a press with that key is on its way, the same press again joins it: one action, and both get its answer;
//  - once it answered yes, the same press again on the state it left (its target's fingerprint unchanged since) is
//    answered from the kept answer with `already: true` and `repeat: true` (as a command that finds its work done says),
//    and nothing is done again, for PRESS_KEPT_MS;
//  - Run again's draft.add is only joined, never answered from a kept answer: its own repeat answer ("draft-exists",
//    the item's open draft) is what the tab shows;
//  - a refusal is never kept: pressing again tries again (the button is usable again with the reason beside it);
//  - an answered press is written to <ledger>/presses.json, so a repeat after Evani.App restarted is still answered from
//    it. A press that was on its way when Evani.App stopped has no answer and is not kept: the action's own records (the
//    ledger and its machine, the gate, the hand-in records) decide a press after that, as they always did.
//  - `pending(project)` lists the presses on their way (at most PRESS_MAX_MS old), which state() gives the tab, so a tab
//    reloaded mid-action shows "Still working…" from this record, never a dead button.
// It changes only how often a press acts, never what a command may do: every check of the command runs on the first press,
// and a repeat gets nothing the first press did not get. No Electron here.
import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../atomicWriteCore.ts'

// The owner's buttons: each starts an action. Picks (column.settings, draft.set, column.defaults) set a value and are left
// out: the last pick wins, and two of the same pick are the same value.
export const PRESSED_COMMANDS = ['go', 'go.all', 'retry', 'submit', 'stop', 'hold', 'lift', 'column.add', 'column.remove', 'rejection.dismiss', 'rebase', 'rebase.send', 'draft.add', 'draft.confirm', 'draft.go', 'draft.discard'] as const
// Commands whose repeat has its own answer the tab needs: Run again's second click is answered "draft-exists" (the tab
// then asks "Replace its draft?"), and an item's second draft is answered with its open draft (`already`).
const JOIN_ONLY = new Set(['draft.add'])
export const PRESS_KEPT_MS = 30_000
export const PRESS_MAX_MS = 120_000
const KEPT_MAX = 200
const ANSWER_MAX = 16_000

export interface PressTarget {
  type: string
  project: string
  column?: string
  draft?: string
  block?: string
}
export interface Press {
  key: string
  by: string
  target: PressTarget
  // false: only joined while on its way, never answered from a kept answer (its command answers a repeat itself)
  keep: boolean
}
export interface PressAnswer {
  ok: boolean
}
interface Kept {
  key: string
  by: string
  target: PressTarget
  done: number
  after: string
  answer: PressAnswer
}
export interface PendingPress {
  type: string
  column?: string
  draft?: string
  block?: string
  since: string
}

const str = (v: unknown, max = 200): string | null => (typeof v === 'string' && v !== '' && v.length <= max ? v : null)

// The press a command is, or null for one that is not a press (a pick, an agent-only command, an unreadable one: those go
// on as before).
export function pressOf(project: string, raw: unknown, by: string): Press | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const type = typeof r.type === 'string' && (PRESSED_COMMANDS as readonly string[]).includes(r.type) ? r.type : null
  if (type === null || typeof by !== 'string' || by === '' || typeof project !== 'string' || project === '') return null
  const target: PressTarget = { type, project }
  const column = str(r.column), draft = str(r.draft), block = str(r.block, 300)
  if (column !== null) target.column = column
  if (draft !== null) target.draft = draft
  if (block !== null) target.block = block
  // Run again's second click ("Replace its draft?") is its own press.
  const extra = type === 'draft.add' && r.replace === true ? 'replace' : ''
  return { key: JSON.stringify([by, project, type, column ?? '', draft ?? '', block ?? '', extra]), by, target, keep: !JOIN_ONLY.has(type) }
}

function keptOf(v: unknown, now: number, keptMs: number): Kept | null {
  if (typeof v !== 'object' || v === null) return null
  const k = v as Record<string, unknown>
  if (typeof k.key !== 'string' || typeof k.by !== 'string' || typeof k.after !== 'string' || typeof k.done !== 'number') return null
  if (!(now - k.done < keptMs) || k.done > now + 60_000) return null
  const t = k.target as Record<string, unknown> | null
  if (typeof t !== 'object' || t === null || typeof t.type !== 'string' || typeof t.project !== 'string') return null
  const a = k.answer as Record<string, unknown> | null
  if (typeof a !== 'object' || a === null || a.ok !== true) return null
  return { key: k.key, by: k.by, target: t as unknown as PressTarget, done: k.done, after: k.after, answer: a as unknown as PressAnswer }
}

// What is kept of an answer: all of it when it is small, else its plain parts.
function keepable(a: PressAnswer): PressAnswer {
  try {
    const s = JSON.stringify(a)
    if (s.length <= ANSWER_MAX) return JSON.parse(s) as PressAnswer
  } catch {
    // below
  }
  const out: Record<string, unknown> = { ok: a.ok }
  const all = a as unknown as Record<string, unknown>
  for (const k of ['words', 'code', 'column', 'run', 'round_cap', 'already']) if (k in all) out[k] = all[k]
  return out as unknown as PressAnswer
}

export interface Presses {
  // Runs `work` once for the press; a repeat joins it or is answered from it (above). `state` is the target's fingerprint
  // now: read once the press has answered (the state it left) and again for a repeat.
  press<T extends PressAnswer>(p: Press, state: () => string | Promise<string>, work: () => Promise<T>): Promise<T>
  pending(project: string): PendingPress[]
  // Once every answered press so far is written to its file (the tests' restart; Evani.App's close).
  flush(): Promise<void>
  // For the tests: how many presses ran their action.
  readonly runs: number
}

export function pressesFileOf(dir: string): string {
  return path.join(dir, 'presses.json')
}

export function openPresses(file: string, opts: { now(): number; keptMs?: number; maxMs?: number }): Presses {
  const keptMs = opts.keptMs ?? PRESS_KEPT_MS
  const maxMs = opts.maxMs ?? PRESS_MAX_MS
  const now = opts.now
  const kept = new Map<string, Kept>()
  const flying = new Map<string, { at: number; by: string; target: PressTarget; run: Promise<PressAnswer> }>()
  let loaded = false
  let runs = 0
  const load = (): void => {
    if (loaded) return
    loaded = true
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { presses?: unknown }
      for (const v of Array.isArray(raw?.presses) ? raw.presses : []) {
        const k = keptOf(v, now(), keptMs)
        if (k !== null) kept.set(k.key, k)
      }
    } catch {
      // none kept, or unreadable: every press acts on its own checks, as before
    }
  }
  const sweep = (): void => {
    const t = now()
    for (const [k, v] of kept) if (!(t - v.done < keptMs)) kept.delete(k)
    while (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value as string)
  }
  // One write at a time, the newest whole; a write that fails leaves the presses in memory as they are.
  let writing: Promise<void> = Promise.resolve()
  const save = (): Promise<void> => {
    sweep()
    const body = Buffer.from(`${JSON.stringify({ v: 1, presses: [...kept.values()] })}\n`, 'utf8')
    writing = writing.then(async () => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      await writeFileAtomic(file, body)
    }).catch(() => undefined)
    return writing
  }
  async function press<T extends PressAnswer>(p: Press, state: () => string | Promise<string>, work: () => Promise<T>): Promise<T> {
    load()
    const t0 = now()
    const fly = flying.get(p.key)
    if (fly !== undefined && t0 - fly.at < maxMs) {
      const first = (await fly.run) as T
      return first && first.ok === true ? { ...first, already: true, repeat: true } : { ...first, repeat: true }
    }
    const k = p.keep ? kept.get(p.key) : undefined
    if (k !== undefined && t0 - k.done < keptMs) {
      let s: string | null = null
      try {
        s = await state()
      } catch {
        s = null
      }
      if (s !== null && s === k.after) return { ...(k.answer as T), already: true, repeat: true }
    }
    runs++
    const run = (async (): Promise<PressAnswer> => work())()
    const mine = { at: t0, by: p.by, target: p.target, run }
    flying.set(p.key, mine)
    try {
      const a = (await run) as T
      if (a && a.ok === true && p.keep) {
        let after: string | null = null
        try {
          after = await state()
        } catch {
          after = null
        }
        if (after !== null) {
          kept.delete(p.key)
          kept.set(p.key, { key: p.key, by: p.by, target: p.target, done: now(), after, answer: keepable(a) })
          void save()
        }
      } else if (kept.delete(p.key)) void save()
      return a
    } finally {
      if (flying.get(p.key) === mine) flying.delete(p.key)
    }
  }
  function pending(project: string): PendingPress[] {
    const t = now()
    const out: PendingPress[] = []
    for (const f of flying.values()) {
      if (f.target.project !== project || !(t - f.at < maxMs)) continue
      const { type, column, draft, block } = f.target
      out.push({ type, ...(column !== undefined ? { column } : {}), ...(draft !== undefined ? { draft } : {}), ...(block !== undefined ? { block } : {}), since: new Date(f.at).toISOString() })
    }
    return out
  }
  return {
    press,
    pending,
    flush: () => writing,
    get runs() {
      return runs
    }
  }
}
