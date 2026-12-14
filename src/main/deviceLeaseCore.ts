// The device planner: who has each test device, who's waiting, and what they
// said they'd do with it. A soft lock, kept through Evani.App's tools
// (list_devices, request_device, release_device) and the sidebar's Release and
// Remove; nothing here touches a device.
//
// The rules (the user's own):
//   - Each check-out comes with a plain-language plan, never a duration. The
//     holder keeps the device until it releases it; nothing lets go on a timer.
//   - While nobody is waiting it may keep it as long as it needs. Once another
//     project asks, the holder's project is told once.
//   - Requests are per project: asking again while queued just updates the plan.
//   - When a device is let go, it goes to the earliest waiting request from a
//     project other than the one that just let go (so one project can't pass it
//     between its own agents while others wait). If only that project is
//     waiting, it gets it back.
//
// Pure and event-driven: no Electron, no clocks of its own (the caller passes
// `now`), no timers. Tests: tests/devices.test.mjs.

import { HISTORY_MAX, asDevicePermission, questLink, questLinkLine, QUEST_LABEL, type DeviceHistoryEntry, type DeviceKind, type DeviceLease, type DeviceRequest, type DeviceView, type RegisteredDevice } from '../shared/devices'

// A message for a project's orchestrator (sent through its message queue).
export interface DeviceNotice {
  projectId: string
  kind: 'granted' | 'waiting' | 'released-by-user' | 'removed-by-user'
  text: string
}

export interface LeaseContext {
  device: string // its name, as the user sees it
  nameOf: (projectId: string) => string
}

export type RequestResult =
  | { status: 'granted'; already?: boolean }
  | { status: 'queued'; position: number; updated: boolean; alsoHolder: boolean }
  | { status: 'error'; message: string }

export type ReleaseResult = { status: 'released'; next?: string } | { status: 'withdrawn' } | { status: 'error'; message: string }

export interface LeaseStep<R> {
  lease: DeviceLease
  result: R
  notices: DeviceNotice[]
}

export const PLAN_MAX = 600
export const NOTE_MAX = 400

export const emptyLease = (): DeviceLease => ({ holder: null, queue: [], history: [] })

const clone = (l: DeviceLease): DeviceLease => ({
  holder: l.holder ? { ...l.holder } : null,
  queue: l.queue.map((q) => ({ ...q })),
  history: l.history.map((h) => ({ ...h })),
  ...(l.lastReleasedBy ? { lastReleasedBy: l.lastReleasedBy } : {})
})

const clean = (s: unknown, max: number): string =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

// The order the queue will be served in, if the holder let go now: other
// projects first (in the order they asked), the holder's own project last.
// With no holder, the project that last let go goes last.
export function serveOrder(lease: DeviceLease): DeviceRequest[] {
  const last = lease.holder?.projectId ?? lease.lastReleasedBy
  const byTime = [...lease.queue].sort((a, b) => a.at - b.at)
  return [...byTime.filter((q) => q.projectId !== last), ...byTime.filter((q) => q.projectId === last)]
}

export const positionOf = (lease: DeviceLease, projectId: string): number => serveOrder(lease).findIndex((q) => q.projectId === projectId) + 1

const othersWaiting = (lease: DeviceLease, projectId: string) => lease.queue.filter((q) => q.projectId !== projectId)

function waitingText(lease: DeviceLease, ctx: LeaseContext, holderId: string): string {
  const names = serveOrder(lease)
    .filter((q) => q.projectId !== holderId)
    .map((q) => ctx.nameOf(q.projectId))
  const who = names.length === 1 ? `${names[0]} is` : names.length === 2 ? `${names[0]} and ${names[1]} are` : `${names[0]} and ${names.length - 1} more are`
  return `${who} waiting for ${ctx.device}. Release it with release_device when your current work on it is done.`
}

