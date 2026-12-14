// A decision card's reading: the rule is ASK-19 (src/shared/bible/cards.ts). ask_user's `reading` is the attachment: a plain document name and a target (a
// file in the project, or a web address). Checked when the card is made (askUserControl.ts), never later:
//
//   - a card whose words point at reading outside it (a web address, a file or folder, "the full list", "see the
//     document", "in my thread", "attached" …) with no reading is refused, back to the caller, with what to do:
//     attach the reading, or put it on the card when it fits (CARD_INLINE_LIMIT);
//   - a reading whose target Evani.App can't open in-app right now is refused the same way: a missing or unreadable
//     file, one in a hidden folder (.evani, .git …) or outside the project and its own git copies, a kind Evani.App
//     doesn't show itself, or a web address that doesn't answer;
//   - otherwise Evani.App keeps its own copy (the file, or what a page on this computer served) in its data folder
//     (`card-reading/<id>`), so the button still opens it after the helper ends and its preview page closes. A page
//     on the internet is opened where it is.
//
// The click (openReadingPlan) opens the original while it is still there (the latest words), else the kept copy.
// No Electron here: tests/cardReading.test.mjs runs it against real folders and a local server.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ASK_LIMITS, type AskReading } from '../shared/askUser'
import { findUrls, isDevServerUrl } from '../shared/cardLinks'
import { jargonHits } from '../shared/plainWords'
import { kindOfFile, type FileKind } from './artifactsCore'
import { fromGitBash, inside } from './projectFilesCore'

// What fits on a card: its reason line, the longest text a card shows (ASK_LIMITS.reason). Reading longer than this
// needs an Open button; shorter goes on the card itself.
export const CARD_INLINE_LIMIT = ASK_LIMITS.reason

export const READING_NAME_MAX = 60
export const READING_MAX_BYTES = 20 * 1024 * 1024
export const READING_FETCH_MS = 8000
export const READING_DIR_NAME = 'card-reading'

// The kinds Evani.App opens itself: notes in its reader, pages in its Browser tab, pictures and videos in its viewer.
const IN_APP: readonly FileKind[] = ['markdown', 'page', 'image', 'video']

export interface ReadingInput {
  name: string
  target: string
}

// Kept on the card (AskRequest.reading). `target` is data behind the button, never shown.
export type CardReading = AskReading

// ---- Words that point outside the card ----

// Reading named in words. Precise on purpose (tests/cardReading.test.mjs lists the ordinary cards that pass).
const DOC = '(?:list|document|doc|file|report|page|spec|plan|write-?up|notes|table|proposal|summary|breakdown|comparison|details)'
const POINTERS: { re: RegExp; what: string }[] = [
  { re: new RegExp(`\\bfull\\s+${DOC}\\b`, 'i'), what: 'the full …' },
  { re: new RegExp(`\\b(?:see|read|open|check|review|look at|look through|go through)\\s+(?:the|my|this|that)\\s+(?:attached\\s+|linked\\s+|full\\s+)?${DOC}\\b`, 'i'), what: 'see the …' },
  { re: /\b(?:in|from|on|see)\s+(?:my|the|this|its|your)\s+(?:thread|chat|report)\b/i, what: 'in my thread' },
  { re: new RegExp(`\\b(?:in|from)\\s+(?:the|my)\\s+(?:document|doc|write-?up|notes|spec|attachment)\\b`, 'i'), what: 'in the document' },
  { re: new RegExp(`\\b(?:attached|linked)\\s+(?:${DOC}|above|below|here)\\b|\\b(?:is|are|see|as)\\s+(?:attached|linked)\\b`, 'i'), what: 'attached' },
  { re: /\b(?:the\s+)?link\s+(?:above|below|in)\b|\bhere\s+is\s+the\s+link\b/i, what: 'the link' },
  { re: /\bdocument\s+window\b|\bin\s+the\s+viewer\b/i, what: 'the document window' }
]

// What in the card's words points at reading outside it, in plain words for the caller ([] when nothing does).
export function readingPointers(texts: readonly (string | undefined)[]): string[] {
  const out = new Set<string>()
  for (const raw of texts) {
    const t = String(raw ?? '')
    if (!t.trim()) continue
    for (const u of findUrls(t)) out.add(`a web address ("${u.url.slice(0, 60)}")`)
    for (const hit of jargonHits(t)) if (hit.kind === 'file' || hit.kind === 'path') out.add(`a ${hit.kind === 'file' ? 'file' : 'folder or path'} ("${hit.text.slice(0, 60)}")`)
    for (const p of POINTERS) {
      const m = t.match(p.re)
      if (m) out.add(`"${m[0].trim()}"`)
    }
  }
  return [...out].slice(0, 4)
}

