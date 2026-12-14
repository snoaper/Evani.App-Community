// Evani.Link's full-screen view of another PC, and its on-screen notices (Evani.Link 0.5: its API.md 7.x and 7.y;
// docs/evani-link-built-in.md, "The full-screen view"). Pure: no Electron, no Node (tests/linkView.test.mjs).
//
// Who does what (Evani.Link's contract): the agent owns the switch hotkeys (Alt+Shift+1 … in 0.5.3, Ctrl+Shift+2 …
// over the internet in 0.5.0-0.5.2) and the mouse and keyboard; Evani.App never listens for a hotkey and never sends
// input. It only follows `remote_view` in the agent's `input` state: while it is set, a borderless, always-on-top
// window that takes no input covers the monitor it names and shows that PC's picture stream; when it is null again,
// the window goes. And it shows the agent's on-screen notice (`alert`, once per `alert_seq`: a file drag refused over
// the internet) and its line about the last thing that happened (`notice`: "Copied 3 files … to …").

export interface LinkViewMonitor {
  x: number
  y: number
  w: number
  h: number
}

export interface LinkViewTarget {
  id: string // the other PC's device id (64 hex)
  name: string
  monitor: LinkViewMonitor | null // the monitor here to cover, in physical desktop pixels; null: the main one
  query: string // the picture stream's query, rebuilt from known parts only
  back: string // every way back, for the hint ("Alt+Shift+1 or Ctrl+Alt+Esc")
  place: 'home' | 'internet' | ''
  key: string // changes when the window must move or the stream start again
}

const HEX64 = /^[0-9a-f]{64}$/
// Plain text from the agent: no control characters (nor the two Unicode line breaks), a sane length.
const CONTROL = new RegExp('[\u0000-\u001f\u007f-\u009f\u2028\u2029]', 'g')
export function plainText(v: unknown, max = 300): string {
  return typeof v === 'string'
    ? v
        .replace(CONTROL, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
    : ''
}

const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null)

export function monitorOf(m: any): LinkViewMonitor | null {
  const x = int(m?.x)
  const y = int(m?.y)
  const w = int(m?.w)
  const h = int(m?.h)
  if (x === null || y === null || w === null || h === null) return null
  if (Math.abs(x) > 100_000 || Math.abs(y) > 100_000 || w < 200 || h < 150 || w > 20_000 || h > 20_000) return null
  return { x, y, w, h }
}

// The picture each place gets (Evani.Link's own wish in 0.5.3's `remote_view.stream`): up to 1080p at 30 over the
// internet, up to 2560 x 1600 at 60 at home. Used as given when the agent names it (0.5.3), else these.
export const VIEW_QUERY_INTERNET = 'codec=h264,jpeg&max_fps=30&max_width=1920&max_height=1080'
export const VIEW_QUERY_HOME = 'codec=h264,jpeg&max_fps=60&max_width=2560&max_height=1600'

// The agent's `stream` ("/v1/screen/sources/<id>/stream?codec=…") as a query rebuilt from the parts Evani.App knows
// (codec h264/jpeg, max_fps, max_width, max_height), only for the same PC; anything else: null (the default is used).
export function streamQueryOf(stream: unknown, id: string): string | null {
  if (typeof stream !== 'string' || stream.length > 300) return null
  const m = /^\/v1\/screen\/sources\/([0-9a-f]{64})\/stream\?([A-Za-z0-9_=&,]*)$/.exec(stream)
  if (!m || m[1] !== id) return null
  const parts: string[] = []
  for (const kv of m[2].split('&')) {
    const [k, v = ''] = kv.split('=')
    if (k === 'codec' && /^(h264|jpeg)(,(h264|jpeg))?$/.test(v)) parts.push(`codec=${v}`)
    else if ((k === 'max_fps' || k === 'max_width' || k === 'max_height') && /^\d{1,5}$/.test(v) && Number(v) > 0) parts.push(`${k}=${Number(v)}`)
  }
  return parts.some((p) => p.startsWith('codec=')) ? parts.join('&') : null
}

