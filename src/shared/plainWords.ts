// The plain-words guard for what a "ready to check" card says to the user.
// Evani.App is for non-technical people: a card says what now behaves
// differently for them, never "I rewrote the JS". This spots the words that
// give technical text away, deterministically (no model), so a card can fall
// back to plain words instead of showing them:
//
//   files      names with a code or data extension ("play-promote-alpha.js", "live.log")
//   paths      folder paths ("output/release-2.0.292", ".tmp-android", "C:\x", "src/")
//   code       backticks, camelCase or snake_case names, calls like "save()",
//              code symbols, environment variables, commands (npm, git, adb...)
//   jargon     words like commit, repo, API, endpoint, JSON, stdout, refactor...
//   tech asks  asking the user to open or read a file, log, script, terminal or
//              folder, or to judge whether code is technically right ("Does the
//              script correctly check..."): the worker checks that itself, and
//              the card states the result
//
// Web addresses are left alone (a card may say "open http://localhost:5173/ in the
// Browser tab"), and so are version numbers ("Nesty 2.0.292") and brand names.
// Pure, no imports: the window, the main process and tests/plainWords.test.mjs use it.

export type JargonKind = 'file' | 'path' | 'code' | 'jargon' | 'tech-ask'

export interface JargonHit {
  kind: JargonKind
  text: string // what matched
}

const EXT =
  'js|mjs|cjs|ts|tsx|jsx|json|jsonl|ya?ml|toml|ini|cfg|conf|log|txt|md|py|rb|go|rs|java|kt|kts|swift|c|cc|cpp|h|hpp|cs|php|sh|ps1|psm1|bat|cmd|gradle|xml|html?|css|scss|sass|less|vue|svelte|lock|env|sql|sqlite|db|plist|apk|aab|ipa|exe|dll|so|jar|zip|tgz|gz|map|wasm|glsl|hlsl|wgsl|properties|dockerfile|tsbuildinfo|pid'
const FILE_RE = new RegExp(`(?:^|[^\\w/\\\\])((?:[\\w-]+\\.)*[\\w-]+\\.(?:${EXT}))(?!\\w|\\.\\w)`, 'gi')

