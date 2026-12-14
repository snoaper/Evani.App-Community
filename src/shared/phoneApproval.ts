// Phone approvals (docs/remote.md "Phone approvals"): an agent sends one screenshot or small file to the
// owner's paired phone (Evani Remote) and waits for Approve or Reject. Always on (the owner, 2026-11-02,
// Bible TOOL-21): no switch, no per-task or per-project setting; it needs only a paired phone.
//
// The rules both sides share: which files, how big, how long a request lives, how the phone gets the
// bytes (in pieces, over the existing sealed calls), what a decision is, and the plain words.
// Pure: no imports, so the main process, the phone page and tests can load it.

export const PHONE_APPROVAL_TOOL_NAME = 'request_phone_approval'
export const PHONE_APPROVAL_CANCEL_TOOL_NAME = 'cancel_phone_approval'
export const PHONE_APPROVAL_TOOL_FULL_NAME = `mcp__vibedeck__${PHONE_APPROVAL_TOOL_NAME}`
export const PHONE_APPROVAL_CANCEL_TOOL_FULL_NAME = `mcp__vibedeck__${PHONE_APPROVAL_CANCEL_TOOL_NAME}`

export const PHONE_APPROVAL_MAX_BYTES = 10 * 1024 * 1024
export const PHONE_APPROVAL_EXPIRY_MS = 24 * 3600 * 1000
// One piece of the file per call: well under every frame limit once sealed twice (hub, then the relay's
// tunnel) and base64'd (relayProtocol.ts MAX_PC_FRAME_BYTES is 16 MB; this is about 0.5 MB on the wire).
export const PHONE_APPROVAL_CHUNK_BYTES = 256 * 1024
export const PHONE_APPROVAL_MAX_OPEN = 5 // waiting requests at once, all projects together
export const CAPTION_MAX = 300
export const QUESTION_MAX = 300
export const COMMENT_MAX = 2000

export type ApprovalFileKind = 'image' | 'pdf' | 'document'

// The files a phone may be sent: by extension, then checked by their first bytes (sniffFile).
export const APPROVAL_TYPES: Readonly<Record<string, { mime: string; kind: ApprovalFileKind; label: string }>> = Object.freeze({
  png: { mime: 'image/png', kind: 'image', label: 'PNG picture' },
  jpg: { mime: 'image/jpeg', kind: 'image', label: 'JPEG picture' },
  jpeg: { mime: 'image/jpeg', kind: 'image', label: 'JPEG picture' },
  webp: { mime: 'image/webp', kind: 'image', label: 'WebP picture' },
  gif: { mime: 'image/gif', kind: 'image', label: 'GIF picture' },
  pdf: { mime: 'application/pdf', kind: 'pdf', label: 'PDF document' },
  txt: { mime: 'text/plain', kind: 'document', label: 'Text file' },
  md: { mime: 'text/markdown', kind: 'document', label: 'Markdown file' },
  csv: { mime: 'text/csv', kind: 'document', label: 'CSV table' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'document', label: 'Word document' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'document', label: 'Excel spreadsheet' },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', kind: 'document', label: 'PowerPoint slides' }
})

export const WORDS = {
  noPhone: 'Not sent: no phone is paired with Evani Remote on this PC (or Evani Remote is off). Ask with ask_user instead.',
  tooBig: (size: number) => `Not sent: the file is ${formatSize(size)}; phone approval takes files up to ${formatSize(PHONE_APPROVAL_MAX_BYTES)}. Send a smaller copy (for example a cropped or compressed screenshot).`,
  badType: 'Not sent: phone approval takes pictures (PNG, JPEG, WebP, GIF), PDF, and small documents (txt, md, csv, docx, xlsx, pptx) only.',
  notMatching: 'Not sent: the file’s contents don’t match its type (for example a “.png” that isn’t a PNG picture).',
  missing: 'Not sent: that file can’t be read (it doesn’t exist, or it isn’t a file).',
  empty: 'Not sent: the file is empty.',
  tooMany: `Not sent: ${PHONE_APPROVAL_MAX_OPEN} phone approvals are already waiting. Wait for one to be answered, or cancel one with ${PHONE_APPROVAL_CANCEL_TOOL_NAME}.`,
  noCaption: 'Not sent: say in a few plain words what the owner is looking at (caption).',
  approved: 'Approved on your phone',
  rejected: 'Rejected on your phone',
  expired: 'Not answered: the phone approval ran out after 24 hours without an answer, and was taken off the phone.',
  cancelled: 'Cancelled: the phone approval was called off, and was taken off the phone.',
  gone: 'That approval is no longer waiting.'
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '?'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
}

export const extOf = (name: string): string => {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name ?? ''))
  return m ? m[1].toLowerCase() : ''
}

// ---- Checking a file by its first bytes ----

const startsWith = (b: Uint8Array, sig: number[], at = 0): boolean => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x)
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0))