// What the window shows now, from the agent's `input` state (GET /v1/input, or an `input` event), or null (no view).
// Evani.Link 0.5.0-0.5.2 give only {id, name} (and only over the internet): the main monitor and the default picture.
export function viewTargetOf(input: any): LinkViewTarget | null {
  const r = input?.remote_view
  if (!r || typeof r !== 'object') return null
  const id = String(r.id ?? '').toLowerCase()
  if (!HEX64.test(id)) return null
  const name = plainText(r.name, 80) || 'your other PC'
  // 0.5.0-0.5.2 (no monitor in it): a view exists only over the internet; 0.5.3 says where.
  const place: LinkViewTarget['place'] = r.place === 'home' || r.place === 'internet' ? r.place : r.monitor === undefined ? 'internet' : ''
  const monitor = monitorOf(r.monitor)
  const query = streamQueryOf(r.stream, id) ?? (place === 'home' ? VIEW_QUERY_HOME : VIEW_QUERY_INTERNET)
  const release = plainText(input?.hotkey, 40) || 'Ctrl+Alt+Esc'
  const own = plainText(r.hotkey, 40)
  const back = plainText(r.back, 120) || (own && own !== release ? `${own} or ${release}` : release)
  const key = JSON.stringify([id, monitor, query])
  return { id, name, monitor, query, back, place, key }
}

// The hint at the top of the view for a few seconds.
export function viewHint(t: Pick<LinkViewTarget, 'name' | 'back' | 'place'>): string {
  return `${t.name}${t.place === 'internet' ? ' over the internet' : ''}: your mouse and keyboard work on it now. Press ${t.back} to come back to this PC.`
}

// Said when the view's window can't be shown and the view is closed in Evani.Link instead (Evani.App: DELETE /v1/input/view).
export const viewGaveUp = (name: string): string => `Evani.Link couldn’t show ${name} full screen, so it closed the view: your mouse and keyboard are back on this PC.`

// The agent's on-screen notice: shown once per number. `seen` is the newest number already handled (null: none yet,
// the first look: what was there before Evani.App looked is old, so it is taken as seen, not shown).
export function alertOf(input: any, seen: number | null): { show: string | null; seen: number } {
  const seq = int(input?.alert_seq) ?? 0
  if (seen === null) return { show: null, seen: seq }
  const text = plainText(input?.alert)
  if (seq > seen && text) return { show: text, seen: seq }
  return { show: null, seen: Math.max(seen, seq) }
}

// The agent's line about the last thing that happened (a drag's result, …), for the Evani.Link card.
export function noticeOf(input: any): string {
  return plainText(input?.notice)
}

// The agent's `notice` lines that need to be seen at once, as a quiet Windows notification (the rest stay on the card's
// "Last:" line only). Two kinds, both answers to something the owner just did with this PC's own mouse and keyboard:
//   - a switch hotkey that couldn't open the other PC full screen (link-input service.rs `on_switch` → `notice`: "<name>
//     isn't ready to be used from this PC yet …", "Share keyboard and mouse is off on this PC.", "This PC has N
//     monitor…"), said in plain words with what to do: let this PC in on the other PC, versions differ, not reachable;
//   - a file drag's result (drag.rs `outcome_text`: "Copied 3 files (12 MB) to …", "Nothing was copied: …", "The files
//     didn't copy to …: …", "Dragging files onto … isn't available yet …"), as the agent says it.
// facts(name): what Evani.App knows of that PC (Evani.Link's peers list): linked now, another version. null: not shown.
export interface ViewPeerFacts {
  linked: boolean
  mismatch: boolean
}
const OPEN_FAIL = 'Evani.Link couldn’t show'
export function noticeToast(notice: string, facts: (name: string) => ViewPeerFacts | null): string | null {
  const n = plainText(notice)
  if (!n) return null
  if (/^(Copied \d|Nothing was copied|The files didn.t copy|Dragging files onto )/.test(n)) return n
  if (/^Share keyboard and mouse is off on this PC/.test(n))
    return `${OPEN_FAIL} your other PC full screen: Allow peripherals is off on this PC. Switch it on in Settings › Evani Plus › Evani.Link and screen share.`
  if (/^This PC has \d+ monitor/.test(n)) return `${OPEN_FAIL} your other PC full screen: ${n}`
  const m = /^(.{1,120}?) isn.t ready to be used from this PC yet/.exec(n)
  if (!m) return null
  const name = m[1]
  const f = facts(name)
  if (f?.mismatch) return `${OPEN_FAIL} ${name} full screen: the two PCs run different Evani.App versions. Update Evani.App on both PCs.`
  if (f && !f.linked) return `${OPEN_FAIL} ${name} full screen: it isn’t reachable right now. Both PCs need Evani.Link on, on the same home network.`
  return `${OPEN_FAIL} ${name} full screen: ${name} hasn’t let this PC use it. Switch on Allow peripherals in Settings › Evani Plus › Evani.Link and screen share: it switches on on both PCs.`
}

// The words the on-screen notice carries (a Windows notification: it never takes the focus).
export const LINK_ALERT_TITLE = 'Evani.Link'
export const LINK_NOTICE_LABEL = 'Last'
