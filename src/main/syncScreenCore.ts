// Project sync's transfer policy (docs/sync-with.md section 4; the Evani Bible's SAFE-41): what may travel to
// another of the owner's PCs. The sender runs it over every file that differs; the receiver runs it again over what
// arrived, before it opens anything (syncFilesCore.ts). Electron-free; tests/syncScreen.test.mjs.
//
// Who reads content (review 3, MF-1): never Evani.App's own process. screenFile hands every file's bytes to the
// reader (syncReaderCore.ts starts it; syncReader.ts is it), a process of its own with a memory cap, a time limit
// and an answer cap, and takes back a rule's name and a few flags. The scan itself (syncScanCore.ts: the patterns,
// inspect, scanContent) and the document reader (syncDocTextCore.ts) run there. A file the reader fails on goes to
// the owner's card; when no reader can start, nothing goes. Everything syncScanCore.ts exports is handed on from
// here too, for the callers that had it from this file.
//
//   1. Ignored files never reach this file: git's own rules list the candidates (syncFilesCore.ts), and a folder
//      without git is walked with the `ignore` package here (listUnignored).
//   2. Hard rules, no override: the never-send list (even for tracked files), secrets in the content (in a
//      document's text too: syncScanCore.ts, syncDocTextCore.ts), unsafe paths, links (hard links too) and submodules, files
//      that steer agents, git's own settings files (.gitattributes, .gitmodules …; a .gitignore that would ignore
//      less), a file whose content can't be read through (locked, damaged).
//   3. Soft rules, the owner's yes on one card: code and documents only; 2 MB a code file, 25 MB a document,
//      50 MB a transfer; a document whose text can't all be read for the scan, a document that is mainly pictures
//      and a file the reader gave up on (unread-doc); a value under a password-like name that the scan can't judge
//      (maybe-secret).
//
// No code from Mutagen, Syncthing, Zed or DevPod is used. (The secret patterns' credit is in syncScanCore.ts.)

import fs from 'node:fs'
import path from 'node:path'
import ignore from 'ignore'
import { SYNC_LIMITS, type HeldWhy } from '../shared/projectSync'
import { PACKED_KINDS, isGzip, isOle, isOpaque, isPdf, isRtf, isZip, kindOf, type PackedKind } from './syncScanCore'
import { sharedReader, type ReadAnswer, type ReadFailure, type Reader } from './syncReaderCore'

export * from './syncScanCore'

// ---- Paths ----

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i
const BAD_CHARS = /[<>:"|?*\\\u0000-\u001f\u007f]/
// A Windows short name (8.3: CLAUDE~1, MCP~1.JSO, COPILO~1.MD) is a second name for a file that has a long one, so
// a path written with it lands on that file whatever its long name is. Every short name Windows makes up holds "~"
// and a digit; no part of a path that travels may.
const SHORT_NAME = /~\d/
// Characters that don't show: a name with one looks like another name.
const HIDDEN_CHARS = /[­͏؜᠎​-‏‪-‮⁠-⁯﻿]/
export const MAX_PATH_CHARS = 240
export const MAX_DEPTH = 48

// '' when a relative, '/'-separated path is safe to create on any of the owner's PCs; otherwise why not (for the
// log). Nothing here touches the disk (syncFilesCore.ts also checks where a path really is on this PC's disk).
export function unsafePath(p: unknown): string {
  if (typeof p !== 'string' || !p) return 'empty'
  if (p !== p.normalize('NFC')) return 'not NFC'
  if (p.length > MAX_PATH_CHARS) return 'too long'
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.startsWith('\\')) return 'absolute'
  const parts = p.split('/')
  if (parts.length > MAX_DEPTH) return 'too deep'
  for (const part of parts) {
    if (!part) return 'empty part'
    if (part === '.' || part === '..') return 'dot part'
    if (BAD_CHARS.test(part)) return 'a character Windows can’t hold'
    if (/[. ]$/.test(part)) return 'ends in a dot or space'
    if (HIDDEN_CHARS.test(part)) return 'a character that doesn’t show'
    if (WINDOWS_DEVICE.test(part)) return 'a Windows device name'
    if (SHORT_NAME.test(part)) return 'a Windows short name'
    if (/^\.git$/i.test(fold(part))) return 'git’s own folder'
  }
  return ''
}

