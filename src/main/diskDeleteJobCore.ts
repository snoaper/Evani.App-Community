// The Disk clean-up delete as a background job that the MAIN PROCESS owns (docs/disk-cleanup.md, "The delete is a
// job"). The tab only starts it, watches it and can ask it to stop:
//
//   - One job at a time. Pressing the confirm again, reopening the tab or another window while it runs joins the job
//     that is running (it is never started twice); the tab, a project switch or a window reload changes nothing about it.
//   - It deletes ONLY what was ticked: each project's own preview and ticked ids go to the same remove that the
//     tab always used (diskCleanCore.ts remove), so every per-item delete-time check runs exactly as before, for every
//     item, including branchSavedRefusal for a working copy, and every item is written to "Recently removed" before it goes.
//     This file counts items as they end (diskRemoveHooks.ts); it never decides, skips or adds a check.
//   - Progress goes out at most 4 times a second. The PC's busyness lowers how many file operations run at once.
//   - Cancel: the items being worked on finish, nothing new begins, and what was removed is reported.
//   - A thing that can't be deleted (locked, a path too long) is recorded and the job carries on.
//   - Quit mid-delete: the job is written down as it goes, so the next start shows it as "interrupted: N items left".
//     Nothing resumes by itself; the owner ticks and confirms again from a fresh check.
//
// Pure apart from the file it keeps its state in (`file`); the app's parts come in through `deps`.

import fs from 'node:fs'
import path from 'node:path'
import { JOB_LIST_MAX, isLive, type DeleteJobPick, type DeleteJobProject, type DeleteJobView } from '../shared/diskDeleteJob'
import type { DeleteAnswer } from '../shared/diskRetention'
import type { RemoveHooks } from './diskRemoveHooks'

export interface DeleteJobDeps {
  /** One project's removal of its ticked ids (diskCleanCore.ts remove), with the job's progress hooks. */
  remove: (projectId: string, scanId: string, ids: string[], hooks: RemoveHooks) => Promise<DeleteAnswer>
  /** The sizes of the ticked items as that project's preview measured them (for the percentage). */
  sizes: (projectId: string, scanId: string, ids: readonly string[]) => Map<string, number>
  /** Before the first project (the jobs are read again). */
  prepare?: () => Promise<void>
  /** After the job: the projects whose delete ran, to look at again (their previews are used up). */
  after?: (projectIds: string[]) => void
  now?: () => number
  /** Where the job writes itself down while it runs (so a quit shows as "interrupted"). Null: nowhere. */
  file?: string | null
  /** The view as it changes, at most `throttleMs` apart; null when it was dismissed. */
  emit?: (view: DeleteJobView | null) => void
  throttleMs?: number
  /** How busy the PC is, 0..1 (null: unknown): over about 80% the job does fewer file operations at once. */
  cpu?: () => number | null
  setGate?: (n: number) => void
  log?: (line: string) => void
}

export type StartAnswer = { ok: true; started: boolean; view: DeleteJobView } | { ok: false; reason: string }

