// Design-system inheritance between projects (the Design tab).
//
// One project can be the master design system; other projects registered in
// Evani.App on this PC follow it as subscribers. When you press Push on the
// master, each subscriber is pointed at the master's online design system
// (its claude.ai/design project): the projectId goes into the subscriber's
// .design-sync/config.json and a small note about the link goes next to it.
// No source is copied. A subscriber's Design tab is read-only ("controlled by
// <master>"); "Break Design link" makes it standalone again and leaves its
// design files where they are.
//
// Each project's role is kept with the project in settings.json
// (Project.designRole); no role means standalone. Nothing here uses Electron
// or the file system, so the tests run it in Node.

export type DesignRole =
  | { kind: 'master'; since: number }
  | {
      kind: 'subscriber'
      masterId: string // the Evani.App project it follows
      masterName: string // its name when linked (shown if the master is later removed)
      linkedAt: number
      pushedAt?: number // the last push from the master
      designProjectId?: string // the claude.ai/design project the last push pointed it at
      designName?: string
    }

export type SubscriberRole = Extract<DesignRole, { kind: 'subscriber' }>

export type DesignRoleKind ='master' | 'subscriber' | 'standalone'

// The note written next to the subscriber's .design-sync/config.json. /design-sync
// refuses config keys it doesn't know (its validateConfig is strict on key names),
// so the link's details live in this file of their own; the config only gets the
// projectId it already understands.
export const LINK_NOTE_NAME = 'evani-link.json'
export const DEFAULT_CONFIG_PATH = '.design-sync/config.json'

export interface LinkedProject {
  id: string
  name: string
  pushedAt?: number
}

// What the Design tab shows about sharing.
export interface DesignShareView {
  role: DesignRoleKind
  // A subscriber: the project it follows.
  master?: { id: string; name: string; exists: boolean }
  linkedAt?: number
  pushedAt?: number
  designProjectId?: string
  designName?: string
  // A master: the projects that follow it, the ones that could, and what a push would send.
  subscribers?: LinkedProject[]
  candidates?: { id: string; name: string; blocked?: string }[]
  source?: { projectId: string; name?: string }
  noSource?: string // why there's nothing to push yet
  // Standalone (or master) whose /design-sync config still points at a master's online
  // design system, e.g. after Break Design link: a sync from here would upload into it.
  pinnedToMaster?: string
  // Standalone or master: the "Link a design system…" dropdown (other projects to follow).
  follow?: { blocked?: string; options: FollowOption[] }
}

interface ProjectLike {
  id: string
  name: string
  designRole?: DesignRole
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const cleanName = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 200) : '')
const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)

// A saved role as it should be read: anything malformed is standalone.
export function designRoleOf(raw: unknown): DesignRole | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (r.kind === 'master') return { kind: 'master', since: time(r.since) ?? 0 }
  if (r.kind !== 'subscriber' || typeof r.masterId !== 'string' || !r.masterId) return undefined
  const role: DesignRole = { kind: 'subscriber', masterId: r.masterId, masterName: cleanName(r.masterName) || 'the master project', linkedAt: time(r.linkedAt) ?? 0 }
  const pushedAt = time(r.pushedAt)
  if (pushedAt) role.pushedAt = pushedAt
  if (typeof r.designProjectId === 'string' && UUID.test(r.designProjectId)) role.designProjectId = r.designProjectId.toLowerCase()
  const designName = cleanName(r.designName)
  if (designName) role.designName = designName
  return role
}

export const roleKind = (p: ProjectLike | undefined): DesignRoleKind => designRoleOf(p?.designRole)?.kind ?? 'standalone'

const find = (projects: readonly ProjectLike[], id: string) => projects.find((p) => p.id === id)

// The projects following a master.
export function subscribersOf(projects: readonly ProjectLike[], masterId: string): ProjectLike[] {
  return projects.filter((p) => {
    const r = designRoleOf(p.designRole)
    return r?.kind === 'subscriber' && r.masterId === masterId
  })
}

// ---- Guard rails ----

