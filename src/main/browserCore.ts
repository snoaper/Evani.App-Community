// The Browser tab's main-process checks, without Electron (tests load this
// directly; browser.ts wires it up):
//
//   parseGuestEvent   every message from the page script is checked with zod
//                     (shape, kinds, lengths, finite numbers) and its page text
//                     scrubbed again: the page script shares a process with
//                     the web page, so nothing it says is trusted as is.
//   parseBounds / toViewBounds   where the window wants the page drawn
//   parseImage        the screenshot the window sends with the message
//   downloadName      a safe, unused file name in Downloads

import { z } from 'zod'
import { clip, MAX_SNIPPET, MAX_TEXT, scrubHtml, scrubText, type GuestEvent, type MarkupMode, type PageBox } from '../shared/browser'
import { LOCK_RELEASE_TRIGGERS } from '../shared/realInput'

export const ID = /^[a-z0-9-]{4,40}$/
const id = z.string().regex(ID)
const coord = z.number().finite().min(-1e7).max(1e7)
const size = z.number().finite().min(0).max(1e7)
const box = z.object({ x: coord, y: coord, width: size, height: size }).strict()

// Also used to check the browser host's messages (browserHostCore.ts).
export const markSchema = z
  .object({
    id,
    kind: z.enum(['element', 'area', 'text']),
    selector: z.string().min(1).max(1000),
    text: z.string().max(5000).optional(),
    snippet: z.string().max(5000).optional(),
    box: box.optional()
  })
  .strict()

export const geometrySchema = z
  .object({
    viewport: z.object({ width: z.number().finite().positive().max(1e5), height: z.number().finite().positive().max(1e5) }).strict(),
    items: z.array(z.object({ id, rects: z.array(box).max(40) }).strict()).max(500)
  })
  .strict()

const guestEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('mark'), mark: markSchema }).strict(),
  z.object({ type: z.literal('escape') }).strict(),
  z.object({ type: z.literal('geometry'), requestId: id, geometry: geometrySchema }).strict(),
  z.object({ type: z.literal('lock'), on: z.boolean(), why: z.enum([...LOCK_RELEASE_TRIGGERS, 'page']) }).strict(),
  z.object({ type: z.literal('devHotkey'), via: z.enum(['key', 'mouse']) }).strict(),
  z.object({ type: z.literal('devKey'), key: z.enum(['F11', 'Escape']), locked: z.boolean() }).strict(),
  z.object({ type: z.literal('pageVisibility'), hidden: z.boolean() }).strict(),
  // A login you submitted (src/preload/browserLogin.ts); passwordVault.ts decides whether to offer to save it.
  z.object({ type: z.literal('login'), username: z.string().max(500), password: z.string().min(1).max(1000) }).strict()
])

// A message from the page script, checked and cleaned, or null to drop it.
export function parseGuestEvent(raw: unknown): GuestEvent | null {
  const parsed = guestEvent.safeParse(raw)
  if (!parsed.success) return null
  const event = parsed.data as GuestEvent
  if (event.type !== 'mark') return event
  const m = event.mark
  if (m.kind === 'text' && !m.text?.trim()) return null
  return {
    type: 'mark',
    mark: {
      id: m.id,
      kind: m.kind,
      selector: m.selector.replace(/[\r\n]+/g, ' '),
      ...(m.text !== undefined ? { text: clip(scrubText(m.text.trim()), MAX_TEXT) } : {}),
      ...(m.snippet !== undefined ? { snippet: clip(scrubHtml(m.snippet.replace(/\s+/g, ' ').trim()), MAX_SNIPPET) } : {}),
      ...(m.box ? { box: m.box } : {})
    }
  }
}

const MODES: MarkupMode[] = ['off', 'element', 'area', 'text']
export const parseMode = (raw: unknown): MarkupMode => (MODES.includes(raw as MarkupMode) ? (raw as MarkupMode) : 'off')

export function parseIds(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && ID.test(x)).slice(0, 500) : []
}

