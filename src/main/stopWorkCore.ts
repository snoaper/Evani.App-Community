// "Stop, then remove everything that work did" (src/shared/stopWork.ts): the
// offer after a Stop, and carrying out your answer. Plain logic over "parts"
// passed in (files, chat, Next steps, drafts, records: stopWork.ts wires the
// real ones), so tests/stopWork.test.mjs runs it with real files and fakes.
//
//   offer    right after a Stop: every part lists what the stopped work left
//            (each item removable, or kept with the reason it's not safe)
//   keep     "Keep everything": nothing is touched, the offer closes
//   remove   only after you answer, and only the items you ticked: each part
//            saves a recovery copy in the offer's folder (Evani.App's data
//            folder), then removes. What it saved is written down
//            (manifest.json) so Undo works after a restart too.
//   undo     for UNDO_MS (or until you send the project a new message): each
//            part puts back what it removed, unless it has changed since.
//   expiry   recovery folders older than RECOVERY_DAYS are deleted.

import fs from 'node:fs'
import path from 'node:path'
import { RECOVERY_DAYS, UNDO_MS, type RemovalGroup, type RemovalItem, type StopOffer } from '../shared/stopWork'
import { applyFiles, fileChangeLabel, planFiles, undoFiles, type FilePlan, type FileRecord, type JournalEntry } from './workJournalCore'

// What was stopped (worked out by stopWork.ts at the moment you pressed Stop).
export interface StopScope {
  projectId: string
  projectName: string
  projectPath: string
  stoppedAt: number
  since: number // the stopped work started then
  agents: string[] // its threads (agent ids)
  prompt?: { itemId: string; uuid: string; text: string } // the message of yours it started from
  sessionId?: string // the orchestrator's conversation then
  title: string
  // Stop for one job: only that thread's own things (its file changes, its
  // thread, its questions, its transcript), nothing of the orchestrator's.
  job?: boolean
}

export interface PartResult {
  removed: string[] // item ids removed
  kept: { id: string; why: string }[]
  undo?: unknown // whatever the part needs to put it back (JSON)
}

export interface RemovalPart {
  group: RemovalGroup
  list(scope: StopScope): RemovalItem[] | Promise<RemovalItem[]>
  // Remove the ticked items (ids from list), after saving a copy in `dir`.
  remove(scope: StopScope, ids: string[], dir: string): PartResult | Promise<PartResult>
  // Put back what remove did (its `undo`), from `dir`.
  undo(scope: StopScope, undo: unknown, dir: string): { restored: number; kept: { label: string; why: string }[] } | Promise<{ restored: number; kept: { label: string; why: string }[] }>
  notes?(scope: StopScope): string[]
}

interface Saved {
  offer: StopOffer
  scope: StopScope
  undo?: Partial<Record<RemovalGroup, unknown>>
}

export interface StopWorkDeps {
  root: string // recovery folders: <root>/<offer id>/
  parts: RemovalPart[]
  now(): number
  newId(): string
  emit(offers: StopOffer[]): void
  log?(line: string): void
  undoMs?: number
  keepDays?: number
}

