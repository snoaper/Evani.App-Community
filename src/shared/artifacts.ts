// Things an agent made, each with an "Open" button in the conversation: a
// picture, a video, a web page (an HTML file, or an address on this computer)
// or a document. Found in the saved tool calls and results of the chat (so they
// come back after a restart), never in memory-only state.
//
// This file only works out WHAT to offer. Whether it may be opened is decided
// again, in the main process, when the button is clicked (src/main/artifactsCore.ts):
// what an agent writes down is never trusted. Plain data and helpers, no
// Electron, so the tests load it in Node. The file-name facts it shares with the
// ready card's file list (src/shared/cardFiles.ts) live in src/shared/fileKinds.ts.

import { INLINE_AUDIO_EXTENSIONS, INLINE_IMAGE_EXTENSIONS, INLINE_VIDEO_EXTENSIONS, MARKDOWN_EXTENSIONS as MARKDOWN_EXTS, PAGE_EXTENSIONS as PAGE_EXTS, baseOfFile, extOfFile } from './fileKinds'

export type ArtifactKind = 'image' | 'video' | 'audio' | 'page' | 'url' | 'file' | 'markdown'

export interface Artifact {
  key: string // the same thing is listed once
  kind: ArtifactKind
  label: string // what the button sits beside: a file name, or "localhost:5173"
  path?: string // a file, as the agent wrote it (the main process resolves it)
  url?: string // 'url': an address on this computer
  // Set by the main process on what a worker made (artifactsControl.ts, keptPicturesCore.ts):
  worker?: string // the helper's thread it came from: Open looks for the copy kept with the conversation
  kept?: boolean // a copy of this file is kept with the conversation (it opens even after its file is gone)
  gone?: boolean // neither the file nor a copy is there any more: the chip shows "no longer available"
  // No copy could be kept: the file is over 200 MB, the store of copies is full, its thread already has as many kept
  // files as one thread keeps, or the copy couldn't be made. It opens only while its file is there, and Evani.App's
  // clean-ups leave that file (keptHoldCore.ts).
  keptSkip?: 'too-big' | 'full' | 'many' | 'failed'
  expiredAt?: number // its copy was removed then, by the kept copies' rule (with gone)
  uncaptured?: boolean // with gone: Evani.App never had a copy (it wasn't there when the helper named it)
}

// What the main process answers a click with (the window then shows it).
export type ArtifactOpenResult =
  | { action: 'browser'; url: string } // load it in the Browser tab
  | { action: 'image'; src: string; name: string } // show it in the viewer (src: a data: address)
  | { action: 'video'; src: string; name: string } // play it in the viewer
  | { action: 'audio'; src: string; name: string } // play it in the viewer's compact sound bar (never by itself)
  | { action: 'markdown'; name: string; text: string; clipped: boolean } // read in Evani.App's reader (clipped: only the start of a very long file)
  | { action: 'system'; name: string } // opened with this computer's app
  | { action: 'folder'; name: string } // shown in File Explorer (a kind of file Evani.App never runs)
  | { action: 'error'; message: string; gone?: boolean } // plain words, nothing else (gone: the file isn't there any more)

export const IMAGE_EXTENSIONS = INLINE_IMAGE_EXTENSIONS
export const VIDEO_EXTENSIONS = INLINE_VIDEO_EXTENSIONS
export const AUDIO_EXTENSIONS = INLINE_AUDIO_EXTENSIONS
export const PAGE_EXTENSIONS = PAGE_EXTS
export const MARKDOWN_EXTENSIONS = MARKDOWN_EXTS
// Documents: offered when an agent writes one, opened with this computer's app. (Sound has its own kind: AUDIO_EXTENSIONS.)
export const DOCUMENT_EXTENSIONS = ['pdf', 'docx', 'xlsx', 'pptx', 'csv']

export const extOfPath = extOfFile
export const baseOfPath = baseOfFile