// A name as a disk that ignores letter case compares it. Windows upper-cases both names, which also makes a few
// non-English letters equal to English ones ("ſ" to S, "ı" to I): upper, then lower, covers those too.
export function fold(p: string): string {
  return p.normalize('NFC').toUpperCase().toLowerCase()
}

// Paths that would be one file on a disk that ignores letter case (Windows, most Macs): every one but the first.
export function caseClashes(paths: string[]): string[] {
  const seen = new Map<string, string>()
  const out: string[] = []
  for (const p of paths) {
    const k = fold(p)
    if (seen.has(k) && seen.get(k) !== p) out.push(p)
    else seen.set(k, p)
  }
  return out
}

const lower = (p: string) => fold(p)
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1)
const extOf = (name: string): string => {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i + 1).toLowerCase() : ''
}

// ---- The code-and-document allow-list ----

const SOURCE_EXT = new Set(
  (
    'ts tsx mts cts js jsx mjs cjs py pyi rb go rs java kt kts swift c h cc cpp cxx hpp hh cs fs fsx vb php pl pm lua r jl dart scala clj cljs ex exs erl hs ml mli ' +
    'sh bash zsh fish ps1 psm1 psd1 bat cmd css scss sass less styl html htm vue svelte astro sql graphql gql proto glsl wgsl hlsl vert frag shader gd gdshader ' +
    'm mm zig nim v sv vhd asm s groovy gradle cmake mk nsi nsh iss wxs el vim'
  ).split(' ')
)
const TEXT_EXT = new Set(
  (
    'json jsonc json5 md mdx markdown txt toml yaml yml xml xsl xsd svg ini cfg conf config properties lock csv tsv rst adoc tex bib patch diff snap map plist storyboard xib pbxproj ' +
    'sln csproj vcxproj fsproj vbproj props targets resx tf hcl nix ipynb tscn tres godot editorconfig gitignore gitattributes gitmodules gitkeep npmignore dockerignore prettierrc eslintrc ' +
    'babelrc browserslistrc nvmrc webmanifest http rest srt vtt po pot ejs hbs mustache njk pug jade liquid twig erb haml slim'
  ).split(' ')
)
const DOC_EXT = new Set('pdf doc docx xls xlsx ppt pptx odt ods odp rtf epub pages numbers'.split(' '))
const TEXT_NAMES = new Set(
  (
    'makefile dockerfile containerfile license licence notice readme changelog authors contributors codeowners procfile gemfile rakefile justfile brewfile vagrantfile jenkinsfile ' +
    'copying install news todo version .gitignore .gitattributes .gitmodules .gitkeep .editorconfig .prettierrc .prettierignore .eslintrc .eslintignore .npmignore .dockerignore .nvmrc ' +
    '.node-version .babelrc .browserslistrc .stylelintrc .clang-format .clang-tidy .rustfmt.toml .python-version .ruby-version .tool-versions'
  ).split(' ')
)

export type FileClass = 'code' | 'doc' | 'other'

export function fileClass(p: string): FileClass {
  const name = lower(baseOf(p))
  if (TEXT_NAMES.has(name)) return 'code'
  const ext = extOf(name)
  if (SOURCE_EXT.has(ext) || TEXT_EXT.has(ext)) return 'code'
  if (DOC_EXT.has(ext)) return 'doc'
  // Dockerfile.dev, Makefile.win and the like.
  if (/^(dockerfile|makefile|containerfile)\./.test(name)) return 'code'
  return 'other'
}

