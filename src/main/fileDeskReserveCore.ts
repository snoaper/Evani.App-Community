// Reservations on the shared file record (Stage 5b, step C2: docs/refactor/stage5b-file-coordination.md 5; spec
// docs/spec/files.md FILES-020 … FILES-024, FILES-052, FILES-060, FILES-104).
//
// Collaborate's lease desk (src/main/collab/core/lease.ts: one holder per file, read before entry, up to 20 files all or
// nothing, a queue in arrival order, a fencing number that rises with every grant) on a store backed by the record's
// SQLite tables (reservations, fences, waiters), read and written inside the record's own transaction. On top of it:
//   - who holds a file is a job's agent ({project, engine agent id}), with its job and task (S0 ids) and title;
//   - a reservation ends by itself: its task or job ends; its agent ends (then, for 10 minutes, only its own task may
//     take the file again: a task hold); 20 minutes without a step from its holder (a tool call still open counts as a
//     step for up to 2 hours); a change made outside Evani.App, or by a command another agent ran; Evani.App starting
//     again (everything from before becomes a task hold); and it is given back (files_release, and C4's acceptance);
//   - fencing numbers are one counter per folder, saved per file and per folder, and a block ahead beside the database
//     (anchors.json), so they never go back, also after a restart or a rebuilt record;
//   - late work: an agent whose reservation something else ended is refused at its next edit of that file until it has
//     read it again ("reservation #12 ended at 14:05 …"); C4's submissions check their fence the same way (fenceCheck);
//   - a queue in arrival order: an agent refused without waiting is told when the file is free; one that asked to wait
//     (files_reserve wait: true) gets the file the moment it is free, all its files at once or none, and carries on by
//     itself (its open call returns; if its session ended meanwhile, its task gets a hold and S1 carries it on);
//   - never a deadlock: a wait that would close a circle (it holds what the holder waits for) is refused, never queued,
//     so the waits never form one; a set is granted whole or not at all, so a waiter never holds part of what it waits
//     for; and every reservation ends with its job, its agent, its idle time or a restart, so none outlives its work.
// Pure apart from the database handed in (no Electron, no git). Tests: tests/fileReservations.test.mjs.

import type { StatementSync } from 'node:sqlite'
import { createLeaseDesk, type FileSlot, type Lease, type LeaseDesk, type LeaseHolder, type LeaseSlotStore } from './collab/core/lease'
import { ENDED_BY_OTHERS, FENCE_BLOCK, OPEN_STEP_MAX_MS, RESERVE_IDLE_MS, RESERVE_MAX, TASK_HOLD_MS, fileWaitName, posKey, type Holder, type Position, type ReserveNews, type ReserveRefusalWords, type Who } from '../shared/fileDesk'
import type { WaitFor } from '../shared/jobCore'

type Row = Record<string, any>
type SqlValue = string | number | bigint | null | Uint8Array
const nul = (v: unknown): SqlValue => (v === undefined ? null : (v as SqlValue))
const parse = <T>(s: unknown, d: T): T => {
  try {
    return s ? (JSON.parse(String(s)) as T) : d
  } catch {
    return d
  }
}

export interface FileHere { exists: boolean; deleted: boolean; pos: Position }

export interface ReserveEvent { kind: 'files.reserved' | 'files.released'; scope: number; paths: string[]; holder: Holder; why?: string; at: number }

export interface ReserveDeps {
  q(sql: string): StatementSync
  tx<T>(fn: () => T): T
  now(): number
  boot: string // this run of Evani.App: a reservation from another run belongs to an agent that is no longer running
  agentRunning?(agent: string): boolean | null // the S0 record's answer: false once its agent ended; null: unknown
  taskEnded?(taskId: string): boolean | null
  jobEnded?(jobId: string): boolean | null
  fenceAnchor(scope: number): number // the folder's fencing bound kept beside the database (0: none)
  saveFenceAnchor(scope: number, bound: number): void
  fileHere(scope: number, rel: string): FileHere
  knows(scope: number, rel: string, who: Who): boolean // it read the current version (or made it)
  readPos(scope: number, agent: string, rel: string): Position | null
  lastReadAt(scope: number, agent: string, rel: string): number | null
  event?(e: ReserveEvent): void
  waitChanged?(agents: readonly string[]): void // a wait for a file began or ended (S1 looks again)
  log?(line: string): void
}

export type Refusal = Exclude<ReserveRefusalWords, { why: 'one-folder' }>
export interface Granted { path: string; fence: number }
export type Decision = { ok: true; granted: Granted[]; had: string[] } | ({ ok: false } & Refusal)

// needRead: files granted to a waiter that changed while it waited (it must read them before its first edit: read before entry).
interface Ctx { scope: number; at: number; who?: Who; auto?: boolean; wants?: readonly string[]; why?: string; needRead?: Set<string>; freed: Set<string>; after: (() => void)[] }

const holderOf = (r: Row): Holder => ({ agent: String(r.agent), project: String(r.project ?? ''), role: r.role ?? null, engine: r.engine ?? null, job: r.job ?? null, task: r.task ?? null, title: r.title ?? null })
const holderOfWho = (w: Who): Holder => ({ agent: w.agent, project: w.project, role: w.role, engine: w.engine ?? null, job: w.job ?? null, task: w.task ?? null, title: w.taskTitle ?? null })
const leaseHolder = (w: { project: string; agent: string }): LeaseHolder => ({ peer: w.project, agent: w.agent })
const taskAgent = (task: string) => `task:${task}`