// ---- The reading's name ----

export function readingNameProblem(name: unknown): string | null {
  const n = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : ''
  if (n.length < 3) return 'reading.name is missing: give the document a plain name, such as "the full list".'
  if (n.length > READING_NAME_MAX) return `reading.name is too long (at most ${READING_NAME_MAX} characters): give it a short plain name, such as "the full list".`
  if (findUrls(n).length || jargonHits(n).some((h) => h.kind === 'file' || h.kind === 'path' || h.kind === 'code')) {
    return 'reading.name must be plain words the owner reads on the button (such as "the full list"), not a file name, path or address: put those in reading.target.'
  }
  return null
}

// The button's words: "Open the full list".
export function readingButtonLabel(name: string): string {
  const n = name.replace(/\s+/g, ' ').trim()
  return /^open\b/i.test(n) ? n.charAt(0).toUpperCase() + n.slice(1) : `Open ${n}`
}

// ---- The refusals ----

const FIX =
  'Either attach it with ask_user\'s reading field ({ name: a plain document name such as "the full list", target: a file in the project such as "docs/list.md" or a page address }), ' +
  `or, if it fits in ${CARD_INLINE_LIMIT} characters, put the material itself in the card's reason (then no button is needed). See ASK-19.`

export function pointerRefusal(pointers: readonly string[]): string {
  return (
    `No card was created: the card points the owner at something to read outside it (${pointers.join(', ')}) but gives him no way to open it. ${FIX} ` +
    'A file name, path or address never goes in the card\'s visible words; it goes in reading.target.'
  )
}

export function targetRefusal(why: string): string {
  return `No card was created: the reading you attached can't be opened by Evani.App: ${why} ${FIX}`
}

// ---- Checking the target, and keeping Evani.App's own copy ----

export interface CheckDeps {
  projectPath: string
  worktrees: readonly string[] // the project's own git copies (a helper's change may be only there)
  keptBase: string // <Evani.App data>/card-reading
  blocked?: readonly string[] // folders never read from here (the API keys folder, Evani.App's own data)
  fetch?: typeof globalThis.fetch
  now(): number
  newId?(): string
}

export type CheckResult = { ok: true; reading: CardReading } | { ok: false; why: string }

const fail = (why: string): CheckResult => ({ ok: false, why })

const hidden = (rel: string) => rel.split(/[\\/]/).some((p) => p.startsWith('.') && p !== '.' && p !== '..')

// Which of the project folder and its own git copies holds this path (the folder, and the path inside it), or null.
function homeOf(full: string, deps: CheckDeps): { root: string; rel: string } | null {
  for (const root of [deps.projectPath, ...deps.worktrees]) {
    if (!root) continue
    const base = path.resolve(root)
    if (inside(base, full)) return { root: base, rel: path.relative(base, full) }
  }
  return null
}

const keptFolder = (deps: CheckDeps, id: string) => path.join(deps.keptBase, id)

const safeName = (name: string) => name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/[. ]+$/, '').slice(0, 100) || 'reading'

