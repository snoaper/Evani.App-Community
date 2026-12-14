// The owner's view of the shared file record (Stage 5b, step C6: docs/refactor/stage5b-file-coordination.md 9, 12.2;
// spec docs/spec/files.md FILES-016): who has each file reserved, who is changing it, its revision, the helpers' own
// copies, on the Files tab; and the files each job holds, on its row on the Threads tab.
//
// This file decides what rides along and when it is looked at again; the record answers (fileDeskCore.ts viewOf,
// jobFilesOf) and fileDesk.ts wires it to the app. Behind Stage 2's switch files.view (under files.coordination):
//   off     nothing is worked out, nothing rides along: the Files tab and the job rows are today's exactly
//   shadow  (the default) the view of every open Files tab, and the job rows' files, are worked out as "on" would and
//           a line logged when what they would show changes (counts only: never a path, a name or a task's words);
//           nothing is shown
//   on      the Files tab's update carries its view (FileActivityView.desk) and the activity's job views carry each
//           job's files (ActivityJobs.files); both are looked at again a moment after the record changes
// Never on a step's path: the record only says "changed" after a commit (DeskDeps.changed), and the look happens on a
// timer. No Electron, no files: tests/fileView.test.mjs drives it with a fake clock.

import type { FileDeskView, JobFiles } from '../shared/fileDesk'

export type ViewMode = 'off' | 'shadow' | 'on'

export const VIEW_SETTLE_MS = 300 // the record changed: the open tabs and the job rows are looked at again this much later
export const VIEW_STALE_MS = 5_000 // a view older than this is looked at again when asked (a reservation's time runs out)
export const ROWS_STALE_MS = 2_000 // the job rows' files: worked out again at most this often while nothing changes

export interface DeskViewsDeps {
  mode(): ViewMode
  view(projectId: string): Promise<FileDeskView | null> // the record's view of the project's folder (null: none yet)
  jobFiles(projectId: string): Map<string, JobFiles> | null // job id → the files it holds (synchronous)
  watched(): Iterable<string> // projects whose Files tab is open
  nudgeTab(projectId: string): void // the Files tab's next update now
  nudgeRows(projectId: string): void // the project's next activity update now (its job rows)
  log(line: Record<string, unknown>): void // logs/files-shadow.jsonl
  now?(): number
  setTimer?(fn: () => void, ms: number): unknown
}

interface TabState { view: FileDeskView | null; key: string; at: number; asking: Promise<void> | null; logged: string; shownIn: ViewMode }
interface RowState { files: Record<string, JobFiles>; key: string; at: number; logged: string }

// A view's identity for "did it change": its files, marks and copies (not the moment it was made).
const viewKey = (v: FileDeskView | null): string => (v ? JSON.stringify([v.files, v.more, v.copies, v.reserving]) : '')
// The shadow's counts: what it would show, never which files or whose.
const viewCounts = (v: FileDeskView | null) => ({
  files: v?.files.length ?? 0,
  reserved: v?.files.filter((f) => f.reserved && !f.reserved.kept).length ?? 0,
  kept: v?.files.filter((f) => f.reserved?.kept).length ?? 0,
  changing: v?.files.filter((f) => f.changing).length ?? 0,
  more: v?.more ?? 0,
  copies: v?.copies.length ?? 0
})