// Nobody has it and someone's waiting: the next one by the rule above gets it,
// and its project is told.
function settle(lease: DeviceLease, now: number, ctx: LeaseContext, notices: DeviceNotice[]): void {
  if (lease.holder || !lease.queue.length) return
  const next = serveOrder(lease)[0]
  lease.queue = lease.queue.filter((q) => q !== next)
  lease.holder = { ...next, since: now }
  const waiting = othersWaiting(lease, next.projectId).length > 0
  if (waiting) lease.holder.toldWaiting = true
  notices.push({
    projectId: next.projectId,
    kind: 'granted',
    text: `${ctx.device} is yours now: ${next.plan}` + (waiting ? ` ${waitingText(lease, ctx, next.projectId)}` : ' Release it with release_device when this work is done.')
  })
}

// A project asks for the device, with its plan.
export function requestDevice(current: DeviceLease, projectId: string, plan: unknown, now: number, ctx: LeaseContext): LeaseStep<RequestResult> {
  const lease = clone(current)
  const notices: DeviceNotice[] = []
  const text = clean(plan, PLAN_MAX)
  if (!projectId) return { lease: current, result: { status: 'error', message: 'No project.' }, notices }
  if (!text) return { lease: current, result: { status: 'error', message: 'Say what you will do with it: a plan is required (for example "Install the new build and run the sign-in test").' }, notices }
  // Already this project's, for the same work: nothing to change.
  if (lease.holder?.projectId === projectId && lease.holder.plan === text) return { lease: current, result: { status: 'granted', already: true }, notices }
  // Free: it's yours.
  if (!lease.holder && !lease.queue.length) {
    lease.holder = { projectId, plan: text, at: now, since: now }
    return { lease, result: { status: 'granted' }, notices }
  }
  // Waiting already: the plan is updated, the place kept.
  const mine = lease.queue.find((q) => q.projectId === projectId)
  let updated = false
  if (mine) {
    mine.plan = text
    updated = true
  } else {
    lease.queue.push({ projectId, plan: text, at: now })
  }
  // The holder's project is told once that another project is waiting.
  if (lease.holder && !mine && lease.holder.projectId !== projectId && !lease.holder.toldWaiting) {
    lease.holder.toldWaiting = true
    notices.push({ projectId: lease.holder.projectId, kind: 'waiting', text: waitingText(lease, ctx, lease.holder.projectId) })
  }
  settle(lease, now, ctx, notices)
  if (lease.holder?.projectId === projectId && !lease.queue.some((q) => q.projectId === projectId)) {
    // settle() just gave it to this project (the queue had nobody ahead)
    return { lease, result: { status: 'granted' }, notices: notices.filter((n) => !(n.kind === 'granted' && n.projectId === projectId)) }
  }
  return { lease, result: { status: 'queued', position: positionOf(lease, projectId), updated, alsoHolder: lease.holder?.projectId === projectId }, notices }
}

// The holder lets go (its own release_device, or the user's Release). A
// project that's only waiting withdraws its request instead.
export function releaseDevice(current: DeviceLease, projectId: string, note: unknown, now: number, ctx: LeaseContext, byUser = false): LeaseStep<ReleaseResult> {
  const lease = clone(current)
  const notices: DeviceNotice[] = []
  const holder = lease.holder
  if (!holder || holder.projectId !== projectId) {
    if (!byUser && lease.queue.some((q) => q.projectId === projectId)) {
      lease.queue = lease.queue.filter((q) => q.projectId !== projectId)
      return { lease, result: { status: 'withdrawn' }, notices }
    }
    return { lease: current, result: { status: 'error', message: holder ? `Your project doesn't have ${ctx.device}: ${ctx.nameOf(holder.projectId)} does.` : `Nobody has ${ctx.device}; there's nothing to release.` }, notices }
  }
  const n = clean(note, NOTE_MAX)
  const entry: DeviceHistoryEntry = { projectId, plan: holder.plan, since: holder.since, until: now, ...(n ? { note: n } : {}), ...(byUser ? { byUser: true } : {}) }
  lease.history = [entry, ...lease.history].slice(0, HISTORY_MAX)
  lease.holder = null
  lease.lastReleasedBy = projectId
  if (byUser) {
    notices.push({
      projectId,
      kind: 'released-by-user',
      text: `The user released ${ctx.device} from your project in Evani.App. Stop using it now. If you still need it, ask again with request_device and a plan.`
    })
  }
  settle(lease, now, ctx, notices)
  const next = (settled: DeviceLease) => settled.holder?.projectId // settle() may have handed it on
  const to = next(lease)
  return { lease, result: { status: 'released', ...(to ? { next: to } : {}) }, notices }
}

