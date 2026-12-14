// Pictures, videos and links in a worker's thread view (ThreadView.tsx): everything an agent looked
// at, made or opened, found in its saved transcript entries (src/main/transcript.ts adds them to each
// entry as `media`, an optional field: entries without it show as before).
//
//   threadMediaOf(entry, root)        the media of one transcript entry (a tool call, a message, the task)
//   threadMediaGroups(rows, messages) which media go with which public update, and with the task
//   safeWebUrl(raw)                   http(s) with a host only (never javascript:, file:, data:)
//
// This only works out WHAT to show. Whether a file may be loaded is decided again in the main process
// (src/main/threadMediaCore.ts): inside the project, Claude Code's own pictures folder for this
// project, or the pictures you attached; nothing else, and never by a path the window made up.
// Pure: no Electron, no Node, so tests/threadMedia.test.mjs runs it.

import { artifactsFromTool, commandDir, isThreadLookupTool, pathsIn } from './artifacts'
import { INLINE_AUDIO_EXTENSIONS, INLINE_IMAGE_EXTENSIONS, INLINE_VIDEO_EXTENSIONS, baseOfFile, extOfFile } from './fileKinds'
import type { TranscriptEntry } from './transcript'

export type ThreadMediaKind = 'image' | 'video' | 'audio' | 'link'

export interface ThreadMediaItem {
  key: string // the same thing is shown once
  kind: ThreadMediaKind
  label: string // a file name, a page's title, or its address shortened
  path?: string // image / video / audio: an absolute path with forward slashes
  url?: string // link: http(s) only
  inline?: number // image: the nth picture inside this entry's tool result (a screenshot with no file)
  // image with a path: the same picture is also inside this entry's tool result (a Read of a picture file), shown
  // from the transcript itself once the file and its kept copy are gone
  alsoInline?: number
  markdown?: true // written as Markdown in a message (shown with that message, with its progress note)
  // Only named in some printed text (a command's output, a data file it listed, a message's words), not a file the
  // helper read, wrote or posted: shown only when Evani.App found and captured it (a name in a listing is often relative
  // to some other folder, and was never a picture of this job).
  guessed?: true
  // Its name still holds a blank a script fills in ($OUT, {f}, %VAR%): never a real file, so never captured.
  placeholder?: true
}

// ---- A picture's progress note ----

// A helper doing visual work shows each picture in its update as `![Progressing: the wheels turn now](<full path>)`
// (the Evani Bible, WORK-18): its first word says how it compares with the previous picture. Null: no verdict.
export type PictureVerdict = 'progressing' | 'regressed' | 'no-change'
export const VERDICT_WORDS: Record<PictureVerdict, string> = { progressing: 'Progressing', regressed: 'Regressed', 'no-change': 'No change' }
const VERDICT_RE = /^\s*(?:[*_]{1,2})?(progress(?:ing|ed)?|better|improved|regress(?:ed|ing|ion)?|worse|no[ -]change|unchanged|same)(?:[*_]{1,2})?\s*(?:[:\-–—|.]\s*|$)([\s\S]*)$/i

export function pictureVerdict(label: string | undefined): { verdict: PictureVerdict; note: string } | null {
  const m = VERDICT_RE.exec((label ?? '').slice(0, 300))
  if (!m) return null
  const w = m[1].toLowerCase()
  const verdict: PictureVerdict = /^(progress|better|improved)/.test(w) ? 'progressing' : /^(regress|worse)/.test(w) ? 'regressed' : 'no-change'
  return { verdict, note: m[2].replace(/\s+/g, ' ').trim().slice(0, 200) }
}

// What the main process answers when the thread view asks for a picture or video (threadMediaCore.ts).
export type ThreadMediaResult =
  | { action: 'image'; name: string; src: string }
  | { action: 'video'; name: string; src: string }
  | { action: 'audio'; name: string; src: string }
  | { action: 'missing'; name: string } // it was there; it's gone now
  | { action: 'unavailable'; name: string } // not a file the thread view may show
  | { action: 'uncaptured'; name: string } // Evani.App never had it: not there when it was named, and no copy was made

// What the extractor reads from an entry (TranscriptEntry has all of it).
export interface ThreadMediaSource {
  kind: string
  name?: string
  input?: string // JSON
  output?: string
  text?: string
  label?: string
  isError?: boolean
  done?: boolean
  inlineImages?: number
  cwd?: string // the folder the agent worked in (its transcript line's), when not the project folder
}

export const MAX_MEDIA_PER_ENTRY = 12
const MAX_SCAN = 60000 // characters of one field looked through

