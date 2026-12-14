// The phone's project list, organised like the desktop sidebar (docs/remote.md, "Projects").
//
// The PC sends the sidebar's groups (names, order, which projects are in which, and whether the PC has
// each one closed) and the order the projects were dragged into. The phone draws them with the
// desktop's own list code (projectGroups.ts: parseGroups, orderProjects, sectionsOf), so the two
// can't drift. Groups are view-only on the phone; the one thing it may do is fold and unfold a group,
// and it keeps that on the phone (localStorage), never on the PC. Pure: no Electron, no DOM.

import { parseGroups, parseOrder, setAllCollapsed, toggleGroup, type ProjectGroup } from './projectGroups'

export const MAX_PHONE_GROUPS = 100
export const MAX_PHONE_ORDER = 500
export const REMOTE_FOLDS_KEY = 'evani.remote.folds'

// What goes to the phone: only ids, the group's name and whether the PC has it closed. Never a path.
export function pickGroups(raw: unknown, projectIds: Iterable<string>): ProjectGroup[] {
  return parseGroups(raw, projectIds)
    .slice(0, MAX_PHONE_GROUPS)
    .map((g) => ({ id: g.id, name: g.name, ...(g.collapsed ? { collapsed: true } : {}), projectIds: [...g.projectIds] }))
}

export const pickOrder = (raw: unknown, projectIds: Iterable<string>): string[] => parseOrder(raw, projectIds).slice(0, MAX_PHONE_ORDER)

// ---- The phone's own folds ----
//
// Folds: group id -> closed (true) or open (false), set by a tap on the phone. A group the phone has
// not folded or unfolded follows the PC (its `collapsed`).

export type Folds = Record<string, boolean>

export function parseFolds(raw: unknown): Folds {
  let v: unknown = raw
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw)
    } catch {
      return {}
    }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
  const out: Folds = {}
  for (const [id, closed] of Object.entries(v as Record<string, unknown>)) {
    if (typeof closed === 'boolean' && id.length <= 200 && Object.keys(out).length < MAX_PHONE_GROUPS * 2) out[id] = closed
  }
  return out
}

// The groups as this phone shows them: its own folds over the PC's.
export function withFolds(groups: readonly ProjectGroup[], folds: Folds): ProjectGroup[] {
  return groups.map((g) => (typeof folds[g.id] === 'boolean' ? toggleGroup([g], g.id, folds[g.id])[0] : g))
}

// Folds for groups that still exist (a group deleted on the PC leaves nothing behind).
export function pruneFolds(folds: Folds, groups: readonly ProjectGroup[]): Folds {
  const known = new Set(groups.map((g) => g.id))
  return Object.fromEntries(Object.entries(folds).filter(([id]) => known.has(id)))
}

// The only group changes a phone may make: fold or unfold one (closed given, else flip it), or all of them.
// Anything else (new, rename, delete, move, reorder, drag) is the PC's. `groups`: the PC's groups.
export type PhoneGroupOp = { op: 'toggle'; id: string; collapsed?: boolean } | { op: 'collapseAll'; collapsed: boolean }

export function phoneGroupOp(op: unknown): PhoneGroupOp | null {
  const o = op as { op?: unknown; id?: unknown; collapsed?: unknown } | null
  if (!o || typeof o !== 'object') return null
  if (o.op === 'toggle' && typeof o.id === 'string') return { op: 'toggle', id: o.id, ...(typeof o.collapsed === 'boolean' ? { collapsed: o.collapsed } : {}) }
  if (o.op === 'collapseAll') return { op: 'collapseAll', collapsed: !!o.collapsed }
  return null
}

export function applyPhoneOp(groups: readonly ProjectGroup[], folds: Folds, op: PhoneGroupOp): Folds {
  const shown = withFolds(groups, folds)
  const next = op.op === 'toggle' ? toggleGroup(shown, op.id, op.collapsed) : setAllCollapsed(shown, op.collapsed)
  // Keep only what differs from the PC, so a group the phone leaves alone keeps following the PC.
  const out: Folds = {}
  for (const g of next) {
    const pc = groups.find((x) => x.id === g.id)
    if (!!g.collapsed !== !!pc?.collapsed) out[g.id] = !!g.collapsed
  }
  return pruneFolds(out, groups)
}

// How many projects wait on you in the PC's "other" questions the phone can't show or answer (a permission,
// a folder, a publish...): only counts per project. ask:update and projects.list carry them so the phone's
// "needs you" count equals the desktop's (the sidebar counts every pending question except a ready card).
export const MAX_WAITING_COUNT = 99

export function waitingElsewhere(asks: unknown, hasProject: (id: string) => boolean, phoneSources: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {}
  if (!Array.isArray(asks)) return out
  for (const r of asks) {
    const x = (r ?? {}) as { state?: unknown; source?: unknown; projectId?: unknown }
    const source = typeof x.source === 'string' ? x.source : 'ask'
    if (x.state !== 'pending' || phoneSources.includes(source) || source === 'ready') continue
    if (typeof x.projectId !== 'string' || !hasProject(x.projectId)) continue
    out[x.projectId] = Math.min(MAX_WAITING_COUNT, (out[x.projectId] ?? 0) + 1)
  }
  return out
}