export function createDeskViews(d: DeskViewsDeps) {
  const now = d.now ?? Date.now
  const later = d.setTimer ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t })
  const tabs = new Map<string, TabState>()
  const rows = new Map<string, RowState>()
  let pending = false
  let lastMode: ViewMode | null = null

  // Look at one project's view again; tell its tab when what it shows changed (on), or log it (shadow).
  function ask(projectId: string): Promise<void> {
    let s = tabs.get(projectId)
    if (!s) tabs.set(projectId, (s = { view: null, key: '', at: 0, asking: null, logged: '', shownIn: 'off' }))
    if (s.asking) return s.asking
    const st = s
    st.asking = (async () => {
      let v: FileDeskView | null = null
      try { v = await d.view(projectId) } catch { v = null }
      const mode = d.mode()
      const key = viewKey(v)
      // Told when what it shows changed, or the switch was turned on since its tab last heard.
      const changed = key !== st.key || (mode === 'on' && st.shownIn !== 'on')
      Object.assign(st, { view: v, key, at: now(), shownIn: mode })
      if (mode === 'on' && changed) d.nudgeTab(projectId)
      if (mode === 'shadow') {
        const counts = viewCounts(v)
        const line = JSON.stringify(counts)
        if (line !== st.logged) {
          st.logged = line
          d.log({ step: 'view', today: 'not shown', would: counts })
        }
      }
    })().finally(() => { st.asking = null })
    return st.asking
  }

  function rowsNow(projectId: string): RowState {
    let s = rows.get(projectId)
    if (s && now() - s.at < ROWS_STALE_MS) return s
    let files: Record<string, JobFiles> = {}
    try { files = Object.fromEntries(d.jobFiles(projectId) ?? []) } catch { files = {} }
    const key = JSON.stringify(files)
    s = { files, key, at: now(), logged: s?.logged ?? '' }
    rows.set(projectId, s)
    return s
  }

  return {
    // What rides on the Files tab's update: its view (on only). Asked again when stale; the answer comes with the
    // next update (the tab is told).
    tab(projectId: string): FileDeskView | undefined {
      const mode = d.mode()
      if (mode === 'off') return undefined
      const s = tabs.get(projectId)
      if (!s || now() - s.at > VIEW_STALE_MS) void ask(projectId)
      return mode === 'on' ? s?.view ?? undefined : undefined
    },
    // What rides on the activity's job views: each job's files (on only; jobs holding none are left out).
    rows(projectId: string): Record<string, JobFiles> | undefined {
      const mode = d.mode()
      if (mode === 'off') return undefined
      const s = rowsNow(projectId)
      if (mode === 'shadow') {
        const counts = { jobs: Object.keys(s.files).length, files: Object.values(s.files).reduce((n, j) => n + j.files.length + j.more, 0) }
        const line = JSON.stringify(counts)
        if (line !== s.logged) {
          s.logged = line
          d.log({ step: 'view-rows', today: 'not shown', would: counts })
        }
        return undefined
      }
      return Object.keys(s.files).length ? s.files : undefined
    },
    // The record changed: every open tab and every project whose rows were asked for are looked at again shortly.
    changed(): void {
      if (pending || d.mode() === 'off') return
      pending = true
      later(() => {
        pending = false
        if (d.mode() === 'off') return
        for (const p of d.watched()) void ask(p)
        for (const [p, old] of [...rows]) {
          rows.delete(p)
          const fresh = rowsNow(p)
          fresh.logged = old.logged
          if (d.mode() === 'on' && fresh.key !== old.key) d.nudgeRows(p)
        }
      }, VIEW_SETTLE_MS)
    },
    // A slow look (every few seconds while a Files tab is open): the switch turned (the tabs and rows hear it at once:
    // marks appear or go), and a stale view looked at again (a reservation's time running out writes nothing).
    tick(): void {
      const mode = d.mode()
      const turned = lastMode !== null && mode !== lastMode
      lastMode = mode
      if (mode === 'off') {
        if (turned) {
          for (const [p, s] of tabs) if (s.shownIn === 'on') { s.shownIn = 'off'; d.nudgeTab(p) }
          for (const p of rows.keys()) d.nudgeRows(p)
          rows.clear()
        }
        return
      }
      for (const p of d.watched()) {
        const s = tabs.get(p)
        if (turned || !s || now() - s.at > VIEW_STALE_MS) void ask(p)
      }
      if (turned) for (const p of [...rows.keys()]) { rows.delete(p); d.nudgeRows(p) }
    },
    // A tab closed: its view goes (the next open looks again).
    forget(projectId: string): void {
      tabs.delete(projectId)
    },
    // Tests and a support look: settle what is being asked now.
    async settle(): Promise<void> {
      await Promise.all([...tabs.values()].map((s) => s.asking).filter(Boolean))
    }
  }
}
export type DeskViews = ReturnType<typeof createDeskViews>