// Valid UTF-8 with no NUL bytes (a text, Markdown or CSV file).
function isUtf8Text(b: Uint8Array): boolean {
  for (let i = 0; i < b.length; ) {
    const c = b[i]
    if (c === 0) return false
    if (c < 0x80) { i++; continue }
    const n = c >= 0xf0 && c <= 0xf4 ? 3 : c >= 0xe0 && c <= 0xef ? 2 : c >= 0xc2 && c <= 0xdf ? 1 : -1
    if (n < 0) return false
    for (let k = 1; k <= n; k++) if (i + k >= b.length || (b[i + k] & 0xc0) !== 0x80) return false
    i += n + 1
  }
  return true
}

// An Office file is a zip whose parts sit under word/, xl/ or ppt/.
function zipHolds(b: Uint8Array, folder: string): boolean {
  if (!startsWith(b, [0x50, 0x4b, 0x03, 0x04])) return false
  const want = ascii(folder)
  outer: for (let i = 0; i + want.length <= b.length; i++) {
    for (let k = 0; k < want.length; k++) if (b[i + k] !== want[k]) continue outer
    return true
  }
  return false
}

// Does the file's content match the type its extension says? (The whole file: at most 10 MB.)
export function sniffFile(ext: string, b: Uint8Array): boolean {
  switch (ext) {
    case 'png': return startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    case 'jpg': case 'jpeg': return startsWith(b, [0xff, 0xd8, 0xff])
    case 'gif': return startsWith(b, ascii('GIF87a')) || startsWith(b, ascii('GIF89a'))
    case 'webp': return startsWith(b, ascii('RIFF')) && startsWith(b, ascii('WEBP'), 8)
    case 'pdf': return startsWith(b, ascii('%PDF-'))
    case 'docx': return zipHolds(b, 'word/')
    case 'xlsx': return zipHolds(b, 'xl/')
    case 'pptx': return zipHolds(b, 'ppt/')
    case 'txt': case 'md': case 'csv': return isUtf8Text(b)
  }
  return false
}

// The PC's check of a file before anything is sent: a refusal in plain words, or its type.
export function checkApprovalFile(name: string, bytes: Uint8Array | null): { ok: true; ext: string; mime: string; kind: ApprovalFileKind; label: string } | { ok: false; why: string } {
  const ext = extOf(name)
  const type = APPROVAL_TYPES[ext]
  if (!type) return { ok: false, why: WORDS.badType }
  if (!bytes) return { ok: false, why: WORDS.missing }
  if (bytes.length === 0) return { ok: false, why: WORDS.empty }
  if (bytes.length > PHONE_APPROVAL_MAX_BYTES) return { ok: false, why: WORDS.tooBig(bytes.length) }
  if (!sniffFile(ext, bytes)) return { ok: false, why: WORDS.notMatching }
  return { ok: true, ext, ...type }
}

// ---- "Requested": the owner's own words ask for it ----