export const isSourceCode = (p: string): boolean => SOURCE_EXT.has(extOf(lower(baseOf(p))))

// ---- The never-send list (applies to tracked files too) ----

const NEVER_DIRS = new Set(['.aws', '.ssh', '.gnupg', '.azure', '.kube', '.gcloud', '.terraform', '.vault'])
const NEVER_NAMES = new Set(
  (
    '.npmrc .yarnrc .yarnrc.yml .pypirc .netrc _netrc .git-credentials .dockercfg .htpasswd .pgpass .my.cnf .boto .s3cfg .vault-token .envrc auth.json token.json tokens.json ' +
    'key.properties keystore.properties signing.properties local.settings.json google-services.json googleservice-info.plist secrets.json secrets.yaml secrets.yml secrets.toml ' +
    'settings.local.json wrangler.toml.local terraform.tfstate terraform.tfstate.backup'
  ).split(' ')
)
const NEVER_EXT = new Set('pem key pfx p12 p8 jks keystore kdbx kdb ppk mobileprovision provisionprofile tfvars tfstate agekey'.split(' '))

export function neverSend(p: string): boolean {
  const parts = lower(p).split('/')
  const name = parts[parts.length - 1]
  if (parts.slice(0, -1).some((d) => NEVER_DIRS.has(d))) return true
  if (parts.length >= 2 && parts[parts.length - 2] === '.docker' && name === 'config.json') return true
  if (parts.length >= 2 && parts[parts.length - 2] === '.claude' && /^settings\.local\./.test(name)) return true
  // .env, .env.local, prod.env, .env.example: every .env file, whatever it holds.
  if (name === '.env' || name.startsWith('.env.') || name.endsWith('.env')) return true
  if (NEVER_NAMES.has(name)) return true
  if (NEVER_EXT.has(extOf(name))) return true
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(name)) return true
  if (/service[-_]?account.*\.json$/.test(name) || /firebase[-_]adminsdk.*\.json$/.test(name)) return true
  if (/\.(token|secret|secrets|credentials|creds)$/.test(name)) return true
  // "credentials…", "…secret…", "…password…" files: data and settings by those names never go. A source file about
  // secrets (secretRedact.ts) is code; its content is scanned like any other.
  if (!isSourceCode(name) && (/^credentials?(\.|$|[-_])/.test(name) || /secret/.test(name) || /passwords?(\.|$|[-_])/.test(name) || /(^|[-_.])creds(\.|$|[-_])/.test(name))) return true
  return false
}

// ---- Files that steer agents: never changed on a PC from another PC ----

const STEER_DIRS = new Set(['.claude', '.cursor', '.codex', '.windsurf', '.vibedeck', '.aider', '.continue', '.roo'])
const STEER_NAMES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'gemini.md', '.mcp.json', 'mcp.json', '.cursorrules', '.windsurfrules', '.clinerules', '.aider.conf.yml', 'copilot-instructions.md'])

export function steersAgents(p: string): boolean {
  const parts = lower(p).split('/')
  if (parts.slice(0, -1).some((d) => STEER_DIRS.has(d))) return true
  return STEER_NAMES.has(parts[parts.length - 1])
}

// ---- Git's own settings files: never changed on a PC from another PC ----

// Files git itself reads from a folder to decide how it treats the other files there. A .gitattributes can make git
// rewrite any file as it checks it out (another encoding, other line endings, a filter program): a package that
// adds one changes files it never names. A .gitmodules names other repositories to fetch; the rest set how git
// shows or stores things. None ever travels, whatever the owner answers.
const GIT_CONTROL = new Set(['.gitattributes', '.gitmodules', '.gitconfig', '.lfsconfig', '.mailmap', '.git-blame-ignore-revs'])