async function checkFile(target: string, deps: CheckDeps, name: string): Promise<CheckResult> {
  const text = fromGitBash(target.trim())
  if (/^[\\/]{2}/.test(text)) return fail('it is on a network share, not on this computer.')
  const full = path.resolve(deps.projectPath, text)
  const home = homeOf(full, deps)
  if (!home) return fail(`"${target}" is outside the project folder (and its own git copies), where Evani.App doesn't open reading from.`)
  if (hidden(home.rel)) return fail(`"${target}" is in a hidden folder (one whose name starts with a dot, such as .evani), which Evani.App's reader and viewer don't open. Save it in a visible project folder (for example docs/).`)
  for (const b of deps.blocked ?? []) if (b && inside(path.resolve(b), full, true)) return fail(`"${target}" is in a folder Evani.App never opens reading from.`)
  const kind = kindOfFile(full)
  if (!kind || !IN_APP.includes(kind)) return fail(`"${target}" is a kind of file Evani.App doesn't show itself: give a note (.md), a web page (.html), a picture or a video.`)
  const real = await fs.promises.realpath(full).catch(() => null)
  if (!real) return fail(`"${target}" isn't there: no such file.`)
  // Where a link really leads, judged against the folders' own real paths (the project may sit behind a junction).
  const realRoots = await Promise.all([deps.projectPath, ...deps.worktrees].filter(Boolean).map((r) => fs.promises.realpath(r).catch(() => path.resolve(r))))
  const realHome = homeOf(real, { ...deps, projectPath: realRoots[0] ?? deps.projectPath, worktrees: realRoots.slice(1) })
  if (!realHome || hidden(realHome.rel) || kindOfFile(real) !== kind) return fail(`"${target}" leads somewhere Evani.App doesn't open reading from.`)
  const st = await fs.promises.stat(real).catch(() => null)
  if (!st?.isFile()) return fail(`"${target}" isn't a file.`)
  if (st.size > READING_MAX_BYTES) return fail(`"${target}" is too big to keep with the card (over ${READING_MAX_BYTES / 1024 / 1024} MB).`)
  const data = await fs.promises.readFile(real).catch(() => null)
  if (!data) return fail(`"${target}" can't be read.`)
  const keptId = (deps.newId ?? crypto.randomUUID)()
  const keptName = safeName(path.basename(real))
  await fs.promises.mkdir(keptFolder(deps, keptId), { recursive: true })
  await fs.promises.writeFile(path.join(keptFolder(deps, keptId), keptName), data)
  return { ok: true, reading: { name, target, kind: kind === 'page' ? 'page' : 'file', original: real, keptId, keptName, madeAt: deps.now() } }
}

// What a page served, as the file it is kept as: a page, a note, a picture or a video (null: not one Evani.App shows).
function keptNameFor(contentType: string, url: URL): string | null {
  const type = contentType.split(';')[0].trim().toLowerCase()
  const fromPath = path.basename(decodeURIComponent(url.pathname || '')).toLowerCase()
  const byPath = fromPath && kindOfFile(fromPath)
  if (type === 'text/html' || type === 'application/xhtml+xml') return byPath === 'page' ? safeName(fromPath) : 'page.html'
  if (type === 'text/markdown' || type === 'text/x-markdown') return byPath === 'markdown' ? safeName(fromPath) : 'reading.md'
  if (type === 'text/plain') return byPath === 'markdown' || byPath === 'page' ? safeName(fromPath) : 'reading.md'
  if (type.startsWith('image/') || type.startsWith('video/')) return byPath === 'image' || byPath === 'video' ? safeName(fromPath) : null
  return byPath && IN_APP.includes(byPath) ? safeName(fromPath) : null
}

