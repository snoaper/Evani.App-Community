// Project groups in the sidebar's project list: one level only.
//
// A group is a named, collapsible folder of projects. A project is in at most one
// group; any number of projects fit in one. Groups live in the app settings
// (AppState.projectGroups in settings.json), never in a project's folder, and they
// only hold project ids: removing a group or a project never touches the other.
// Old settings without any groups load as "no groups" and the list looks unchanged.
//
// Pure (no Electron, no fs), so the main process, the window and the tests share it.
// Every function returns a new list and leaves its input alone.

export interface ProjectGroup {
  id: string
  name: string
  collapsed?: boolean // closed in the list; open when missing
  projectIds: string[]
}

export const DEFAULT_GROUP_NAME = 'New group'
export const GROUP_NAME_MAX = 60

export function cleanGroupName(name: unknown): string {
  return typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, GROUP_NAME_MAX) : ''
}

// What was saved, made safe: anything that isn't a well-formed group is dropped, ids are
// unique, a project is kept only in its first group, and (when `projectIds` is given)
// projects that no longer exist are pruned. Old settings (undefined) give [].
export function parseGroups(raw: unknown, projectIds?: Iterable<string>): ProjectGroup[] {
  if (!Array.isArray(raw)) return []
  const known = projectIds ? new Set(projectIds) : null
  const seenGroups = new Set<string>()
  const seenProjects = new Set<string>()
  const out: ProjectGroup[] = []
  for (const g of raw) {
    if (!g || typeof g !== 'object') continue
    const id = (g as ProjectGroup).id
    if (typeof id !== 'string' || !id || seenGroups.has(id)) continue
    seenGroups.add(id)
    const ids: string[] = []
    const members = (g as ProjectGroup).projectIds
    for (const pid of Array.isArray(members) ? members : []) {
      if (typeof pid !== 'string' || seenProjects.has(pid) || (known && !known.has(pid))) continue
      seenProjects.add(pid)
      ids.push(pid)
    }
    const group: ProjectGroup = { id, name: cleanGroupName((g as ProjectGroup).name) || DEFAULT_GROUP_NAME, projectIds: ids }
    if ((g as ProjectGroup).collapsed === true) group.collapsed = true
    out.push(group)
  }
  return out
}

export function newGroupId(existing: readonly ProjectGroup[], now = Date.now(), random = Math.random): string {
  const taken = new Set(existing.map((g) => g.id))
  for (;;) {
    const id = `grp-${now.toString(36)}${Math.floor(random() * 36 ** 4).toString(36)}`
    if (!taken.has(id)) return id
    now += 1
  }
}

// A new group at the end (open), optionally starting with some projects (taken out of any group they were in).
export function createGroup(groups: readonly ProjectGroup[], name: unknown, projectIds: readonly string[] = [], id?: string): { groups: ProjectGroup[]; id: string } {
  const gid = id && !groups.some((g) => g.id === id) ? id : newGroupId(groups)
  const moving = new Set(projectIds)
  const stripped = groups.map((g) => (g.projectIds.some((p) => moving.has(p)) ? { ...g, projectIds: g.projectIds.filter((p) => !moving.has(p)) } : g))
  return { groups: [...stripped, { id: gid, name: cleanGroupName(name) || DEFAULT_GROUP_NAME, projectIds: [...moving] }], id: gid }
}

export function renameGroup(groups: readonly ProjectGroup[], id: string, name: unknown): ProjectGroup[] {
  const clean = cleanGroupName(name)
  if (!clean) return [...groups]
  return groups.map((g) => (g.id === id ? { ...g, name: clean } : g))
}

// Deleting a group puts its projects back in the ungrouped list: they are simply no longer listed in any group.
export function deleteGroup(groups: readonly ProjectGroup[], id: string): ProjectGroup[] {
  return groups.filter((g) => g.id !== id)
}

// Put a project in a group (it leaves the one it was in), or take it out of every group (groupId null).
// An unknown group id leaves everything as it was.
export function moveProject(groups: readonly ProjectGroup[], projectId: string, groupId: string | null): ProjectGroup[] {
  if (groupId !== null && !groups.some((g) => g.id === groupId)) return [...groups]
  return groups.map((g) => {
    const without = g.projectIds.filter((p) => p !== projectId)
    if (g.id === groupId) return { ...g, projectIds: [...without, projectId] }
    return without.length === g.projectIds.length ? g : { ...g, projectIds: without }
  })
}

