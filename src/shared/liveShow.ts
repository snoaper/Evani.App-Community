// Evani Live redesign, step 2 (owner 2026-12-08): what a project keeps for its shows, beside the stream's own
// settings. Pure (no Electron, no React): the main side keeps it in <data>/live/<project>.show.json
// (src/main/liveStream.ts showOf), the tab edits it (LiveChat, LivePolls, LiveBranding, LivePlanner,
// LiveScripts), tests/liveShow.test.mjs checks it.
//
//   - Polls: saved per project, started in the live chat as a YouTube poll only when the channel may (the
//     signed-in channel owns the chat) and no other poll is running.
//   - Chat: who may post and moderate, and which actions each message offers (delete, timeout, ban).
//   - This stream's extras: YouTube category and tags, a scheduled broadcast to use, and the microphone or
//     camera picked for this stream only (Computer Setup stays the default; the pick ends with the stream).
//   - Branding: banner template and placement, colours, logo, tagline, clock and up to three counters, each
//     element Locked, Position locked or Free; made into a banner template (brandingTemplate) so the existing
//     banner pipeline draws it in the preview and the stream alike.
//   - The planner: weeks of planned streams; "Load today's plan" fills This stream for Review & go live.
//   - Scripts: ordered steps (scene, wait, intro, chat, poll, mute, branding). Going live or ending in a script
//     only opens the same review or confirm as the desktop: runScript has no way to start or end a stream.

import type { BannerTemplate, PartLock } from './liveBanner'

export type ElementLock = PartLock
export const ELEMENT_LOCKS: readonly ElementLock[] = ['locked', 'position', 'free']
export const ELEMENT_LOCK_WORD: Record<ElementLock, string> = { locked: 'Locked', position: 'Position locked', free: 'Free' }
const isLock = (v: unknown): v is ElementLock => ELEMENT_LOCKS.includes(v as ElementLock)