// Why a project can't become the master, or null.
export function masterBlock(projects: readonly ProjectLike[], id: string): string | null {
  const p = find(projects, id)
  if (!p) return 'Unknown project.'
  const r = designRoleOf(p.designRole)
  if (r?.kind === 'subscriber') return `${p.name} follows ${find(projects, r.masterId)?.name ?? r.masterName}'s design system. Break that Design link first.`
  return null
}

// Why `subId` can't be linked to `masterId`, or null. No self-link, no project
// that is both master and subscriber, no project following two masters, no cycles.
export function linkBlock(projects: readonly ProjectLike[], masterId: string, subId: string): string | null {
  if (masterId === subId) return "A project can't follow its own design system."
  const master = find(projects, masterId)
  const sub = find(projects, subId)
  if (!master || !sub) return 'Unknown project.'
  // Cycles: walking up from the master must never reach the project being linked.
  const seen = new Set<string>()
  for (let at: string | undefined = masterId; at; ) {
    if (at === subId) return `That would make a loop: ${master.name} already follows ${sub.name}.`
    if (seen.has(at)) return 'These design links already loop; break one first.'
    seen.add(at)
    const r = designRoleOf(find(projects, at)?.designRole)
    at = r?.kind === 'subscriber' ? r.masterId : undefined
  }
  const m = designRoleOf(master.designRole)
  if (m?.kind !== 'master') return `${master.name} isn't a master design system.`
  const s = designRoleOf(sub.designRole)
  if (s?.kind === 'master') return `${sub.name} is a master design system itself.`
  if (s?.kind === 'subscriber') {
    if (s.masterId === masterId) return `${sub.name} already follows ${master.name}.`
    return `${sub.name} already follows ${find(projects, s.masterId)?.name ?? s.masterName}. Break that Design link first.`
  }
  return null
}

// ---- Changes (in place, on the saved project list) ----

export function makeMaster<P extends ProjectLike>(projects: P[], id: string, now = Date.now()): void {
  const block = masterBlock(projects, id)
  if (block) throw new Error(block)
  const p = find(projects, id)!
  if (designRoleOf(p.designRole)?.kind !== 'master') p.designRole = { kind: 'master', since: now }
}

export function unsetMaster<P extends ProjectLike>(projects: P[], id: string): void {
  const p = find(projects, id)
  if (!p) throw new Error('Unknown project.')
  if (designRoleOf(p.designRole)?.kind !== 'master') return
  const linked = subscribersOf(projects, id)
  if (linked.length) throw new Error(`Break the Design link of ${linked.map((s) => s.name).join(', ')} first.`)
  delete p.designRole
}

// Links every project in `subIds`, or none: the first refusal is thrown.
export function linkProjects<P extends ProjectLike>(projects: P[], masterId: string, subIds: readonly string[], now = Date.now()): void {
  const ids = [...new Set(subIds)]
  if (!ids.length) throw new Error('Pick at least one project to link.')
  for (const id of ids) {
    const block = linkBlock(projects, masterId, id)
    if (block) throw new Error(block)
  }
  const master = find(projects, masterId)!
  for (const id of ids) find(projects, id)!.designRole = { kind: 'subscriber', masterId, masterName: master.name, linkedAt: now }
}

// ---- Follow: the "Link a design system…" dropdown (this project follows the picked one) ----

// Why `selfId` can't follow any project right now, or null. A master others follow
// can't follow anyone; a subscriber already follows one (break that link first).
export function followBlock(projects: readonly ProjectLike[], selfId: string): string | null {
  const self = find(projects, selfId)
  if (!self) return 'Unknown project.'
  const r = designRoleOf(self.designRole)
  if (r?.kind === 'subscriber') return `${self.name} already follows ${find(projects, r.masterId)?.name ?? r.masterName}. Break that Design link first.`
  if (r?.kind === 'master') {
    const n = subscribersOf(projects, selfId).length
    if (n) return `${n === 1 ? 'Another project follows' : `${n} projects follow`} this design system, so it can't follow another project. Break their Design links first.`
  }
  return null
}

export interface FollowOption {
  id: string
  name: string
  blocked?: string // why it can't be picked
  note?: string // its current link, shown beside the name
}