export function groupOf(groups: readonly ProjectGroup[], projectId: string): ProjectGroup | undefined {
  return groups.find((g) => g.projectIds.includes(projectId))
}

// Open or close one group (collapsed: true/false), or flip it when not given.
export function toggleGroup(groups: readonly ProjectGroup[], id: string, collapsed?: boolean): ProjectGroup[] {
  return groups.map((g) => {
    if (g.id !== id) return g
    const next = collapsed ?? !g.collapsed
    const { collapsed: _was, ...rest } = g
    return next ? { ...rest, collapsed: true } : rest
  })
}

export function setAllCollapsed(groups: readonly ProjectGroup[], collapsed: boolean): ProjectGroup[] {
  return groups.map((g) => toggleGroup([g], g.id, collapsed)[0])
}

// Move a group up (-1) or down (+1) one place, or to an absolute place.
export function moveGroup(groups: readonly ProjectGroup[], id: string, to: 'up' | 'down' | number): ProjectGroup[] {
  const from = groups.findIndex((g) => g.id === id)
  if (from < 0) return [...groups]
  const target = to === 'up' ? from - 1 : to === 'down' ? from + 1 : to
  const clamped = Math.max(0, Math.min(groups.length - 1, Math.trunc(target)))
  if (clamped === from || !Number.isFinite(clamped)) return [...groups]
  const next = [...groups]
  const [g] = next.splice(from, 1)
  next.splice(clamped, 0, g)
  return next
}

// Put the group `id` where the group `beforeId` is (drag one header onto another).
export function moveGroupOnto(groups: readonly ProjectGroup[], id: string, ontoId: string): ProjectGroup[] {
  const to = groups.findIndex((g) => g.id === ontoId)
  return to < 0 ? [...groups] : moveGroup(groups, id, to)
}

export function allCollapsed(groups: readonly ProjectGroup[]): boolean {
  return groups.length > 0 && groups.every((g) => g.collapsed)
}

// ---- The order of the projects themselves ----
//
// AppState.projectOrder is the order you dragged them into (ids only). Missing in older settings:
// the list stays in today's order. Projects not in it (new ones) follow, in their own order.

