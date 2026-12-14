// Copy and Save for a custom tab's page (TOOL-26; docs/custom-tabs.md "Copy and save"). The tab's frame is
// sandboxed (allow-scripts only: no downloads, and WebView2 refuses its clipboard), so the page asks the host:
//   evani/clipboard/write  { text } or { image: data URL }        -> Evani.App writes your clipboard (write only)
//   evani/files/save       { name, data: data URL or text }       -> a Save window; the file goes only where you chose
// Both need a real click on the visible tab just now (the window passes it; a hidden copy never may), cost nothing
// and show no card. There is no clipboard read. This file only reads and checks what the page sent; the main
// process (customTabs.ts) does the writing. Electron-free.

export const CLIPBOARD_METHOD = 'evani/clipboard/write'
export const SAVE_METHOD = 'evani/files/save'
export const COPY_SAVE_METHODS: readonly string[] = [CLIPBOARD_METHOD, SAVE_METHOD]

// A picture or file up to this size (decoded bytes); its request may be this big (base64 is 4/3 of it).
export const MAX_TRANSFER_BYTES = 24 * 1024 * 1024
export const MAX_TRANSFER_CHARS = Math.ceil((MAX_TRANSFER_BYTES * 4) / 3) + 64 * 1024
export const MAX_COPY_TEXT = 1024 * 1024

// Pictures the clipboard takes (others are turned into PNG by the page's bridge first).
export const CLIPBOARD_IMAGE_TYPES = ['image/png', 'image/jpeg'] as const
export type ClipboardImageType = (typeof CLIPBOARD_IMAGE_TYPES)[number]

export type CopyRequest = { text: string } | { image: Buffer; mime: ClipboardImageType }
export interface SaveRequest {
  name: string // a plain file name (no folders), with an extension
  bytes: Buffer
  mime: string
}

type Read<T> = { ok: true; value: T } | { ok: false; error: string }

const EXT_OF: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'text/markdown': 'md',
  'text/html': 'html',
  'application/json': 'json',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'model/gltf-binary': 'glb',
  'model/gltf+json': 'gltf',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'application/octet-stream': 'bin'
}

// Never offered as a file to save (a click would run it): the extension becomes .txt.
const RUNNABLE = /\.(exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|msi|msp|scr|lnk|url|reg|hta|cpl|jar|dll|sys|pif|appx|msix|appinstaller|application)$/i

// A data URL's type and bytes (base64 or percent-encoded).
export function readDataUrl(s: unknown, maxBytes = MAX_TRANSFER_BYTES): Read<{ mime: string; bytes: Buffer }> {
  if (typeof s !== 'string' || !s.startsWith('data:')) return { ok: false, error: 'it must be a data: URL' }
  const comma = s.indexOf(',')
  if (comma < 0 || comma > 200) return { ok: false, error: 'that data: URL has no data' }
  const head = s.slice(5, comma).toLowerCase()
  const parts = head.split(';').map((x) => x.trim())
  const mime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(parts[0] ?? '') ? parts[0] : 'text/plain'
  const b64 = parts.includes('base64')
  const body = s.slice(comma + 1)
  if ((b64 ? (body.length * 3) / 4 : body.length) > maxBytes + 4) return { ok: false, error: `it is over ${Math.round(maxBytes / 1024 / 1024)} MB` }
  let bytes: Buffer
  try {
    bytes = b64 ? Buffer.from(body.replace(/\s+/g, ''), 'base64') : Buffer.from(decodeURIComponent(body), 'utf8')
  } catch {
    return { ok: false, error: 'its data could not be read' }
  }
  if (bytes.length > maxBytes) return { ok: false, error: `it is over ${Math.round(maxBytes / 1024 / 1024)} MB` }
  return { ok: true, value: { mime, bytes } }
}

// What the bytes really are, for the pictures the clipboard takes (a page's label is not believed).
export function sniffImage(b: Buffer): ClipboardImageType | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  return null
}

export function readCopyRequest(p: Record<string, unknown>): Read<CopyRequest> {
  const extra = Object.keys(p).find((k) => k !== 'text' && k !== 'image')
  if (extra) return { ok: false, error: `"${extra.slice(0, 40)}" isn’t a field here; use text or image.` }
  if (p.text !== undefined && p.image !== undefined) return { ok: false, error: 'Copy text or a picture, not both.' }
  if (typeof p.text === 'string') {
    if (!p.text) return { ok: false, error: 'There is no text to copy.' }
    if (p.text.length > MAX_COPY_TEXT) return { ok: false, error: `Text to copy is up to ${MAX_COPY_TEXT / 1024 / 1024} MB.` }
    return { ok: true, value: { text: p.text } }
  }
  if (p.image !== undefined) {
    const d = readDataUrl(p.image)
    if (!d.ok) return { ok: false, error: `The picture to copy: ${d.error}.` }
    const mime = sniffImage(d.value.bytes)
    if (!mime) return { ok: false, error: 'The picture to copy must be a PNG or JPEG (evani.clipboard.write turns other pictures into PNG first).' }
    return { ok: true, value: { image: d.value.bytes, mime } }
  }
  return { ok: false, error: 'Give text (a string) or image (a data: URL).' }
}

