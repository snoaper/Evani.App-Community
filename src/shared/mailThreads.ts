// Evani.Mail's conversation view: related emails grouped under one row (no Electron, no React).
//
// Written in-house after Jamie Zawinski's message threading algorithm (https://www.jwz.org/doc/threading.html,
// the basis of RFC 5256 THREAD=REFERENCES). The main process groups a list's rows (src/main/mail.ts) and
// hands the window one conversation id per row; the window only folds rows with the same id together.
//
// Which emails belong together, strongest first:
//   1. the mailbox's own conversation id (threadId: Gmail's or Outlook's, kept by the archive store);
//   2. References, then In-Reply-To: the email it answers, and what that one answered;
//   3. otherwise the same subject (with "Re:", "Fwd:" and the like taken off), within 7 days of
//      the conversation's other emails. A subject alone never joins an email to one that's weeks away.
// Emails that are only placeholders (an answered email not in the list) still link their replies.

export interface ThreadInput {
  key: string // the row's own id in the list (its uid as text, or account/folder/uid)
  messageId?: string
  inReplyTo?: string
  references?: string[]
  subject?: string
  date: number // ms
  threadId?: string
}

export interface Conversation {
  id: string // stable for as long as its oldest email stays in the list
  keys: string[] // its rows, newest first
  newest: number // the newest email's date
}

export const SUBJECT_WINDOW_MS = 7 * 24 * 3600_000