// Settings for the scripts git runs when someone commits, merges or pushes (review 4, SF-5): the folders hook tools
// keep their hooks in, and the files that tell a hook manager which commands to run. Sync's own git never runs a
// hook, but once a "Changes from <PC>" branch is merged into a project whose git is pointed at one of these, git
// would run what the other PC wrote, on this PC, at that merge or the next commit, before anyone tested it. So they
// are git settings like the ones above: never added, changed or removed from another PC, whatever the owner
// answers, and a job's work folder holds this PC's own copies. (The folder a repository's own `core.hooksPath`
// names is added by syncFilesCore.ts, which can ask git. A hook block inside package.json can't be held this way:
// package.json is code.)
const HOOK_DIRS = new Set(['.husky', '.githooks'])
const HOOK_SETTINGS = [
  /^\.?lefthook(-local)?\.(ya?ml|toml|json)$/, // lefthook
  /^\.pre-commit-(config|hooks)\.ya?ml$/, // pre-commit
  /^\.overcommit\.yml$/, // overcommit
  /^\.huskyrc(\..+)?$/, // husky before version 5
  /^husky\.config\.[cm]?[jt]s$/,
  /^\.?simple-git-hooks\.([cm]?js|json)$/, // simple-git-hooks
  /^\.lintstagedrc(\..+)?$/, // lint-staged: the commands a commit hook runs
  /^lint-staged\.config\.[cm]?[jt]s$/
]
export function hookSettings(p: string): boolean {
  const parts = lower(p).split('/')
  if (parts.slice(0, -1).some((d) => HOOK_DIRS.has(d))) return true
  const name = parts[parts.length - 1]
  return HOOK_SETTINGS.some((re) => re.test(name))
}
export const gitControl = (p: string): boolean => GIT_CONTROL.has(lower(baseOf(p))) || hookSettings(p)

// A .gitignore decides which files git leaves out, and so which files sync never sends. One may travel only when
// it can only leave out more (ignoresNoLess); it is never removed on another PC.
export const ignoreFile = (p: string): boolean => lower(baseOf(p)) === '.gitignore'

// `was`: the copy the other PC has now (null: it has none). True when `now` ignores everything `was` did: every
// line of `was` is still there, in the same order, and no line that was added starts with "!" (which takes a file
// back in). Lines stand alone in a .gitignore, and a later one wins, so adding ones that only leave files out can
// never bring a file back.
export function ignoresNoLess(was: Buffer | string | null, now: Buffer | string): boolean {
  const lines = (v: Buffer | string): string[] => (typeof v === 'string' ? v : v.toString('utf8')).split('\n').map((l) => l.replace(/\r$/, ''))
  const fresh = lines(now)
  if (fresh.some((l) => l.includes('\0'))) return false // not plain text: git wouldn't read it as written
  const old = was === null ? [] : lines(was)
  if (old.length && old[old.length - 1] === '') old.pop()
  let i = 0
  for (const line of fresh) {
    if (i < old.length && line === old[i]) i++
    else if (/^\s*!/.test(line)) return false
  }
  return i === old.length
}

// A path sync never writes, changes or removes on another PC, whatever name it is reached by.
export const protectedPath = (p: string): boolean => neverSend(p) || steersAgents(p) || gitControl(p)
// A path sync never removes on another PC: those, and a .gitignore (removing one ignores less).
export const keptPath = (p: string): boolean => protectedPath(p) || ignoreFile(p)
// Why a protected path is held, for the card.
export const protectedWhy = (p: string): HeldWhy => (neverSend(p) ? 'never-send' : steersAgents(p) ? 'steers-agents' : 'git-settings')