export function createStopWork(d: StopWorkDeps) {
  const offers = new Map<string, Saved>()
  const dirOf = (id: string) => path.join(d.root, id.replace(/[^\w-]/g, '_'))
  const undoMs = d.undoMs ?? UNDO_MS

  // Offers saved before a restart (removed ones keep their Undo while it lasts).
  try {
    for (const name of fs.readdirSync(d.root)) {
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(d.root, name, 'manifest.json'), 'utf8')) as Saved
        if (saved?.offer?.id) offers.set(saved.offer.id, saved)
      } catch {
        // Not one of ours, or damaged: left alone (expiry tidies it).
      }
    }
  } catch {
    // Nothing saved yet.
  }

  const views = () =>
    [...offers.values()]
      .map((s) => s.offer)
      .filter((o) => o.state === 'offered' || o.state === 'removing' || (o.state === 'removed' && (o.undoUntil ?? 0) > d.now()))
      .sort((a, b) => b.stoppedAt - a.stoppedAt)

  function persist(s: Saved): void {
    try {
      const dir = dirOf(s.offer.id)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'manifest.json.tmp'), JSON.stringify(s, null, 1))
      fs.renameSync(path.join(dir, 'manifest.json.tmp'), path.join(dir, 'manifest.json'))
    } catch (e) {
      d.log?.(`couldn't save the stop offer: ${(e as Error).message}`)
    }
  }
  const changed = (s?: Saved) => {
    if (s) persist(s)
    d.emit(views())
  }

  // Right after a Stop: what removing would take away.
  async function offer(scope: StopScope): Promise<StopOffer> {
    const items: RemovalItem[] = []
    const notes: string[] = []
    for (const part of d.parts) {
      try {
        items.push(...(await part.list(scope)).map((i) => ({ ...i, group: part.group, id: `${part.group}:${i.id}` })))
        notes.push(...(part.notes?.(scope) ?? []))
      } catch (e) {
        d.log?.(`listing ${part.group} failed: ${(e as Error).message}`)
      }
    }
    const offer: StopOffer = {
      id: d.newId(),
      projectId: scope.projectId,
      projectName: scope.projectName,
      stoppedAt: scope.stoppedAt,
      since: scope.since,
      title: scope.title,
      items,
      notes,
      state: 'offered'
    }
    // An earlier open question for the same project is answered "keep" (nothing removed).
    for (const s of offers.values()) if (s.offer.projectId === scope.projectId && s.offer.state === 'offered') s.offer.state = 'kept'
    const s: Saved = { offer, scope }
    offers.set(offer.id, s)
    // Nothing to remove: no question, just closed.
    if (!items.some((i) => !i.kept)) offer.state = 'kept'
    changed(s)
    return offer
  }

  // "Keep everything".
  function keep(id: string): StopOffer | null {
    const s = offers.get(id)
    if (!s) return null
    if (s.offer.state === 'offered') {
      s.offer.state = 'kept'
      changed(s)
    }
    return s.offer
  }

  // You confirmed: remove the ticked items (ids from the offer) and nothing else.
  async function remove(id: string, ticked: string[]): Promise<StopOffer> {
    const s = offers.get(id)
    if (!s) throw new Error('That question has gone; nothing was removed.')
    if (s.offer.state !== 'offered') throw new Error('That was already answered; nothing more was removed.')
    const allowed = new Set(s.offer.items.filter((i) => !i.kept).map((i) => i.id))
    const wanted = [...new Set(ticked)].filter((x) => allowed.has(x))
    if (!wanted.length) throw new Error('Nothing is ticked, so nothing was removed.')
    s.offer.state = 'removing'
    changed(s)
    const dir = dirOf(id)
    fs.mkdirSync(dir, { recursive: true })
    let removed = 0
    const kept: { label: string; why: string }[] = []
    const label = (itemId: string) => s.offer.items.find((i) => i.id === itemId)?.label ?? itemId
    s.undo = {}
    for (const part of d.parts) {
      const mine = wanted.filter((x) => x.startsWith(`${part.group}:`)).map((x) => x.slice(part.group.length + 1))
      if (!mine.length) continue
      try {
        const r = await part.remove(s.scope, mine, dir)
        removed += r.removed.length
        for (const k of r.kept) kept.push({ label: label(`${part.group}:${k.id}`), why: k.why })
        if (r.undo !== undefined) s.undo[part.group] = r.undo
      } catch (e) {
        for (const x of mine) kept.push({ label: label(`${part.group}:${x}`), why: `It couldn’t be removed (${(e as Error).message}).` })
      }
      persist(s) // what's done so far can be undone even if a later part fails
    }
    s.offer.state = 'removed'
    s.offer.removal = { at: d.now(), removed, kept }
    s.offer.undoUntil = d.now() + undoMs
    changed(s)
    d.log?.(`removed ${removed} item(s) of the stopped work in ${s.scope.projectName}; ${kept.length} kept`)
    return s.offer
  }

  async function undo(id: string): Promise<StopOffer> {
    const s = offers.get(id)
    if (!s || s.offer.state !== 'removed') throw new Error('There’s nothing to undo.')
    if ((s.offer.undoUntil ?? 0) <= d.now()) throw new Error('It’s too late to undo here; the recovery copy is still in Evani.App’s data folder for a few days.')
    let restored = 0
    const kept: { label: string; why: string }[] = []
    // In reverse: the conversation and cards before the files.
    for (const part of [...d.parts].reverse()) {
      const data = s.undo?.[part.group]
      if (data === undefined) continue
      try {
        const r = await part.undo(s.scope, data, dirOf(id))
        restored += r.restored
        kept.push(...r.kept)
      } catch (e) {
        kept.push({ label: part.group, why: `It couldn’t be put back (${(e as Error).message}).` })
      }
    }
    s.offer.state = 'undone'
    s.offer.undo = { at: d.now(), restored, kept }
    s.offer.undoUntil = undefined
    changed(s)
    return s.offer
  }

  // You sent the project a new message: Undo for its earlier removals ends (the
  // conversation has moved on from there).
  function moveOn(projectId: string): void {
    for (const s of offers.values()) {
      if (s.offer.projectId === projectId && s.offer.state === 'removed' && (s.offer.undoUntil ?? 0) > d.now()) {
        s.offer.undoUntil = d.now()
        changed(s)
      }
    }
  }

  // Recovery folders past their days, and finished offers, go.
  function expire(): void {
    const cutoff = d.now() - (d.keepDays ?? RECOVERY_DAYS) * 24 * 3600_000
    for (const [id, s] of offers) {
      if (s.offer.stoppedAt >= cutoff) continue
      offers.delete(id)
      try {
        fs.rmSync(dirOf(id), { recursive: true, force: true })
      } catch {
        // Tried again next time.
      }
    }
    changed()
  }

  return {
    offer,
    keep,
    remove,
    undo,
    moveOn,
    expire,
    views,
    get: (id: string) => offers.get(id)?.offer ?? null,
    folder: dirOf
  }
}