export const EVERY_MS = 4 // (emits per second at most: 250 ms apart)
const SAVE_EVERY_MS = 2_000
const FAILED = /^Couldn[’']t delete/

const lastParts = (id: string): string => id.split('/').slice(-3).join('/')

export function createDeleteJob(deps: DeleteJobDeps) {
  const now = deps.now ?? Date.now
  const throttle = deps.throttleMs ?? Math.round(1000 / EVERY_MS)
  let view: DeleteJobView | null = null
  let cancelled = false
  let running: Promise<void> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastEmit = 0
  let lastSave = 0
  let sizes = new Map<string, number>()
  // (After the state above: reading the saved job may write it back as "interrupted".)
  view = readSaved()

  // ---- the file ----
  function readSaved(): DeleteJobView | null {
    if (!deps.file) return null
    try {
      const v = JSON.parse(fs.readFileSync(deps.file, 'utf8')) as { view?: DeleteJobView }
      const saved = v?.view
      if (!saved || typeof saved.id !== 'string') return null
      if (isLive(saved)) {
        // It was running when the app closed: it never ended. Nothing resumes by itself.
        const ended = Math.max(saved.startedAt, saved.at)
        const out: DeleteJobView = { ...saved, state: 'interrupted', endedAt: ended, at: ended, current: null, notBegun: Math.max(0, saved.items - saved.done) }
        out.projects = out.projects.map((p) => (p.state === 'running' || p.state === 'waiting' ? { ...p, state: 'waiting' } : p))
        save(out, true)
        return out
      }
      return saved
    } catch {
      return null
    }
  }
  function save(v: DeleteJobView | null, force = false): void {
    if (!deps.file) return
    const t = now()
    if (!force && t - lastSave < SAVE_EVERY_MS) return
    lastSave = t
    try {
      fs.mkdirSync(path.dirname(deps.file), { recursive: true })
      if (!v) {
        fs.rmSync(deps.file, { force: true })
        return
      }
      const tmp = `${deps.file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, view: v }))
      fs.renameSync(tmp, deps.file)
    } catch {
      // The job goes on; only a quit mid-way would then not be remembered.
    }
  }

  // ---- telling the window ----
  const snapshot = (): DeleteJobView | null => (view ? { ...view, at: now(), projects: view.projects.map((p) => ({ ...p })), leftList: [...view.leftList], failedList: [...view.failedList], refused: [...view.refused], space: view.space.map((s) => ({ ...s })) } : null)
  function changed(force = false): void {
    if (view) view.at = now()
    save(view, force)
    const t = now()
    if (force || t - lastEmit >= throttle) {
      if (timer) clearTimeout(timer)
      timer = null
      lastEmit = t
      deps.emit?.(snapshot())
      return
    }
    if (!timer) {
      timer = setTimeout(() => {
        timer = null
        lastEmit = now()
        deps.emit?.(snapshot())
      }, Math.max(1, throttle - (t - lastEmit)))
      timer.unref?.()
    }
  }

  // ---- counting ----
  const moved = (): void => {
    if (view) view.progressAt = now()
  }
  function ended(p: DeleteJobProject, project: string, id: string, e: { deleted: boolean; bytes: number; why?: string }): void {
    const v = view!
    moved()
    v.done++
    p.done++
    if (e.deleted) {
      v.deleted++
      v.freed += e.bytes
      v.bytesDone += e.bytes
    } else {
      v.bytesDone += sizes.get(id) ?? 0
      v.freed += e.bytes // (what went of it all the same: a folder whose reference pictures stay)
      const entry = { projectId: p.projectId, name: project, id, why: e.why ?? 'Left as it was' }
      if (FAILED.test(entry.why)) {
        v.failed++
        if (v.failedList.length < JOB_LIST_MAX) v.failedList.push(entry)
      } else {
        v.left++
        if (v.leftList.length < JOB_LIST_MAX) v.leftList.push(entry)
      }
    }
    changed()
  }

  async function run(picks: DeleteJobPick[]): Promise<void> {
    const v = view!
    const adapt = deps.cpu && deps.setGate ? setInterval(() => {
      const c = deps.cpu!()
      if (c === null) return
      deps.setGate!(c >= 0.8 ? 2 : c >= 0.65 ? 4 : 8)
    }, 1000) : null
    adapt?.unref?.()
    const ranOn: string[] = []
    try {
      try {
        await deps.prepare?.()
      } catch (e) {
        deps.log?.(`disk delete job: reading the jobs failed (${(e as Error)?.message ?? e})`)
      }
      for (const pick of picks) {
        const p = v.projects.find((x) => x.projectId === pick.projectId)!
        if (cancelled) break
        p.state = 'running'
        sizes = deps.sizes(pick.projectId, pick.scanId, pick.ids)
        const seen = new Set<string>()
        const hooks: RemoveHooks = {
          start: (id) => {
            v.current = { project: pick.name, item: lastParts(id) }
            moved()
            changed()
          },
          file: () => {
            v.files = (v.files ?? 0) + 1
            moved()
            changed()
          },
          item: (e) => {
            if (seen.has(e.id)) return
            seen.add(e.id)
            ended(p, pick.name, e.id, e)
          },
          stop: () => cancelled
        }
        try {
          const a = await deps.remove(pick.projectId, pick.scanId, pick.ids, hooks)
          if (!a.ok) {
            p.state = 'refused'
            p.reason = a.reason
            v.refused.push({ name: pick.name, reason: a.reason })
            v.done += pick.ids.length - p.done
            v.left += pick.ids.length - p.done
            v.bytesDone += [...pick.ids].reduce((n, id) => (seen.has(id) ? n : n + (sizes.get(id) ?? 0)), 0)
            p.done = pick.ids.length
            continue
          }
          // What the remover handed back that no hook told (an item held by a job, a whole batch refused): counted now.
          for (const d of a.result.deleted) if (!seen.has(d.id)) hooks.item!({ id: d.id, deleted: true, bytes: d.bytes })
          for (const s of a.result.skipped) if (!seen.has(s.id)) hooks.item!({ id: s.id, deleted: false, bytes: 0, why: s.why })
          const sp = a.result.space
          if (sp) {
            const same = v.space.find((x) => x.volume === sp.volume)
            if (same) same.after = sp.after
            else v.space.push({ ...sp })
          }
          p.state = 'done'
          ranOn.push(pick.projectId)
        } catch (e) {
          p.state = 'refused'
          p.reason = `Nothing more was deleted there (${(e as Error)?.message ?? e})`
          v.refused.push({ name: pick.name, reason: p.reason })
          v.done += pick.ids.length - p.done // (what it did not report is counted as left: the reason is in `refused`)
          v.left += pick.ids.length - p.done
          p.done = pick.ids.length
          ranOn.push(pick.projectId) // (some of it may have gone: look again)
        }
        v.current = null
        changed()
      }
    } finally {
      if (adapt) clearInterval(adapt)
      deps.setGate?.(8)
      v.current = null
      v.endedAt = now()
      v.state = cancelled ? 'cancelled' : 'done'
      v.notBegun = cancelled ? Math.max(0, v.items - v.done) : 0
      deps.log?.(`disk delete job: ${v.state}: removed ${v.deleted}, freed ${v.freed} bytes, left ${v.left}, failed ${v.failed}, not begun ${v.notBegun}`)
      changed(true)
      try {
        deps.after?.(ranOn)
      } catch {
        // (looking again is only a refresh)
      }
    }
  }

  return {
    /** Start the delete of these ticks. Only with the owner's own confirm. A job already running is joined, not repeated. */
    start(picks: readonly DeleteJobPick[], confirmed: unknown): StartAnswer {
      if (confirmed !== true) return { ok: false, reason: 'Nothing was deleted: it needs your confirmation first.' }
      if (isLive(view)) return { ok: true, started: false, view: snapshot()! }
      const use = ((Array.isArray(picks) ? picks : []) as DeleteJobPick[])
        .filter((p) => p && typeof p.projectId === 'string' && typeof p.scanId === 'string' && Array.isArray(p.ids) && p.ids.length > 0)
        .map((p) => ({ projectId: p.projectId, name: String(p.name ?? p.projectId), scanId: p.scanId, ids: [...new Set(p.ids.map(String))] }))
      if (!use.length) return { ok: false, reason: 'Nothing was deleted: nothing was ticked.' }
      cancelled = false
      const t = now()
      const items = use.reduce((n, p) => n + p.ids.length, 0)
      let bytes = 0
      for (const p of use) for (const b of deps.sizes(p.projectId, p.scanId, p.ids).values()) bytes += b
      view = {
        id: `${t}-${Math.random().toString(36).slice(2, 8)}`,
        state: 'running',
        startedAt: t,
        endedAt: null,
        at: t,
        items,
        done: 0,
        deleted: 0,
        left: 0,
        failed: 0,
        bytes,
        bytesDone: 0,
        freed: 0,
        current: null,
        projects: use.map((p) => ({ projectId: p.projectId, name: p.name, items: p.ids.length, done: 0, state: 'waiting' as const })),
        leftList: [],
        failedList: [],
        refused: [],
        space: [],
        notBegun: 0,
        files: 0,
        progressAt: t
      }
      changed(true)
      running = run(use).catch((e) => deps.log?.(`disk delete job: stopped by an error (${(e as Error)?.message ?? e})`)).finally(() => {
        running = null
      })
      return { ok: true, started: true, view: snapshot()! }
    },
    status: (): DeleteJobView | null => snapshot(),
    /** Stop after the items being worked on; a no-op when nothing runs. */
    cancel(): boolean {
      if (!isLive(view) || cancelled) return false
      cancelled = true
      view!.state = 'cancelling'
      changed(true)
      return true
    },
    /** Clear a finished, stopped or interrupted job's summary. A running job is never dismissed. */
    dismiss(): boolean {
      if (isLive(view)) return false
      view = null
      save(null, true)
      deps.emit?.(null)
      return true
    },
    /** Resolves when the running job ended (tests; the app never waits). */
    idle: (): Promise<void> => running ?? Promise.resolve()
  }
}

export type DeleteJob = ReturnType<typeof createDeleteJob>
