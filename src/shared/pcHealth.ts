// The other PC's health, seen from this one (the owner, 21 Nov 2026: "the other pc evani keeps closing anyway for us to
// check on it's health"). Each Evani.App adds a small, optional health note to the hello it already sends every 30 s
// to the PCs a project is synced with (syncEngineCore.ts `hello`, "Sync with…", docs/sync-with.md): how long this run
// has been up, how busy the PC is, Evani.App's own memory, the jobs running and the last time Evani.App closed without
// closing normally (freezeWatch.ts previousRunReport, kept in logs/last-close.json so it survives normal restarts).
// The Evani.Link box at the top left of the sidebar shows it under the other PC (LinkPeerHealth.tsx), and a new
// unexpected close there is said once in the chat and as a Windows notice (projectSync.ts).
//
// Backward compatible both ways: an older Evani.App ignores the field (its parseMessage keeps only the words it
// knows), and a hello from an older Evani.App has none (the box then shows only up/down and the version).
// Pure and Electron-free (tests/pcHealth.test.mjs).

export type PcCloseKind = 'crash' | 'pc-restart' | 'windows-shutdown'

export interface PcClose {
  at: number // its last sign of life (ms since 1970)
  kind: PcCloseKind
  doing: string // the last few things it was doing, shortened ('' when nothing was recorded)
}

export interface PcHealth {
  startedAt: number // when this run of Evani.App started (ms since 1970)
  cpu: number | null // how busy the PC's processor is, % (0-100)
  ram: number | null // how much of the PC's memory is in use, % (0-100)
  appMb: number | null // Evani.App's main process memory, MB
  heapMb: number | null // its JavaScript memory in use, MB (what ran out on 16 Nov)
  heapLimitMb: number | null // ...and the most it may use, MB
  jobs: number // jobs (helpers and chats) running now, in every project
  closes24h: number // unexpected closes in the last 24 hours (not counting the PC going down)
  lastClose: PcClose | null
}

export const DOING_MAX = 240
const EARLIEST = Date.UTC(2024, 0, 1)
const DAY = 86_400_000

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
const time = (v: unknown, now: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= EARLIEST && v <= now + DAY ? Math.round(v) : null)
const pct = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(100, Math.max(0, v))) : null)
const mb = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 4_194_304 ? Math.round(v) : null)
const count = (v: unknown, max: number): number => (Number.isSafeInteger(v) && (v as number) >= 0 ? Math.min(v as number, max) : 0)

// What another PC sent, checked field by field; null when it isn't a health note at all.
export function parseHealth(raw: unknown, now: number): PcHealth | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const h = raw as Record<string, unknown>
  const startedAt = time(h.startedAt, now)
  if (startedAt === null) return null
  return {
    startedAt,
    cpu: pct(h.cpu),
    ram: pct(h.ram),
    appMb: mb(h.appMb),
    heapMb: mb(h.heapMb),
    heapLimitMb: mb(h.heapLimitMb),
    jobs: count(h.jobs, 1000),
    closes24h: count(h.closes24h, 100),
    lastClose: parseClose(h.lastClose, now)
  }
}

export function parseClose(raw: unknown, now: number): PcClose | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const c = raw as Record<string, unknown>
  const at = time(c.at, now)
  const kind = c.kind === 'crash' || c.kind === 'pc-restart' || c.kind === 'windows-shutdown' ? c.kind : null
  return at !== null && kind ? { at, kind, doing: clip(c.doing, DOING_MAX) } : null
}

// ---- On the PC that closed: what its last run's end was (the same reading as freezeWatchCore.ts previousRunReport) ----

export interface RunMarker {
  pid: number
  heartbeatAt: number
  activities?: { at: number; what: string }[]
}

// null: the last run was quit normally (or there is no last run to speak of).
export function closeOfRun(prev: RunMarker | null, exit: { pid: number; how: string } | null, me: number, bootAt: number): PcClose | null {
  if (!prev || typeof prev.heartbeatAt !== 'number' || prev.pid === me) return null
  const ended = exit && exit.pid === prev.pid ? exit.how : undefined
  if (ended === 'quit') return null
  const kind: PcCloseKind = ended === 'windows-shutdown' ? 'windows-shutdown' : prev.heartbeatAt < bootAt ? 'pc-restart' : 'crash'
  const acts = Array.isArray(prev.activities) ? prev.activities.filter((a) => a && typeof a.at === 'number' && typeof a.what === 'string') : []
  const doing = acts
    .slice(-3)
    .map((a) => `${new Date(a.at).toISOString().slice(11, 19)} ${clip(a.what, 90)}`)
    .join(' · ')
  return { at: prev.heartbeatAt, kind, doing: clip(doing, DOING_MAX) }
}

// ---- The words on this PC ----

// "Your laptop", "Your desktop PC", else the PC's own name, else "Your other PC".
export function pcWho(name: string, form?: string): string {
  if (form === 'laptop') return 'Your laptop'
  if (form === 'desktop') return 'Your desktop PC'
  return name || 'Your other PC'
}