// A project id from the window (each project has its own page), or null.
export function parseProjectId(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(raw) ? raw : null
}

// The page's area in the window (CSS pixels), or null to hide it.
export function parseBounds(raw: unknown): PageBox | null {
  if (!raw || typeof raw !== 'object') return null
  const { x, y, width, height } = raw as Record<string, unknown>
  const nums = [x, y, width, height]
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 1e5)) return null
  return { x: x as number, y: y as number, width: width as number, height: height as number }
}

// CSS pixels in the window -> the view's bounds (window pixels, which differ
// when Evani.App's own page is zoomed). Null: too small to show.
export function toViewBounds(rect: PageBox, zoom: number): { x: number; y: number; width: number; height: number } | null {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const x = Math.round(rect.x * z)
  const y = Math.round(rect.y * z)
  const width = Math.round((rect.x + rect.width) * z) - x
  const height = Math.round((rect.y + rect.height) * z) - y
  if (width < 2 || height < 2) return null
  return { x: Math.max(0, x), y: Math.max(0, y), width, height }
}

// Each project has its own page; only the shown project's is ever visible.
// The window says which project's tab is on screen and where (null: hidden). A
// late "hide" from a project that's no longer shown changes nothing (switching
// projects, the old tab's goodbye can arrive after the new one's hello).
export function nextShown(
  current: { shown: string | null; wanted: PageBox | null },
  projectId: string,
  bounds: PageBox | null
): { shown: string | null; wanted: PageBox | null } {
  if (bounds) return { shown: projectId, wanted: bounds }
  if (current.shown === projectId) return { shown: projectId, wanted: null }
  return current
}

// Where one project's page goes (window pixels), or null to hide it: over its
// placeholder while its tab is shown, the whole window while it's full screen.
export function placeView(o: {
  projectId: string
  shown: string | null
  wanted: PageBox | null
  hasPage: boolean
  fullscreen: boolean
  zoom: number
  window: { width: number; height: number }
}): { x: number; y: number; width: number; height: number } | null {
  if (o.projectId !== o.shown || !o.hasPage) return null
  if (o.fullscreen) return { x: 0, y: 0, width: o.window.width, height: o.window.height }
  return o.wanted ? toViewBounds(o.wanted, o.zoom) : null
}

export const MAX_IMAGE_BASE64 = 12 * 1024 * 1024
export const MAX_MESSAGE = 100_000

// The annotated screenshot from the window: a PNG or JPEG in base64, or null.
export function parseImage(raw: unknown): { mediaType: string; data: string } | null {
  if (!raw || typeof raw !== 'object') return null
  const { mediaType, data } = raw as Record<string, unknown>
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg') return null
  if (typeof data !== 'string' || !data || data.length > MAX_IMAGE_BASE64 || !/^[A-Za-z0-9+/]+=*$/.test(data)) return null
  const head = Buffer.from(data.slice(0, 16), 'base64')
  const png = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
  const jpeg = head[0] === 0xff && head[1] === 0xd8
  if ((mediaType === 'image/png' && !png) || (mediaType === 'image/jpeg' && !jpeg)) return null
  return { mediaType, data }
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

// A download's file name, made safe for Windows (no folders, no reserved
// names or characters) and not clashing with a file already there: "name (1).ext".
export function downloadName(suggested: string, taken: (name: string) => boolean): string {
  let name = String(suggested ?? '')
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/[. ]+$/, '')
    .trim()
  if (!name || /^\.+$/.test(name)) name = 'download'
  if (RESERVED.test(name)) name = `_${name}`
  const dot = name.lastIndexOf('.')
  let stem = dot > 0 ? name.slice(0, dot) : name
  let ext = dot > 0 ? name.slice(dot) : ''
  if (ext.length > 20) {
    stem = name
    ext = ''
  }
  stem = stem.slice(0, 150)
  let candidate = `${stem}${ext}`
  for (let n = 1; taken(candidate) && n < 1000; n++) candidate = `${stem} (${n})${ext}`
  return candidate
}