// The same windows, each one read by the reader (syncReaderCore.ts) instead of in this process. Each piece handed in
// answers a promise that is done when the scan has caught up: a source that waits for it never runs ahead of it.
function streamScan(reader: Reader, bare: boolean, window = 4 * 1024 * 1024, overlap = 64 * 1024) {
  let parts: Buffer[] = []
  let size = 0
  let head: Buffer | null = null
  const out: { secret: string | null; maybe: string | null; failed: ReadFailure | null } = { secret: null, maybe: null, failed: null }
  let chain: Promise<void> = Promise.resolve()
  let fresh = 0 // bytes that came since the last window was cut
  const scan = (): void => {
    const w = Buffer.concat(parts, size)
    head ??= Buffer.from(w.subarray(0, 16))
    const keep = Buffer.from(w.subarray(Math.max(0, w.length - overlap)))
    parts = [keep]
    size = keep.length
    fresh = 0
    chain = chain.then(async () => {
      if (out.secret || out.failed) return
      const r = await reader.read(w, { bare, plain: true })
      if (!r.ok) out.failed = r.why
      else if (namesSecret(r.answer)) out.secret = 'secret' // whatever its name looks like: a hard hold
      else {
        const a = checkedAnswer(r.answer)
        if (!a) out.failed = 'output'
        else {
          out.secret = a.secret
          out.maybe ??= a.maybe
        }
      }
    })
  }
  return {
    push(chunk: Buffer): Promise<void> {
      parts.push(chunk)
      size += chunk.length
      fresh += chunk.length
      if (size >= window) scan()
      return chain
    },
    async end(): Promise<typeof out> {
      if (fresh) scan()
      await chain
      return out
    },
    head: (): Buffer => head ?? Buffer.alloc(0)
  }
}

// ---- One file, then a whole transfer ----

export interface ScreenFile {
  path: string // relative, '/'-separated
  size: number
  mode?: string // git's mode: 100644, 100755, 120000 (a link), 160000 (a submodule)
  // Its whole content; null: it couldn't all be read. Asked for files up to SYNC_LIMITS.scanWholeBytes.
  read(): Buffer | string | null | Promise<Buffer | string | null>
  // A bigger file, a piece at a time; answers false when not all of it came. Without it a bigger file never goes.
  // The function it is given may answer a promise: a source that waits for it is read no faster than it is scanned.
  stream?(push: (chunk: Buffer) => void | Promise<void>): Promise<boolean>
  // Why this PC's disk says it may not go ('link': reached through a link or a junction, another name for a file
  // that has one elsewhere, or really outside the project; 'unsafe-path': really another name), '' when nothing
  // does (syncFilesCore.ts placeProblem).
  place?: HeldWhy | ''
  // For a .gitignore: the copy the other PC has now (null: none). Without it a .gitignore never goes, unless
  // `firstCopy` says the other PC has nothing of this project yet (no rule of its own there to change).
  replaces?(): Buffer | string | null | Promise<Buffer | string | null>
  firstCopy?: boolean
}

export type FileVerdict = { ok: true; cls: FileClass } | { ok: false; why: HeldWhy; soft: boolean; cls: FileClass }

// File types whose values stand without quotes: settings and data files, shell scripts, plain text, documents.
// In program code (and in JSON, TOML and HCL, which quote every string) an unquoted value is a name or a call.
const QUOTES_ITS_STRINGS = new Set('json jsonc json5 toml tf hcl nix lock ipynb map snap webmanifest'.split(' '))
const SHELL_EXT = new Set('sh bash zsh fish bat cmd'.split(' '))
export function bareValues(p: string): boolean {
  const ext = extOf(lower(baseOf(p)))
  if (SHELL_EXT.has(ext)) return true
  return !SOURCE_EXT.has(ext) && !QUOTES_ITS_STRINGS.has(ext)
}

// An answer that names a secret, in whatever shape (review 4, SF-4): the file holds a key, token or password and
// never goes. Only "no secret" (null) lets the rest of the answer be looked at. A rule name this code doesn't know
// (a later rule with a digit in it, a longer one), or anything else there that isn't null, holds the file hard: it
// must never fall through to "it couldn't be read through", which is a card the owner can say yes to.
export const namesSecret = (a: ReadAnswer): boolean => 'secret' in a && a.secret !== null