// A clear ask in the owner's own message to see, show, send, open or view something on their phone, in any
// order or tense: "send it to my phone", "can you show me some images on my phone", "I need to open it on my
// phone", "on my mobile, let me look at them", "phone approval please". Zero tokens: plain patterns, one
// sentence at a time. Talk about the phone app itself ("update the phone app so Evani can send screenshots for
// approval", "fix my phone layout") is not an ask: it needs "my phone" / "my mobile" (said as where it goes, or
// as the thing that gets it; not "my phone app/number/…"), and a see/show/send/open-type word in the same
// sentence, not negated ("don't send it to my phone"). Or "phone approval" said as a request.
const MY_PHONE_AT = /\b(?:to|on|onto|via|through|from|with|at|in|into)\s+my\s+(?:phone|mobile|cell(?:\s*phone)?|iphone|android)\b/i
const MY_PHONE_BARE = /\bmy\s+(?:phone|mobile|cell(?:\s*phone)?|iphone|android)\b(?!['’]s)(?!\s+(?:app|apps|application|number|bill|plan|contract|case|charger|battery|layout|screen\s+size|settings|version|build|page|ui)\b)/i
const SEE_WORDS = String.raw`show\w*|sen[dt]\w*|open\w*|view\w*|see|seen|seeing|saw|look\w*|display\w*|preview\w*|check\w*|review\w*|approv\w*|confirm\w*|sign[\s-]?off|ok(?:ay)?|push\w*|shar(?:e|es|ed|ing)|put|puts|putting|get|gets|got|getting|deliver\w*|receiv\w*|pop\w*|appear\w*|forward\w*|text\w*|message\w*`
const SEE = new RegExp(String.raw`\b(?:${SEE_WORDS})\b`, 'i')
const PHONE_APPROVAL_ASK = /\b(?:ask\s+(?:me\s+)?for|get|want|need|use|do|send\s+(?:me\s+)?(?:a|the)?)\s*phone\s+approvals?\b|\bphone\s+approvals?\s+(?:please|for\s+this|on\s+this)\b/i
// "don't send it…", "no need to show it on my phone", "never use phone approval", "without my phone".
const NEGATED = new RegExp(String.raw`\b(?:don['’]?t|dont|do\s+not|never|no\s+need\s+to|not|stop|without)\s+(?:[\w'’]+\s+){0,3}?(?:${SEE_WORDS}|use|phone|mobile|my\s+phone)\b`, 'i')

export function ownerAskedForPhone(text: string | null | undefined): boolean {
  const t = String(text ?? '').slice(0, 20_000)
  for (const sentence of t.split(/[.!?\n;]+/)) {
    if (NEGATED.test(sentence)) continue
    if ((MY_PHONE_AT.test(sentence) || MY_PHONE_BARE.test(sentence)) && SEE.test(sentence)) return true
    if (PHONE_APPROVAL_ASK.test(sentence)) return true
  }
  return false
}

// A request made from an answer on a card starts with the agent's own question ("Answer to "<question>": ...",
// main/promptEngineer.ts): only the owner's answer after it counts.
export function ownerPartOf(text: string): string {
  const t = String(text ?? '')
  if (!t.startsWith('Answer to "')) return t
  const end = t.lastIndexOf('": ', 11 + 205)
  return end > 0 ? t.slice(end + 3) : ''
}

// ---- What a phone is told about a request (never the file's path, never the agent's other words) ----

export interface PhoneApprovalView {
  id: string
  projectId: string
  thread: string // the thread's short title, as Threads shows it
  caption: string
  question?: string
  name: string // the file's own name (no folder)
  mime: string
  kind: ApprovalFileKind
  size: number
  createdAt: number
  expiresAt: number
}

export interface PhoneApprovalDecision {
  verdict: 'approve' | 'reject'
  comment?: string
}

export interface PhoneApprovalChunk {
  offset: number
  size: number
  data: string // base64
  done: boolean
}

const ID = /^[A-Za-z0-9_.:@-]{1,200}$/
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

// The list as it goes out (PC) or comes in (phone): anything odd is dropped.
export function cleanApprovalViews(v: unknown): PhoneApprovalView[] {
  if (!Array.isArray(v)) return []
  const out: PhoneApprovalView[] = []
  for (const raw of v.slice(0, PHONE_APPROVAL_MAX_OPEN * 4)) {
    if (!raw || typeof raw !== 'object') continue
    const o = raw as Record<string, unknown>
    const ext = extOf(String(o.name ?? ''))
    const type = APPROVAL_TYPES[ext]
    const size = num(o.size)
    const createdAt = num(o.createdAt)
    const expiresAt = num(o.expiresAt)
    if (typeof o.id !== 'string' || !ID.test(o.id) || typeof o.projectId !== 'string' || !ID.test(o.projectId)) continue
    if (!type || o.mime !== type.mime || size === undefined || size > PHONE_APPROVAL_MAX_BYTES || createdAt === undefined || expiresAt === undefined) continue
    const caption = str(o.caption, CAPTION_MAX)
    const name = str(o.name, 200)
    if (!caption || !name || /[\\/\u0000-\u001f]/.test(name)) continue
    const question = str(o.question, QUESTION_MAX)
    out.push({ id: o.id, projectId: o.projectId, thread: str(o.thread, 200) ?? '', caption, ...(question ? { question } : {}), name, mime: type.mime, kind: type.kind, size, createdAt, expiresAt })
  }
  return out
}

// A decision from a phone: Approve or Reject, with optional words. Anything else is refused (null).
export function cleanDecision(v: unknown): PhoneApprovalDecision | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (o.verdict !== 'approve' && o.verdict !== 'reject') return null
  if (o.comment !== undefined && o.comment !== null && (typeof o.comment !== 'string' || o.comment.length > COMMENT_MAX)) return null
  const comment = typeof o.comment === 'string' ? o.comment.trim() : ''
  return { verdict: o.verdict, ...(comment ? { comment } : {}) }
}

// The one line the thread and the agent get: "Approved on your phone" / "Rejected: <comment>".
export function decisionLine(d: PhoneApprovalDecision): string {
  if (d.verdict === 'approve') return d.comment ? `${WORDS.approved}: ${d.comment}` : WORDS.approved
  return d.comment ? `Rejected: ${d.comment}` : WORDS.rejected
}

export function cleanChunk(v: unknown): PhoneApprovalChunk | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const offset = num(o.offset)
  const size = num(o.size)
  if (offset === undefined || size === undefined || typeof o.data !== 'string' || typeof o.done !== 'boolean') return null
  if (o.data.length > Math.ceil((PHONE_APPROVAL_CHUNK_BYTES * 4) / 3) + 8 || !/^[A-Za-z0-9+/]*=*$/.test(o.data)) return null
  return { offset, size, data: o.data, done: o.done }
}