export function artifactKindOf(file: string): Exclude<ArtifactKind, 'url'> | null {
  const e = extOfPath(file)
  if (IMAGE_EXTENSIONS.includes(e)) return 'image'
  if (VIDEO_EXTENSIONS.includes(e)) return 'video'
  if (AUDIO_EXTENSIONS.includes(e)) return 'audio'
  if (PAGE_EXTENSIONS.includes(e)) return 'page'
  if (MARKDOWN_EXTENSIONS.includes(e)) return 'markdown'
  if (DOCUMENT_EXTENSIONS.includes(e)) return 'file'
  return null
}

// ---- Addresses on this computer ----

const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?![\w-]|\.[\w-])(?:\/[^\s"'`<>)\]}]*)?/gi
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g // eslint-disable-line no-control-regex

// Only http(s) on localhost / 127.0.0.1 / [::1], with no sign-in part. Returns the cleaned
// address, or null. The main process uses this too.
export function localUrlOf(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.username || u.password) return null
  const host = u.hostname.toLowerCase()
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') return null
  return u.href
}

export function urlsIn(text: string): string[] {
  const out: string[] = []
  for (const m of text.replace(ANSI, '').matchAll(LOCAL_URL)) {
    const cleaned = localUrlOf(m[0].replace(/[.,;:!?]+$/, ''))
    if (cleaned && !out.includes(cleaned)) out.push(cleaned)
  }
  return out
}

function urlArtifact(url: string): Artifact {
  const u = new URL(url)
  const shown = u.host + (u.pathname === '/' ? '' : u.pathname)
  return { key: `url:${u.origin}${u.pathname}`, kind: 'url', label: shown, url }
}

// ---- Paths in words ----

const EXT_ALL = [...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS, ...PAGE_EXTENSIONS, ...MARKDOWN_EXTENSIONS, ...DOCUMENT_EXTENSIONS].join('|')
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// The project folder (often with spaces in it) written as "." so paths in it split cleanly.
// Only the folder itself: "C:\Work\Game-copy" next to "C:\Work\Game" is another folder, left as it is.
export function withRootShort(text: string, root: string | undefined): string {
  if (!root) return text
  const r = root.replace(/[\\/]+$/, '')
  const forms = new Set([r, r.replace(/\\/g, '/'), r.replace(/\//g, '\\')])
  const m = r.match(/^([A-Za-z]):[\\/](.*)$/)
  if (m) forms.add(`/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`)
  let out = text
  for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.replace(new RegExp(`${escapeRe(f)}(?![\\w-]|\\.[\\w-])`, 'gi'), '.')
  return out
}

// ---- Where a command runs ----

// A path with / only, "." and ".." worked out, Git Bash /c/ as C:/, no trailing slash. Null when it can't be placed.
function tidyPath(p: string): string | null {
  let s = p.replace(/\\/g, '/')
  const gitBash = /^\/([a-z])(\/.*)?$/i.exec(s)
  if (gitBash) s = `${gitBash[1].toUpperCase()}:${gitBash[2] ?? '/'}`
  const drive = /^([A-Za-z]:)\//.exec(s)
  if (!drive) return null
  const out: string[] = []
  for (const part of s.slice(drive[0].length).split('/')) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return [drive[1], ...out].join('/')
}

const isAbsolutePath = (p: string): boolean => /^(?:[A-Za-z]:[\\/]|[\\/])/.test(p)

// The folder a shell command works in when it starts with `cd <folder>` (or Set-Location, pushd):
// relative paths in what it prints are from there, not from the project folder. Null: the project
// folder, or a folder that can't be worked out ($HOME, ~, a Unix path like /tmp).
export function commandDir(command: string, root?: string): string | null {
  const m = /^\s*(?:cd|chdir|pushd|set-location|sl|push-location)(?:\s+\/d)?(?:\s+-(?:literal)?path)?\s+("[^"\n]+"|'[^'\n]+'|[^\s;&|]+)\s*(?:&&|;|\||\n|$)/i.exec(command)
  if (!m) return null
  const dir = m[1].replace(/^["']|["']$/g, '')
  if (!dir || dir === '-' || dir.startsWith('~') || /[$%`*?]/.test(dir)) return null
  if (isAbsolutePath(dir)) return tidyPath(dir)
  const base = root ? tidyPath(root) : null
  return base ? tidyPath(`${base}/${dir}`) : null
}

// A path a command printed or wrote, placed: relative ones are from `dir` (where it ran), and
// anything inside the project folder is written relative to it, as the rest of the chat's paths are.
export function placePath(p: string, dir: string | null, root?: string): string {
  if (!dir) return p
  if (/^[\\/]{2}/.test(p)) return p // a network path stays as it is (the main process refuses it)
  const full = tidyPath(isAbsolutePath(p) ? p : `${dir}/${p}`)
  if (!full) return p
  const r = root ? tidyPath(root) : null
  if (r && full.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return full.slice(r.length + 1)
  return full
}

const TRAIL = /[.,;:!?*_)\]}'"`]+$/
const LEAD = /^[(*_\['"`]+/

function cleanWord(word: string): string {
  return word.trim().replace(LEAD, '').replace(TRAIL, '').replace(LEAD, '')
}

// "C:\a\b.png", ".\out\b.png", "out/b.png" or "b.png" named in the words, quoted or not.
// `needFolder`: only paths with a folder in them (or after words like "saved to"), for
// command output, which lists plain file names all the time.
export function pathsIn(text: string, root?: string, needFolder = false): string[] {
  if (!text) return []
  // Web addresses are not files.
  const t = withRootShort(text.replace(ANSI, ''), root).replace(/\bhttps?:\/\/\S+/gi, ' ')
  const found: { at: number; word: string }[] = []
  const add = (raw: string, at: number) => {
    const w = cleanWord(raw).replace(/\\\\/g, '\\') // JSON-escaped backslashes
    if (!w || w.length > 300 || /[<>|*?\x00-\x1f]/.test(w)) return // eslint-disable-line no-control-regex
    // A colon anywhere but a drive letter's ("C:"): words, not a file ("Working: Reading sheet-a.jpg", a helper's status
    // in a thread lookup's result). A file name can't hold one (src/shared/chipVisibility.ts hides the rest).
    if (w.indexOf(':', 2) !== -1 || (w.indexOf(':') === 1 && !/^[A-Za-z]:/.test(w)) || w.indexOf(':') === 0) return
    if (!artifactKindOf(w)) return
    if (needFolder && !/[\\/]/.test(w) && !said.test(t.slice(Math.max(0, at - 50), at))) return
    if (!found.some((f) => f.word === w)) found.push({ at, word: w })
  }
  const said = /\b(?:saved|wrote|written|created|generated|exported|rendered|output|stored|made)\b[^\n]{0,40}?$/i
  // Quoted spans (they may have spaces), then plain words; listed in the order they come.
  const quoted = new RegExp(`(["'\`])((?:(?!\\1)[^\\n]){1,260}?\\.(?:${EXT_ALL}))\\1`, 'gi')
  let rest = t
  for (const m of t.matchAll(quoted)) {
    add(m[2], m.index!)
    rest = rest.slice(0, m.index!) + ' '.repeat(m[0].length) + rest.slice(m.index! + m[0].length) // not read again word by word
  }
  const bare = new RegExp(`(?:[A-Za-z]:[\\\\/]|/[a-z]/|\\.{1,2}[\\\\/])?[^\\s"'\`<>|*?(){}\\[\\],;=:]+\\.(?:${EXT_ALL})(?![A-Za-z0-9_])`, 'gi')
  for (const m of rest.matchAll(bare)) add(m[0], m.index!)
  return found.sort((a, b) => a.at - b.at).map((f) => f.word)
}

// ---- What a command writes ----

// Where a shell command or script puts a picture, video or page: after `>`, an output
// flag, a save call, or as the last file of a converter. Files a command only reads are not listed.
const OUT_FLAG = /(?:^|\s)(?:-o|-O|-out|--out|--output|--outfile|--output-file|-OutFile|-FilePath|-Destination|--screenshot|--save|--write)(?:=|\s+)("[^"]+"|'[^']+'|\S+)/gi
const REDIRECT = /\d?>>?\s*("[^"]+"|'[^']+'|[^\s&|;]+)/g
const SAVE_CALL = /\b(?:savefig|save|saveAs|imwrite|write_image|writeFile(?:Sync)?|toFile|to_file|screenshot|export|write|VideoWriter|Out-File|Set-Content)\s*\(?\s*(?:[A-Za-z_]+\s*=\s*)?[fr]?(["'])(.+?)\1/gi
const PATH_KEY = /\b(?:path|filename|file|output|out|dest|destination)\s*[:=]\s*[fr]?(["'])(.+?)\1/gi
const CONVERTER = /^(?:\S*[\\/])?(?:ffmpeg|magick|convert|gm|cwebp|sips|inkscape|yt-dlp|cp|copy|mv|move|copy-item|move-item|cp\.exe)(?:\.exe)?$/i

export function commandOutputs(command: string, root?: string): string[] {
  const out: string[] = []
  const take = (raw: string | undefined) => {
    if (!raw) return
    const unquoted = raw.replace(/^["']|["']$/g, '')
    for (const p of pathsIn(`"${unquoted}"`, root)) if (!out.includes(p)) out.push(p)
  }
  const text = withRootShort(command, root)
  for (const m of text.matchAll(OUT_FLAG)) take(m[1])
  for (const m of text.matchAll(REDIRECT)) take(m[1])
  for (const m of text.matchAll(SAVE_CALL)) take(m[2])
  for (const m of text.matchAll(PATH_KEY)) take(m[2])
  for (const segment of text.split(/&&|\|\||;|\|/)) {
    const words = [...segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((x) => x[1] ?? x[2] ?? x[3])
    if (words.length >= 2 && CONVERTER.test(words[0])) take(words[words.length - 1])
  }
  return out
}

// ---- A tool call's things ----

export interface ToolLike {
  name: string
  input: string // the call's input as JSON (clipped when long)
  output?: string
  isError?: boolean
  done?: boolean
}

const MAX_PER_TOOL = 8

// The JSON string value of `key`, even in a clipped (unfinished) input.
function jsonString(input: string, key: string): string | null {
  const m = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(input)
  if (!m) return null
  try {
    return JSON.parse(m[1]) as string
  } catch {
    return null
  }
}

function fileArtifact(p: string): Artifact | null {
  const kind = artifactKindOf(p)
  if (!kind) return null
  const norm = p.replace(/\\/g, '/').replace(/^\.\//, '')
  return { key: `file:${norm.toLowerCase()}`, kind, label: baseOfPath(p), path: p }
}

// The Agent / Task call's worker (to look up what it wrote): "agentId: abc123 (internal ID …".
export function workerIdOf(tool: ToolLike): string | null {
  if (tool.name !== 'Agent' && tool.name !== 'Task') return null
  return /\bagentId:\s*([A-Za-z0-9_-]{6,64})/.exec(tool.output ?? '')?.[1] ?? null
}

// Evani.App's own thread tools (get_thread, list_threads and the other thread_* ones): what they return describes OTHER
// threads (a helper's status line "Working: Reading sheet-a.jpg", its task, its files), never files this thread made, so
// nothing in their results is a file or a page for it (2026-11-15: a thread lookup read as a file name).
export const isThreadLookupTool = (name: string | undefined): boolean => /^mcp__[A-Za-z0-9-]+__(?:get_thread|list_threads|threads?_[a-z_]+)$/.test(name ?? '')

export function artifactsFromTool(tool: ToolLike, root?: string): Artifact[] {
  if (tool.isError || tool.done === false) return []
  if (isThreadLookupTool(tool.name)) return []
  const found: Artifact[] = []
  const add = (a: Artifact | null) => {
    if (a && !found.some((f) => f.key === a.key)) found.push(a)
  }
  const name = tool.name
  const output = tool.output ?? ''
  // What show_in_chat showed is already open in the chat (src/shared/chatEmbeds.ts): no chips for it as well.
  if (name === 'mcp__vibedeck__show_in_chat' || name === 'show_in_chat') return found
  if (name === 'Write') {
    const p = jsonString(tool.input, 'file_path')
    if (p) add(fileArtifact(p))
    return found
  }
  const shell = name === 'Bash' || name === 'PowerShell'
  const outputsSomething = shell || name === 'Agent' || name === 'Task' || name.startsWith('mcp__')
  if (!outputsSomething) return found
  // A command that starts with `cd <folder>` prints and writes paths from that folder.
  const command = shell ? (jsonString(tool.input, 'command') ?? '') : ''
  const dir = shell ? commandDir(command, root) : null
  const base = dir ?? root
  const place = (p: string) => placePath(p, dir, root)
  if (shell) {
    for (const p of commandOutputs(command, base)) add(fileArtifact(place(p)))
    const port = /http\.server\s+(\d{2,5})\b/.exec(command)?.[1]
    if (port && output) add(urlArtifact(`http://localhost:${port}/`))
  }
  // A path in what it printed: a report, a "saved to …" line, a generated picture.
  for (const p of pathsIn(output, base, shell)) add(fileArtifact(place(p)))
  for (const u of urlsIn(output)) add(urlArtifact(u))
  return found.slice(0, MAX_PER_TOOL)
}

// Everything in a run of tool calls, each thing once, oldest first.
export function artifactsFromTools(tools: ToolLike[], root?: string): Artifact[] {
  const out: Artifact[] = []
  for (const t of tools) for (const a of artifactsFromTool(t, root)) if (!out.some((o) => o.key === a.key)) out.push(a)
  return out
}

// Merge lists (the later one wins a tie on the key being the same), keeping the order.
export function mergeArtifacts(...lists: Artifact[][]): Artifact[] {
  const out: Artifact[] = []
  for (const l of lists) for (const a of l) if (!out.some((o) => o.key === a.key)) out.push(a)
  return out
}

// ---- Words ----

export function openButtonText(a: Artifact): string {
  return a.kind === 'url' || (a.kind === 'page' && !!a.path) ? 'Open in Browser tab' : 'Open'
}

export function openButtonHint(a: Artifact): string {
  switch (a.kind) {
    case 'url':
      return 'Open this page in Evani.App’s Browser tab'
    case 'page':
      return a.path ? 'Serve this web page from this computer and open it in Evani.App’s Browser tab' : 'Show this web page in Evani.App’s locked-down viewer: no internet, no logins'
    case 'image':
      return 'Look at this picture here in Evani.App'
    case 'video':
      return 'Play this video here in Evani.App'
    case 'audio':
      return 'Play this sound here in Evani.App (it starts only when you press play)'
    case 'markdown':
      return 'Read this document here in Evani.App'
    default:
      return 'Open this with the app on your computer'
  }
}

export const ARTIFACT_ICONS: Record<ArtifactKind, string> = { image: '▣', video: '▶', audio: '♪', page: '◎', url: '◎', file: '▤', markdown: '▤' }

// The plain-words reasons a click can fail. The main process picks one; nothing else is shown.
export const ARTIFACT_MESSAGES = {
  missing: "This file isn't there any more.",
  outside: "This file can't be shown here.",
  notAllowed: "Evani.App won't open this kind of file. You can find it in File Explorer instead.",
  keys: "Evani.App doesn't open files from your API keys folder.",
  network: 'Evani.App only opens files on this computer.',
  badAddress: 'Evani.App only opens pages on this computer.',
  tooBig: 'This file is too big to show here.',
  cantPlay: "Evani.App can't play this video here.",
  cantPlayAudio: "Evani.App can't play this sound here.",
  failed: "That didn't open. Try again in a moment.",
  gone: 'This picture is no longer available: its file was removed after it was made, and no copy was kept.',
  goneFile: 'This file is no longer available: it was removed after it was made, and no copy was kept.'
} as const

// The kept copies' limits, in the words the chips use (src/main/keptPicturesCore.ts has the numbers and the rule).
export const KEPT_LIMIT_WORDS = { file: '200 MB', hours: 24, days: 7 } as const
export const KEPT_RULE_WORDS = `copies are kept until a day after the job is committed, or ${KEPT_LIMIT_WORDS.days} days if it never is`

// "3 Nov at 14:05": when a copy expired.
export function whenWords(at: number): string {
  const d = new Date(at)
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]
  return `${d.getDate()} ${month} at ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// Why a chip's file can't open, in plain words: its copy expired (and when), it was too big to keep, the store was
// full, or it was simply removed.
export function goneMessage(a: Pick<Artifact, 'kind' | 'keptSkip' | 'expiredAt' | 'uncaptured'>): string {
  const what = a.kind === 'image' ? 'picture' : a.kind === 'page' ? 'page' : 'file'
  if (a.expiredAt)
    return `This ${what} is no longer available: its file was removed, and the copy Evani.App kept expired on ${whenWords(a.expiredAt)} (${KEPT_RULE_WORDS}).`
  if (a.uncaptured && !a.keptSkip) return `This ${what} wasn't captured: it wasn't there when the helper named it, so Evani.App never had a copy.`
  if (a.keptSkip === 'too-big') return `This ${what} is no longer available: its file was removed, and it was too big (over ${KEPT_LIMIT_WORDS.file}) for Evani.App to keep a copy.`
  if (a.keptSkip === 'full') return `This ${what} is no longer available: its file was removed, and Evani.App's store of kept copies was full at the time.`
  if (a.keptSkip === 'many') return `This ${what} is no longer available: its file was removed, and its thread already had as many kept copies as one thread keeps.`
  if (a.keptSkip === 'failed') return `This ${what} is no longer available: its file was removed, and Evani.App couldn't make a copy of it at the time.`
  return a.kind === 'image' ? ARTIFACT_MESSAGES.gone : ARTIFACT_MESSAGES.goneFile
}

// A note on a chip whose file is still there but has no copy kept (it opens only while the file is there).
export function keptSkipNote(a: Pick<Artifact, 'keptSkip'>): string {
  if (a.keptSkip === 'too-big') return `Too big to keep a copy (over ${KEPT_LIMIT_WORDS.file}): it opens only while its file is there.`
  if (a.keptSkip === 'full') return "No copy kept (Evani.App's store of kept copies is full): it opens only while its file is there."
  if (a.keptSkip === 'many') return 'No copy kept (its thread already has as many kept copies as one thread keeps): it opens only while its file is there.'
  if (a.keptSkip === 'failed') return "No copy kept (Evani.App couldn't copy it just now): it opens only while its file is there."
  return ''
}

// The chip's tooltip when its file is gone (where it was, so it can be told apart).
export function goneHint(a: Artifact): string {
  if (a.expiredAt) return `No longer available: ${a.path ?? a.label} was removed, and its kept copy expired on ${whenWords(a.expiredAt)}.`
  if (a.uncaptured && !a.keptSkip) return `Wasn't captured: ${a.path ?? a.label} wasn't there when the helper named it.`
  return `No longer available: ${a.path ?? a.label} has been removed since it was made.`
}