// The reader's answer, taken only in the few forms it may have: a rule's name is letters and dashes, a kind is one
// of the list. Anything else is no answer. (An answer that names a secret is held before it gets here: namesSecret.)
function checkedAnswer(a: ReadAnswer): { secret: string | null; maybe: string | null; unchecked: boolean; unread: boolean; kind: PackedKind } | null {
  const rule = (v: unknown): v is string | null => v === null || (typeof v === 'string' && /^[a-z][a-z-]{1,40}$/.test(v))
  if (!rule(a.secret) || !rule(a.maybe) || typeof a.unchecked !== 'boolean' || typeof a.unread !== 'boolean' || !PACKED_KINDS.includes(a.kind as PackedKind)) return null
  return { secret: a.secret, maybe: a.maybe, unchecked: a.unchecked, unread: a.unread, kind: a.kind as PackedKind }
}

export interface ScreenOptions {
  reader?: Reader // the process that reads content (the app's own shared one when left out)
  // One package's time is up (review 4, SF-1: a package gets so long to be read through, SYNC_LIMITS.packageMs).
  // Asked before each file: once it says yes, nothing more is read and the screening ends with TOO_SLOW, so the
  // package is not sent or opened.
  over?: () => boolean
}

export const TOO_SLOW = 'reading its files took too long'

// Soft failures (the owner may say yes): not code or a document, over its size limit, a document or file that
// couldn't be read through for the scan (a picture-only document too), or a value that may be a password.
// Everything else is hard. Every file's content is read through, whatever its name or size says, by the reader in
// its own process: a file the reader fails on (too slow, too much memory, an answer that is none) goes to the
// owner's card, and one that can't be opened never goes.
export async function screenFile(f: ScreenFile, o: ScreenOptions = {}): Promise<FileVerdict> {
  let cls = fileClass(f.path)
  const hard = (why: HeldWhy): FileVerdict => ({ ok: false, why, soft: false, cls })
  if (unsafePath(f.path)) return hard('unsafe-path')
  if (f.mode === '120000' || f.mode === '160000') return hard('link')
  if (f.place) return hard(f.place)
  if (neverSend(f.path)) return hard('never-send')
  if (steersAgents(f.path)) return hard('steers-agents')
  if (gitControl(f.path)) return hard('git-settings')
  const bare = bareValues(f.path)
  const reader = o.reader ?? sharedReader()
  let unread = false
  let maybe = false
  if (f.size > SYNC_LIMITS.scanWholeBytes) {
    if (!f.stream || ignoreFile(f.path)) return hard('unchecked')
    const scan = streamScan(reader, bare)
    const all = await f.stream(scan.push)
    const found = await scan.end()
    if (found.secret) return hard('secret')
    if (found.failed === 'broken') return hard('unchecked')
    // What a file this big packs away can't be unpacked, and a "document" this big can't be told from its name.
    const head = scan.head()
    if (!all || cls === 'doc' || isZip(head) || isGzip(head) || isPdf(head) || isOpaque(head) || isOle(head) || isRtf(head)) return hard('unchecked')
    unread = !!found.failed
    maybe = !!found.maybe
  } else {
    const content = await f.read()
    if (content === null) return hard('unchecked')
    if (ignoreFile(f.path)) {
      // Fail closed: without the other PC's copy to compare with, a .gitignore stays.
      if (!f.firstCopy) {
        if (!f.replaces) return hard('git-settings')
        const was = await f.replaces()
        if (!ignoresNoLess(was, content)) return hard('git-settings')
      }
    }
    const text = typeof content === 'string'
    const bytes = text ? Buffer.from(content, 'utf8') : content
    const r = await reader.read(bytes, { bare, text })
    // The reader itself can't run: nothing can be checked, so nothing goes.
    if (!r.ok && r.why === 'broken') return hard('unchecked')
    // A secret under any name, known to this code or not: held, with no card.
    if (r.ok && namesSecret(r.answer)) return hard('secret')
    const found = r.ok ? checkedAnswer(r.answer) : null
    if (!found) {
      // This one file couldn't be read through: the owner's card. What it is by its first bytes still counts.
      unread = true
      const kind = text ? '' : kindOf(bytes)
      if (!text && isOpaque(bytes)) return hard('unchecked')
      if (cls === 'doc' && kind === '') cls = 'other'
      else if (cls === 'code' && kind !== '' && kind !== 'rtf') cls = 'other'
    } else {
      if (found.secret) return hard('secret')
      if (found.unchecked) return hard('unchecked')
      unread = found.unread
      maybe = !!found.maybe
      if (!text) {
        // A name that says "document" must be one by its first bytes, and one this reader knows; a name that says
        // code or text can't be a packed file. Anything else is treated as what it is.
        if (cls === 'doc' && found.kind === '') cls = 'other'
        else if (cls === 'doc' && (found.kind === 'zip' || found.kind === 'gzip')) unread = true // not a kind of document Evani.App can read inside
        else if (cls === 'code' && found.kind !== '' && found.kind !== 'rtf') cls = 'other'
      }
    }
  }
  if (unread) return { ok: false, why: 'unread-doc', soft: true, cls }
  if (maybe) return { ok: false, why: 'maybe-secret', soft: true, cls }
  if (cls === 'other') return { ok: false, why: 'not-code-or-doc', soft: true, cls }
  if (f.size > (cls === 'doc' ? SYNC_LIMITS.docFileBytes : SYNC_LIMITS.codeFileBytes)) return { ok: false, why: 'too-big', soft: true, cls }
  return { ok: true, cls }
}