// eslint-disable-next-line no-control-regex
const oneLine = (v: unknown, max: number): string => [...String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('')
// eslint-disable-next-line no-control-regex
const multiLine = (v: unknown, max: number): string => [...String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim()].slice(0, max).join('')
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const cleanId = (v: unknown): string | null => (typeof v === 'string' && ID_RE.test(v) ? v : null)
const HEX = /^#[0-9a-fA-F]{6}$/
const hex = (v: unknown, d: string): string => (typeof v === 'string' && HEX.test(v) ? v.toLowerCase() : d)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** A short id that never clashes with the ones there (the tab makes them; main checks them). */
export function newShowId(taken: Iterable<string>, base = 'x', rnd: () => number = Math.random): string {
  const have = new Set(taken)
  const stem = (base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x').slice(0, 24)
  for (let i = 0; i < 1000; i++) {
    const id = `${stem}-${Math.floor(rnd() * 36 ** 5).toString(36).padStart(5, '0')}`
    if (!have.has(id)) return id
  }
  return `${stem}-${Date.now().toString(36)}`
}

// ---- Polls (YouTube's own limits: a question up to 100 characters, 2 to 5 answers of up to 35) ----

export const POLL_QUESTION_MAX = 100
export const POLL_OPTION_MAX = 35
export const POLL_OPTIONS_MIN = 2
export const POLL_OPTIONS_MAX = 5
export const POLLS_MAX = 40

export interface SavedPoll {
  id: string
  question: string
  options: string[]
}

export function cleanPoll(raw: unknown): SavedPoll | null {
  const r = obj(raw)
  const id = cleanId(r.id)
  if (!id) return null
  return { id, question: oneLine(r.question, POLL_QUESTION_MAX), options: arr(r.options).map((o) => oneLine(o, POLL_OPTION_MAX)).slice(0, POLL_OPTIONS_MAX) }
}

/** Why this poll can't be started as it is (null: it can). Blank answers are left out first. */
export function pollProblem(p: { question: string; options: readonly string[] }): string | null {
  if (!oneLine(p.question, POLL_QUESTION_MAX)) return 'Write the question first.'
  const opts = p.options.map((o) => oneLine(o, POLL_OPTION_MAX)).filter(Boolean)
  if (opts.length < POLL_OPTIONS_MIN) return 'A poll needs at least two answers.'
  if (opts.length > POLL_OPTIONS_MAX) return `A YouTube poll has at most ${POLL_OPTIONS_MAX} answers.`
  if (new Set(opts.map((o) => o.toLowerCase())).size !== opts.length) return 'Two answers are the same.'
  return null
}

export const pollReady = (p: { question: string; options: readonly string[] }): { question: string; options: string[] } => ({
  question: oneLine(p.question, POLL_QUESTION_MAX),
  options: p.options.map((o) => oneLine(o, POLL_OPTION_MAX)).filter(Boolean).slice(0, POLL_OPTIONS_MAX)
})

/** The poll running in the live chat now (YouTube's pollEvent message), with its tallies when YouTube sends them. */
export interface ActivePoll {
  id: string // the poll's chat message id (ending it transitions this message)
  question: string
  options: { text: string; votes: number | null }[]
  startedAt: number
  mine: boolean // started from this tab or the deck
}

// ---- Chat: who may post and moderate ----

export type ChatRole = 'owner' | 'mod' | 'member' | 'viewer'
export type ModAction = 'delete' | 'timeout' | 'ban'
export const TIMEOUT_SECONDS = 300 // "Time out for 5 minutes"
export const MOD_WORD: Record<ModAction, string> = { delete: 'Remove message', timeout: 'Time out for 5 minutes', ban: 'Ban from this channel’s chat' }

export interface ChatPerms {
  post: boolean
  moderate: boolean // delete, time out and ban
  poll: boolean
  why: string | null // why not, in plain words (null: all allowed)
}

/**
 * What the connected channel may do in this stream's chat. Posting needs the YouTube sign-in (an API key only
 * reads); moderating and polls need the chat to be the channel's own (Evani.App made the broadcast on it, so
 * the channel is its owner). A chat not open yet allows nothing.
 */
export function chatPermsOf(o: { live: boolean; chatOpen: boolean; signedIn: boolean; expired?: boolean; ownChat: boolean }): ChatPerms {
  if (!o.live || !o.chatOpen) return { post: false, moderate: false, poll: false, why: 'The chat opens once you’re live.' }
  if (!o.signedIn) return { post: false, moderate: false, poll: false, why: 'Sign in to YouTube (Computer Setup) to post and moderate. The API key only reads.' }
  if (o.expired) return { post: false, moderate: false, poll: false, why: 'The YouTube sign-in has run out. Sign in again in Computer Setup.' }
  if (!o.ownChat) return { post: true, moderate: false, poll: false, why: 'This chat isn’t your channel’s own, so it can’t be moderated or polled from here.' }
  return { post: true, moderate: true, poll: true, why: null }
}

/** The moderation a message offers: none without permission; the channel's own and moderators' only removal. */
export function messageActions(m: { role?: ChatRole; mine?: boolean; authorId?: string | null }, perms: ChatPerms): ModAction[] {
  if (!perms.moderate) return []
  if (m.mine || m.role === 'owner' || m.role === 'mod' || !m.authorId) return ['delete']
  return ['delete', 'timeout', 'ban']
}

// ---- This stream's extras ----

// YouTube's video categories that can be picked (the usual list for most regions).
export const YT_CATEGORIES: readonly { id: string; name: string }[] = [
  { id: '20', name: 'Gaming' },
  { id: '28', name: 'Science & Technology' },
  { id: '27', name: 'Education' },
  { id: '24', name: 'Entertainment' },
  { id: '22', name: 'People & Blogs' },
  { id: '26', name: 'Howto & Style' },
  { id: '10', name: 'Music' },
  { id: '1', name: 'Film & Animation' },
  { id: '23', name: 'Comedy' },
  { id: '17', name: 'Sports' },
  { id: '2', name: 'Autos & Vehicles' },
  { id: '15', name: 'Pets & Animals' },
  { id: '19', name: 'Travel & Events' },
  { id: '25', name: 'News & Politics' },
  { id: '29', name: 'Nonprofits & Activism' }
]
export const isCategory = (v: unknown): v is string => YT_CATEGORIES.some((c) => c.id === v)

export const TAG_MAX = 60
export const TAGS_TOTAL_MAX = 500 // YouTube's limit for all tags together

/** Tags from a list or "a, b, c": trimmed, no duplicates, no < >, within YouTube's 500 characters. */
export function cleanTags(raw: unknown): string[] {
  const list = typeof raw === 'string' ? raw.split(',') : arr(raw)
  const out: string[] = []
  const seen = new Set<string>()
  let total = 0
  for (const t of list) {
    const tag = oneLine(t, TAG_MAX).replace(/[<>#]/g, '').trim()
    if (!tag || seen.has(tag.toLowerCase())) continue
    const cost = tag.length + (tag.includes(' ') ? 2 : 0) + (out.length ? 1 : 0)
    if (total + cost > TAGS_TOTAL_MAX) break
    total += cost
    seen.add(tag.toLowerCase())
    out.push(tag)
  }
  return out
}

export interface UseBroadcast {
  id: string // an upcoming YouTube broadcast on the channel
  title: string
  at: number | null // its scheduled start
}

export interface StreamExtras {
  categoryId: string | null
  tags: string[]
  scheduledAt: number | null // Edit details › Schedule: when (made on YouTube only with "Schedule on YouTube")
  useBroadcast: UseBroadcast | null // going live uses this broadcast instead of making a new one
  mic: { id: string | null } | null // this stream's microphone (id null: the computer's default); null: Computer Setup's
  camera: { id: string } | null // this stream's camera; null: Computer Setup's
  planId: string | null // the planned stream loaded into This stream
}

export const DEFAULT_EXTRAS: StreamExtras = { categoryId: null, tags: [], scheduledAt: null, useBroadcast: null, mic: null, camera: null, planId: null }
const YT_ID = /^[A-Za-z0-9_-]{4,128}$/
const time = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 8.64e15 ? Math.round(v) : null)

export function cleanExtras(raw: unknown): StreamExtras {
  const r = obj(raw)
  const ub = obj(r.useBroadcast)
  const mic = r.mic && typeof r.mic === 'object' ? obj(r.mic) : null
  const cam = r.camera && typeof r.camera === 'object' ? obj(r.camera) : null
  return {
    categoryId: isCategory(r.categoryId) ? r.categoryId : null,
    tags: cleanTags(r.tags),
    scheduledAt: time(r.scheduledAt),
    useBroadcast: typeof ub.id === 'string' && YT_ID.test(ub.id) ? { id: ub.id, title: oneLine(ub.title, 100), at: time(ub.at) } : null,
    mic: mic ? { id: typeof mic.id === 'string' && mic.id.length > 0 && mic.id.length <= 400 ? mic.id : null } : null,
    camera: cam && typeof cam.id === 'string' && cam.id.length > 0 && cam.id.length <= 400 ? { id: cam.id } : null,
    planId: cleanId(r.planId)
  }
}

/** The microphone a stream uses: this stream's pick over Computer Setup's. */
export const streamMicId = (computerMicId: string | null, extras: Pick<StreamExtras, 'mic'> | null | undefined): string | null => (extras?.mic ? extras.mic.id : computerMicId)
/** The camera a stream uses: this stream's pick over the one in the scene (from Computer Setup). */
export const streamCameraId = (sceneCameraId: string | null, extras: Pick<StreamExtras, 'camera'> | null | undefined): string | null => extras?.camera?.id ?? sceneCameraId

// ---- Branding ----

export type BrandTemplate = 'strip' | 'card'
export const BRAND_TEMPLATES: readonly { id: BrandTemplate; name: string }[] = [
  { id: 'strip', name: 'Full-width strip' },
  { id: 'card', name: 'Lower-third card' }
]
export type BrandDock = 'bottom' | 'top'
export const BRAND_DOCKS: readonly { id: BrandDock; name: string }[] = [
  { id: 'bottom', name: 'Bottom' },
  { id: 'top', name: 'Top' }
]
export type BrandSide = 'start' | 'end'

export const COUNTER_KINDS = ['youtube.liveViewers', 'youtube.subscribers', 'evani.liveNow', 'evani.last24h', 'evani.last7d', 'own.number', 'own.goal'] as const
export type CounterKind = (typeof COUNTER_KINDS)[number]
export const COUNTER_WORD: Record<CounterKind, string> = {
  'youtube.liveViewers': 'YouTube · live viewers',
  'youtube.subscribers': 'YouTube · subscribers',
  'evani.liveNow': 'Evani · copies live now',
  'evani.last24h': 'Evani · used today',
  'evani.last7d': 'Evani · used this week',
  'own.number': 'A number you set',
  'own.goal': 'A goal (number / target)'
}
export const COUNTERS_MAX = 3

export interface BrandCounter {
  id: string
  on: boolean
  kind: CounterKind
  label: string // the words under it ("watching now")
  value: number // own.number and own.goal
  target: number // own.goal
  lock: ElementLock
}

export interface LiveBranding {
  on: boolean // the branding banner is on show in every scene
  banner: { template: BrandTemplate; dock: BrandDock; lock: ElementLock }
  colors: { main: string; second: string; text: string; highlight: string; lock: ElementLock }
  logo: { on: boolean; file: string | null; side: BrandSide; lock: ElementLock } // file: in the project's live/branding/
  tagline: { on: boolean; text: string; lock: ElementLock }
  clock: { on: boolean; side: BrandSide; lock: ElementLock }
  counters: BrandCounter[]
}

export const DEFAULT_BRANDING: LiveBranding = {
  on: false,
  banner: { template: 'strip', dock: 'bottom', lock: 'position' },
  colors: { main: '#6d28d9', second: '#4c1d95', text: '#ffffff', highlight: '#facc15', lock: 'free' },
  logo: { on: true, file: null, side: 'start', lock: 'locked' },
  tagline: { on: true, text: '', lock: 'position' },
  clock: { on: false, side: 'end', lock: 'position' },
  counters: [{ id: 'viewers', on: true, kind: 'youtube.liveViewers', label: 'watching now', value: 0, target: 100, lock: 'position' }]
}

export const BRANDING_TEMPLATE_ID = 'evani-branding'
export const BRANDING_DIR = 'live/branding' // inside the project: the logo the owner picked
const LOGO_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(png|jpe?g|webp)$/i
const num = (v: unknown, d: number, min = 0, max = 1e9): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : d)

export function cleanBranding(raw: unknown): LiveBranding {
  const r = obj(raw)
  const d = DEFAULT_BRANDING
  const b = obj(r.banner)
  const c = obj(r.colors)
  const lg = obj(r.logo)
  const tg = obj(r.tagline)
  const ck = obj(r.clock)
  const counters: BrandCounter[] = []
  for (const x of r.counters === undefined ? d.counters : arr(r.counters)) {
    const o = obj(x)
    const id = cleanId(o.id)
    const kind = COUNTER_KINDS.includes(o.kind as CounterKind) ? (o.kind as CounterKind) : null
    if (!id || !kind || counters.some((y) => y.id === id)) continue
    // one number of your own and one goal at most: they are the banner's own number and goal
    if ((kind === 'own.number' || kind === 'own.goal') && counters.some((y) => y.kind === kind)) continue
    counters.push({ id, on: o.on !== false, kind, label: oneLine(o.label, 24), value: num(o.value, 0), target: num(o.target, 100, 1), lock: isLock(o.lock) ? o.lock : 'position' })
    if (counters.length >= COUNTERS_MAX) break
  }
  return {
    on: r.on === true,
    banner: { template: b.template === 'card' ? 'card' : 'strip', dock: b.dock === 'top' ? 'top' : 'bottom', lock: isLock(b.lock) ? b.lock : d.banner.lock },
    colors: { main: hex(c.main, d.colors.main), second: hex(c.second, d.colors.second), text: hex(c.text, d.colors.text), highlight: hex(c.highlight, d.colors.highlight), lock: isLock(c.lock) ? c.lock : d.colors.lock },
    logo: { on: lg.on !== false, file: typeof lg.file === 'string' && LOGO_FILE.test(lg.file) ? lg.file : null, side: lg.side === 'end' ? 'end' : 'start', lock: isLock(lg.lock) ? lg.lock : d.logo.lock },
    tagline: { on: tg.on !== false, text: oneLine(tg.text, 80), lock: isLock(tg.lock) ? tg.lock : d.tagline.lock },
    clock: { on: ck.on === true, side: ck.side === 'start' ? 'start' : 'end', lock: isLock(ck.lock) ? ck.lock : d.clock.lock },
    counters
  }
}

// Each element's content and its place: Locked keeps both, Position locked keeps its place, Free changes freely.
// The lock itself is always the owner's to change.
type Part = { name: string; lock: (b: LiveBranding) => ElementLock; place: (b: LiveBranding) => unknown; content: (b: LiveBranding) => unknown; put: (to: LiveBranding, from: LiveBranding, what: 'place' | 'content') => void }
const PARTS: Part[] = [
  {
    name: 'The banner',
    lock: (b) => b.banner.lock,
    place: (b) => [b.banner.template, b.banner.dock],
    content: (b) => b.on,
    put: (to, from, w) => (w === 'place' ? (to.banner = { ...to.banner, template: from.banner.template, dock: from.banner.dock }) : (to.on = from.on))
  },
  {
    name: 'The colours',
    lock: (b) => b.colors.lock,
    place: () => null,
    content: (b) => [b.colors.main, b.colors.second, b.colors.text, b.colors.highlight],
    put: (to, from, w) => {
      if (w === 'content') to.colors = { ...from.colors, lock: to.colors.lock }
    }
  },
  {
    name: 'The logo',
    lock: (b) => b.logo.lock,
    place: (b) => b.logo.side,
    content: (b) => [b.logo.on, b.logo.file],
    put: (to, from, w) => (w === 'place' ? (to.logo = { ...to.logo, side: from.logo.side }) : (to.logo = { ...to.logo, on: from.logo.on, file: from.logo.file }))
  },
  {
    name: 'The tagline',
    lock: (b) => b.tagline.lock,
    place: () => null,
    content: (b) => [b.tagline.on, b.tagline.text],
    put: (to, from, w) => {
      if (w === 'content') to.tagline = { ...to.tagline, on: from.tagline.on, text: from.tagline.text }
    }
  },
  {
    name: 'The clock',
    lock: (b) => b.clock.lock,
    place: (b) => b.clock.side,
    content: (b) => b.clock.on,
    put: (to, from, w) => (w === 'place' ? (to.clock = { ...to.clock, side: from.clock.side }) : (to.clock = { ...to.clock, on: from.clock.on }))
  }
]
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * The branding after an edit, with every lock kept: a Locked element comes back as it was, a Position-locked one
 * keeps its place (and a counter its place in the row), each refusal one plain line. The edit's own lock changes
 * always go through, so the owner can unlock first.
 */
export function applyBrandingEdit(beforeRaw: LiveBranding, nextRaw: unknown): { branding: LiveBranding; refused: string[] } {
  const before = cleanBranding(beforeRaw)
  const next = cleanBranding(nextRaw)
  const out: LiveBranding = structuredClone(next)
  const refused: string[] = []
  for (const p of PARTS) {
    const lock = p.lock(before)
    if (lock === 'free') continue
    if (!same(p.content(before), p.content(next)) && lock === 'locked') {
      p.put(out, before, 'content')
      refused.push(`${p.name} is locked, so it stays as it was.`)
    }
    if (!same(p.place(before), p.place(next))) {
      p.put(out, before, 'place')
      refused.push(`${p.name} is position locked, so it stays where it is.`)
    }
  }
  // counters: a locked one stays whole and in its place, a position-locked one keeps its place in the row (its
  // number and words may change); free ones fill the other places in the order the edit gave them
  const nextById = new Map(next.counters.map((c) => [c.id, c]))
  const fixedAt = new Map<number, BrandCounter>()
  before.counters.forEach((c, i) => {
    if (c.lock === 'free') return
    const n = nextById.get(c.id)
    const name = `The counter “${c.label || COUNTER_WORD[c.kind]}”`
    if (c.lock === 'locked') {
      if (!n || !same({ ...n, lock: c.lock }, c)) refused.push(`${name} is locked, so it stays as it was.`)
      fixedAt.set(i, { ...c, lock: n?.lock ?? c.lock })
      return
    }
    if (!n || next.counters.indexOf(n) !== i) refused.push(`${name} is position locked, so it stays in its place.`)
    fixedAt.set(i, n ?? c)
  })
  if (fixedAt.size) {
    const fixedIds = new Set([...fixedAt.values()].map((c) => c.id))
    const free = next.counters.filter((c) => !fixedIds.has(c.id))
    const merged: BrandCounter[] = []
    let fi = 0
    const total = fixedAt.size + free.length
    for (let i = 0; merged.length < total; i++) {
      const f = fixedAt.get(i)
      if (f) merged.push(f)
      else if (fi < free.length) merged.push(free[fi++])
    }
    out.counters = merged
  }
  return { branding: cleanBranding(out), refused }
}

/** May this part be edited in the editor (its fields enabled)? Its lock button is always there. */
export const canEdit = (lock: ElementLock, what: 'content' | 'place'): boolean => lock === 'free' || (lock === 'position' && what === 'content')

// The binding a counter's number comes from, and the words that sit under it.
const COUNTER_BINDING: Record<CounterKind, { source: string; field: string }> = {
  'youtube.liveViewers': { source: 'youtube', field: 'liveViewers' },
  'youtube.subscribers': { source: 'youtube', field: 'subscribers' },
  'evani.liveNow': { source: 'evani', field: 'liveNow' },
  'evani.last24h': { source: 'evani', field: 'last24h' },
  'evani.last7d': { source: 'evani', field: 'last7d' },
  'own.number': { source: 'own', field: 'number' },
  'own.goal': { source: 'own', field: 'goal' }
}
export const COUNTER_LABEL_DEFAULT: Record<CounterKind, string> = {
  'youtube.liveViewers': 'watching now',
  'youtube.subscribers': 'subscribers',
  'evani.liveNow': 'live right now',
  'evani.last24h': 'used today',
  'evani.last7d': 'used this week',
  'own.number': 'so far',
  'own.goal': 'goal'
}

/**
 * The branding as a banner template (src/shared/liveBanner.ts format), saved in the project as evani-branding: the
 * existing banner pipeline then draws it in the tab's preview and the stream the same. The clock is the stream's
 * own corner clock (settings.clock): a banner has no clock source.
 */
export function brandingTemplate(bRaw: LiveBranding, o: { logoAsset?: string | null } = {}): BannerTemplate {
  const b = cleanBranding(bRaw)
  const card = b.banner.template === 'card'
  const W = 1920
  const H = card ? 200 : 140
  const panelX = card ? 60 : 0
  const panelW = card ? 1200 : W
  const panelH = card ? 150 : H
  const panelY = card ? (b.banner.dock === 'top' ? 25 : 25) : 0
  const layers: BannerTemplate['layers'] = []
  layers.push({ type: 'shape', id: 'bar', lock: b.banner.lock, shape: card ? 'pill' : 'rect', x: panelX, y: panelY, w: panelW, h: panelH, fill: { type: 'linear', angle: 0, stops: [[0, '{{main}}'], [1, '{{second}}']] }, animate: { in: { preset: b.banner.dock === 'top' ? 'fade' : 'slideUp', duration: 0.5 } } } as BannerTemplate['layers'][number])
  const counters = b.counters.filter((c) => c.on)
  const pillW = 250
  const gap = 20
  const countersW = counters.length ? counters.length * pillW + (counters.length - 1) * gap : 0
  const inner = { x: panelX + 30, w: panelW - 60 }
  // the logo at its side, the counters at the other end, the tagline in between
  const logoW = b.logo.on ? 260 : 0
  const logoX = b.logo.side === 'start' ? inner.x : inner.x + inner.w - logoW
  const countersX = b.logo.side === 'start' ? inner.x + inner.w - countersW : inner.x
  if (b.logo.on) {
    const lh = Math.round(panelH * 0.6)
    const ly = panelY + Math.round((panelH - lh) / 2)
    if (o.logoAsset) layers.push({ type: 'image', id: 'logo', lock: b.logo.lock, asset: 'logo', x: logoX, y: ly, w: logoW, h: lh, fit: 'contain', animate: { in: { preset: 'pop', delay: 0.15 } } } as BannerTemplate['layers'][number])
    else layers.push({ type: 'logo', id: 'logo', lock: b.logo.lock, x: logoX, y: ly, h: lh, variant: 'white', animate: { in: { preset: 'pop', delay: 0.15 } } } as BannerTemplate['layers'][number])
  }
  const textFrom = b.logo.side === 'start' ? inner.x + logoW + (logoW ? 30 : 0) : inner.x + countersW + (countersW ? 30 : 0)
  const textTo = b.logo.side === 'start' ? countersX - (countersW ? 30 : 0) : logoX - (logoW ? 30 : 0)
  if (b.tagline.on && textTo - textFrom > 120)
    layers.push({ type: 'text', id: 'tagline', lock: b.tagline.lock, text: '{{tagline}}', x: textFrom, y: panelY + 15, w: textTo - textFrom, h: panelH - 30, font: 'display', size: card ? 46 : 48, color: '{{text}}', valign: 'middle', fit: 'shrink', animate: { in: { preset: 'slideUp', delay: 0.25 } } } as BannerTemplate['layers'][number])
  counters.forEach((c, i) => {
    const x = countersX + i * (pillW + gap)
    const ph = Math.min(96, panelH - 30)
    layers.push({
      type: 'group',
      id: `count-${c.id}`.slice(0, 40),
      lock: c.lock,
      x,
      y: panelY + Math.round((panelH - ph) / 2),
      w: pillW,
      h: ph,
      animate: { in: { preset: 'pop', delay: 0.35 + i * 0.1 } },
      layers: [
        { type: 'shape', shape: 'pill', x: 0, y: 0, w: pillW, h: ph, fill: i === 0 ? '{{highlight}}' : '#ffffff' },
        { type: 'text', text: `{{c${i + 1}}}`, x: 16, y: 4, w: pillW - 32, h: Math.round(ph * 0.55), font: 'display', size: 38, color: '#111111', align: 'center', fit: 'shrink' },
        { type: 'text', text: `{{c${i + 1}Label}}`, x: 16, y: Math.round(ph * 0.58), w: pillW - 32, h: Math.round(ph * 0.34), font: 'body', weight: 700, size: 20, color: '#2a2145', align: 'center', uppercase: true, fit: 'shrink' }
      ]
    } as BannerTemplate['layers'][number])
  })
  // the branding's own words, else this stream's tagline (Edit details, or a planned stream's)
  const bindings: NonNullable<BannerTemplate['bindings']> = {
    tagline: b.tagline.text ? { source: 'static', field: 'caption', value: b.tagline.text } : { source: 'stream', field: 'tagline', format: 'text', fallback: 'Live now', sample: 'Live now' }
  }
  counters.forEach((c, i) => {
    const src = COUNTER_BINDING[c.kind]
    bindings[`c${i + 1}`] = { source: src.source as never, field: src.field, format: c.kind === 'youtube.subscribers' ? 'compact' : c.kind === 'own.goal' ? 'text' : 'number', fallback: '–', sample: c.kind === 'own.goal' ? `${c.value} / ${c.target}` : '248' }
    bindings[`c${i + 1}Label`] = { source: 'static', field: 'caption', value: c.label || COUNTER_LABEL_DEFAULT[c.kind] }
  })
  return {
    formatVersion: 1,
    id: BRANDING_TEMPLATE_ID,
    name: 'Your branding',
    description: 'Made by Evani Live’s branding editor (Project Setup › Edit branding). Change it there; edits here are replaced.',
    canvas: { width: W, height: H, dock: b.banner.dock },
    options: {
      main: { type: 'color', label: 'Main colour', default: b.colors.main },
      second: { type: 'color', label: 'Second colour', default: b.colors.second },
      text: { type: 'color', label: 'Text colour', default: b.colors.text },
      highlight: { type: 'color', label: 'Highlight', default: b.colors.highlight }
    },
    ...(o.logoAsset ? { assets: { logo: { file: o.logoAsset } } } : {}),
    bindings,
    layers
  } as BannerTemplate
}

/** The own number and goal the banner shows (the existing banner's own numbers), from the branding's counters. */
export function brandingOwn(b: LiveBranding): { number?: { value: number; label: string }; goal?: { value: number; target: number; label: string } } {
  const n = b.counters.find((c) => c.kind === 'own.number')
  const g = b.counters.find((c) => c.kind === 'own.goal')
  return { ...(n ? { number: { value: n.value, label: n.label || 'so far' } } : {}), ...(g ? { goal: { value: g.value, target: g.target, label: g.label || 'goal' } } : {}) }
}

// ---- Scripts ----

export type ScriptStep =
  | { kind: 'scene'; sceneId: string }
  | { kind: 'wait'; seconds: number }
  | { kind: 'intro' }
  | { kind: 'chat'; text: string }
  | { kind: 'poll'; pollId: string }
  | { kind: 'mic'; on: boolean }
  | { kind: 'camera'; on: boolean }
  | { kind: 'branding'; on: boolean }
  | { kind: 'goLive' } // opens Review & go live on the PC; the script waits for the owner's Go live
  | { kind: 'end' } // opens the End stream confirm on the PC; the script waits for the owner's answer

export const STEP_KINDS: readonly ScriptStep['kind'][] = ['scene', 'wait', 'intro', 'chat', 'poll', 'mic', 'camera', 'branding', 'goLive', 'end']
export const STEP_NAME: Record<ScriptStep['kind'], string> = {
  scene: 'Switch scene',
  wait: 'Wait',
  intro: 'Play the intro',
  chat: 'Post a chat message',
  poll: 'Start a poll',
  mic: 'Microphone on or off',
  camera: 'Camera on or off',
  branding: 'Show or hide the branding',
  goLive: 'Go live (asks first)',
  end: 'End the stream (asks first)'
}
export const SCRIPT_NAME_MAX = 40
export const SCRIPT_STEPS_MAX = 40
export const SCRIPTS_MAX = 30
export const WAIT_MAX_S = 600
export const CHAT_TEXT_MAX = 200

export interface LiveScript {
  id: string
  name: string
  steps: ScriptStep[]
}

export function cleanStep(raw: unknown): ScriptStep | null {
  const r = obj(raw)
  switch (r.kind) {
    case 'scene':
      return typeof r.sceneId === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(r.sceneId) ? { kind: 'scene', sceneId: r.sceneId } : null
    case 'wait':
      return { kind: 'wait', seconds: num(r.seconds, 5, 1, WAIT_MAX_S) }
    case 'intro':
    case 'goLive':
    case 'end':
      return { kind: r.kind }
    case 'chat': {
      const text = oneLine(r.text, CHAT_TEXT_MAX)
      return text ? { kind: 'chat', text } : null
    }
    case 'poll':
      return cleanId(r.pollId) ? { kind: 'poll', pollId: r.pollId as string } : null
    case 'mic':
    case 'camera':
    case 'branding':
      return { kind: r.kind, on: r.on !== false }
    default:
      return null
  }
}

export function cleanScript(raw: unknown): LiveScript | null {
  const r = obj(raw)
  const id = cleanId(r.id)
  if (!id) return null
  const steps = arr(r.steps).map(cleanStep).filter((s): s is ScriptStep => !!s).slice(0, SCRIPT_STEPS_MAX)
  return { id, name: oneLine(r.name, SCRIPT_NAME_MAX) || 'Script', steps }
}

/** One step in plain words ("Switch scene: Screen + camera"). */
export function stepWords(s: ScriptStep, names: { scene?: (id: string) => string | null; poll?: (id: string) => string | null } = {}): string {
  switch (s.kind) {
    case 'scene':
      return `Switch scene: ${names.scene?.(s.sceneId) ?? 'a scene that isn’t there any more'}`
    case 'wait':
      return `Wait ${s.seconds} s`
    case 'chat':
      return `Post in chat: “${s.text}”`
    case 'poll':
      return `Start poll: ${names.poll?.(s.pollId) ?? 'a poll that isn’t saved any more'}`
    case 'mic':
      return s.on ? 'Microphone on' : 'Mute the microphone'
    case 'camera':
      return s.on ? 'Camera on' : 'Camera off'
    case 'branding':
      return s.on ? 'Show the branding' : 'Hide the branding'
    default:
      return STEP_NAME[s.kind]
  }
}

type Done = { ok: true; words?: string } | { ok: false; error: string }

/**
 * What a script may do. There is no "start" or "end": going live and ending only open the review or the confirm
 * on the PC (askGoLive / askEnd), and the script waits for the owner's answer (waitAnswer: true once live or
 * ended, false when he said no or didn't answer).
 */
export interface ScriptDeps {
  scene(id: string): Promise<Done>
  intro(): Promise<Done>
  chat(text: string): Promise<Done>
  poll(pollId: string): Promise<Done>
  mic(on: boolean): Promise<Done>
  camera(on: boolean): Promise<Done>
  branding(on: boolean): Promise<Done>
  askGoLive(): Promise<Done>
  askEnd(): Promise<Done>
  waitAnswer(kind: 'goLive' | 'end'): Promise<boolean>
  sleep(ms: number): Promise<void>
  stopped(): boolean
  onStep?(index: number, words: string): void
}

export type ScriptResult = { ok: true; done: number; words: string } | { ok: false; done: number; error: string }

export async function runScript(script: LiveScript, d: ScriptDeps, names: Parameters<typeof stepWords>[1] = {}): Promise<ScriptResult> {
  let i = 0
  for (; i < script.steps.length; i++) {
    if (d.stopped()) return { ok: false, done: i, error: 'Stopped.' }
    const s = script.steps[i]
    d.onStep?.(i, stepWords(s, names))
    let r: Done
    switch (s.kind) {
      case 'scene':
        r = await d.scene(s.sceneId)
        break
      case 'wait':
        await d.sleep(Math.min(WAIT_MAX_S, Math.max(1, s.seconds)) * 1000)
        r = { ok: true }
        break
      case 'intro':
        r = await d.intro()
        break
      case 'chat':
        r = await d.chat(s.text)
        break
      case 'poll':
        r = await d.poll(s.pollId)
        break
      case 'mic':
        r = await d.mic(s.on)
        break
      case 'camera':
        r = await d.camera(s.on)
        break
      case 'branding':
        r = await d.branding(s.on)
        break
      case 'goLive':
      case 'end': {
        r = s.kind === 'goLive' ? await d.askGoLive() : await d.askEnd()
        if (r.ok && !(await d.waitAnswer(s.kind))) return { ok: false, done: i, error: s.kind === 'goLive' ? 'You didn’t go live, so the script stopped there.' : 'You kept streaming, so the script stopped there.' }
        break
      }
    }
    if (!r.ok) return { ok: false, done: i, error: `Step ${i + 1} (${stepWords(s, names)}): ${r.error}` }
  }
  return { ok: true, done: i, words: `“${script.name}” ran all ${i} step${i === 1 ? '' : 's'}.` }
}

// ---- The planner ----

export const PLANS_MAX = 200
export const PLAN_WEEKS = 5

export interface PlannedStream {
  id: string
  at: number // when it starts (ms)
  title: string
  description: string
  tagline: string
  tags: string[]
  thumbnail: string | null // a picture in the project (relative path)
  scene: string | null // the opening scene (a scene id, or "intro")
  playlist: string // a playlist or notes for the show
  notes: string
  scriptId: string | null
  broadcastId: string | null // scheduled on YouTube ahead of time (only by the owner's click)
  privacy: PlanPrivacy | null // who can watch when scheduled (null: Project Setup's choice)
  yt: PlanYtSent | null // what was last sent to YouTube for it (time, words, privacy, thumbnail)
  prevBroadcastId?: string | null // the event it was linked to before Re-schedule (kept on YouTube as it is; only a link here)
}

export type PlanPrivacy = 'public' | 'unlisted' | 'private'
export const PLAN_PRIVACIES: readonly PlanPrivacy[] = ['public', 'unlisted', 'private']
const isPrivacy = (v: unknown): v is PlanPrivacy => PLAN_PRIVACIES.includes(v as PlanPrivacy)

/** What Evani.App last sent to YouTube for a scheduled plan: a later edit is compared with it. */
export interface PlanYtSent {
  at: number
  title: string
  description: string
  privacy: PlanPrivacy
  thumb: string | null // the thumbnail's stamp when it was uploaded (path, time and size), or null: none sent
  sentAt: number
}

export function cleanYtSent(raw: unknown): PlanYtSent | null {
  const r = obj(raw)
  const at = time(r.at)
  if (at === null || !isPrivacy(r.privacy)) return null
  return {
    at,
    title: oneLine(r.title, 100),
    description: multiLine(r.description, 5000),
    privacy: r.privacy,
    thumb: typeof r.thumb === 'string' && r.thumb.length <= 300 ? r.thumb : null,
    sentAt: time(r.sentAt) ?? at
  }
}

const REL_PIC = /^(?![/\\])(?!.*\.\.)[A-Za-z0-9 _./\\-]{1,200}\.(png|jpe?g)$/i

export function cleanPlan(raw: unknown): PlannedStream | null {
  const r = obj(raw)
  const id = cleanId(r.id)
  const at = time(r.at)
  if (!id || at === null) return null
  return {
    id,
    at,
    title: oneLine(r.title, 100).replace(/[<>]/g, ''),
    description: multiLine(r.description, 5000).replace(/[<>]/g, ''),
    tagline: oneLine(r.tagline, 80),
    tags: cleanTags(r.tags),
    thumbnail: typeof r.thumbnail === 'string' && REL_PIC.test(r.thumbnail) ? r.thumbnail.replace(/\\/g, '/') : null,
    scene: typeof r.scene === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(r.scene) ? r.scene : null,
    playlist: multiLine(r.playlist, 2000),
    notes: multiLine(r.notes, 4000),
    scriptId: cleanId(r.scriptId),
    broadcastId: typeof r.broadcastId === 'string' && YT_ID.test(r.broadcastId) ? r.broadcastId : null,
    privacy: isPrivacy(r.privacy) ? r.privacy : null,
    yt: typeof r.broadcastId === 'string' && YT_ID.test(r.broadcastId) ? cleanYtSent(r.yt) : null,
    prevBroadcastId: typeof r.prevBroadcastId === 'string' && YT_ID.test(r.prevBroadcastId) ? r.prevBroadcastId : null
  }
}

// ---- A planned stream's thumbnail ----
// The owner (8 Dec 2026): a thumbnail was made at the path the planner named, but the planner showed "Ready: null"
// and asked again. The open form never took up the path main saved on "Make thumbnail" (and a later Save could
// wipe it), and nothing looked for the file once it arrived. Now a picture at the planner's own path is attached
// to its plan whenever it is there, "Make thumbnail" never asks twice, and the line says plainly how it stands.

/** Where "Make thumbnail" asks for the picture (relative to the project). The id already starts "plan-". */
export const planThumbPath = (planId: string): string => `live/thumbnails/plan-${planId}.png`

/** The planner's thumbnail line (`state` from the view's thumbs): never "null". */
export function planThumbWords(thumbnail: string | null | undefined, state: 'ready' | 'making' | undefined): string {
  const name = thumbnail ? (thumbnail.split(/[\\/]/).pop() ?? '') : ''
  if (state === 'ready' && name) return `Ready: ${name}`
  if (state === 'making') return 'Being made by your image route…'
  if (name) return `Waiting for ${name}`
  return 'None yet'
}

/**
 * Plans whose picture at the planner's own path is there but not attached (none set, or one that is gone): that
 * picture attached. `exists(rel)` looks in the project. Null when nothing changes.
 */
export function attachMadeThumbs(plans: readonly PlannedStream[], exists: (rel: string) => boolean): PlannedStream[] | null {
  let changed = false
  const out = plans.map((p) => {
    const rel = planThumbPath(p.id)
    if (p.thumbnail === rel || (p.thumbnail && exists(p.thumbnail)) || !exists(rel)) return p
    changed = true
    return { ...p, thumbnail: rel }
  })
  return changed ? out : null
}

/** "Make thumbnail": attach the picture already at the planner's path, say it is already asked for, or ask. */
export function planThumbStep(planId: string, exists: (rel: string) => boolean, asked: boolean): 'attach' | 'asked' | 'ask' {
  if (exists(planThumbPath(planId))) return 'attach'
  return asked ? 'asked' : 'ask'
}

export const PLAN_THUMB_W = 1280
export const PLAN_THUMB_H = 720
export const PLAN_THUMB_MAX_BYTES = 2 * 1024 * 1024

/** "Browse…": the middle 16:9 part of a picture w×h (cropped, never stretched), to be scaled to 1280x720. */
export function thumbCrop(w: number, h: number): { x: number; y: number; width: number; height: number } | null {
  if (!(w >= 16 && h >= 9)) return null
  const want = PLAN_THUMB_W / PLAN_THUMB_H
  if (w / h > want) {
    const width = Math.round(h * want)
    return { x: Math.floor((w - width) / 2), y: 0, width, height: h }
  }
  const height = Math.round(w / want)
  return { x: 0, y: Math.floor((h - height) / 2), width: w, height }
}

/** A save from the tab keeps main's thumbnail when the form never took it up (an older copy of the plan). */
export function keepPlanThumb(form: PlannedStream, prev: PlannedStream | undefined): PlannedStream {
  return prev && prev.thumbnail && !form.thumbnail ? { ...form, thumbnail: prev.thumbnail } : form
}

// ---- Scheduling a planned stream on YouTube (the owner's click, after the review) ----

export const PRIVACY_WORD: Record<PlanPrivacy, string> = { public: 'Public', unlisted: 'Unlisted', private: 'Private' }
export const SCHEDULE_LEAD_MS = 2 * 60_000 // YouTube needs the start a little ahead

/** Who can watch a plan once scheduled: its own choice, else Project Setup's. */
export const planPrivacy = (plan: Pick<PlannedStream, 'privacy'>, projectPrivacy: PlanPrivacy): PlanPrivacy => plan.privacy ?? projectPrivacy

/** What the event's privacy means, in plain words, for the review. */
export function privacyMeaning(p: PlanPrivacy): string {
  if (p === 'public') return 'Public: as soon as it is scheduled, anyone can see this upcoming event on your channel and in YouTube search, and subscribers may be told about it.'
  if (p === 'unlisted') return 'Unlisted: only people you give the link to can see the upcoming event.'
  return 'Private: only you can see the upcoming event.'
}

export interface ScheduleReview {
  rows: { label: string; value: string; test: string }[]
  problems: string[] // anything that stops it being sent
  publicFacing: boolean
  privacy: PlanPrivacy
}

/** The plain review shown before anything goes to YouTube. */
export function scheduleReview(o: { plan: PlannedStream; projectPrivacy: PlanPrivacy; signedIn: boolean; channel: string | null; thumbReady: boolean; saved: boolean; now: number; when: string }): ScheduleReview {
  const privacy = planPrivacy(o.plan, o.projectPrivacy)
  const problems: string[] = []
  if (!o.signedIn) problems.push('Sign in to YouTube first (Computer Setup › YouTube).')
  if (!o.saved) problems.push('Save the planned stream first.')
  if (o.plan.at < o.now + SCHEDULE_LEAD_MS) problems.push('Pick a time at least a few minutes from now.')
  if (!o.plan.title.trim()) problems.push('Give it a title first.')
  const desc = o.plan.description.trim()
  return {
    privacy,
    publicFacing: privacy === 'public',
    problems,
    rows: [
      { label: 'Channel', value: o.channel ?? 'Not connected', test: 'channel' },
      { label: 'Starts', value: o.when, test: 'when' },
      { label: 'Title', value: o.plan.title || 'Untitled stream', test: 'title' },
      { label: 'Description', value: desc ? (desc.length > 160 ? `${desc.slice(0, 157)}…` : desc) : 'None', test: 'description' },
      { label: 'Thumbnail', value: o.thumbReady ? 'Yes: uploaded with it' : o.plan.thumbnail ? 'Not ready yet: you can send it later with Update' : 'None', test: 'thumbnail' },
      { label: 'Who can watch', value: privacyMeaning(privacy), test: 'privacy' }
    ]
  }
}

export type PlanYtField = 'time' | 'title' | 'description' | 'thumbnail' | 'privacy'
const FIELD_WORD: Record<PlanYtField, string> = { time: 'time', title: 'title', description: 'description', thumbnail: 'thumbnail', privacy: 'who can watch' }

/** What was changed here since it was last sent to YouTube (`thumbNow`: the thumbnail's stamp now, null when there is none on disk). */
export function planYtChanges(plan: PlannedStream, thumbNow: string | null): PlanYtField[] {
  const sent = plan.yt
  if (!plan.broadcastId || !sent) return []
  const out: PlanYtField[] = []
  if (Math.abs(plan.at - sent.at) >= 60_000) out.push('time')
  if (plan.title !== sent.title) out.push('title')
  if (plan.description !== sent.description) out.push('description')
  if (thumbNow && thumbNow !== sent.thumb) out.push('thumbnail')
  if (plan.privacy && plan.privacy !== sent.privacy) out.push('privacy')
  return out
}

/** "the time, title and thumbnail" */
export function fieldWords(fields: readonly PlanYtField[]): string {
  const w = fields.map((f) => FIELD_WORD[f])
  return w.length <= 1 ? (w[0] ?? '') : `${w.slice(0, -1).join(', ')} and ${w.at(-1)}`
}

/** The event as YouTube has it now (from liveBroadcasts.list), for the state check. */
export interface RemoteEvent {
  life: string
  title: string
  scheduledStart: string | null
  privacy: string
}

export type PlanYtState = 'unknown' | 'scheduled' | 'changedThere' | 'removed' | 'live' | 'ended'

/** How a scheduled plan's event stands on YouTube. `remote`: undefined not looked up yet, null not found. */
export function planYtState(plan: PlannedStream, remote: RemoteEvent | null | undefined): { state: PlanYtState; changed: PlanYtField[] } {
  if (!plan.broadcastId) return { state: 'unknown', changed: [] }
  if (remote === undefined) return { state: 'unknown', changed: [] }
  if (remote === null || remote.life === 'revoked') return { state: 'removed', changed: [] }
  if (remote.life === 'complete') return { state: 'ended', changed: [] }
  if (['live', 'liveStarting', 'testing', 'testStarting'].includes(remote.life)) return { state: 'live', changed: [] }
  const sent = plan.yt
  if (!sent) return { state: 'scheduled', changed: [] }
  const changed: PlanYtField[] = []
  const at = Date.parse(remote.scheduledStart ?? '')
  if (Number.isFinite(at) && at > 0 && Math.abs(at - sent.at) >= 60_000) changed.push('time')
  if (remote.title && remote.title !== sent.title) changed.push('title')
  if (isPrivacy(remote.privacy) && remote.privacy !== sent.privacy) changed.push('privacy')
  return { state: changed.length ? 'changedThere' : 'scheduled', changed }
}

/**
 * Re-schedule (the owner, 8 Dec 2026: "I started it way early and stopped it, so I just need to re-schedule it"):
 * offered when the linked event can't be used for the plan any more: it has run, is on air, or is gone from
 * YouTube. An upcoming event is changed with Update instead, and an unknown one (not looked up yet) waits.
 */
export const canReschedule = (state: PlanYtState): boolean => state === 'ended' || state === 'live' || state === 'removed'

/** What the planner shows for a scheduled plan (LiveShowView.yt). */
export interface PlanYtView {
  state: PlanYtState
  changedThere: PlanYtField[] // changed on YouTube itself
  changedHere: PlanYtField[] // changed here, not sent yet
  remoteAt: number | null // the start time YouTube has
  remoteTitle: string | null
  checkedAt: number | null
}

/** The scheduled plan a stream will go live on (Load today's plan put it in This stream). */
export function scheduledPlanOf(show: Pick<LiveShow, 'plans' | 'extras'>): PlannedStream | null {
  const id = show.extras.useBroadcast?.id
  return id ? (show.plans.find((p) => p.broadcastId === id) ?? null) : null
}

const dayKey = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}
export const sameDay = (a: number, b: number): boolean => dayKey(a) === dayKey(b)

/** Today's planned stream: the next one still to come today, else the latest one earlier today; null: none today. */
export function todaysPlan(plans: readonly PlannedStream[], now: number): PlannedStream | null {
  const today = plans.filter((p) => sameDay(p.at, now)).sort((a, b) => a.at - b.at)
  return today.find((p) => p.at >= now - 3 * 3600_000) ?? today.at(-1) ?? null
}

export const startOfDay = (t: number): number => {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
/** Monday 00:00 of the week t is in (local time). */
export function startOfWeek(t: number): number {
  const d = new Date(startOfDay(t))
  const back = (d.getDay() + 6) % 7
  d.setDate(d.getDate() - back)
  return d.getTime()
}

export interface PlanDay {
  at: number // 00:00 that day
  plans: PlannedStream[]
  today: boolean
  past: boolean
}
/** The calendar: `weeks` weeks from the week `from` is in, Monday first, each day's plans in time order. */
export function planWeeks(plans: readonly PlannedStream[], from: number, now: number, weeks = PLAN_WEEKS): PlanDay[][] {
  const out: PlanDay[][] = []
  const d = new Date(startOfWeek(from))
  for (let w = 0; w < weeks; w++) {
    const row: PlanDay[] = []
    for (let i = 0; i < 7; i++) {
      const at = d.getTime()
      row.push({ at, plans: plans.filter((p) => sameDay(p.at, at)).sort((a, b) => a.at - b.at), today: sameDay(at, now), past: at + 86_400_000 <= now })
      d.setDate(d.getDate() + 1)
    }
    out.push(row)
  }
  return out
}

/** "Draft with AI": what the model is asked (one JSON answer, nothing else). */
export function draftPrompt(o: { note: string; project: string; when: string; previous?: { title: string }[] }): string {
  const prev = (o.previous ?? []).slice(0, 6).map((p) => `- ${p.title}`).join('\n')
  return [
    `Write the YouTube live stream details for a planned stream on the channel of the project "${oneLine(o.project, 80)}" (${oneLine(o.when, 60)}).`,
    `The owner's note: ${oneLine(o.note, 600)}`,
    prev ? `Earlier planned streams (keep the style, don't repeat):\n${prev}` : '',
    'Answer with one JSON object only, no other words: {"title": "...", "description": "...", "tagline": "...", "tags": ["...", "..."]}.',
    'title: up to 100 characters, no < or >. description: 2 to 5 short paragraphs, plain text, up to 1500 characters. tagline: one line up to 80 characters for the on-stream banner. tags: 5 to 12 short tags.'
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * What "Draft with AI" saves the moment it finishes: a new plan is the form with the draft's words; a saved one
 * keeps what was saved (the owner's unsaved edits stay in the form, "Not saved yet") plus the draft's words. The
 * YouTube link is always the saved one's.
 */
export function planWithDraft(form: PlannedStream, before: PlannedStream | null, draft: { title: string; description: string; tagline: string; tags: string[] }): PlannedStream {
  const base = before ?? form
  return { ...base, title: draft.title, description: draft.description, tagline: draft.tagline, tags: [...draft.tags], broadcastId: before?.broadcastId ?? null, yt: before?.yt ?? null }
}

/** The model's answer, checked: null when it isn't the JSON asked for. */
export function parseDraft(text: string): { title: string; description: string; tagline: string; tags: string[] } | null {
  const m = /\{[\s\S]*\}/.exec(String(text ?? ''))
  if (!m) return null
  let raw: unknown
  try {
    raw = JSON.parse(m[0])
  } catch {
    return null
  }
  const r = obj(raw)
  const title = oneLine(r.title, 100).replace(/[<>]/g, '')
  if (!title) return null
  return { title, description: multiLine(r.description, 5000).replace(/[<>]/g, ''), tagline: oneLine(r.tagline, 80), tags: cleanTags(r.tags) }
}

// ---- Everything a project keeps for its shows ----

export interface LiveShow {
  polls: SavedPoll[]
  branding: LiveBranding
  plans: PlannedStream[]
  scripts: LiveScript[]
  extras: StreamExtras
}

export const emptyShow = (): LiveShow => ({ polls: [], branding: structuredClone(DEFAULT_BRANDING), plans: [], scripts: [], extras: { ...DEFAULT_EXTRAS } })

export function cleanShow(raw: unknown): LiveShow {
  const r = obj(raw)
  const uniq = <T extends { id: string }>(xs: (T | null)[], max: number): T[] => {
    const seen = new Set<string>()
    const out: T[] = []
    for (const x of xs) if (x && !seen.has(x.id) && out.length < max) (seen.add(x.id), out.push(x))
    return out
  }
  return {
    polls: uniq(arr(r.polls).map(cleanPoll), POLLS_MAX),
    branding: cleanBranding(r.branding),
    plans: uniq(arr(r.plans).map(cleanPlan), PLANS_MAX).sort((a, b) => a.at - b.at),
    scripts: uniq(arr(r.scripts).map(cleanScript), SCRIPTS_MAX),
    extras: cleanExtras(r.extras)
  }
}

/** What the tab shows (LiveView.show): the saved show, plus the poll running now and what the channel may do. */
export interface LiveShowView extends LiveShow {
  activePoll: ActivePoll | null
  perms: ChatPerms
  running: { scriptId: string; name: string; step: number; words: string } | null // a script running now
  drafting: string[] // plan ids "Draft with AI" is writing for
  thumbs: Record<string, 'ready' | 'making'> // planned streams' thumbnails: on disk, or asked for
  upcoming: UseBroadcast[] | null // the channel's upcoming broadcasts (null: not looked up yet)
  yt?: Record<string, PlanYtView> // scheduled plans: how their YouTube events stand (by plan id)
}