export type StopWorkController = ReturnType<typeof createStopWork>

// ---- The scope: what a Stop stopped ----

export interface ScopeInput {
  now: number
  runs: readonly { id: string; startedAt: number; endedAt?: number; task: string }[]
  running: readonly string[] // threads Claude Code had running
  // Your messages in the chat, oldest first (time 0: from before Evani.App started).
  messages: readonly { itemId: string; time: number; text: string }[]
  busySince?: number // the orchestrator's reply started then
  since?: number // given (e.g. Burn mode's step): the work started then
}

// What the stopped work is: since your message it started from (or the
// oldest running thread, or the reply), its threads (the ones running, and
// the ones started since).
export function scopeOf(i: ScopeInput): { since: number; agents: string[]; prompt?: { itemId: string; uuid: string; text: string } } {
  const running = i.runs.filter((r) => i.running.includes(r.id) || !r.endedAt)
  const oldest = running.length ? Math.min(...running.map((r) => r.startedAt)) : undefined
  // The message it started from: your latest before the oldest running thread (or the latest).
  const before = oldest ?? i.since ?? i.now
  const candidates = i.messages.filter((m) => m.time === 0 || m.time <= before + 1000)
  const prompt = i.since !== undefined ? i.messages.filter((m) => m.time >= i.since! - 1000)[0] : candidates[candidates.length - 1]
  const since = i.since ?? (prompt?.time ? Math.min(prompt.time, oldest ?? prompt.time) : Math.min(oldest ?? Infinity, i.busySince ?? Infinity, i.now))
  const agents = [...new Set([...running.map((r) => r.id), ...i.runs.filter((r) => r.startedAt >= since).map((r) => r.id)])]
  const uuid = prompt ? prompt.itemId.replace(/^you-/, '') : ''
  return { since, agents, ...(prompt && uuid ? { prompt: { itemId: prompt.itemId, uuid, text: prompt.text } } : {}) }
}

// "The work since your message “Add a pause menu”"
export function scopeTitle(prompt: { text: string } | undefined, agents: number): string {
  const words = prompt?.text.replace(/\s+/g, ' ').trim() ?? ''
  const short = words.length > 70 ? `${words.slice(0, 69)}…` : words
  if (short) return `The work since your message “${short}”`
  return agents ? `The work of ${agents} thread${agents === 1 ? '' : 's'}` : 'The stopped reply'
}