// The projects `selfId` could follow, for the dropdown: every other project, the ones
// that can't be picked marked with a short reason. Projects already linked elsewhere stay in.
export function followOptions(projects: readonly ProjectLike[], selfId: string): FollowOption[] {
  return projects
    .filter((p) => p.id !== selfId)
    .map((p) => {
      const r = designRoleOf(p.designRole)
      if (r?.kind === 'subscriber') {
        const master = find(projects, r.masterId)?.name ?? r.masterName
        return { id: p.id, name: p.name, blocked: `follows ${master}, so it can't be followed`, note: `follows ${master}` }
      }
      if (r?.kind === 'master') {
        const n = subscribersOf(projects, p.id).length
        return { id: p.id, name: p.name, note: n ? `master · ${n} following` : 'master' }
      }
      return { id: p.id, name: p.name }
    })
}

// What the dropdown needs: the list, and why this project can't follow anyone, if so.
export function followView(projects: readonly ProjectLike[], selfId: string): { blocked?: string; options: FollowOption[] } {
  const blocked = followBlock(projects, selfId)
  return { ...(blocked ? { blocked } : {}), options: followOptions(projects, selfId) }
}

// `selfId` follows `masterId`: the picked project becomes a master if it wasn't one, and a
// master with nobody following it steps down first (a master can't follow). All or nothing.
export function followProject<P extends ProjectLike>(projects: P[], selfId: string, masterId: string, now = Date.now()): void {
  const own = followBlock(projects, selfId)
  if (own) throw new Error(own)
  // Worked out on copies, so a refusal leaves the saved list untouched.
  const draft = projects.map((p) => ({ ...p }))
  if (designRoleOf(find(draft, selfId)?.designRole)?.kind === 'master') unsetMaster(draft, selfId)
  makeMaster(draft, masterId, now)
  linkProjects(draft, masterId, [selfId], now)
  for (const p of projects) {
    const d = find(draft, p.id)!
    if (d.designRole) p.designRole = d.designRole
    else delete p.designRole
  }
}

// A subscriber back to standalone. Returns false when it wasn't one.
export function breakLink<P extends ProjectLike>(projects: P[], subId: string): boolean {
  const p = find(projects, subId)
  if (!p) throw new Error('Unknown project.')
  if (designRoleOf(p.designRole)?.kind !== 'subscriber') return false
  delete p.designRole
  return true
}

export function markPushed<P extends ProjectLike>(projects: P[], subId: string, source: { projectId: string; name?: string }, at = Date.now()): void {
  const p = find(projects, subId)
  const r = designRoleOf(p?.designRole)
  if (!p || r?.kind !== 'subscriber') return
  const master = find(projects, r.masterId)
  const next: SubscriberRole = { ...r, masterName: master?.name ?? r.masterName, pushedAt: at, designProjectId: source.projectId }
  if (source.name) next.designName = source.name
  else delete next.designName
  p.designRole = next
}

// ---- What a push sends ----

// The master's online design system: the project its /design-sync config is
// pinned to (that is where its syncs go), else the claude.ai/design project linked
// in the Design tab.
export function pushSource(pinnedId: string | undefined, link: { projectId?: string; name?: string } | undefined): { projectId: string; name?: string } | { error: string } {
  const id = pinnedId && UUID.test(pinnedId) ? pinnedId.toLowerCase() : link?.projectId && UUID.test(link.projectId) ? link.projectId.toLowerCase() : undefined
  if (!id) return { error: 'This project has no claude.ai/design project yet. Link one above, or sync or create one first, then push.' }
  const name = link?.projectId?.toLowerCase() === id ? cleanName(link.name) : ''
  return { projectId: id, ...(name ? { name } : {}) }
}

