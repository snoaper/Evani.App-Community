// Evani.Live: receive another PC's screen through Evani.Link (the owner's own PC-to-PC link, which
// replaces NDI: docs/evani-link-receive.md). What the window and the main side share: the source ids,
// the view and the plain words. Pure: no Electron, no React (tests/liveLink.test.mjs).
//
// Evani.Link's agent (evani-link-agent, a separate program the owner installs on both PCs) does the
// pairing, the encrypted link and the capture on the other PC; Evani.App only asks this PC's agent,
// through its local API, for the screens being shared and watches the one picked.

export const LINK_FEATURE = 'Receive from Evani.Link'

// A source's id carries the other PC's Evani.Link device id (64 hex) and its name, so a pick survives
// a restart and a reconnect (the device id finds it again; the name is only for showing).
const PREFIX = 'link:'
export const LINK_NAME_MAX = 120
const toB64Url = (s: string): string => {
  const bytes = new TextEncoder().encode(s)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
const fromB64Url = (s: string): string | null => {
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
  } catch {
    return null
  }
}

const ID = /^link:([0-9a-f]{64})(?:\.([A-Za-z0-9_-]{0,240}))?$/
export const linkSourceId = (deviceId: string, name: string): string => {
  const n = cleanName(name)
  return `${PREFIX}${deviceId.toLowerCase()}${n ? `.${toB64Url(n)}` : ''}`
}
export const isLinkSourceId = (id: unknown): id is string => typeof id === 'string' && ID.test(id)
export function linkDeviceOf(id: string): string | null {
  const m = typeof id === 'string' ? ID.exec(id) : null
  return m ? m[1] : null
}
export function linkNameOf(id: string): string {
  const m = typeof id === 'string' ? ID.exec(id) : null
  const name = m?.[2] ? fromB64Url(m[2]) : null
  return name ? cleanName(name) : ''
}
function cleanName(name: unknown): string {
  // eslint-disable-next-line no-control-regex
  return String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, LINK_NAME_MAX)
}

// ---- The view ----

// This PC's Evani.Link agent: starting: being asked; missing: not installed or not running; old: running
// but without screen sharing (an earlier version); broken: it answered with an error.
export type LinkAgentState = 'starting' | 'ready' | 'missing' | 'old' | 'broken'
export type LinkLinkState = 'connecting' | 'connected' | 'lost' | 'reconnected'

export interface LinkSourceView {
  id: string // link:<device id>.<name>
  name: string
  width: number
  height: number
}

// The link's health while a screen is received: Evani.Link's own summary, once a second (its API.md
// section 6, `stats`; Evani.Link 0.4.0 and later). The delay is from the other PC's screen showing a
// picture to its arrival at this PC's Evani.Link, with the two PCs' clock difference taken out.
export interface LinkHealthView {
  delayMs: number | null // the middle value of the last second; null: not measured (an older Evani.Link on the other PC)
  delayP95Ms: number | null // 19 of 20 pictures were quicker than this
  fps: number // pictures that arrived in the last second
  dropped: number | null // pictures that never arrived, since this watch began; null: not counted
  droppedPercent: number | null // of every picture since this watch began
  own: boolean // the pictures travel on a connection of their own (a late one never holds up the next)
  encoder: string // the other PC's encoder, in Evani.Link's own words ('' when it didn't say)
  hardware: boolean | null // the other PC's graphics card makes the video (null: it didn't say)
}

export interface LinkLinkView {
  sourceId: string
  state: LinkLinkState
  width: number
  height: number
  fps: number
  codec: string // 'h264' or 'jpeg'
  since: number
  message: string // Evani.Link's own sentence for the last stop or refusal (empty when none)
  health?: LinkHealthView | null // only while pictures arrive, from an Evani.Link that sends summaries
}

export interface LinkView {
  agent: LinkAgentState
  detail: string // why it isn't ready, in plain words (empty when ready)
  sources: LinkSourceView[]
  searching: boolean
  text: string // Evani.Link's own sentence about the list ("No Evani PC is sharing its screen right now…")
  link: LinkLinkView | null // the picked source's link (stream or preview)
  sharpOffered?: boolean // this PC's Evani.Link can be asked for the sharper picture (LINK_SHARP_LABEL)
}

export const EMPTY_LINK_VIEW: LinkView = { agent: 'starting', detail: '', sources: [], searching: false, text: '', link: null }

// ---- Plain words ----