const VIDEO = new Set(INLINE_VIDEO_EXTENSIONS)
const AUDIO = new Set(INLINE_AUDIO_EXTENSIONS)
const IMAGE = new Set(INLINE_IMAGE_EXTENSIONS)
const mediaKindOf = (p: string): 'image' | 'video' | 'audio' | null => {
  const e = extOfFile(p.replace(/[?#].*$/, ''))
  return IMAGE.has(e) ? 'image' : VIDEO.has(e) ? 'video' : AUDIO.has(e) ? 'audio' : null
}

// ---- Addresses ----

// http(s) with a host and no sign-in part, as the safe opener takes it; anything else is refused.
export function safeWebUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password) return null
  return u.href
}

// "example.com/docs/page" (no "www.", at most 48 characters).
export function shortUrl(url: string): string {
  const u = new URL(url)
  const host = u.host.replace(/^www\./, '')
  const rest = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '')
  const shown = host + rest
  return shown.length > 48 ? `${shown.slice(0, 47)}…` : shown
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`\]}]+/gi
const TRAILING = /[.,;:!?*_'"`]+$/

// Web addresses in some words, in order, each once, with the sentence's punctuation trimmed off.
export function webUrlsIn(text: string): string[] {
  const out: string[] = []
  for (const m of text.slice(0, MAX_SCAN).matchAll(URL_IN_TEXT)) {
    let raw = m[0].replace(TRAILING, '')
    // A ")" belongs to the address only when it opened a "(" in it (Wikipedia-style).
    while (raw.endsWith(')') && (raw.match(/\(/g)?.length ?? 0) < (raw.match(/\)/g)?.length ?? 0)) raw = raw.slice(0, -1).replace(TRAILING, '')
    const url = safeWebUrl(raw)
    if (url && !out.includes(url)) out.push(url)
  }
  return out
}

// ---- Paths ----