// A plain, safe file name: no folders, no characters Windows refuses, no device names, an extension from its type.
export function safeFileName(name: unknown, mime: string): string {
  let n = typeof name === 'string' ? name : ''
  n = n.split(/[\\/]/).pop() ?? ''
  n = n.replace(/[\u0000-\u001f<>:"|?*\u007f]/g, '').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120)
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = `_${n}`
  const ext = EXT_OF[mime] ?? 'bin'
  if (!n) n = mime.startsWith('image/') ? `picture.${ext}` : `file.${ext}`
  if (!/\.[a-z0-9]{1,8}$/i.test(n)) n = `${n}.${ext}`
  if (RUNNABLE.test(n)) n = `${n}.txt`
  return n
}

export function readSaveRequest(p: Record<string, unknown>): Read<SaveRequest> {
  const extra = Object.keys(p).find((k) => k !== 'name' && k !== 'data' && k !== 'mime')
  if (extra) return { ok: false, error: `"${extra.slice(0, 40)}" isn’t a field here; use name and data.` }
  if (p.name !== undefined && typeof p.name !== 'string') return { ok: false, error: 'name must be a file name.' }
  if (typeof p.data !== 'string' || !p.data) return { ok: false, error: 'data is needed: a data: URL (a picture or file) or the text to save.' }
  if (p.data.startsWith('data:')) {
    const d = readDataUrl(p.data)
    if (!d.ok) return { ok: false, error: `The file to save: ${d.error}.` }
    const mime = sniffImage(d.value.bytes) ?? d.value.mime
    return { ok: true, value: { name: safeFileName(p.name, mime), bytes: d.value.bytes, mime } }
  }
  const bytes = Buffer.from(p.data, 'utf8')
  if (bytes.length > MAX_TRANSFER_BYTES) return { ok: false, error: `The file to save is over ${MAX_TRANSFER_BYTES / 1024 / 1024} MB.` }
  const mime = typeof p.mime === 'string' && /^text\/[a-z0-9.+-]+$|^application\/json$/.test(p.mime) ? p.mime : 'text/plain'
  return { ok: true, value: { name: safeFileName(p.name, mime), bytes, mime } }
}

// The Save window's filter for a file name ("Picture (*.png)").
export function saveFilter(name: string, mime: string): { name: string; extensions: string[] } {
  const ext = (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] ?? 'bin').toLowerCase()
  return { name: mime.startsWith('image/') ? 'Picture' : mime.startsWith('text/') ? 'Text' : 'File', extensions: [ext] }
}

export interface CopySaveDeps {
  copy(what: CopyRequest): Promise<void>
  // The Save window (the owner picks the place); null: cancelled. The file is written only to the path it returns.
  saveAs(o: { name: string; bytes: Buffer; mime: string; filter: { name: string; extensions: string[] } }): Promise<{ path: string } | null>
}

export type CopySaveReply = { result: unknown } | { error: { code: number; message: string } }

// One copy or save call, after customTabsCore.ts's own checks (the tab loads, is shown in the project, the rate).
// `gesture`: a real click on the visible tab just now; `hidden`: a hidden copy running an agent's action.
export async function copySaveCall(
  deps: CopySaveDeps | undefined,
  ctx: { gesture: boolean; hidden: boolean },
  method: string,
  p: Record<string, unknown>,
  codes: { notAllowed: number; invalidParams: number; needsClick: number; internal: number },
  entry: Record<string, unknown>
): Promise<CopySaveReply> {
  const err = (code: number, message: string): CopySaveReply => ({ error: { code, message } })
  if (!deps) return err(codes.notAllowed, 'Copy and save aren’t available in this build.')
  const what = method === CLIPBOARD_METHOD ? 'Copying' : 'Saving'
  if (ctx.hidden) return err(codes.notAllowed, `${what} works only on the tab’s own page, from the owner’s click (not in an agent’s action).`)
  if (!ctx.gesture) return err(codes.needsClick, `${what} needs a click on the tab just now (a Copy or Save button, or the right-click menu).`)
  if (method === CLIPBOARD_METHOD) {
    const r = readCopyRequest(p)
    if (!r.ok) return err(codes.invalidParams, r.error)
    entry.args = 'text' in r.value ? `text ${r.value.text.length} chars` : `${r.value.mime} ${r.value.image.length} bytes`
    await deps.copy(r.value)
    return { result: { copied: 'text' in r.value ? 'text' : 'image' } }
  }
  const r = readSaveRequest(p)
  if (!r.ok) return err(codes.invalidParams, r.error)
  entry.args = `${r.value.name} ${r.value.bytes.length} bytes`
  const saved = await deps.saveAs({ ...r.value, filter: saveFilter(r.value.name, r.value.mime) })
  if (!saved) return { result: { saved: false } }
  // The tab learns only the name it was saved as, never the folder.
  const base = saved.path.split(/[\\/]/).pop() ?? r.value.name
  return { result: { saved: true, name: base } }
}