const PATH_RES: RegExp[] = [
  /\b[A-Za-z]:[\\/][^\s]*/g, // C:\VibeArea, D:/x
  /\w\\\w[^\s]*/g, // folder\file
  /(?:^|\s)(\.{1,2}\/[^\s]+)/g, // ./x, ../x
  /(?:^|\s)(~\/[^\s]*)/g, // ~/x
  /(?:^|[\s(])(\/[\w.-]+\/[\w./-]*)/g, // /usr/lib
  /(?:^|[\s(])(\.[a-z][\w-]{2,})(?=[\s,.;:)!?]|$)/g, // .tmp-android, .vibedeck
  /\b[\w-]+\/[\w-]+\/[\w./-]+/g, // a/b/c
  /\b[A-Za-z][\w-]*\/[\w-]*[._\d][\w.-]*/g, // output/release-2.0.292, assets/logo_v2 (not 24/7)
  /\b(?:src|lib|dist|build|out|node_modules|scripts|tests?|public|bin|output|outputs|tmp|temp)\/[\w.-]*/gi // src/, output/x
]

const CODE_RES: RegExp[] = [
  /`[^`]*`?/g, // inline code
  /\b(?!(?:iPhone|iPad|iPod|iOS|iCloud|iMac|macOS|eBay|watchOS|tvOS|iTunes|iMessage)\b)[a-z]+[A-Z][A-Za-z0-9]*\b/g, // camelCase
  /\b[a-z0-9]+_[a-z0-9_]+\b/gi, // snake_case
  /\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b/g, // ENV_VARS
  /\b[\w.]+\(\)/g, // save()
  /=>|===|!==|&&|\|\||::|\{\s*\}|<\/?[a-z][\w-]*>/g, // code symbols, <div>
  /\b(?:npm|npx|pnpm|yarn|git|gradle|gradlew|adb|tsc|node|pip|python|electron-builder|bundletool|fastlane)\s+(?:run\s+)?[\w:-]+/gi // commands
]

const JARGON_RE =
  /\b(commit|commits|committed|uncommitted|repo|repository|api|apis|endpoint|endpoints|json|regex|ipc|stderr|stdout|null|undefined|refactor(?:ed|ing)?|typecheck(?:er|ed)?|codebase|cli|sdk|webpack|vite|devdependenc(?:y|ies)|dependency|dependencies|stack trace|exit code|env var|environment variables?|localStorage|async|boolean|regexp?|schema|payload|middleware|backend|frontend|stub|mock|unit tests?|lint(?:er|ing)?|emulator|emulators|gradle|manifest|bundle id|script|scripts|source code|config file|terminal|console output|log file|log files)\b/gi

// Asking the user to open or read something technical, or to judge whether code is right.
// (A code people scan or type, "scan a code with your phone", "the QR code", isn't program code.)
const TECH_ASK_RES: RegExp[] = [
  /\b(?:open|read|check|look (?:at|in|through)|inspect|review|view|scan|tail|go through)\b[^.?!]{0,60}?\b(?:file|files|log|logs|script|scripts|(?<!\b(?:qr|bar|promo|discount|verification|security|access|invite|scan an?|scan the)\s)code|terminal|console|stack trace|diff|source|last (?:few )?lines|json|config)\b/gi,
  /\b(?:does|do|did|is|are|was|were)\s+the\s+(?:script|code|function|logic|tests?|build|config|query|regex|log|logs|output|handler|parser|check)\b[^.?!]{0,80}\b(?:correctly|properly|right|valid|work|handle|show|contain|include|pass)/gi,
  /\b(?:the last (?:few )?lines|in the logs?|run (?:the )?(?:command|script|tests?))\b/gi
]

function collect(text: string, re: RegExp, kind: JargonKind, out: JargonHit[], group = 0): void {
  re.lastIndex = 0
  for (const m of text.matchAll(re)) {
    const hit = (m[group] ?? m[0]).trim()
    if (hit) out.push({ kind, text: hit })
  }
}

// Web addresses (allowed: a card may point at a page to open in the Browser tab), set aside.
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi
const withoutUrls = (text: string) => text.replace(URL_RE, ' ')

// Everything that gives the text away as technical, in the order found.
export function jargonHits(text: string | undefined | null): JargonHit[] {
  const t = withoutUrls(String(text ?? ''))
  if (!t.trim()) return []
  const out: JargonHit[] = []
  for (const re of TECH_ASK_RES) collect(t, re, 'tech-ask', out)
  collect(t, FILE_RE, 'file', out, 1)
  for (const re of PATH_RES) collect(t, re, 'path', out, re.source.startsWith('(?:^|') ? 1 : 0)
  for (const re of CODE_RES) collect(t, re, 'code', out)
  collect(t, JARGON_RE, 'jargon', out)
  return out
}

export const isPlainText = (text: string | undefined | null): boolean => jargonHits(text).length === 0

// The sentences of a text (a sentence ends at . ! or ? and a space, so "app.js" or "2.0.292" don't split).
export const sentencesOf = (text: string): string[] =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+/)
    .filter(Boolean)

// At most `max` characters of whole sentences (never one cut in the middle): the sentences that fit;
// when even the first doesn't, it is cut at a word with "…". Spaces are folded to one.
export function clipSentences(text: string | undefined | null, max: number): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  let out = ''
  for (const s of sentencesOf(t)) {
    const next = out ? `${out} ${s}` : s
    if (next.length > max) break
    out = next
  }
  if (out) return out
  const cut = t.slice(0, Math.max(1, max - 1)).replace(/\s+\S*$/, '')
  return `${cut || t.slice(0, Math.max(1, max - 1))}…`
}

// The text with its technical sentences left out; '' when none is plain.
// Sentences shorter than `min` characters left on their own don't count ("Done.").
export function plainSentences(text: string | undefined | null, min = 12): string {
  const kept = sentencesOf(String(text ?? '')).filter(isPlainText)
  const out = kept.join(' ').trim()
  return out.length >= min ? out : ''
}

// The text if it's plain; else its plain sentences; else the fallback.
// `whole`: all or nothing (for what the user is asked to check: once one sentence asks
// them to read a log, the rest, "Do they show...?", is about that log too).
export function plainOr(text: string | undefined | null, fallback: string, whole = false): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (t && isPlainText(t)) return t
  if (whole) return fallback
  return plainSentences(t) || fallback
}