// ---- Cutting the stopped turn out of the orchestrator's conversation ----

// The entry just before `uuid` in a Claude Code transcript (one JSON object per
// line): its parentUuid. null: it was the first; undefined: not found.
export function parentOf(transcript: string, uuid: string): string | null | undefined {
  let text: string
  try {
    text = fs.readFileSync(transcript, 'utf8')
  } catch {
    return undefined
  }
  for (const line of text.split('\n')) {
    if (!line.includes(uuid)) continue
    try {
      const e = JSON.parse(line)
      if (e?.uuid === uuid) return typeof e.parentUuid === 'string' && e.parentUuid ? e.parentUuid : null
    } catch {
      // Not a whole line.
    }
  }
  return undefined
}

// Move a file into the recovery folder (a copy, then the original goes), and back.
export function moveFile(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  try {
    fs.renameSync(from, to)
  } catch {
    fs.copyFileSync(from, to)
    fs.rmSync(from, { force: true })
  }
}

// ---- The files part: the stopped work's own file changes (workJournalCore.ts) ----

// How long after the Stop a write still counts as the stopped work's (its last writes finishing).
export const STOP_SLACK_MS = 30_000

export const FILES_NOTE =
  'Only files it edited directly are listed. Changes made by commands it ran (for example installs, builds or scripts) can’t be told apart from other changes, so they’re left as they are. Commits are never touched.'

export function inStopScope(scope: Pick<StopScope, 'since' | 'agents' | 'stoppedAt' | 'job'>) {
  return (e: JournalEntry) =>
    e.time <= scope.stoppedAt + STOP_SLACK_MS && (e.agentId === 'orchestrator' ? !scope.job && e.time >= scope.since : scope.agents.includes(e.agentId))
}

// "The job “Level editor”"
export const jobScopeTitle = (task: string) => {
  const words = task.replace(/\s+/g, ' ').trim()
  return `The job “${words.length > 70 ? `${words.slice(0, 69)}…` : words}”`
}

export function createFilesPart(d: {
  entries(projectId: string): readonly JournalEntry[]
  blob(hash: string): Buffer | null
  // Of these files (full paths), the ones whose content now is what's in the last commit.
  committed?(projectPath: string, files: string[]): Promise<Set<string>> | Set<string>
}): RemovalPart {
  async function plan(scope: StopScope): Promise<FilePlan[]> {
    const entries = d.entries(scope.projectId)
    const inScope = inStopScope(scope)
    const files = [...new Set(entries.filter(inScope).map((e) => e.file))]
    const clean = files.length && d.committed ? await Promise.resolve(d.committed(scope.projectPath, files)).catch(() => new Set<string>()) : new Set<string>()
    const norm = (f: string) => path.resolve(f).toLowerCase()
    const cleanKeys = new Set([...clean].map(norm))
    return planFiles({ entries, inScope, projectPath: scope.projectPath, committed: (f) => cleanKeys.has(norm(f)) })
  }
  return {
    group: 'files',
    async list(scope) {
      return (await plan(scope)).map((p) => ({
        id: p.rel,
        group: 'files' as const,
        label: fileChangeLabel(p),
        ...(p.action === 'keep' ? { kept: p.why ?? 'It’s kept.' } : {})
      }))
    },
    notes: () => [FILES_NOTE],
    async remove(scope, ids, dir) {
      const plans = (await plan(scope)).filter((p) => ids.includes(p.rel))
      const kept = plans.filter((p) => p.action === 'keep').map((p) => ({ id: p.rel, why: p.why ?? 'It’s kept.' }))
      const missing = ids.filter((id) => !plans.some((p) => p.rel === id)).map((id) => ({ id, why: 'It’s already back as it was.' }))
      const r = applyFiles(plans, dir, d.blob)
      return {
        removed: r.done.map((x) => x.rel),
        kept: [...kept, ...missing, ...r.kept.map((k) => ({ id: k.rel, why: k.why }))],
        undo: r.done
      }
    },
    undo(_scope, data, dir) {
      const r = undoFiles((data as FileRecord[]) ?? [], dir)
      return { restored: r.restored, kept: r.kept.map((k) => ({ label: k.rel, why: k.why })) }
    }
  }
}