export interface Screened {
  send: { path: string; size: number }[] // these may go as they are
  held: { path: string; why: HeldWhy }[] // hard rules: they stay, whatever anyone says
  ask: { path: string; why: HeldWhy; size: number }[] // soft rules: one card asks the owner
  bytes: number // the size of `send`
  overTransfer: boolean // `send` alone is over the transfer limit: the card asks about the whole transfer
  // `approveSoft` only: files a soft rule would have put on the card that went into `send` because the PC they go
  // to is synced with this project (projectSync.ts syncTrusts). The detection stays: they are listed here.
  trusted: { path: string; why: HeldWhy; size: number }[]
  trustedOver: boolean // `approveSoft` only: `send` is over the transfer limit, and goes anyway
}

// `approved`: paths the owner said yes to on the card (the soft rules are then lifted for those; hard rules never).
// `transferApproved`: the owner said yes to a transfer over the limit.
// `approveSoft`: the files go to a PC this project is synced with (SAFE-41, the owner, 19 Nov 2026: "trust is given
// upon sync"): every soft rule is lifted, the transfer limit too, and what they found is listed in `trusted`. The
// hard rules never are.
export async function screenFiles(files: ScreenFile[], o: { approved?: ReadonlySet<string>; transferApproved?: boolean; approveSoft?: boolean } & ScreenOptions = {}): Promise<Screened> {
  const out: Screened = { send: [], held: [], ask: [], bytes: 0, overTransfer: false, trusted: [], trustedOver: false }
  const clash = new Set(caseClashes(files.map((f) => f.path)))
  for (const f of files.slice(0, SYNC_LIMITS.maxFiles)) {
    if (o.over?.()) throw new Error(TOO_SLOW)
    if (clash.has(f.path)) {
      out.held.push({ path: f.path, why: 'unsafe-path' })
      continue
    }
    const v = await screenFile(f, o)
    if (v.ok || (v.soft && (o.approved?.has(f.path) || o.approveSoft))) {
      out.send.push({ path: f.path, size: f.size })
      out.bytes += f.size
      if (!v.ok && !o.approved?.has(f.path)) out.trusted.push({ path: f.path, why: v.why, size: f.size })
    } else if (v.soft) out.ask.push({ path: f.path, why: v.why, size: f.size })
    else out.held.push({ path: f.path, why: v.why })
  }
  for (const f of files.slice(SYNC_LIMITS.maxFiles)) out.held.push({ path: f.path, why: 'too-big' })
  const over = out.bytes > SYNC_LIMITS.transferBytes && !o.transferApproved
  out.overTransfer = over && !o.approveSoft
  out.trustedOver = over && !!o.approveSoft
  return out
}

