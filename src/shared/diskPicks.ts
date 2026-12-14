// Disk clean-up across projects: what the owner ticked in several projects' lists (EVANI AI's all-projects view, in
// its tab and inline in its chat), deleted together after ONE confirm that shows what and how much.
//
// The ticks live only in the window: the owner ticks each project's items in EVANI AI's one list (DiskAllProjectsPanel.tsx), and
// this file adds them up. Deleting goes project by project through the
// existing delete (disk:delete → diskCleanCore.ts remove), which names that project's preview and is checked again
// item by item (in use, protected, outside its folders: left). No agent can tick or delete: the disk_scan tool only
// reads, and a delete needs the owner's own click on the confirm (see SAFE-25 and docs/disk-cleanup.md).
// Pure: no Node or React.

import { bytesText, type DeleteAnswer } from './diskRetention'
import { countOf } from './diskAll'
import { spaceText } from './diskTools'

export interface DiskPickItem {
  id: string // its id in that project's preview (what a delete names)
  label: string // short words for the confirm: the last parts of its path
  bytes: number
}

// One project's ticks, from one preview of it.
export interface DiskPick {
  projectId: string
  name: string
  scanId: string
  items: DiskPickItem[]
}

export type DiskPicks = Record<string, DiskPick> // by project id

// In the all-projects list every project's items sit together, so each is told apart by its project too: "<project>␟<id>"
// (a separator no path holds). Only the window uses it; a delete names the item's own id in its own project's preview.
const ACROSS_SEP = '␟'
export const acrossId = (projectId: string, id: string): string => `${projectId}${ACROSS_SEP}${id}`
export function splitAcrossId(id: string): { projectId: string; id: string } | null {
  const at = id.indexOf(ACROSS_SEP)
  return at < 0 ? null : { projectId: id.slice(0, at), id: id.slice(at + ACROSS_SEP.length) }
}
// An item's own id, whichever list it is in.
export const ownId = (id: string): string => splitAcrossId(id)?.id ?? id

// The ticks of the all-projects list, by project (each from that project's preview), for one confirm across them.
export function picksFrom(ticked: readonly { id: string; bytes: number }[], project: (projectId: string) => { name: string; scanId: string } | undefined): DiskPick[] {
  const by = new Map<string, DiskPick>()
  for (const t of ticked) {
    const at = splitAcrossId(t.id)
    const p = at && project(at.projectId)
    if (!at || !p) continue
    const pick = by.get(at.projectId) ?? { projectId: at.projectId, name: p.name, scanId: p.scanId, items: [] }
    pick.items.push({ id: at.id, label: pickLabel(at.id), bytes: t.bytes })
    by.set(at.projectId, pick)
  }
  return picksList(Object.fromEntries(by))
}

// "screenshots/run-12", or the item's id when it is short.
export function pickLabel(id: string): string {
  const parts = id.split(/[\\/]+/).filter(Boolean)
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : parts.join('/') || id
}

// The projects with a tick, biggest first. A project whose preview has since changed (a new check) is left out:
// its ticks named the old list, so they no longer count. `current`: each project's preview now, when known.
export function picksList(picks: DiskPicks, current?: (projectId: string) => string | undefined): DiskPick[] {
  return Object.values(picks)
    .filter((p) => p.items.length > 0)
    .filter((p) => {
      const now = current?.(p.projectId)
      return now === undefined || now === p.scanId
    })
    .sort((a, b) => pickBytes(b) - pickBytes(a))
}

export const pickBytes = (p: Pick<DiskPick, 'items'>): number => p.items.reduce((n, i) => n + i.bytes, 0)

export interface PicksTotal {
  projects: number
  items: number
  bytes: number
}

export function picksTotal(list: readonly DiskPick[]): PicksTotal {
  return { projects: list.length, items: list.reduce((n, p) => n + p.items.length, 0), bytes: list.reduce((n, p) => n + pickBytes(p), 0) }
}

// "12 items in 3 projects, 4.2 GB"
export function picksText(t: PicksTotal): string {
  return `${countOf(t.items, 'item')} in ${countOf(t.projects, 'project')}, ${bytesText(t.bytes)}`
}

// One project's line in the confirm: "5 items, 2.1 GB: a, b, c and 2 more".
export function pickLine(p: DiskPick, show = 3): string {
  const names = p.items
    .slice()
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, show)
    .map((i) => i.label)
  const more = p.items.length - names.length
  return `${countOf(p.items.length, 'item')}, ${bytesText(pickBytes(p))}: ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

export interface AcrossResult {
  deleted: number
  freed: number
  skipped: { projectId: string; name: string; id: string; why: string }[] // left as they were (in use, protected…)
  refused: { projectId: string; name: string; reason: string }[] // a project where nothing was deleted, and why
  done: string[] // projects whose delete ran (their preview is used up: look again)
  // Each drive's free space measured before the first and after the last project's delete on it.
  space?: { volume: string; before: number; after: number }[]
}

// Delete every project's ticks, one project after another, through `del` (the app's disk:delete). Nothing happens
// unless `confirmed` is exactly true: the owner's own click on the confirm. Each project's delete names its own preview
// and checks every item again; one project's refusal never stops the others.
export async function deleteAcross(
  list: readonly DiskPick[],
  del: (projectId: string, scanId: string, ids: string[], confirmed: boolean) => Promise<DeleteAnswer>,
  confirmed: unknown
): Promise<AcrossResult> {
  const out: AcrossResult = { deleted: 0, freed: 0, skipped: [], refused: [], done: [] }
  if (confirmed !== true) {
    for (const p of list) out.refused.push({ projectId: p.projectId, name: p.name, reason: 'Nothing was deleted: it needs your confirmation first.' })
    return out
  }
  for (const p of list) {
    if (!p.items.length) continue
    try {
      const a = await del(p.projectId, p.scanId, p.items.map((i) => i.id), true)
      if (!a.ok) {
        out.refused.push({ projectId: p.projectId, name: p.name, reason: a.reason })
        continue
      }
      out.done.push(p.projectId)
      out.deleted += a.result.deleted.length
      out.freed += a.result.freed
      const sp = a.result.space
      if (sp) {
        out.space ??= []
        const same = out.space.find((x) => x.volume === sp.volume)
        if (same) same.after = sp.after
        else out.space.push({ ...sp })
      }
      for (const s of a.result.skipped) out.skipped.push({ projectId: p.projectId, name: p.name, id: s.id, why: s.why })
    } catch (e) {
      out.refused.push({ projectId: p.projectId, name: p.name, reason: `Nothing was deleted there (${(e as Error)?.message ?? e}).` })
    }
  }
  return out
}

// "Deleted 12 items and freed 4.2 GB. 1 left as it was: Gauntlet …/run (In use by a running program)."
export function acrossText(r: AcrossResult): string {
  const parts = [`Deleted ${countOf(r.deleted, 'item')} and freed ${bytesText(r.freed)}.`]
  if (r.skipped.length)
    parts.push(
      `${countOf(r.skipped.length, 'item')} left as ${r.skipped.length === 1 ? 'it was' : 'they were'}: ${r.skipped
        .slice(0, 3)
        .map((s) => `${s.name} ${pickLabel(s.id)} (${s.why})`)
        .join('; ')}${r.skipped.length > 3 ? '…' : ''}.`
    )
  for (const x of r.refused) parts.push(`${x.name}: ${x.reason}`)
  for (const sp of r.space ?? []) parts.push(`${spaceText(sp, bytesText)}.`)
  return parts.join(' ')
}
