// Scrubbing crash and error reports on this computer, before anything is saved
// (crashReport.ts). The idea follows Signal Desktop's log redaction (its
// privacy.ts): a fixed list of patterns run over every string, in an order that
// takes the most specific things out first. No code is copied from it.
//
// What goes:
//   - the home folder (every spelling: back or forward slashes, JSON-escaped,
//     file:// and %-encoded) becomes "~", other people's home folders "[user]"
//   - the Windows user name, wherever it appears as a word
//   - your projects' folders ("[project]") and names
//   - email addresses
//   - keys and tokens: Authorization headers, sk-…, sk-ant-…, xai-…, GitHub,
//     Google, Slack and AWS keys, JWTs, OAuth tokens, Cloudflare tokens and
//     other long random strings, key=value and "key": "value" pairs whose
//     name says secret, credentials in URLs, private key blocks
//   - chat and mail text: mail header lines (Subject:, From:…), JSON fields
//     that carry text (text, body, content, prompt, subject, command, task…),
//     and long quoted sentences
//
// No Electron here: tests load it directly.

export interface ScrubContext {
  home?: string // os.homedir()
  username?: string // os.userInfo().username
  projectPaths?: string[]
  projectNames?: string[]
  extra?: (text: string) => string // e.g. the key vault's exact values (secretRedact.ts)
}

// JSON fields whose values are what people wrote or read (chats, mail, tasks,
// commands): dropped whatever they hold.
export const CONTENT_KEYS = new Set([
  'text',
  'body',
  'content',
  'contents',
  'prompt',
  'subject',
  'snippet',
  'html',
  'messages',
  'transcript',
  'draft',
  'reply',
  'answer',
  'question',
  'note',
  'notes',
  'command',
  'description',
  'task',
  'title',
  'what',
  'activities',
  'steps',
  'input',
  'output',
  'args',
  'argv',
  'env',
  'to',
  'from',
  'cc',
  'bcc'
])

// Field names whose value is a secret.
const SECRET_NAME = String.raw`(?:[a-z0-9_.-]*(?:api[_-]?key|apikey|token|secret|password|passwd|pwd|passphrase|authorization|auth[_-]?key|cookie|session[_-]?id|credential|client[_-]?secret|access[_-]?key|private[_-]?key|refresh)[a-z0-9_.-]*)`

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Every way a folder shows up in text: C:\Users\x, C:/Users/x, C:\\Users\\x, %-encoded.
function pathPatterns(dir: string): RegExp[] {
  const clean = dir.replace(/[\\/]+$/, '')
  if (clean.length < 3) return []
  const parts = clean.split(/[\\/]+/).filter(Boolean)
  const sep = String.raw`(?:\\\\|\\|/|%5[Cc]|%2[Ff])+`
  const pieces = parts.map((p) => esc(p).replace(/:/g, '(?::|%3[Aa])'))
  const lead = clean.startsWith('/') ? sep : ''
  return [new RegExp(`${lead}${pieces.join(sep)}(?![A-Za-z0-9_-])`, 'gi')]
}

const wordRe = (w: string) => new RegExp(`(?<![A-Za-z0-9])${esc(w)}(?![A-Za-z0-9])`, 'gi')

// Long random-looking strings (keys, tokens): 32+ characters with lower and
// upper case letters and digits. Plain hex (commit ids) and UUIDs stay.
const looksRandom = (s: string) => /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s)

const TOKEN_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[private key]'],
  [/\b(Bearer|Basic|Token|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [token]'],
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, '[api key]'],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, '[api key]'],
  [/\bxai-[A-Za-z0-9_-]{16,}/g, '[api key]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '[api key]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[api key]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, '[api key]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[api key]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[api key]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[api key]'],
  [/\bya29\.[0-9A-Za-z_-]{10,}/g, '[oauth token]'],
  [/\b1\/\/[0-9A-Za-z_-]{20,}/g, '[oauth token]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[token]'],
  [/\b(?:cfut|cfat|cfk)_[A-Za-z0-9_-]{20,}/g, '[api key]'],
  // Credentials in a URL: https://user:pass@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi, '$1[credentials]@'],
  // Secret-looking URL parameters.
  [new RegExp(String.raw`([?&](?:${SECRET_NAME}|code|sig|signature|key|access_token|id_token))=[^&#\s"']+`, 'gi'), '$1=[redacted]']
]