// The switch is the setup card's "Allow peripherals" (src/shared/linkPeripherals.ts PERIPHERALS_LABEL), which lets the
// other PC see this screen when asked: the built-in Evani.Link has no tray of its own.
export const LINK_SENDER_HELP = 'Open Settings › Evani Plus › Evani.Link and screen share and switch on “Allow peripherals” (it switches on on both PCs). The other PC’s screen shows up here.'
export const LINK_NETWORK_HELP = 'Both PCs need Evani.Link, paired with each other, on the same home network.'

export function linkAgentWords(v: Pick<LinkView, 'agent' | 'detail'>): { title: string; lines: string[] } | null {
  switch (v.agent) {
    case 'ready':
      return null
    case 'starting':
      return { title: 'Checking for Evani.Link on this PC…', lines: [] }
    case 'old':
      return { title: 'Evani.Link on this PC needs updating', lines: ['This copy of Evani.Link can’t receive screens yet. Install the newest Evani.Link on this PC and on the other PC, then press Look again.', 'Everything else in Evani.Live works as usual.'] }
    case 'broken':
      return { title: 'Evani.Link didn’t answer properly', lines: [v.detail || 'It may still be starting.', 'Press Look again in a moment. Everything else in Evani.Live works as usual.'] }
    default:
      return {
        title: 'Evani.Link isn’t running on this PC',
        lines: [
          'Evani.Link carries the other PC’s screen to this one. Switch it on in Settings › Evani Plus › Evani.Link and screen share on both PCs, and link them there.',
          'Then press Look again. Everything else in Evani.Live works as usual.'
        ]
      }
  }
}

// The picture asked for: full HD at 60 pictures a second by default (the smoothest for a game), or
// sharper, up to 1440p, as a choice (LiveSettings.linkSharp).
export const LINK_SHARP_LABEL = 'Sharper picture (up to 1440p)'
export const LINK_SHARP_HELP = 'Off: full HD at 60 pictures a second, the smoothest for a game. On: a sharper picture, up to 1440p, when the other PC’s screen is bigger; it needs more of the network.'

// The link's health as three short values for the readout (LiveLinkSources.tsx): delay, pictures a
// second, dropped. null: nothing to show (no summary from Evani.Link and no pictures counted yet).
export interface LinkReadout {
  delay: string
  fps: string
  dropped: string
  title: string // the same in one sentence, with what the delay covers
}

const oneDecimal = (n: number): string => (n < 10 ? String(Math.round(n * 10) / 10) : String(Math.round(n)))

export function linkReadout(link: LinkLinkView | null): LinkReadout | null {
  if (!link || (link.state !== 'connected' && link.state !== 'reconnected')) return null
  const h = link.health ?? null
  const rate = h ? h.fps : Math.round(link.fps)
  if (!h && !rate) return null
  const delay = h && h.delayMs !== null ? `${Math.round(h.delayMs)} ms` : 'Not measured'
  const dropped = !h || h.dropped === null ? 'Not counted' : h.dropped === 0 ? '0' : `${h.dropped}${h.droppedPercent !== null ? ` (${oneDecimal(h.droppedPercent)}%)` : ''}`
  const covers =
    h && h.delayMs !== null
      ? `Delay: from the other PC’s screen to this PC${h.delayP95Ms !== null ? `; 19 in 20 pictures arrive within ${Math.round(h.delayP95Ms)} ms` : ''}.`
      : 'Delay and dropped pictures are measured once both PCs run the newest Evani.Link.'
  const made = h?.encoder ? ` Video made by: ${h.encoder}.` : ''
  return { delay, fps: String(rate), dropped, title: `${covers}${made}` }
}

export function linkLinkWords(link: LinkLinkView | null, title: string, now: number): string {
  if (!link) return ''
  if (link.state === 'connecting') {
    if (link.message) return link.message
    return now - link.since > 10_000 ? `Still connecting to ${title}. Is it still sharing its screen?` : `Connecting to ${title}…`
  }
  if (link.state === 'lost') return link.message ? `Source lost, reconnecting… (${link.message})` : 'Source lost, reconnecting…'
  const size = link.width && link.height ? `${link.width}×${link.height}` : ''
  const fps = link.fps ? `${Math.round(link.fps)} fps` : ''
  const what = [size, fps].filter(Boolean).join(' at ')
  return `${link.state === 'reconnected' ? 'Reconnected. ' : ''}Receiving${what ? ` ${what}` : ''}`
}