export function parseOrder(raw: unknown, projectIds?: Iterable<string>): string[] {
  if (!Array.isArray(raw)) return []
  const known = projectIds ? new Set(projectIds) : null
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of raw) {
    if (typeof id !== 'string' || seen.has(id) || (known && !known.has(id))) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

// The projects as listed: the saved order first, then any not in it, each in the order given.
export function orderProjects<P extends { id: string }>(projects: readonly P[], order: readonly string[] | undefined): P[] {
  if (!order?.length) return [...projects]
  const byId = new Map(projects.map((p) => [p.id, p]))
  const first: P[] = []
  for (const id of order) {
    const p = byId.get(id)
    if (p) {
      first.push(p)
      byId.delete(id)
    }
  }
  return [...first, ...projects.filter((p) => byId.has(p.id))]
}

export type DropWhere = 'before' | 'after'

// Drop a project before or after another one: it takes that place in the list and joins that project's group
// (or none, when that one is in no group). `ids`: every project, in the order now shown.
export function placeProject(layout: Layout, ids: readonly string[], projectId: string, anchorId: string, where: DropWhere): Layout {
  if (projectId === anchorId || !ids.includes(projectId) || !ids.includes(anchorId)) return layout
  const rest = ids.filter((id) => id !== projectId)
  const at = rest.indexOf(anchorId) + (where === 'after' ? 1 : 0)
  rest.splice(at, 0, projectId)
  return { groups: moveProject(layout.groups, projectId, groupOf(layout.groups, anchorId)?.id ?? null), order: rest }
}

// Drop a project on a group's header: it joins the group, at its end.
export function placeInGroup(layout: Layout, ids: readonly string[], projectId: string, groupId: string): Layout {
  const group = layout.groups.find((g) => g.id === groupId)
  if (!group || !ids.includes(projectId)) return layout
  const last = [...ids].reverse().find((id) => id !== projectId && group.projectIds.includes(id))
  if (!last) return { groups: moveProject(layout.groups, projectId, groupId), order: [...ids] }
  return placeProject(layout, ids, projectId, last, 'after')
}

export interface Layout {
  groups: ProjectGroup[]
  order: string[] // the projects' order; [] until you drag one
}

// Changes the window can ask for (one IPC: projectGroups:apply).
export type GroupOp =
  | { op: 'create'; name?: string; projectIds?: string[] }
  | { op: 'rename'; id: string; name: string }
  | { op: 'delete'; id: string }
  | { op: 'move'; projectId: string; groupId: string | null }
  | { op: 'toggle'; id: string; collapsed?: boolean }
  | { op: 'collapseAll'; collapsed: boolean }
  | { op: 'reorder'; id: string; to: 'up' | 'down' | number }
  | { op: 'reorderOnto'; id: string; ontoId: string }
  | { op: 'place'; projectId: string; anchorId: string; where: DropWhere } // drag a project between rows
  | { op: 'placeIn'; projectId: string; groupId: string } // drag a project onto a group header

// Apply one change; `projectIds` are the projects that exist (anything else is pruned), in the list's own order.
// `result.id` is the group a `create` made.
export function applyGroupOp(layout: Layout, op: GroupOp, projectIds: readonly string[]): Layout & { id?: string } {
  const known = new Set(projectIds)
  const { groups, order } = layout
  let id: string | undefined
  let next: Layout = { groups: [...groups], order }
  switch (op.op) {
    case 'create': {
      const made = createGroup(groups, op.name, (op.projectIds ?? []).filter((p) => known.has(p)))
      next = { groups: made.groups, order }
      id = made.id
      break
    }
    case 'rename':
      next.groups = renameGroup(groups, op.id, op.name)
      break
    case 'delete':
      next.groups = deleteGroup(groups, op.id)
      break
    case 'move':
      next.groups = known.has(op.projectId) ? moveProject(groups, op.projectId, op.groupId) : [...groups]
      break
    case 'toggle':
      next.groups = toggleGroup(groups, op.id, op.collapsed)
      break
    case 'collapseAll':
      next.groups = setAllCollapsed(groups, !!op.collapsed)
      break
    case 'reorder':
      next.groups = moveGroup(groups, op.id, op.to)
      break
    case 'reorderOnto':
      next.groups = moveGroupOnto(groups, op.id, op.ontoId)
      break
    case 'place':
      next = placeProject(layout, orderIds(projectIds, order), op.projectId, op.anchorId, op.where === 'after' ? 'after' : 'before')
      break
    case 'placeIn':
      next = placeInGroup(layout, orderIds(projectIds, order), op.projectId, op.groupId)
      break
    default:
      break
  }
  return { groups: parseGroups(next.groups, known), order: parseOrder(next.order, known), id }
}

const orderIds = (ids: readonly string[], order: readonly string[]): string[] => orderProjects(ids.map((id) => ({ id })), order).map((p) => p.id)

// ---- The list as shown ----

export interface GroupSection<P> {
  group: ProjectGroup
  projects: P[] // the group's projects that exist, in the project list's own order
}

// The groups with their (existing) projects, plus the projects in no group.
// With no groups, `ungrouped` is the whole list in its own order: the list looks as it always did.
export function sectionsOf<P extends { id: string }>(groups: readonly ProjectGroup[], projects: readonly P[]): { sections: GroupSection<P>[]; ungrouped: P[] } {
  const parsed = parseGroups(groups, projects.map((p) => p.id))
  const inGroup = new Set(parsed.flatMap((g) => g.projectIds))
  return {
    sections: parsed.map((group) => {
      const members = new Set(group.projectIds)
      return { group, projects: projects.filter((p) => members.has(p.id)) }
    }),
    ungrouped: projects.filter((p) => !inGroup.has(p.id))
  }
}

export interface Attention {
  waiting: number // questions and approvals waiting on you
  working: number // agents working
}

// What a closed group's header shows so nothing hides inside it: the totals of its projects.
export function groupAttention<P extends { id: string }>(projects: readonly P[], of: (p: P) => Attention): Attention {
  let waiting = 0
  let working = 0
  for (const p of projects) {
    const a = of(p)
    waiting += a.waiting
    working += a.working
  }
  return { waiting, working }
}