// "Re: Fwd: [ext] RE:  Lunch" -> "lunch". Reply and forward markers in several languages, any number of times.
const PREFIX = /^\s*(?:(?:re|fwd?|fw|aw|wg|sv|vs|antw|rif|tr|ref|res|enc|odp|r)(?:\[\d+\])?\s*:\s*|\[[^\]]{1,30}\]\s*)/i
export function baseSubject(subject: string | undefined): string {
  let s = String(subject ?? '')
  for (let i = 0; i < 12; i++) {
    const next = s.replace(PREFIX, '')
    if (next === s) break
    s = next
  }
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

const cleanId = (id: string | undefined): string => String(id ?? '').trim().replace(/^<|>$/g, '').toLowerCase()

interface Box {
  id: string
  msg?: ThreadInput
  parent?: Box
  children: Box[]
}

// Is `maybe` somewhere above `box` (so making it the parent would loop)?
function isAbove(maybe: Box, box: Box): boolean {
  for (let p: Box | undefined = maybe; p; p = p.parent) if (p === box) return true
  return false
}

function link(parent: Box, child: Box): void {
  if (child.parent === parent || parent === child || isAbove(parent, child)) return
  if (child.parent) child.parent.children = child.parent.children.filter((c) => c !== child)
  child.parent = parent
  parent.children.push(child)
}

const walk = (b: Box, out: ThreadInput[]): void => {
  if (b.msg) out.push(b.msg)
  for (const c of b.children) walk(c, out)
}

export function threadMessages(list: ThreadInput[], windowMs = SUBJECT_WINDOW_MS): Conversation[] {
  // 1. The mailbox's own conversation ids group first; every other email starts alone.
  const byThreadId = new Map<string, ThreadInput[]>()
  const loose: ThreadInput[] = []
  for (const m of list) {
    const t = String(m.threadId ?? '').trim()
    if (t) byThreadId.set(t, [...(byThreadId.get(t) ?? []), m])
    else loose.push(m)
  }

  // 2. JWZ: one box per Message-ID (a placeholder when the email isn't listed), linked by References.
  const boxes = new Map<string, Box>()
  const boxFor = (id: string): Box => {
    let b = boxes.get(id)
    if (!b) boxes.set(id, (b = { id, children: [] }))
    return b
  }
  let anon = 0
  const own = new Map<ThreadInput, Box>()
  for (const m of loose) {
    let id = cleanId(m.messageId)
    if (!id || boxes.get(id)?.msg) id = `\0no-id-${anon++}` // missing or repeated Message-ID: a box of its own
    const b = boxFor(id)
    b.msg = m
    own.set(m, b)
    const chain = [...(m.references ?? []).map(cleanId), cleanId(m.inReplyTo)].filter(Boolean)
    const refs = chain.filter((r, i) => chain.indexOf(r) === i && r !== id)
    // Each reference is the parent of the next one (unless that one already has a parent).
    for (let i = 1; i < refs.length; i++) {
      const child = boxFor(refs[i])
      if (!child.parent) link(boxFor(refs[i - 1]), child)
    }
    // The last one is this email's parent: the email's own header wins over what others said.
    if (refs.length) link(boxFor(refs[refs.length - 1]), b)
  }

  // The roots: each holds one conversation (a placeholder root with no listed email holds none).
  const groups: ThreadInput[][] = []
  for (const b of boxes.values()) {
    if (b.parent) continue
    const msgs: ThreadInput[] = []
    walk(b, msgs)
    if (msgs.length) groups.push(msgs)
  }

  // 3. Conversations with the same subject join, when their emails are within the window of each other.
  const bySubject = new Map<string, ThreadInput[][]>()
  const merged: ThreadInput[][] = []
  for (const g of [...groups].sort((x, y) => Math.min(...x.map((m) => m.date)) - Math.min(...y.map((m) => m.date)))) {
    const s = baseSubject(g[0] ? oldest(g).subject : '')
    if (!s) {
      merged.push(g)
      continue
    }
    const near = (bySubject.get(s) ?? []).find((h) => spansNear(h, g, windowMs))
    if (near) near.push(...g)
    else {
      bySubject.set(s, [...(bySubject.get(s) ?? []), g])
      merged.push(g)
    }
  }

  const out: Conversation[] = []
  for (const g of [...merged, ...byThreadId.values()]) {
    const keys = [...new Set(g)].sort((x, y) => y.date - x.date || (x.key < y.key ? 1 : -1))
    const first = oldest(keys)
    const tid = String(first.threadId ?? '').trim()
    out.push({ id: tid ? `t:${tid}` : first.messageId ? `m:${cleanId(first.messageId)}` : `k:${first.key}`, keys: keys.map((m) => m.key), newest: keys[0]?.date ?? 0 })
  }
  return out.sort((x, y) => y.newest - x.newest)
}

const oldest = (g: ThreadInput[]): ThreadInput => g.reduce((a, b) => (b.date < a.date || (b.date === a.date && b.key < a.key) ? b : a))

// Two groups with the same subject are one conversation when one's emails come within the window of the other's.
function spansNear(a: ThreadInput[], b: ThreadInput[], windowMs: number): boolean {
  const lo = (g: ThreadInput[]) => Math.min(...g.map((m) => m.date))
  const hi = (g: ThreadInput[]) => Math.max(...g.map((m) => m.date))
  return lo(b) - hi(a) <= windowMs && lo(a) - hi(b) <= windowMs
}

// Row key -> conversation id, for every row given (what the main process sends with a list page).
export function conversationIds(list: ThreadInput[], windowMs = SUBJECT_WINDOW_MS): Record<string, string> {
  const out: Record<string, string> = {}
  for (const c of threadMessages(list, windowMs)) for (const k of c.keys) out[k] = c.id
  return out
}

// The window's side: rows in list order folded into conversations (newest email's place decides the
// conversation's place). Rows without an id stay alone. expanded: conversation ids shown open.
export interface FoldedRow<T> {
  item: T
  conv: string
  size: number // emails in its conversation in this list (1: none)
  depth: 0 | 1 // 1: an email inside an open conversation (under its head row)
  head: boolean // the conversation's own row (its newest email)
  members: T[] // head row: every email in the conversation, newest first
}
export function foldConversations<T>(items: T[], keyOf: (t: T) => string, convOf: (t: T) => string | undefined, expanded: Set<string>): FoldedRow<T>[] {
  const groups = new Map<string, T[]>()
  const order: string[] = []
  for (const it of items) {
    const c = convOf(it) || `\0${keyOf(it)}`
    if (!groups.has(c)) {
      groups.set(c, [])
      order.push(c)
    }
    groups.get(c)!.push(it)
  }
  const out: FoldedRow<T>[] = []
  for (const c of order) {
    const members = groups.get(c)!
    const conv = c.startsWith('\0') ? '' : c
    out.push({ item: members[0], conv, size: members.length, depth: 0, head: true, members })
    if (members.length > 1 && expanded.has(c)) for (const m of members.slice(1)) out.push({ item: m, conv, size: members.length, depth: 1, head: false, members: [m] })
  }
  return out
}