export function createReservations(d: ReserveDeps) {
  const q = d.q
  let ctx: Ctx | null = null

  // ---- Life signs (in memory): an agent's last step, and its tool calls still open ----
  const signs = new Map<string, number>()
  const open = new Map<string, { agent: string; at: number }>() // tool call id → its agent and when it began
  const openBy = new Map<string, Set<string>>() // agent → its open tool calls
  const openUntil = (agent: string, at: number): number => {
    let until = 0
    for (const id of openBy.get(agent) ?? []) {
      const s = open.get(id)
      if (s && at - s.at < OPEN_STEP_MAX_MS) until = Math.max(until, s.at + OPEN_STEP_MAX_MS)
    }
    return until
  }
  // The moment a live reservation runs out: its saved time, pushed on by its holder's steps and open calls.
  // A files_reserve call waiting for a grant counts as a step too.
  const deadline = (r: Row, at: number): number => Math.max(Number(r.expires_at), (signs.get(String(r.agent)) ?? 0) + RESERVE_IDLE_MS, openUntil(String(r.agent), at), calls.has(String(r.agent)) ? at + RESERVE_IDLE_MS : 0)

  // ---- Rows ----
  const liveRow = (scope: number, rel: string): Row | undefined => q("SELECT * FROM reservations WHERE scope = ? AND path = ? AND state = 'live' ORDER BY fence DESC LIMIT 1").get(scope, rel) as Row | undefined
  const holdRow = (scope: number, rel: string): Row | undefined => q("SELECT * FROM reservations WHERE scope = ? AND path = ? AND state = 'task-hold' ORDER BY fence DESC LIMIT 1").get(scope, rel) as Row | undefined
  const waiterRows = (scope: number, rel: string): Row[] => q('SELECT * FROM waiters WHERE scope = ? AND path = ? ORDER BY at').all(scope, rel) as Row[]

  // ---- Fencing numbers: one counter per folder, never going back (FILES-024) ----
  const anchorCache = new Map<number, number>()
  const seeded = new Set<number>()
  function floorOf(scope: number, rel: string): number {
    let folder = q("SELECT floor FROM fences WHERE scope = ? AND path = ''").get(scope) as Row | undefined
    if (!folder || !seeded.has(scope)) {
      // The first number this run of the record gives in a folder starts above the bound saved beside it
      // (anchors.json): a new or rebuilt record, or one whose last moment's writes a crash lost, never gives a number
      // twice (it skips at most a block).
      seeded.add(scope)
      const bound = d.fenceAnchor(scope)
      anchorCache.set(scope, bound)
      q("INSERT INTO fences(scope, path, floor) VALUES(?, '', ?) ON CONFLICT(scope, path) DO UPDATE SET floor = MAX(floor, excluded.floor)").run(scope, bound)
      folder = { floor: Math.max(bound, Number(folder?.floor ?? 0)) }
    }
    // One counter per folder: every grant in it takes the next number, so a file's number is above every one ever given
    // for it (the per-file floor of the design is this folder's: one small row written per grant).
    void rel
    return Number(folder.floor)
  }
  function raise(scope: number, rel: string, fence: number): void {
    void rel
    q("INSERT INTO fences(scope, path, floor) VALUES(?, '', ?) ON CONFLICT(scope, path) DO UPDATE SET floor = MAX(floor, excluded.floor)").run(scope, fence)
    const bound = anchorCache.get(scope) ?? d.fenceAnchor(scope)
    if (fence >= bound) {
      // Saved a block ahead before the number is used, so a lost record never gives one twice.
      d.saveFenceAnchor(scope, fence + FENCE_BLOCK)
      anchorCache.set(scope, fence + FENCE_BLOCK)
    } else anchorCache.set(scope, bound)
  }
  function nextFence(scope: number, rel: string): number {
    const f = floorOf(scope, rel) + 1
    raise(scope, rel, f)
    return f
  }

  // ---- The lease desk's store, one per folder ----
  function leaseOf(r: Row, at: number): Lease {
    return { path: String(r.path), holder: { peer: String(r.project ?? ''), agent: String(r.agent) }, fence: Number(r.fence), readRev: posKey({ rev: Number(r.read_rev ?? 0), step: Number(r.read_step ?? 0) }), grantedAt: Number(r.granted_at), expiresAt: deadline(r, at), ttlMs: RESERVE_IDLE_MS }
  }
  function storeFor(scope: number): LeaseSlotStore {
    const get = (rel: string): FileSlot => {
      const at = ctx?.at ?? d.now()
      const live = liveRow(scope, rel)
      return { fence: floorOf(scope, rel), lease: live ? leaseOf(live, at) : null, waiting: waiterRows(scope, rel).map((w) => leaseHolder({ project: String(w.project ?? ''), agent: String(w.agent) })) }
    }
    return {
      get,
      put(rel, slot) {
        const c = ctx
        const at = c?.at ?? d.now()
        // A new number given (the desk counts on from the floor it was handed): saved before anything else.
        if (slot.fence > floorOf(scope, rel)) raise(scope, rel, slot.fence)
        const live = liveRow(scope, rel)
        if (!slot.lease) {
          if (live) endTx(live, (c?.why as string) ?? 'idle', at)
        } else if (!live || Number(live.fence) !== slot.lease.fence) {
          if (live) endTx(live, deadline(live, at) <= at ? 'idle' : 'released', at)
          const w = c?.who && c.who.agent === slot.lease.holder.agent ? c.who : null
          const read = w ? d.readPos(scope, w.agent, rel) : null
          q(`INSERT INTO reservations(scope, path, fence, agent, job, task, project, read_rev, read_step, granted_at, expires_at, state, role, engine, title, boot, need_read)
             VALUES(?,?,?,?,?,?,?,?,?,?,?, 'live', ?,?,?,?,?)`).run(
            scope, rel, slot.lease.fence, slot.lease.holder.agent, nul(w?.job), nul(w?.task), slot.lease.holder.peer, nul(read?.rev ?? null), nul(read?.step ?? null),
            slot.lease.grantedAt, slot.lease.expiresAt, nul(w?.role), nul(w?.engine), nul(w?.taskTitle), d.boot, c?.needRead?.has(rel) ? 1 : 0)
        } else if (slot.lease.expiresAt > Number(live.expires_at)) q('UPDATE reservations SET expires_at = ? WHERE scope = ? AND path = ? AND fence = ?').run(slot.lease.expiresAt, scope, rel, live.fence)
        // The queue, in arrival order.
        const rows = waiterRows(scope, rel)
        const keep = new Set(slot.waiting.map((h) => h.agent))
        for (const r of rows) if (!keep.has(String(r.agent))) q('DELETE FROM waiters WHERE scope = ? AND path = ? AND agent = ?').run(scope, rel, r.agent)
        let last = rows.reduce((m, r) => Math.max(m, Number(r.at)), 0)
        for (const h of slot.waiting) {
          const had = rows.find((r) => String(r.agent) === h.agent)
          const w = c?.who && c.who.agent === h.agent ? c.who : null
          if (had) {
            if (w && c?.auto && !had.auto) q('UPDATE waiters SET auto = 1, wants = ? WHERE scope = ? AND path = ? AND agent = ?').run(JSON.stringify(c.wants ?? [rel]), scope, rel, h.agent)
            continue
          }
          last = Math.max(at, last + 1)
          q('INSERT INTO waiters(scope, path, agent, job, task, project, at, role, engine, title, auto, wants, boot) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
            scope, rel, h.agent, nul(w?.job), nul(w?.task), h.peer, last, nul(w?.role), nul(w?.engine), nul(w?.taskTitle), w && c?.auto ? 1 : 0, w && c?.auto ? JSON.stringify(c.wants ?? [rel]) : null, d.boot)
        }
      },
      // The desk asks for every slot to expire on every request (on the step path). The record does its own expiring
      // before it asks (sweepTx: the files being decided at once, the whole folder every minute), and a requested
      // file the sweep hasn't reached is judged live or not by its own slot (`get`: its holder's life signs), so none
      // is handed over here. (The file desk never uses dropPeer or all, which would need every slot.)
      slots() {
        return []
      }
    }
  }
  const desks = new Map<number, LeaseDesk>()
  const deskOf = (scope: number): LeaseDesk => {
    let k = desks.get(scope)
    if (!k) desks.set(scope, (k = createLeaseDesk({ now: () => ctx?.at ?? d.now(), ttlMs: RESERVE_IDLE_MS, maxTtlMs: RESERVE_IDLE_MS, store: storeFor(scope) })))
    return k
  }

  // ---- News for an agent's next step, and calls waiting for a grant (in memory) ----
  const news = new Map<string, { id: number; item: ReserveNews }[]>()
  let newsId = 0
  function tell(agent: string, item: ReserveNews): void {
    if (agent.startsWith('task:')) return
    const list = news.get(agent) ?? []
    // One line per file: a newer word about a file replaces the older one.
    const kept = list.filter((x) => x.item.path !== item.path)
    kept.push({ id: ++newsId, item })
    news.set(agent, kept.slice(-20))
    if (news.size > 5000) for (const k of [...news.keys()].slice(0, 2500)) news.delete(k)
  }
  interface Call { scope: number; rels: string[]; task: string | null; resolve: (g: Granted[]) => void }
  const calls = new Map<string, Call>()

  // ---- Endings ----

  function endTx(r: Row, why: string, at: number): void {
    q("UPDATE reservations SET state = 'ended', ended_at = ?, ended_why = ? WHERE scope = ? AND path = ? AND fence = ?").run(at, why, r.scope, r.path, r.fence)
    const c = ctx
    const rel = String(r.path)
    c?.freed.add(rel)
    const h = holderOf(r)
    if (r.state === 'live') {
      if (ENDED_BY_OTHERS.has(why)) c?.after.push(() => tell(h.agent, { kind: 'ended', path: rel, fence: Number(r.fence), at, why }))
      c?.after.push(() => d.event?.({ kind: 'files.released', scope: Number(r.scope), paths: [rel], holder: h, why, at }))
    }
  }
  // Its agent ended (or Evani.App started again): for TASK_HOLD_MS only its own task may take the file (a new number).
  function holdTx(r: Row, why: string, at: number): void {
    if (!r.task) return endTx(r, why, at)
    q("UPDATE reservations SET state = 'task-hold', ended_at = ?, ended_why = ?, expires_at = ? WHERE scope = ? AND path = ? AND fence = ?").run(at, why, at + TASK_HOLD_MS, r.scope, r.path, r.fence)
    const h = holderOf(r)
    ctx?.after.push(() => d.event?.({ kind: 'files.released', scope: Number(r.scope), paths: [String(r.path)], holder: h, why, at }))
  }

  // A waiter whose agent ended (or is from an earlier run of Evani.App): one that asked to wait, with a task, passes its
  // place to its task (S1 holds the task; it carries on by itself when the file is free); any other leaves the queue.
  function waiterGoneTx(w: Row): void {
    const agent = String(w.agent)
    q('DELETE FROM waiters WHERE scope = ? AND path = ? AND agent = ?').run(w.scope, w.path, agent)
    if (w.auto && w.task) {
      q('INSERT OR IGNORE INTO waiters(scope, path, agent, job, task, project, at, role, engine, title, auto, wants, boot) VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?)').run(
        w.scope, w.path, taskAgent(String(w.task)), nul(w.job), String(w.task), nul(w.project), w.at, nul(w.role), nul(w.engine), nul(w.title), nul(w.wants), d.boot)
    }
    calls.get(agent)?.resolve([])
  }

  // Everything due in a folder (or, on the step path, for the files being decided): endings by task, job, agent,
  // restart, idle time, the end of a hold; queues of agents that ended passed to their task (a wait) or dropped. Then
  // each freed file goes to its queue. The whole folder is swept every minute (settle) and at start-up.
  function sweepTx(scope: number, at: number, only: readonly string[] | null = null): void {
    const reservations = only
      ? only.flatMap((rel) => q("SELECT * FROM reservations WHERE scope = ? AND path = ? AND state IN ('live', 'task-hold')").all(scope, rel) as Row[])
      : (q("SELECT * FROM reservations WHERE scope = ? AND state IN ('live', 'task-hold')").all(scope) as Row[])
    for (const r of reservations) {
      const task = r.task ? String(r.task) : null
      const done = (task && d.taskEnded?.(task) === true) || (r.job && d.jobEnded?.(String(r.job)) === true)
      if (r.state === 'live') {
        if (done) endTx(r, 'task', at)
        else if (String(r.boot ?? '') !== d.boot) holdTx(r, 'restart', at)
        else if (d.agentRunning?.(String(r.agent)) === false) holdTx(r, 'agent', at)
        else if (deadline(r, at) <= at) endTx(r, 'idle', at)
      } else if (done || Number(r.expires_at) <= at) endTx(r, done ? 'task' : 'hold-over', at)
    }
    const changed: string[] = []
    const queued = only ? only.flatMap((rel) => waiterRows(scope, rel)) : (q('SELECT * FROM waiters WHERE scope = ?').all(scope) as Row[])
    for (const w of queued) {
      const agent = String(w.agent)
      const task = w.task ? String(w.task) : null
      if (task && d.taskEnded?.(task) === true) {
        q('DELETE FROM waiters WHERE scope = ? AND path = ? AND agent = ?').run(scope, w.path, agent)
        changed.push(agent)
        continue
      }
      if (agent.startsWith('task:')) continue
      if (String(w.boot ?? '') !== d.boot || d.agentRunning?.(agent) === false) { waiterGoneTx(w); changed.push(agent) }
    }
    if (changed.length) ctx?.after.push(() => d.waitChanged?.(changed))
    // Files with a queue and nobody holding them go to their queue.
    if (only) {
      for (const rel of only) if (waiterRows(scope, rel).length && !liveRow(scope, rel) && !holdRow(scope, rel)) ctx?.freed.add(rel)
    } else for (const r of q("SELECT DISTINCT w.path AS path FROM waiters w WHERE w.scope = ? AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.scope = w.scope AND r.path = w.path AND r.state IN ('live', 'task-hold'))").all(scope) as Row[]) ctx?.freed.add(String(r.path))
  }

  // A freed file goes to its queue (design 5.4: "the next agent in the queue is told the file is free, and a waiting
  // task's wait ends"): the first who asked to wait gets it, all its files at once or none (then it waits on the one
  // still held, keeping its turn there); a task whose agent ended while it waited gets a hold; everyone ahead of it who
  // didn't ask to wait is told it is free and leaves the queue; those behind keep their places.
  function serveTx(scope: number, rel: string, at: number): void {
    if (liveRow(scope, rel) || holdRow(scope, rel)) return
    const queue = waiterRows(scope, rel)
    if (!queue.length) return
    const k = deskOf(scope)
    const lastHolder = q("SELECT * FROM reservations WHERE scope = ? AND path = ? AND state = 'ended' ORDER BY fence DESC LIMIT 1").get(scope, rel) as Row | undefined
    const by = lastHolder ? holderOf(lastHolder) : null
    const told: Row[] = []
    let taken: Holder | null = null
    for (const w of queue) {
      if (!w.auto) { told.push(w); continue }
      const agent = String(w.agent)
      if (agent.startsWith('task:')) {
        // Its helper's session ended while it waited: the file is held for its task, and S1 carries the task on.
        q('DELETE FROM waiters WHERE scope = ? AND agent = ?').run(scope, agent)
        const fence = nextFence(scope, rel)
        q(`INSERT INTO reservations(scope, path, fence, agent, job, task, project, granted_at, expires_at, state, ended_at, ended_why, role, engine, title, boot)
           VALUES(?,?,?,?,?,?,?,?,?, 'task-hold', ?, 'waited', ?,?,?,?)`).run(scope, rel, fence, agent, nul(w.job), nul(w.task), nul(w.project), at, at + TASK_HOLD_MS, at, nul(w.role), nul(w.engine), nul(w.title), d.boot)
        ctx?.after.push(() => d.waitChanged?.([agent]))
        taken = holderOf(w)
        break
      }
      const wants = parse<string[]>(w.wants, [rel])
      const who: Who = { agent, project: String(w.project ?? ''), role: (w.role ?? 'helper') as Who['role'], ...(w.engine ? { engine: String(w.engine) } : {}), ...(w.job ? { job: String(w.job) } : {}), ...(w.task ? { task: String(w.task) } : {}), ...(w.title ? { taskTitle: String(w.title) } : {}) }
      const revs: Record<string, number> = {}
      const reads = new Map<string, Position | null>()
      const nows = new Map<string, Position>()
      for (const p of wants) {
        const f = d.fileHere(scope, p)
        revs[p] = f.exists && !f.deleted ? posKey(f.pos) : 0
        nows.set(p, f.pos)
        reads.set(p, d.knows(scope, p, who) ? f.pos : d.readPos(scope, agent, p))
      }
      // A hold on another of its files for someone else's task: it keeps waiting there.
      const heldElsewhere = wants.find((p) => p !== rel && (() => { const h = holdRow(scope, p); return h && h.task !== who.task })())
      if (heldElsewhere) {
        q('DELETE FROM waiters WHERE scope = ? AND path = ? AND agent = ?').run(scope, rel, agent)
        if (!q('SELECT 1 FROM waiters WHERE scope = ? AND path = ? AND agent = ?').get(scope, heldElsewhere, agent)) q('INSERT INTO waiters(scope, path, agent, job, task, project, at, role, engine, title, auto, wants, boot) VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?)').run(scope, heldElsewhere, agent, nul(w.job), nul(w.task), nul(w.project), at, nul(w.role), nul(w.engine), nul(w.title), nul(w.wants), d.boot)
        continue
      }
      const save = ctx
      if (save) Object.assign(save, { who, auto: true, wants, needRead: new Set(wants.filter((p) => !d.knows(scope, p, who))) })
      const r = k.request(wants, leaseHolder(who), revs, revs)
      if (save) { delete save.who; delete save.auto; delete save.wants; delete save.needRead }
      if (!r.ok) {
        // Held elsewhere: the desk queued it there (asking to wait); it leaves this file's queue.
        q('DELETE FROM waiters WHERE scope = ? AND path = ? AND agent = ?').run(scope, rel, agent)
        if (r.why === 'held') q('UPDATE waiters SET auto = 1, wants = ? WHERE scope = ? AND path = ? AND agent = ?').run(JSON.stringify(wants), scope, r.path, agent)
        continue
      }
      // Its queue places for these files are done.
      for (const p of wants) q('DELETE FROM waiters WHERE scope = ? AND path = ? AND agent = ?').run(scope, p, agent)
      const granted = r.leases.map((l) => ({ path: l.path, fence: l.fence }))
      const h = holderOfWho(who)
      ctx?.after.push(() => {
        for (const g of granted) tell(agent, { kind: 'granted', path: g.path, fence: g.fence, at, by, read: reads.get(g.path) ?? null, now: nows.get(g.path) ?? null })
        d.event?.({ kind: 'files.reserved', scope, paths: granted.map((g) => g.path), holder: h, at })
        calls.get(agent)?.resolve(granted)
        d.waitChanged?.([agent])
      })
      taken = h
      break
    }
    // Everyone ahead of the one who got it (or the whole queue, when nobody asked to wait) is told it is free.
    for (const w of told) {
      q('DELETE FROM waiters WHERE scope = ? AND path = ? AND agent = ?').run(scope, rel, w.agent)
      ctx?.after.push(() => tell(String(w.agent), { kind: 'free', path: rel, at, by, taken }))
    }
  }

  // One decision, in one transaction, with the queues of every file it freed served before it commits. `only`: the
  // files it is about (the step path sweeps just those; null sweeps the whole folder).
  function run<T>(scope: number, at: number, fn: () => T, only: readonly string[] | null = null): T {
    const outer = ctx
    const c: Ctx = { scope, at, freed: new Set(), after: [] }
    ctx = c
    let out: T
    try {
      out = d.tx(() => {
        sweepTx(scope, at, only)
        const r = fn()
        for (let i = 0; i < 50 && c.freed.size; i++) {
          const rels = [...c.freed]
          c.freed.clear()
          for (const rel of rels) serveTx(scope, rel, at)
        }
        return r
      })
    } finally {
      ctx = outer
    }
    for (const f of c.after) try { f() } catch { /* news and events never undo a decision */ }
    return out
  }

  // ---- Waits that would never end (a circle of waits) ----

  // The agents of a task that wait for a file now (a hold for that task is theirs to take).
  const taskWaiters = (scope: number, task: string): string[] => [
    ...(q('SELECT DISTINCT agent FROM waiters WHERE scope = ? AND task = ? AND auto = 1').all(scope, task) as Row[]).map((r) => String(r.agent)),
    ...[...calls.entries()].filter(([, c]) => c.scope === scope && c.task === task).map(([a]) => a)
  ]
  // Whether the agents in `starts` wait, directly or through others, for a file `target` holds: through the files each
  // asked to wait for, to their holders (and, for a file held for a task, to that task's waiting agents).
  function waitsCircle(scope: number, starts: readonly string[], target: string): { waitsFor: string; yours: string } | null {
    const seen = new Set<string>()
    const stack: { agent: string; first: string | null }[] = starts.map((agent) => ({ agent, first: null }))
    while (stack.length) {
      const { agent, first } = stack.pop()!
      if (seen.has(agent)) continue
      seen.add(agent)
      const waits = q('SELECT path FROM waiters WHERE scope = ? AND agent = ? AND auto = 1').all(scope, agent) as Row[]
      const callRels = calls.get(agent)?.scope === scope ? calls.get(agent)!.rels : []
      for (const rel of new Set([...waits.map((w) => String(w.path)), ...callRels])) {
        const via = first ?? rel
        const live = liveRow(scope, rel)
        if (live) {
          if (String(live.agent) === target) return { waitsFor: via, yours: rel }
          stack.push({ agent: String(live.agent), first: via })
          continue
        }
        const hold = holdRow(scope, rel)
        if (hold?.task) for (const a of taskWaiters(scope, String(hold.task))) stack.push({ agent: a, first: via })
      }
    }
    return null
  }

  // ---- Deciding: an edit's automatic reservation (design 5.2) and files_reserve ----

  // `known` (C4, a submission): its copy's base stands for the read (the newer-revision check is the guard there).
  function decideTx(who: Who, scope: number, rels: readonly string[], o: { wait?: boolean; at: number; known?: (rel: string) => boolean }): Decision {
    const list = [...new Set(rels)]
    if (!list.length || list.length > RESERVE_MAX) return { ok: false, why: 'too-many' }
    const had: string[] = []
    const want: string[] = []
    const heldBy = new Map<string, Row>()
    for (const rel of list) {
      const live = liveRow(scope, rel)
      if (live && String(live.agent) === who.agent) {
        // Given to it while it waited, and changed meanwhile: read before entry, then it is simply its own.
        if (live.need_read) {
          const f = d.fileHere(scope, rel)
          if (!(o.known?.(rel) ?? d.knows(scope, rel, who))) {
            const read = d.readPos(scope, who.agent, rel)
            return read ? { ok: false, why: 'stale-read', path: rel, read, now: f.pos } : { ok: false, why: 'read-first', path: rel }
          }
          q('UPDATE reservations SET need_read = 0 WHERE scope = ? AND path = ? AND fence = ?').run(scope, rel, live.fence)
        }
        had.push(rel)
        continue
      }
      if (live) heldBy.set(rel, live)
      want.push(rel)
    }
    if (!want.length) return { ok: true, granted: [], had }
    // Late work: its own reservation on a file ended by something else, and it hasn't read the file since (FILES-024).
    for (const rel of want) {
      if (heldBy.has(rel)) continue
      const mine = q("SELECT * FROM reservations WHERE scope = ? AND path = ? AND agent = ? AND state != 'live' ORDER BY fence DESC LIMIT 1").get(scope, rel, who.agent) as Row | undefined
      if (mine && ENDED_BY_OTHERS.has(String(mine.ended_why)) && (d.lastReadAt(scope, who.agent, rel) ?? 0) <= Number(mine.ended_at)) {
        return { ok: false, why: 'ended', path: rel, fence: Number(mine.fence), endedAt: Number(mine.ended_at), endedWhy: String(mine.ended_why) }
      }
    }
    // Held for another task while it is picked back up (FILES-023): queued.
    const take: Row[] = []
    for (const rel of want) {
      const hold = heldBy.has(rel) ? undefined : holdRow(scope, rel)
      if (!hold) continue
      if (who.task && hold.task === who.task) { take.push(hold); continue }
      // Waiting for a file held for a task whose agents wait for a file this agent holds would never end.
      if (o.wait && hold.task) {
        const circle = waitsCircle(scope, taskWaiters(scope, String(hold.task)), who.agent)
        if (circle) return { ok: false, why: 'deadlock', path: rel, holder: holderOf(hold), waitsFor: circle.waitsFor, yours: circle.yours }
      }
      if (!q('SELECT 1 FROM waiters WHERE scope = ? AND path = ? AND agent = ?').get(scope, rel, who.agent)) {
        const last = Number((q('SELECT MAX(at) AS at FROM waiters WHERE scope = ? AND path = ?').get(scope, rel) as Row | undefined)?.at ?? 0)
        q('INSERT INTO waiters(scope, path, agent, job, task, project, at, role, engine, title, auto, wants, boot) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
          scope, rel, who.agent, nul(who.job), nul(who.task), who.project, Math.max(o.at, last + 1), who.role, nul(who.engine), nul(who.taskTitle), o.wait ? 1 : 0, o.wait ? JSON.stringify(want) : null, d.boot)
      } else if (o.wait) q('UPDATE waiters SET auto = 1, wants = ? WHERE scope = ? AND path = ? AND agent = ?').run(JSON.stringify(want), scope, rel, who.agent)
      const place = waiterRows(scope, rel).findIndex((w) => String(w.agent) === who.agent) + 1
      return { ok: false, why: 'hold', path: rel, holder: { ...holderOf(hold), agent: String(hold.agent) }, until: Number(hold.expires_at), place }
    }
    // Held by someone else: a wait that would close a circle is refused (never queued); otherwise queued.
    const first = want.find((rel) => heldBy.has(rel))
    if (first) {
      const holder = heldBy.get(first)!
      if (o.wait) {
        const circle = waitsCircle(scope, [String(holder.agent)], who.agent)
        if (circle) return { ok: false, why: 'deadlock', path: first, holder: holderOf(holder), waitsFor: circle.waitsFor, yours: circle.yours }
      }
      // Queued on that file only (the desk's queue, in arrival order), remembering the whole set it wants.
      const c = ctx!
      Object.assign(c, { who, auto: !!o.wait, wants: want })
      const r = deskOf(scope).request([first], leaseHolder(who), { [first]: 0 }, { [first]: 0 })
      delete c.who; delete c.auto; delete c.wants
      if (!r.ok && r.why === 'held') return { ok: false, why: 'held', path: first, holder: holderOf(holder), until: deadline(holder, o.at), place: r.place }
      // (It ran out in this very moment: given back, and decided below like a free file.)
      if (r.ok) for (const l of r.leases) { const g = liveRow(scope, l.path); if (g) q("UPDATE reservations SET state = 'ended', ended_at = ?, ended_why = 'released' WHERE scope = ? AND path = ? AND fence = ?").run(o.at, scope, l.path, g.fence) }
    }
    // Read before entry: an existing file's current version (a new file needs no read).
    const revs: Record<string, number> = {}
    for (const rel of want) {
      const f = d.fileHere(scope, rel)
      const cur = f.exists && !f.deleted ? posKey(f.pos) : 0
      if (f.exists && !f.deleted && !(o.known?.(rel) ?? d.knows(scope, rel, who))) {
        const read = d.readPos(scope, who.agent, rel)
        return read ? { ok: false, why: 'stale-read', path: rel, read, now: f.pos } : { ok: false, why: 'read-first', path: rel }
      }
      revs[rel] = cur
    }
    for (const h of take) q("UPDATE reservations SET state = 'ended', ended_at = ?, ended_why = 'taken' WHERE scope = ? AND path = ? AND fence = ?").run(o.at, scope, h.path, h.fence)
    const c = ctx!
    Object.assign(c, { who })
    const r = deskOf(scope).request(want, leaseHolder(who), revs, revs)
    delete c.who
    if (!r.ok) {
      if (r.why === 'held') {
        const h = liveRow(scope, r.path)
        return { ok: false, why: 'held', path: r.path, holder: h ? holderOf(h) : { agent: r.heldBy.agent, project: r.heldBy.peer }, until: r.expiresAt, place: r.place }
      }
      return { ok: false, why: 'too-many' }
    }
    const granted = r.leases.map((l) => ({ path: l.path, fence: l.fence }))
    // Its queue places for these files are done.
    for (const g of granted) q('DELETE FROM waiters WHERE scope = ? AND path = ? AND agent = ?').run(scope, g.path, who.agent)
    const h = holderOfWho(who)
    c.after.push(() => d.event?.({ kind: 'files.reserved', scope, paths: granted.map((g) => g.path), holder: h, at: o.at }))
    return { ok: true, granted, had }
  }

  return {
    // Reserve files for `who` (an edit's automatic reservation, or files_reserve): all or nothing.
    decide(who: Who, scope: number, rels: readonly string[], o: { wait?: boolean; at?: number; known?: (rel: string) => boolean } = {}): Decision {
      const at = o.at ?? d.now()
      signs.set(who.agent, Math.max(signs.get(who.agent) ?? 0, at))
      return run(scope, at, () => decideTx(who, scope, rels, { ...o, at }), [...new Set(rels)])
    },

    // The cheap look an edit makes first, read only: does `who` hold this file now (from this run of Evani.App)?
    holds(who: Who, scope: number, rel: string, at = d.now()): boolean {
      const r = liveRow(scope, rel)
      return !!r && String(r.agent) === who.agent && String(r.boot ?? '') === d.boot && !r.need_read && deadline(r, at) > at
    },

    // Give files back (files_release; C4's acceptance with why 'accepted'). `rels` null: all it holds in the folder.
    release(who: Who, scope: number, rels: readonly string[] | null, why: 'released' | 'accepted' = 'released', at = d.now()): string[] {
      return run(scope, at, () => {
        const rows = (rels ? rels.map((rel) => liveRow(scope, rel)).filter((r): r is Row => !!r) : (q("SELECT * FROM reservations WHERE scope = ? AND state = 'live' AND agent = ?").all(scope, who.agent) as Row[])).filter((r) => String(r.agent) === who.agent)
        for (const r of rows) endTx(r, why, at)
        // And the queues it stood in for those files (it no longer wants them).
        for (const rel of rels ?? []) q('DELETE FROM waiters WHERE scope = ? AND path = ? AND agent = ?').run(scope, rel, who.agent)
        return rows.map((r) => String(r.path))
      }, rels ? [...new Set(rels)] : null)
    },

    // A change to a file not made by its holder (design 8.3): made outside Evani.App, or by a command another agent ran,
    // cancels its reservation; the holder is told why at its next step. Called inside the record's transaction.
    changedTx(scope: number, rel: string, by: Who, kind: string, at: number): void {
      const outside = by.role === 'outside' || kind === 'outside' || kind === 'commit'
      if (!outside && kind !== 'shell') return
      const r = liveRow(scope, rel)
      if (!r || String(r.agent) === by.agent) return
      run(scope, at, () => { const live = liveRow(scope, rel); if (live && String(live.agent) !== by.agent) endTx(live, outside ? 'outside' : 'command', at) }, [rel])
    },

    // An agent ended (the S0 record's agent.ended): its reservations become holds for its task, at once.
    endAgent(agent: string, at = d.now()): number {
      const scopes = (q("SELECT DISTINCT scope FROM reservations WHERE agent = ? AND state = 'live' UNION SELECT DISTINCT scope FROM waiters WHERE agent = ?").all(agent, agent) as Row[]).map((r) => Number(r.scope))
      const n = Number((q("SELECT COUNT(*) AS n FROM reservations WHERE agent = ? AND state = 'live'").get(agent) as Row).n)
      for (const scope of scopes) run(scope, at, () => {
        for (const r of q("SELECT * FROM reservations WHERE scope = ? AND agent = ? AND state = 'live'").all(scope, agent) as Row[]) holdTx(r, 'agent', at)
        for (const w of q('SELECT * FROM waiters WHERE scope = ? AND agent = ?').all(scope, agent) as Row[]) waiterGoneTx(w)
        ctx?.after.push(() => d.waitChanged?.([agent]))
      })
      return n
    },

    // A task ended (done, failed or stopped): its reservations, holds and queue places end.
    endTask(taskId: string, at = d.now()): number {
      const scopes = (q("SELECT DISTINCT scope FROM reservations WHERE task = ? AND state IN ('live', 'task-hold') UNION SELECT DISTINCT scope FROM waiters WHERE task = ?").all(taskId, taskId) as Row[]).map((r) => Number(r.scope))
      let n = 0
      for (const scope of scopes) run(scope, at, () => {
        for (const r of q("SELECT * FROM reservations WHERE scope = ? AND task = ? AND state IN ('live', 'task-hold')").all(scope, taskId) as Row[]) { endTx(r, 'task', at); n++ }
        for (const w of q('SELECT * FROM waiters WHERE scope = ? AND task = ?').all(scope, taskId) as Row[]) {
          q('DELETE FROM waiters WHERE scope = ? AND path = ? AND agent = ?').run(scope, w.path, w.agent)
          calls.get(String(w.agent))?.resolve([])
        }
      })
      return n
    },

    // Every folder with reservations, holds or queues: everything due (settle, every minute; at start-up).
    sweepAll(at = d.now()): void {
      for (const r of q("SELECT DISTINCT scope FROM reservations WHERE state IN ('live', 'task-hold') UNION SELECT DISTINCT scope FROM waiters").all() as Row[]) run(Number(r.scope), at, () => {})
      // Life signs saved, so an idle time survives a close and open within one run.
      d.tx(() => {
        for (const r of q("SELECT * FROM reservations WHERE state = 'live' AND boot = ?").all(d.boot) as Row[]) {
          const until = deadline(r, at)
          if (until > Number(r.expires_at)) q('UPDATE reservations SET expires_at = ? WHERE scope = ? AND path = ? AND fence = ?').run(until, r.scope, r.path, r.fence)
        }
      })
    },

    // C4's check of a fence a submission carries (design 7.2 step 3): live and its own, or why not.
    fenceCheck(scope: number, rel: string, agent: string, fence: number, at = d.now()): { ok: true } | { ok: false; why: 'ended' | 'none' | 'not-yours'; endedAt?: number; endedWhy?: string } {
      return run(scope, at, () => {
        const r = q('SELECT * FROM reservations WHERE scope = ? AND path = ? AND fence = ?').get(scope, rel, fence) as Row | undefined
        if (!r) return { ok: false as const, why: 'none' as const }
        if (String(r.agent) !== agent) return { ok: false as const, why: 'not-yours' as const }
        if (r.state !== 'live') return { ok: false as const, why: 'ended' as const, endedAt: Number(r.ended_at), endedWhy: String(r.ended_why ?? '') }
        return { ok: true as const }
      }, [rel])
    },

    // ---- Life signs ----
    alive(agent: string, at = d.now()): void {
      signs.set(agent, Math.max(signs.get(agent) ?? 0, at))
      if (signs.size > 5000) for (const k of [...signs.keys()].slice(0, 2500)) signs.delete(k)
    },
    stepOpen(id: string, agent: string, at = d.now()): void {
      open.set(id, { agent, at })
      const mine = openBy.get(agent) ?? new Set<string>()
      mine.add(id)
      openBy.set(agent, mine)
      if (open.size > 2000) for (const [k, s] of open) if (at - s.at > OPEN_STEP_MAX_MS) { open.delete(k); openBy.get(s.agent)?.delete(k) }
    },
    stepClosed(id: string, at = d.now()): void {
      const s = open.get(id)
      if (!s) return
      open.delete(id)
      const mine = openBy.get(s.agent)
      mine?.delete(id)
      if (mine && !mine.size) openBy.delete(s.agent)
      signs.set(s.agent, Math.max(signs.get(s.agent) ?? 0, at))
    },

    // ---- News for its next step ----
    news(agent: string): { ids: number[]; items: ReserveNews[] } {
      const list = news.get(agent) ?? []
      return { ids: list.map((x) => x.id), items: list.map((x) => x.item) }
    },
    told(agent: string, ids: readonly number[]): void {
      const list = news.get(agent)
      if (!list) return
      const gone = new Set(ids)
      const left = list.filter((x) => !gone.has(x.id))
      if (left.length) news.set(agent, left)
      else news.delete(agent)
    },

    // ---- files_reserve with wait: the call waits for the grant (at most `ms`), as a Stage 5 wait ----
    waitFor(who: Who, scope: number, rels: readonly string[], ms: number, signal?: AbortSignal): Promise<Granted[] | null> {
      return new Promise((resolve) => {
        let done = false
        const finish = (g: Granted[] | null) => {
          if (done) return
          done = true
          clearTimeout(timer)
          if (calls.get(who.agent)?.resolve === call.resolve) calls.delete(who.agent)
          d.waitChanged?.([who.agent])
          resolve(g)
        }
        const call: Call = { scope, rels: [...rels], task: who.task ?? null, resolve: (g) => finish(g.length ? g : null) }
        calls.get(who.agent)?.resolve([])
        calls.set(who.agent, call)
        const timer = setTimeout(() => finish(null), Math.max(0, ms))
        timer.unref?.()
        signal?.addEventListener('abort', () => finish(null), { once: true })
        d.waitChanged?.([who.agent])
      })
    },
    // What a helper waits for in the file record now, for S1's wait desk: its open call, or its task's turn in a queue
    // after its session ended. null: it waits for no file.
    fileWait(agent: string, task?: string | null, label?: (h: Holder) => string | null): WaitFor | null {
      const call = calls.get(agent)
      let scope: number | null = null
      let rel: string | null = null
      if (call) {
        scope = call.scope
        rel = call.rels.find((p) => !!liveRow(call.scope, p) || !!holdRow(call.scope, p)) ?? call.rels[0] ?? null
      } else if (task) {
        const w = q('SELECT scope, path FROM waiters WHERE agent = ? AND auto = 1 ORDER BY at LIMIT 1').get(taskAgent(task)) as Row | undefined
        if (w) { scope = Number(w.scope); rel = String(w.path) }
      }
      if (scope === null || !rel) return null
      const h = liveRow(scope, rel) ?? holdRow(scope, rel)
      const by = h ? label?.(holderOf(h)) ?? null : null
      return { kind: 'slot', what: 'file', name: fileWaitName(rel), ...(by ? { by } : {}) }
    },
    waiting: (agent: string): boolean => calls.has(agent),

    // ---- Reading: who has which file (files_status, the digest) ----
    holderOf(scope: number, rel: string, at = d.now()): (Holder & { fence: number; until: number; state: 'live' | 'task-hold'; queue: number }) | null {
      const r = liveRow(scope, rel) ?? holdRow(scope, rel)
      if (!r) return null
      const live = r.state === 'live'
      if (live ? deadline(r, at) <= at || String(r.boot ?? '') !== d.boot : Number(r.expires_at) <= at) return null
      return { ...holderOf(r), fence: Number(r.fence), until: live ? deadline(r, at) : Number(r.expires_at), state: live ? 'live' : 'task-hold', queue: waiterRows(scope, rel).length }
    },
    reservedIn(scope: number, at = d.now()): (Holder & { path: string; fence: number; until: number })[] {
      return (q("SELECT * FROM reservations WHERE scope = ? AND state = 'live' AND boot = ? ORDER BY granted_at DESC LIMIT 200").all(scope, d.boot) as Row[])
        .filter((r) => deadline(r, at) > at)
        .map((r) => ({ ...holderOf(r), path: String(r.path), fence: Number(r.fence), until: deadline(r, at) }))
    },
    queuePlace(scope: number, rel: string, agent: string): number {
      return waiterRows(scope, rel).findIndex((w) => String(w.agent) === agent) + 1
    },
    // C6 (the owner's view): every file held in a folder now, a live reservation of this run or a hold kept for a task
    // whose agent ended, with when it was granted and how many wait for it. Read only (no sweep, nothing written).
    // `project`: only those held for that project's jobs (a job row's files).
    heldIn(scope: number, at = d.now(), o: { project?: string; max?: number } = {}): (Holder & { path: string; fence: number; since: number; until: number; kept: boolean; waiting: number })[] {
      // Only the columns a holder, its time and its state need (a look over hundreds of rows).
      const cols = 'path, fence, agent, project, role, engine, job, task, title, granted_at, expires_at, state, boot'
      const rows = (o.project !== undefined
        ? q(`SELECT ${cols} FROM reservations WHERE scope = ? AND state IN ('live', 'task-hold') AND project = ? ORDER BY granted_at DESC LIMIT ?`).all(scope, o.project, o.max ?? 400)
        : q(`SELECT ${cols} FROM reservations WHERE scope = ? AND state IN ('live', 'task-hold') ORDER BY granted_at DESC LIMIT ?`).all(scope, o.max ?? 400)) as Row[]
      const out: (Holder & { path: string; fence: number; since: number; until: number; kept: boolean; waiting: number })[] = []
      let waits: Map<string, number> | null = null
      for (const r of rows) {
        const live = r.state === 'live'
        const until = live ? deadline(r, at) : Number(r.expires_at)
        if (until <= at || (live && String(r.boot ?? '') !== d.boot)) continue
        waits ??= new Map((q('SELECT path, COUNT(*) AS n FROM waiters WHERE scope = ? GROUP BY path').all(scope) as Row[]).map((w) => [String(w.path), Number(w.n)]))
        out.push({ ...holderOf(r), path: String(r.path), fence: Number(r.fence), since: Number(r.granted_at), until, kept: !live, waiting: waits.get(String(r.path)) ?? 0 })
      }
      return out
    }
  }
}
export type Reservations = ReturnType<typeof createReservations>