// The receiver's check of what arrived: '' when every file passes, else the first reason (for the log and the
// answer to the sender). `approved`: what the sender says its owner said yes to; that lifts the soft rules only,
// and never past the receiver's own hard limit.
export async function receiveProblem(files: ScreenFile[], o: { approved?: ReadonlySet<string>; transferApproved?: boolean } & ScreenOptions = {}): Promise<string> {
  if (files.length > SYNC_LIMITS.maxFiles) return `too many files (${files.length})`
  const total = files.reduce((n, f) => n + f.size, 0)
  if (total > SYNC_LIMITS.hardTransferBytes) return 'over this PC’s hard size limit'
  const s = await screenFiles(files, o)
  if (s.held.length) return `${s.held[0].path}: ${s.held[0].why}`
  if (s.ask.length) return `${s.ask[0].path}: ${s.ask[0].why} (not approved)`
  if (s.overTransfer) return 'over the transfer limit (not approved)'
  return ''
}

// ---- A folder without git: its files, minus what its .gitignore files ignore ----

export interface WalkFs {
  readdir(dir: string): { name: string; dir: boolean; link: boolean }[]
  readText(file: string): string | null
  size(file: string): number
}

export const realWalkFs: WalkFs = {
  readdir: (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory(), link: d.isSymbolicLink() }))
    } catch {
      return []
    }
  },
  readText: (file) => {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch {
      return null
    }
  },
  size: (file) => {
    try {
      return fs.statSync(file).size
    } catch {
      return 0
    }
  }
}

// Always left out of a folder that has no git to say so: other tools' stores and the usual dependency and build
// folders (a PC that gets the project rebuilds them).
const ALWAYS_SKIP = new Set(['.git', '.hg', '.svn', 'node_modules', '.evani', '.vibedeck', '__pycache__', '.venv', 'venv', 'target', 'dist', 'build', 'out', '.next', '.cache', '.gradle', '.idea', '.vs'])

// Relative paths ('/'), in name order. Each folder's .gitignore applies to that folder and below, as git does.
// Links are never followed and never listed. `max`: stop after this many (a runaway folder).
export function listUnignored(root: string, w: WalkFs = realWalkFs, max: number = SYNC_LIMITS.maxFiles * 2): { path: string; size: number }[] {
  const out: { path: string; size: number }[] = []
  type Rule = { base: string; ig: ReturnType<typeof ignore> }
  const walk = (dir: string, rel: string, rules: Rule[]): void => {
    if (out.length >= max) return
    const text = w.readText(path.join(dir, '.gitignore'))
    const mine = text ? [...rules, { base: rel, ig: ignore().add(text) }] : rules
    const ignored = (p: string, isDir: boolean): boolean =>
      mine.some((r) => {
        const inside = r.base ? (p.startsWith(`${r.base}/`) ? p.slice(r.base.length + 1) : null) : p
        return inside ? r.ig.ignores(isDir ? `${inside}/` : inside) : false
      })
    for (const e of w.readdir(dir).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (out.length >= max) return
      if (e.link) continue
      const p = rel ? `${rel}/${e.name}` : e.name
      if (e.dir) {
        if (ALWAYS_SKIP.has(e.name.toLowerCase()) || ignored(p, true)) continue
        walk(path.join(dir, e.name), p, mine)
      } else if (!ignored(p, false)) out.push({ path: p, size: w.size(path.join(dir, e.name)) })
    }
  }
  walk(root, '', [])
  return out
}