// The user's Remove on a waiting request.
export function removeRequest(current: DeviceLease, projectId: string, now: number, ctx: LeaseContext): LeaseStep<{ removed: boolean }> {
  if (!current.queue.some((q) => q.projectId === projectId)) return { lease: current, result: { removed: false }, notices: [] }
  const lease = clone(current)
  lease.queue = lease.queue.filter((q) => q.projectId !== projectId)
  const notices: DeviceNotice[] = [
    { projectId, kind: 'removed-by-user', text: `The user took your request for ${ctx.device} off its queue in Evani.App. If you still need it, ask again with request_device and a plan.` }
  ]
  settle(lease, now, ctx, notices)
  return { lease, result: { removed: true }, notices }
}

// Saved leases are read back carefully (a hand-edited or old file never breaks the planner).
export function parseLease(raw: any): DeviceLease {
  const req = (r: any): DeviceRequest | null =>
    r && typeof r.projectId === 'string' && r.projectId && typeof r.plan === 'string' ? { projectId: r.projectId, plan: clean(r.plan, PLAN_MAX), at: Number(r.at) || 0 } : null
  const holder = req(raw?.holder)
  const queue: DeviceRequest[] = []
  for (const r of Array.isArray(raw?.queue) ? raw.queue : []) {
    const q = req(r)
    if (q && !queue.some((x) => x.projectId === q.projectId)) queue.push(q)
  }
  const history: DeviceHistoryEntry[] = (Array.isArray(raw?.history) ? raw.history : [])
    .map((h: any) => {
      const r = req(h)
      return r ? { projectId: r.projectId, plan: r.plan, since: Number(h.since) || 0, until: Number(h.until) || 0, ...(h.note ? { note: clean(h.note, NOTE_MAX) } : {}), ...(h.byUser ? { byUser: true } : {}) } : null
    })
    .filter(Boolean)
    .slice(0, HISTORY_MAX)
  return {
    holder: holder ? { ...holder, since: Number(raw.holder.since) || holder.at, ...(raw.holder.toldWaiting ? { toldWaiting: true } : {}) } : null,
    queue,
    history,
    ...(typeof raw?.lastReleasedBy === 'string' && raw.lastReleasedBy ? { lastReleasedBy: raw.lastReleasedBy } : {})
  }
}

// ---- What the window and the tools show ----

export function deviceView(device: RegisteredDevice, lease: DeviceLease, connected: boolean, nameOf: (projectId: string) => string, state?: string): DeviceView {
  return {
    ...device,
    permission: asDevicePermission(device.permission),
    approvedProjects: device.approvedProjects ?? [],
    connected,
    ...(state ? { state } : {}),
    holder: lease.holder ? { ...lease.holder, projectName: nameOf(lease.holder.projectId) } : null,
    queue: serveOrder(lease).map((q, i) => ({ ...q, projectName: nameOf(q.projectId), position: i + 1 })),
    history: lease.history.map((h) => ({ ...h, projectName: nameOf(h.projectId) }))
  }
}