// A path as the agent wrote it, made absolute with forward slashes: Git Bash /c/x as C:/x, a
// relative one from the project folder, "." and ".." worked out. Null: a network path, or a
// relative one with no project to place it in.
export function absoluteMediaPath(raw: string, root?: string): string | null {
  let p = raw.trim().replace(/^["'`]|["'`]$/g, '').replace(/\\\\/g, '\\')
  if (!p || p.length > 500 || /[\x00-\x1f<>|*?"]/.test(p)) return null // eslint-disable-line no-control-regex
  p = p.replace(/^file:\/\/\//i, '').replace(/\\/g, '/')
  if (/^\/\//.test(p)) return null
  const gitBash = /^\/([a-z])(\/.*)?$/i.exec(p)
  if (gitBash) p = `${gitBash[1].toUpperCase()}:${gitBash[2] ?? '/'}`
  if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1)
  if (!/^[A-Za-z]:\//.test(p)) {
    if (/^[A-Za-z]:/.test(p) || p.startsWith('/') || p.startsWith('~')) return null
    if (!root) return null
    p = `${root.replace(/\\/g, '/').replace(/\/+$/, '')}/${p}`
    if (!/^[A-Za-z]:\//.test(p)) return null
  }
  const drive = p.slice(0, 2).toUpperCase()
  const parts: string[] = []
  for (const part of p.slice(3).split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return parts.length ? `${drive}/${parts.join('/')}` : null
}

// Absolute Windows paths with spaces in their folder or file names ("C:\My Shots\shot 1.png"), which
// plain word splitting cuts up. A part can't hold , ; : or a run of spaces, so a sentence isn't read as a path.
const SPACED = new RegExp(String.raw`(?<![\w/\\])[A-Za-z]:[\\/](?:[^\\/\n"'<>|*?,;:]{1,120}[\\/]){0,20}[^\\/\n"'<>|*?,;:]{0,120}\.(?:${[...IMAGE, ...VIDEO, ...AUDIO].join('|')})(?![A-Za-z0-9_])`, 'gi')

function mediaPathsInText(text: string, root?: string): string[] {
  const t = text.slice(0, MAX_SCAN)
  const out: string[] = []
  const add = (p: string | null) => {
    if (p && mediaKindOf(p) && !out.includes(p)) out.push(p)
  }
  const found: { at: number; path: string }[] = []
  let rest = t
  for (const m of t.matchAll(SPACED)) {
    if (/ {2}/.test(m[0])) continue
    const p = absoluteMediaPath(m[0], root)
    if (p) found.push({ at: m.index!, path: p })
    // Not read again in pieces by the plain pass ("C:\My Shots\a.png" as "Shots\a.png").
    rest = rest.slice(0, m.index!) + ' '.repeat(m[0].length) + rest.slice(m.index! + m[0].length)
  }
  // Words naming a picture or video with a folder in them (or after "saved to …"), quoted or not.
  for (const p of pathsIn(rest, root, true)) {
    const full = absoluteMediaPath(p, root)
    if (full) found.push({ at: Math.max(0, rest.indexOf(p)), path: full })
  }
  for (const f of found.sort((a, b) => a.at - b.at)) add(f.path)
  return out
}

// ---- One entry ----

function parseInput(input: string | undefined): Record<string, unknown> {
  if (!input) return {}
  try {
    const v = JSON.parse(input)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const PATH_KEYS = ['file_path', 'path', 'filePath', 'image_path', 'imagePath', 'output_path', 'outputPath', 'save_path', 'savePath', 'screenshot_path', 'filename', 'out', 'output', 'dest', 'destination']
const URL_KEYS = ['url', 'uri', 'href', 'link', 'address', 'page_url', 'pageUrl']
const SHOT = /screenshot|capture|computer|look|preview|render|frame|snap|image|picture|photo/i

const mediaKey = (kind: ThreadMediaKind, value: string) => `${kind}:${value.toLowerCase()}`

// The folder an entry's relative names are relative to: where the agent was working when it wrote the entry (its
// transcript line's cwd, else the project folder). A helper that works in a sub-folder (assets/scenes/x) prints
// "work/a/views.png" meaning that sub-folder's, never the project's. `moved`: also the folder a command moved to first
// (`cd <dir> && …`, artifacts.ts commandDir).
export function workingDirOf(e: ThreadMediaSource, root?: string, moved = true): string | undefined {
  const dir = (e.cwd ? absoluteMediaPath(e.cwd) : null) ?? (root ? absoluteMediaPath(root) : null) ?? root
  if (!moved || !dir || e.kind !== 'tool' || (e.name !== 'Bash' && e.name !== 'PowerShell')) return dir
  const command = parseInput(e.input).command
  const cd = typeof command === 'string' ? commandDir(command, dir) : null
  return (cd && absoluteMediaPath(cd)) || dir
}

// The media of one transcript entry, in the order they come, each once. `projectRoot`: the project folder (relative
// names are placed in the entry's working folder: workingDirOf).
export function threadMediaOf(e: ThreadMediaSource, projectRoot?: string): ThreadMediaItem[] {
  const lineDir = workingDirOf(e, projectRoot, false)
  const root = workingDirOf(e, projectRoot)
  const out: ThreadMediaItem[] = []
  const addFile = (raw: string | null | undefined, markdown = false, label?: string, guessed = false, from = root) => {
    const full = raw ? absoluteMediaPath(raw, from) : null
    const kind = full ? mediaKindOf(full) : null
    if (!full || !kind) return
    const key = mediaKey('image', full) // a picture and a "video" of the same name can't both be it
    const known = out.find((o) => o.key === key)
    if (known) {
      if (!guessed) delete known.guessed // named for real too (a file it wrote, read or posted)
      return
    }
    out.push({
      key,
      kind,
      label: label?.trim() || baseOfFile(full),
      path: full,
      ...(markdown ? { markdown: true as const } : {}),
      ...(guessed ? { guessed: true as const } : {}),
      ...(hasPlaceholder(full) ? { placeholder: true as const } : {})
    })
  }
  const addUrl = (raw: string | null | undefined, title?: string) => {
    const url = raw ? safeWebUrl(raw) : null
    if (!url) return
    const key = mediaKey('link', url.replace(/#.*$/, '').replace(/\/$/, ''))
    if (out.some((o) => o.key === key)) return
    const t = title?.replace(/\s+/g, ' ').trim()
    out.push({ key, kind: 'link', label: t && t.length <= 80 ? t : t ? `${t.slice(0, 79)}…` : shortUrl(url), url })
  }
  const fromText = (text: string | undefined) => {
    if (!text) return
    const t = text.slice(0, MAX_SCAN)
    // ![alt](src) and [words](https://…): written as Markdown.
    for (const m of t.matchAll(/!\[([^\]\n]{0,200})\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      if (/^https?:/i.test(m[2])) addUrl(m[2], m[1])
      else addFile(decodeURIComponentSafe(m[2]), true, m[1])
    }
    for (const m of t.matchAll(/(?<!!)\[([^\]\n]{1,200})\]\(\s*<?(https?:\/\/[^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/gi)) addUrl(m[2], m[1])
    for (const p of mediaPathsInText(t.replace(/!\[[^\]\n]{0,200}\]\([^)\n]*\)/g, ' '), root)) addFile(p, false, undefined, true)
    for (const u of webUrlsIn(t)) addUrl(u)
  }

  if (e.kind === 'tool') {
    if (e.isError) return []
    const name = e.name ?? ''
    const input = parseInput(e.input)
    const output = (e.output ?? '').slice(0, MAX_SCAN)
    const reading = name === 'Read' || name === 'NotebookRead'
    // What it read or wrote, by name.
    for (const k of PATH_KEYS) {
      const v = input[k]
      if (typeof v === 'string' && (reading || name === 'Write' || !['out', 'output'].includes(k) || /[\\/]/.test(v))) addFile(v)
    }
    // A page it fetched or opened (WebFetch, a browser's navigate, a preview's address).
    for (const k of URL_KEYS) if (typeof input[k] === 'string') addUrl(input[k] as string)
    if (name === 'WebSearch') {
      // Claude Code lists results as {"title":"…","url":"…"}.
      for (const m of output.matchAll(/"title"\s*:\s*"((?:[^"\\]|\\.){0,300})"\s*,\s*"url"\s*:\s*"((?:[^"\\]|\\.){1,2000})"/g)) addUrl(unescapeJson(m[2]), unescapeJson(m[1]))
      for (const u of webUrlsIn(output)) addUrl(u)
    }
    // Screenshots and other pictures it got back with no file (an image block in the result).
    const pictures = Math.max(0, Math.min(8, Math.floor(e.inlineImages ?? 0)))
    const readPicture = reading && out.some((o) => o.kind === 'image')
    // A picture file it read came back inside the result too: that copy stays in the transcript after the file goes.
    if (readPicture && pictures > 0) for (const o of out) if (o.kind === 'image' && o.path) o.alsoInline = 0
    if (!readPicture) {
      const word = SHOT.test(name) || SHOT.test(e.label ?? '') ? 'Screenshot' : 'Picture'
      for (let i = 0; i < pictures; i++) out.push({ key: `inline:${i}`, kind: 'image', label: pictures > 1 ? `${word} ${i + 1}` : word, inline: i })
    }
    if (e.done !== false && !reading) {
      const inOutput = !isThreadLookupTool(name) && (name.startsWith('mcp__') || name === 'Bash' || name === 'PowerShell') ? mediaPathsInText(output, root) : []
      // Files a command, a script, a worker or a tool wrote (src/shared/artifacts.ts), pictures and videos only;
      // not the end piece of a path with a space in it ("after 2.png" of "C:\shots\after 2.png").
      // (It works out a leading `cd` itself: given the line's own folder.)
      for (const a of artifactsFromTool({ name, input: e.input ?? '', output, isError: e.isError, done: true }, lineDir)) {
        if (!a.path || (a.kind !== 'image' && a.kind !== 'video' && a.kind !== 'audio')) continue
        const tail = ` ${a.path.replace(/\\/g, '/')}`
        if (!/^[A-Za-z]:[\\/]/.test(a.path) && inOutput.some((p) => p.endsWith(tail))) continue
        // Found only in what the command printed, not in the command itself: a guess.
        addFile(a.path, false, undefined, !inputNames(e.input, a.path), lineDir)
      }
      for (const p of inOutput) addFile(p, false, undefined, true)
    }
    return out.slice(0, MAX_MEDIA_PER_ENTRY)
  }
  if (e.kind === 'assistant' || e.kind === 'user') fromText(e.text)
  return out.slice(0, MAX_MEDIA_PER_ENTRY)
}

// ---- Only what this helper made ----

// A file that a command or tool only PRINTED (a `git status` listing, a log line naming an old render) is no picture of
// this job unless there is evidence the helper made or changed it during its run: the file was written (or created) at or
// after the helper's start. `startedAt`: the start of the helper whose output named it (its own transcript's first entry),
// so a handed-over or carried-on thread judges each file by the helper that printed it. `modifiedAt`: when the file last
// changed, in ms, or null when there is no such file now (kept: a file the helper made and removed was captured when it
// appeared, and Evani.App's kept copy decides whether it still opens: keptCopyExpired, REPO-17). Only items found in a
// tool's printed output are judged (`guessed`): the helper's own writes, edits and command arguments, and the pictures
// and videos named in its own messages, show whatever their age. No start time (0): nothing is dropped.
export const MEDIA_START_SLACK_MS = 2000
export function keepFreshGuessed<T extends ThreadMediaItem>(items: T[], startedAt: number, modifiedAt: (path: string) => number | null): T[] {
  if (!(startedAt > 0) || !items.some((i) => i.guessed)) return items
  return items.filter((i) => {
    if (!i.guessed || !i.path || i.placeholder) return true
    const at = modifiedAt(i.path)
    return at === null || at >= startedAt - MEDIA_START_SLACK_MS
  })
}

// A path that still holds a blank a script or command fills in: $OUT, ${dir}, $(...), {f}, %NAME%.
const PLACEHOLDER = /\$[{(A-Za-z_]|\{[A-Za-z_][\w.-]*\}|%[A-Za-z_]\w*%/
export const hasPlaceholder = (p: string): boolean => PLACEHOLDER.test(p)

// Does the tool call's own input name this file (a command that writes it, a script's output path)? By its file name:
// the command may name it from another folder (after a cd).
function inputNames(input: string | undefined, file: string): boolean {
  const name = baseOfFile(file.replace(/\\/g, '/')).toLowerCase()
  return !!input && !!name && input.toLowerCase().includes(name)
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function unescapeJson(s: string): string {
  try {
    return JSON.parse(`"${s}"`) as string
  } catch {
    return s
  }
}

// ---- The thread: which media go where ----

// A media item placed in the thread: `entry` is its transcript entry (an inline picture is fetched by it).
export type ThreadMediaShown = ThreadMediaItem & { entry: number }

export interface ThreadMediaGroups {
  task: ThreadMediaShown[] // in the orchestrator's task (pictures it names)
  lead: ThreadMediaShown[] // before the agent's first public update
  byMessage: Map<number, ThreadMediaShown[]> // a public update's entry index -> its own and what its work after it found
}

// Each thing once in the whole thread, where it first comes up. `messages`: the public updates the
// view shows (publicThreadMessages). A picture an update shows as Markdown (with its progress note) goes with that
// update, first, and not also with the tool call that made it (the message's text leaves it out: ThreadView.tsx).
export function threadMediaGroups(rows: (TranscriptEntry | undefined)[], messages: TranscriptEntry[]): ThreadMediaGroups {
  const shown = new Set(messages.map((m) => m.index))
  const task = rows.find((row) => row?.kind === 'user' && row.text.trim())
  const groups: ThreadMediaGroups = { task: [], lead: [], byMessage: new Map() }
  const seen = new Set<string>()
  // The pictures updates show themselves: kept for them wherever they come up first.
  const posted = new Set<string>()
  for (const m of messages) for (const item of m.media ?? []) if (item.markdown && item.kind === 'image') posted.add(item.key)
  let current: ThreadMediaShown[] = groups.lead
  const take = (row: TranscriptEntry, into: ThreadMediaShown[], message: boolean) => {
    const own = message ? (row.media ?? []).filter((i) => i.markdown && i.kind === 'image') : []
    const rest = (row.media ?? []).filter((i) => !own.includes(i))
    for (const item of own) {
      if (seen.has(`posted:${item.key}`)) continue
      seen.add(`posted:${item.key}`)
      seen.add(item.key)
      into.push({ ...item, entry: row.index })
    }
    for (const item of rest) {
      if (message && item.markdown) continue // a Markdown video or link: the message draws it itself
      const key = item.inline !== undefined ? `inline:${row.index}:${item.inline}` : item.key
      if (seen.has(key) || (item.inline === undefined && posted.has(key))) continue
      seen.add(key)
      into.push({ ...item, entry: row.index })
    }
  }
  for (const row of rows) {
    if (!row) continue
    if (row === task) {
      take(row, groups.task, false)
      continue
    }
    if (shown.has(row.index)) {
      current = []
      groups.byMessage.set(row.index, current)
      take(row, current, true)
      continue
    }
    // Only tool calls add to an update (not the final report, thinking, or your own messages).
    if (row.kind === 'tool') take(row, current, false)
  }
  for (const [k, v] of groups.byMessage) if (!v.length) groups.byMessage.delete(k)
  return groups
}

// The plain placeholder for a file that is gone, or one that can't be shown here.
const mediaWord = (kind: 'image' | 'video' | 'audio'): string => (kind === 'video' ? 'Video' : kind === 'audio' ? 'Sound' : 'Image')
export const mediaGoneText = (kind: 'image' | 'video' | 'audio', name: string): string => `${mediaWord(kind)} no longer available: ${name}`
export const mediaHiddenText = (kind: 'image' | 'video' | 'audio', name: string): string => `${mediaWord(kind)} can't be shown here: ${name}`
// A picture Evani.App never had (not there when it was named, or a name with a blank still in it): not "gone".
export const mediaUncapturedText = (kind: 'image' | 'video' | 'audio', name: string): string => `${kind === 'image' ? 'Picture' : mediaWord(kind)} wasn't captured: ${name}`