async function fetchWithin(url: string, deps: CheckDeps, ms = READING_FETCH_MS): Promise<Response | null> {
  const f = deps.fetch ?? globalThis.fetch
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms)
  try {
    return await f(url, { signal: ac.signal, redirect: 'follow' })
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function checkUrl(target: string, deps: CheckDeps, name: string): Promise<CheckResult> {
  let u: URL
  try {
    u = new URL(target.trim())
  } catch {
    return fail(`"${target}" isn't a web address.`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return fail(`"${target}" isn't an http or https address.`)
  const res = await fetchWithin(u.href, deps)
  if (!res) return fail(`"${target}" doesn't answer (nothing is serving it right now).`)
  if (!res.ok) return fail(`"${target}" answers with an error (${res.status}).`)
  // A page on the internet stays where it is; a page on this computer or the home network (a helper's preview, a dev
  // server) goes when its maker does, so what it serves now is kept.
  if (!isDevServerUrl(u.href)) {
    void res.body?.cancel().catch(() => undefined)
    return { ok: true, reading: { name, target, kind: 'page', original: u.href, madeAt: deps.now() } }
  }
  const keptName = keptNameFor(res.headers.get('content-type') ?? '', u)
  if (!keptName) {
    void res.body?.cancel().catch(() => undefined)
    return fail(`"${target}" serves something Evani.App doesn't show itself: give a page, a note, a picture or a video.`)
  }
  const len = Number(res.headers.get('content-length') ?? 0)
  if (len > READING_MAX_BYTES) return fail(`"${target}" is too big to keep with the card (over ${READING_MAX_BYTES / 1024 / 1024} MB).`)
  const data = Buffer.from(await res.arrayBuffer().catch(() => new ArrayBuffer(0)))
  if (!data.length) return fail(`"${target}" answers with nothing to read.`)
  if (data.length > READING_MAX_BYTES) return fail(`"${target}" is too big to keep with the card (over ${READING_MAX_BYTES / 1024 / 1024} MB).`)
  const keptId = (deps.newId ?? crypto.randomUUID)()
  await fs.promises.mkdir(keptFolder(deps, keptId), { recursive: true })
  await fs.promises.writeFile(path.join(keptFolder(deps, keptId), keptName), data)
  return { ok: true, reading: { name, target, kind: kindOfFile(keptName) === 'page' ? 'page' : 'file', original: u.href, keptId, keptName, madeAt: deps.now() } }
}

// The reading as ask_user gave it, checked and kept (or why it can't be).
export async function checkReading(input: unknown, deps: CheckDeps): Promise<CheckResult> {
  const r = (input && typeof input === 'object' ? input : {}) as Partial<ReadingInput>
  const nameWhy = readingNameProblem(r.name)
  if (nameWhy) return fail(nameWhy)
  const name = String(r.name).replace(/\s+/g, ' ').trim()
  const target = typeof r.target === 'string' ? r.target.trim() : ''
  if (!target) return fail('reading.target is missing: give a file in the project (such as "docs/list.md") or a page address.')
  if (target.length > 1000 || target.includes('\0')) return fail('reading.target is not a file or an address.')
  try {
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? await checkUrl(target, deps, name) : await checkFile(target, deps, name)
  } catch (e) {
    return fail(`it could not be read (${(e as Error).message}).`)
  }
}

// ---- Opening it (the click) ----

export type OpenStep =
  | { how: 'original-file'; full: string } // the project's own file, while it is there
  | { how: 'kept'; file: string; root: string; name: string } // Evani.App's own copy
  | { how: 'url'; url: string } // a page that still answers
  | { how: 'error'; message: string }

export const READING_WORDS = {
  failed: 'This could not be opened.',
  gone: 'The document is gone and no copy was kept. Whoever asked has been told.'
} as const

const isFile = (p: string) => fs.promises.stat(p).then((s) => s.isFile(), () => false)

// Where the click opens it now: the original while it is still there (a page that still answers, a file still in the
// project folder), else the copy Evani.App kept when the card was made.
export async function openReadingPlan(reading: CardReading, deps: { projectPath: string; keptBase: string; fetch?: typeof globalThis.fetch }): Promise<OpenStep> {
  const kept = reading.keptId && reading.keptName ? path.join(deps.keptBase, reading.keptId, reading.keptName) : null
  const keptStep = async (): Promise<OpenStep | null> =>
    kept && (await isFile(kept)) ? { how: 'kept', file: kept, root: path.dirname(kept), name: reading.keptName! } : null
  if (/^https?:\/\//i.test(reading.original)) {
    if (!kept) return { how: 'url', url: reading.original }
    const res = await fetchWithin(reading.original, { ...deps, worktrees: [], now: Date.now }, 2000)
    void res?.body?.cancel().catch(() => undefined)
    if (res?.ok) return { how: 'url', url: reading.original }
    return (await keptStep()) ?? { how: 'error', message: READING_WORDS.gone }
  }
  // A file: the original only while it is in the project folder itself (a helper's own copy is tidied away).
  if (inside(path.resolve(deps.projectPath), reading.original) && (await isFile(reading.original))) return { how: 'original-file', full: reading.original }
  return (await keptStep()) ?? { how: 'error', message: READING_WORDS.gone }
}

// ---- Tidying the kept copies ----

// Copies no open or recent card names any more (the card list keeps answered cards a week). `minAgeMs` spares a copy
// made a moment ago whose card isn't in the list yet.
export async function sweepReadingCopies(keptBase: string, keepIds: ReadonlySet<string>, now: number, minAgeMs = 3600_000): Promise<number> {
  const names = await fs.promises.readdir(keptBase).catch(() => [] as string[])
  let n = 0
  for (const name of names) {
    if (keepIds.has(name)) continue
    const dir = path.join(keptBase, name)
    const st = await fs.promises.stat(dir).catch(() => null)
    if (!st?.isDirectory() || now - st.mtimeMs < minAgeMs) continue
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    n++
  }
  return n
}