// Which device an agent means: its serial, its name, part of its name, or
// "phone" / "tablet" when there's only one.
export function findDevice<T extends Pick<RegisteredDevice, 'serial' | 'name' | 'kind' | 'model'>>(devices: T[], query: unknown): { device: T } | { error: string } {
  const q = clean(query, 200).toLowerCase().replace(/^the\s+/, '')
  const names = devices.map((d) => `"${d.name}"`).join(', ')
  if (!devices.length) return { error: 'No devices are added to Evani.App yet. The user adds them in the sidebar (Devices).' }
  if (!q) return { error: `Say which device: ${names}.` }
  const exact = devices.filter((d) => d.serial.toLowerCase() === q || d.name.toLowerCase() === q)
  if (exact.length === 1) return { device: exact[0] }
  // "phone", "tablets", and for a Meta Quest also "headset", "meta quest" or "vr headset".
  const kindNames = (k: DeviceKind): string[] => (k === 'quest' ? ['quest', 'headset', 'meta quest', 'vr headset', 'meta quest headset'] : [k])
  const kind = devices.filter((d) => kindNames(d.kind).some((n) => n === q || `${n}s` === q))
  if (kind.length === 1) return { device: kind[0] }
  const part = devices.filter((d) => d.name.toLowerCase().includes(q) || d.model.toLowerCase().includes(q))
  if (part.length === 1) return { device: part[0] }
  return { error: `${part.length > 1 || kind.length > 1 ? 'More than one device matches' : 'No device matches'} "${clean(query, 80)}". The devices: ${names}.` }
}

const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 5)

export function devicesText(views: DeviceView[], projectId: string): string {
  if (!views.length) return 'No devices are added to Evani.App yet. The user adds them in the sidebar (Devices).'
  const lines: string[] = []
  for (const d of views) {
    const conn = d.connected ? 'connected' : d.state ? `plugged in but ${d.state}` : 'not connected'
    // A Meta Quest: its own states (waiting for the question inside the headset, asleep, battery), and how to test on it.
    if (d.kind === 'quest') {
      const line = questLinkLine(questLink(d.state, d.connected), d)
      lines.push(`${d.name}: a ${QUEST_LABEL} headset. ${line}. While your project holds it, headset_preview opens this project's preview on it.`)
    } else lines.push(`${d.name}: a ${d.kind}, ${conn}.${d.hasPin ? ' Its unlock PIN is saved: unlock_device unlocks it while your project holds it.' : ''}`)
    if (d.holder) lines.push(`  In use by ${d.holder.projectName}${d.holder.projectId === projectId ? ' (your project)' : ''} since ${clock(d.holder.since)}: ${d.holder.plan}`)
    else lines.push('  Free.')
    for (const q of d.queue) lines.push(`  Waiting ${q.position}: ${q.projectName}${q.projectId === projectId ? ' (your project)' : ''}: ${q.plan}`)
  }
  lines.push('', 'Ask with request_device (device and plan) before using one, and give it back with release_device when that work is done.')
  return lines.join('\n')
}

export function requestText(r: RequestResult, view: DeviceView): string {
  if (r.status === 'error') return r.message
  if (r.status === 'granted')
    return r.already
      ? `Your project already has ${view.name} for this plan. Carry on, and release it with release_device when the work is done.`
      : `${view.name} is yours: ${view.holder?.plan ?? ''}\nIt stays yours until you release it with release_device; no time limit. If another project asks for it, you'll be told once.${view.connected ? '' : `\nNote: it isn't connected to this computer right now.`}`
  const where = r.position === 1 ? 'next in line' : `number ${r.position} in line`
  if (r.alsoHolder)
    return (
      `Your project already has ${view.name}, for: ${view.holder?.plan ?? ''}\nIf this request is part of that work, go ahead and use it under that check-out.\n` +
      `This new plan is ${r.updated ? 'updated and still ' : ''}queued as your project's next turn (${where}); other projects that are waiting go first. You'll be told when it's yours.`
    )
  return `${view.name} is in use by ${view.holder?.projectName ?? 'another project'}. ${r.updated ? 'Your plan is updated; you are still' : 'You are'} ${where}. Don't use it until you are told it's yours (or list_devices shows your project has it).`
}

export function releaseText(r: ReleaseResult, view: DeviceView, nameOf: (projectId: string) => string): string {
  if (r.status === 'error') return r.message
  if (r.status === 'withdrawn') return `Your project's request for ${view.name} is withdrawn.`
  return `${view.name} is released. ${r.next ? `It goes to ${nameOf(r.next)}, who was waiting.` : 'Nobody is waiting; it is free.'} Don't use it again until you ask for it and it's yours.`
}