const two = (n: number): string => String(n).padStart(2, '0')
// "00:11" today, "yesterday 23:10", else "18 Nov 23:10" (this PC's own clock).
export function whenWords(at: number, now: number): string {
  const d = new Date(at)
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`
  const day = (t: number) => {
    const x = new Date(t)
    return `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`
  }
  if (day(at) === day(now)) return hm
  if (day(at) === day(now - DAY)) return `yesterday ${hm}`
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]
  return `${d.getDate()} ${month} ${hm}`
}

// "45 s", "12 min", "3 h 5 min", "2 days 4 h".
export function spanWords(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
  const days = Math.floor(h / 24)
  return h % 24 ? `${days} days ${h % 24} h` : `${days} days`
}

// Why it closed, in plain words (the end of "...closed unexpectedly at 00:11: <reason>").
export function closeReason(c: PcClose): string {
  const doing = c.doing ? ` It was last doing: ${c.doing}` : ''
  switch (c.kind) {
    case 'crash':
      return `it crashed or was ended.${doing}`
    case 'pc-restart':
      return `the computer restarted or lost power while Evani.App was running.${doing}`
    case 'windows-shutdown':
      return 'Windows shut down or restarted while Evani.App was running.'
  }
}

// The chat notice and Windows notice for a new unexpected close on the other PC. Windows shutting down is not news.
export function crashNotice(who: string, c: PcClose, now: number): string | null {
  if (c.kind === 'windows-shutdown') return null
  return `${who}’s Evani.App closed unexpectedly at ${whenWords(c.at, now)}: ${closeReason(c)}`
}

// A new close to tell about: newer than the last one this PC knew of, and recent (an old one seen for the first time,
// from a PC that was off, is shown in the box but not announced).
export const NOTICE_WITHIN_MS = 6 * 3_600_000
export function isNewClose(c: PcClose | null, knownAt: number, now: number): boolean {
  return !!c && c.at > knownAt && now - c.at < NOTICE_WITHIN_MS && c.kind !== 'windows-shutdown'
}

// What this PC knows of the other one (syncEngineCore.ts peerHealth), carried on BuiltInLinkPeer.health.
export interface PeerHealthFacts {
  helloAt: number // its last hello (ms since 1970); 0: none since this PC started and none saved
  version: string // its Evani.App version, from its hello
  running: boolean // it said hello lately (SYNC_LIMITS.helloStaleMs)
  health: PcHealth | null // null: an older Evani.App, or nothing heard yet
}

export type HealthTone = 'good' | 'warn' | 'bad' | 'off'
export interface HealthLine {
  key: 'state' | 'load' | 'close' | 'memory'
  text: string
  tone: HealthTone
}

const gb = (m: number): string => (m >= 1024 ? `${(m / 1024).toFixed(1)} GB` : `${m} MB`)
// Its JavaScript memory is nearly full: what ended it on 16 Nov.
export const HEAP_WARN = 0.85

// The lines under the other PC in the Evani.Link box: up or down with the version, its load, its memory warning and
// its last unexpected close. [] when nothing is known of it (not synced in any project).
export function healthLines(f: PeerHealthFacts | null | undefined, who: string, now: number): HealthLine[] {
  if (!f || (!f.helloAt && !f.health)) return []
  const h = f.health
  const out: HealthLine[] = []
  const ver = f.version ? ` · version ${f.version}` : ''
  if (f.running) {
    const up = h ? ` · up ${spanWords(now - h.startedAt)}` : ''
    out.push({ key: 'state', text: `Evani.App is running${up}${ver}`, tone: 'good' })
    if (h) {
      const parts = [h.cpu !== null ? `CPU ${h.cpu}%` : '', h.ram !== null ? `memory ${h.ram}%` : '', h.appMb !== null ? `Evani.App ${gb(h.appMb)}` : '', `${h.jobs} job${h.jobs === 1 ? '' : 's'} running`].filter(Boolean)
      const busy = (h.cpu ?? 0) >= 90 || (h.ram ?? 0) >= 90
      out.push({ key: 'load', text: parts.join(' · '), tone: busy ? 'warn' : 'good' })
      if (h.heapMb !== null && h.heapLimitMb && h.heapMb / h.heapLimitMb >= HEAP_WARN)
        out.push({ key: 'memory', text: `Evani.App’s memory there is nearly full (${gb(h.heapMb)} of ${gb(h.heapLimitMb)})`, tone: 'bad' })
    }
  } else {
    const heard = f.helloAt ? ` (last heard ${whenWords(f.helloAt, now)})` : ''
    out.push({ key: 'state', text: `Evani.App isn’t running on ${who.replace(/^Your /, 'your ')}${heard}`, tone: 'off' })
  }
  const c = h?.lastClose
  if (c && c.kind !== 'windows-shutdown' && now - c.at < 7 * DAY) {
    const times = h && h.closes24h > 1 ? ` (${h.closes24h} times in the last day)` : ''
    const what = c.kind === 'crash' ? 'Evani.App crashed or was ended' : 'the computer restarted or lost power'
    out.push({ key: 'close', text: `Last unexpected close: ${whenWords(c.at, now)}, ${what}${times}`, tone: now - c.at < DAY ? 'bad' : 'warn' })
  }
  return out
}

// The tooltip of the close line: its full reason.
export function closeTitle(f: PeerHealthFacts | null | undefined, who: string, now: number): string {
  const c = f?.health?.lastClose
  return c ? (crashNotice(who, c, now) ?? '') : ''
}