// The subscriber's config with projectId pointing at the master's design system.
// Every other field is kept as it was (in order). An unreadable config is never
// replaced: the push to that project stops with the reason.
export function mergeConfig(existing: string | null, projectId: string): string {
  let cfg: Record<string, unknown> = {}
  if (existing !== null && existing.trim()) {
    let parsed: unknown
    try {
      parsed = JSON.parse(existing.replace(/^﻿/, ''))
    } catch (e) {
      throw new Error(`Its .design-sync/config.json can't be read (${(e as Error).message}); fix it, then push again.`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error("Its .design-sync/config.json isn't a JSON object; fix it, then push again.")
    cfg = parsed as Record<string, unknown>
  }
  const next = 'projectId' in cfg ? { ...cfg, projectId } : { projectId, ...cfg }
  return `${JSON.stringify(next, null, 2)}\n`
}

export interface LinkNote {
  about: string
  master: { name: string; evaniProjectId: string }
  designProject: { projectId: string; name?: string; url: string }
  pushedAt: string
}

export function linkNote(master: { id: string; name: string }, source: { projectId: string; name?: string }, at: number): LinkNote {
  return {
    about: `Managed by Evani.App: this project's design system comes from ${master.name}, the master design system. Change it there and press Push; to make this project standalone, use "Break Design link" in its Design tab.`,
    master: { name: master.name, evaniProjectId: master.id },
    designProject: { projectId: source.projectId, ...(source.name ? { name: source.name } : {}), url: `https://claude.ai/design/p/${source.projectId}` },
    pushedAt: new Date(at).toISOString()
  }
}

// Where the subscriber's config is: the one its Design tab found (the shallowest
// .design-sync/config.json), when that is a safe relative path; else the default.
export function configPathFor(found: string | undefined): string {
  if (!found) return DEFAULT_CONFIG_PATH
  const rel = found.replace(/\\/g, '/')
  const parts = rel.split('/')
  const safe = !rel.startsWith('/') && !/^[a-z]:/i.test(rel) && parts.every((s) => s && s !== '.' && s !== '..') && parts.at(-1) === 'config.json' && parts.at(-2) === '.design-sync'
  return safe ? rel : DEFAULT_CONFIG_PATH
}

export const notePathFor = (configRel: string) => `${configRel.slice(0, configRel.lastIndexOf('/') + 1)}${LINK_NOTE_NAME}`

// ---- The view ----

export function shareView(
  projects: readonly ProjectLike[],
  id: string,
  ctx: { pinnedId?: string; link?: { projectId?: string; name?: string }; masterDesignIds?: Map<string, string> }
): DesignShareView {
  const self = find(projects, id)
  const role = designRoleOf(self?.designRole)
  if (role?.kind === 'subscriber') {
    const master = find(projects, role.masterId)
    return {
      role: 'subscriber',
      master: { id: role.masterId, name: master?.name ?? role.masterName, exists: !!master },
      linkedAt: role.linkedAt,
      ...(role.pushedAt ? { pushedAt: role.pushedAt } : {}),
      ...(role.designProjectId ? { designProjectId: role.designProjectId } : {}),
      ...(role.designName ? { designName: role.designName } : {})
    }
  }
  // Pinned to another project's master design system (e.g. left over after a break).
  const pinned = ctx.pinnedId?.toLowerCase()
  let pinnedToMaster: string | undefined
  if (pinned) {
    for (const [masterId, designId] of ctx.masterDesignIds ?? []) {
      if (masterId !== id && designId === pinned) pinnedToMaster = find(projects, masterId)?.name
    }
  }
  if (role?.kind === 'master') {
    const subscribers = subscribersOf(projects, id).map((p) => {
      const r = designRoleOf(p.designRole)
      return { id: p.id, name: p.name, ...(r?.kind === 'subscriber' && r.pushedAt ? { pushedAt: r.pushedAt } : {}) }
    })
    const candidates = projects
      .filter((p) => p.id !== id && !subscribers.some((s) => s.id === p.id))
      .map((p) => {
        const blocked = linkBlock(projects, id, p.id)
        return { id: p.id, name: p.name, ...(blocked ? { blocked } : {}) }
      })
    const source = pushSource(ctx.pinnedId, ctx.link)
    return {
      role: 'master',
      subscribers,
      candidates,
      ...('error' in source ? { noSource: source.error } : { source }),
      ...(pinnedToMaster ? { pinnedToMaster } : {}),
      follow: followView(projects, id)
    }
  }
  return { role: 'standalone', ...(pinnedToMaster ? { pinnedToMaster } : {}), follow: followView(projects, id) }
}