export function scrubText(input: string, ctx: ScrubContext = {}): string {
  if (typeof input !== 'string' || !input) return typeof input === 'string' ? input : ''
  let t = input
  if (ctx.extra) {
    try {
      t = ctx.extra(t)
    } catch {
      // the vault's pass is a bonus; the patterns below still run
    }
  }
  for (const [re, to] of TOKEN_PATTERNS) t = t.replace(re, to)
  // "key": "value", key=value, key: value — when the name says secret.
  t = t.replace(new RegExp(String.raw`("${SECRET_NAME}"\s*:\s*)"(?:[^"\\]|\\.)*"`, 'gi'), '$1"[redacted]"')
  t = t.replace(new RegExp(String.raw`(\b${SECRET_NAME}\s*[=:]\s*)(?!\[)(?!(?:Bearer|Basic|Token|Digest) \[)(?![0-9.]+(?![A-Za-z0-9_-]))("[^"]*"|'[^']*'|[^\s,;&"'}\]]+)`, 'gi'), '$1[redacted]')
  // Mail header lines.
  t = t.replace(/^(\s*(?:Subject|From|To|Cc|Bcc|Reply-To|Sender|Delivered-To)\s*:).*$/gim, '$1 [removed]')
  // Emails (also %40-encoded).
  t = t.replace(/[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
  // Projects (folders before the home folder: they may sit inside it).
  for (const p of [...(ctx.projectPaths ?? [])].filter((p) => p && p.length > 3).sort((a, b) => b.length - a.length)) {
    for (const re of pathPatterns(p)) t = t.replace(re, '[project]')
  }
  if (ctx.home) for (const re of pathPatterns(ctx.home)) t = t.replace(re, '~')
  // Anyone's home folder.
  t = t.replace(/([A-Za-z](?::|%3[Aa])(?:\\\\|\\|\/|%5[Cc]|%2[Ff])+(?:Users|Documents and Settings)(?:\\\\|\\|\/|%5[Cc]|%2[Ff])+)(?!Public\b|Default\b|All Users\b)[^\\/\s"'%:*?<>|]+/gi, '$1[user]')
  t = t.replace(/(\/(?:home|Users)\/)(?!Shared\b)[^/\s"':]+/g, '$1[user]')
  // The user name (and its parts, e.g. AzureAD+ExampleUser).
  const names = new Set<string>()
  for (const n of [ctx.username ?? '', ...(ctx.username ?? '').split(/[+\\@ ]/)]) if (n && n.length >= 3) names.add(n)
  for (const n of [...names].sort((a, b) => b.length - a.length)) t = t.replace(wordRe(n), '[user]')
  for (const n of [...(ctx.projectNames ?? [])].filter((n) => n && n.trim().length >= 4).sort((a, b) => b.length - a.length)) t = t.replace(wordRe(n.trim()), '[project]')
  // Long random strings (keys and tokens in a shape not listed above).
  t = t.replace(/(?<![A-Za-z0-9_\-+/])[A-Za-z0-9_\-+/]{32,}={0,2}(?![A-Za-z0-9_\-+/])/g, (m) => (looksRandom(m) && !m.includes('/') ? '[key]' : m))
  // JSON text fields.
  t = t.replace(new RegExp(String.raw`("(?:${[...CONTENT_KEYS].join('|')})"\s*:\s*)"(?:[^"\\]|\\.)*"`, 'g'), '$1"[removed]"')
  // Long quoted sentences (what someone wrote): six words or more, between a matching pair of quotes.
  // An apostrophe inside a word ("worker's", "can't") is no quote mark: it once paired with a later
  // quote and took the sentence between them out (report 15b51570, 2026-10-25).
  const long = (m: string, a: string, body: string, b: string) => (body.trim().split(/\s+/).length >= 6 ? `${a}[text]${b}` : m)
  t = t.replace(/(")([^"\n]{40,}?)(")/g, long)
  t = t.replace(/(“)([^“”\n]{40,}?)(”)/g, long)
  t = t.replace(/(`)([^`\n]{40,}?)(`)/g, long)
  // Single quotes: an opening one not after a letter, a closing one not before a letter; apostrophes
  // inside words may sit in between.
  t = t.replace(/((?<![\p{L}\p{N}])')((?:[^'\n]|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}])){40,}?)('(?![\p{L}\p{N}]))/gu, long)
  t = t.replace(/((?<![\p{L}\p{N}])‘)((?:[^‘’\n]|(?<=[\p{L}\p{N}])’(?=[\p{L}\p{N}])){40,}?)(’(?![\p{L}\p{N}]))/gu, long)
  return t
}

// At most `max` characters, never cut in the middle of a sentence: the lines and sentences that fit,
// else cut at a word with "…" (a single sentence longer than `max`).
export function clipWhole(text: string, max: number): string {
  const t = typeof text === 'string' ? text : String(text ?? '')
  if (t.length <= max) return t
  const room = t.slice(0, Math.max(1, max - 1))
  const end = Math.max(room.lastIndexOf('\n'), ...['. ', '! ', '? ', '.\n'].map((p) => { const i = room.lastIndexOf(p); return i < 0 ? -1 : i + 1 }))
  if (end >= max * 0.4) return `${room.slice(0, end).trimEnd()} …`
  const word = room.replace(/\s+\S*$/, '')
  return `${word || room}…`
}

// Keys, tokens, secret-named values and email addresses only, leaving the rest
// of the text as it is (the support report, supportReportCore.ts: it is shown
// to you in full before you send it, so what people wrote isn't dropped).
export function scrubKeys(input: string): string {
  if (typeof input !== 'string' || !input) return typeof input === 'string' ? input : ''
  let t = input
  for (const [re, to] of TOKEN_PATTERNS) t = t.replace(re, to)
  t = t.replace(new RegExp(String.raw`("${SECRET_NAME}"\s*:\s*)"(?:[^"\\]|\\.)*"`, 'gi'), '$1"[redacted]"')
  t = t.replace(new RegExp(String.raw`(\b${SECRET_NAME}\s*[=:]\s*)(?!\[)(?!(?:Bearer|Basic|Token|Digest) \[)(?![0-9.]+(?![A-Za-z0-9_-]))("[^"]*"|'[^']*'|[^\s,;&"'}\]]+)`, 'gi'), '$1[redacted]')
  t = t.replace(/[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
  t = t.replace(/(?<![A-Za-z0-9_\-+/])[A-Za-z0-9_\-+/]{32,}={0,2}(?![A-Za-z0-9_\-+/])/g, (m) => (looksRandom(m) && !m.includes('/') ? '[key]' : m))
  return t
}

const SECRET_KEY = new RegExp(`^${SECRET_NAME}$`, 'i')

// The same over a whole structure: content fields are dropped, strings scrubbed.
export function scrubValue(value: unknown, ctx: ScrubContext = {}, depth = 0): unknown {
  if (depth > 12) return '[deep]'
  if (typeof value === 'string') return scrubText(value, ctx)
  if (Array.isArray(value)) return value.slice(0, 500).map((v) => scrubValue(v, ctx, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      const plain = typeof v === 'number' || typeof v === 'boolean' || v === null // counts and flags aren't anyone's words
      if (CONTENT_KEYS.has(k.toLowerCase()) && !plain) out[k] = '[removed]'
      else if (SECRET_KEY.test(k) && !plain) out[k] = '[redacted]'
      else out[k] = scrubValue(v, ctx, depth + 1)
    }
    return out
  }
  return value
}

// One log line: "<ISO time> <kind> <JSON or text>". JSON payloads are scrubbed
// field by field (text fields dropped), the rest as text. Long lines are cut.
export const MAX_LOG_LINE = 2000

export function scrubLogLine(line: string, ctx: ScrubContext = {}): string {
  const m = /^(\S+ \S+ )([[{].*)$/.exec(line)
  if (m) {
    try {
      const parsed = JSON.parse(m[2])
      return cut(`${m[1]}${JSON.stringify(scrubValue(parsed, ctx))}`)
    } catch {
      // not JSON after all
    }
  }
  return cut(scrubText(line, ctx))
}

const cut = (s: string) => (s.length > MAX_LOG_LINE ? `${s.slice(0, MAX_LOG_LINE)}… [cut]` : s)
