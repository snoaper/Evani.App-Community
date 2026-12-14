// Your API keys folder (your decisions, 2026-10-14): "they should be able to see what APIs are in
// there but not use without first time ask permission per project", then "it's the key specifically
// ... for every individual API key".
//
// This file works out what a step does with the folder's files (paths only). What counts as one key,
// the per-key grants, the three-choice card and its words: src/shared/keyFolderKeys.ts.
//
//   - Seeing is free: listing the folder and its subfolders (names, sizes, dates) never asks, in any
//     mode: ls, dir, Get-ChildItem, find, tree, stat, the Glob and LS tools, a Read of the folder.
//   - Reading a key file uses the keys in it: it asks for each key this project doesn't use freely yet
//     (keyFolderKeys.ts). Reading is anything that reads a file's contents: the Read tool, cat,
//     type, Get-Content, grep, sed, node or python given the file, copying it elsewhere, sourcing it,
//     --env-file=, a redirect from it, a path inside a quoted script.
//   - Reading the folder as a whole (a search through it, copying or packing it, handing the folder
//     to a program, a step Evani.App can't pin to named files) asks per project: "Allow for this
//     project", "Just this once" or "Don't" (keyFolderKeys.ts).
//   - Changing, moving or deleting anything in it (or a folder holding it) asks every time, with a
//     warning.
// It holds in every mode, Bypass included (it is on Bypass's short list of things that still ask),
// for the orchestrator, its workers on any account, web chats and steps started from the phone: a
// PreToolUse hook makes Claude Code ask (src/main/keyFolderGate.ts) and chat.ts canUseTool shows the
// card. Only your own click allows it: an answer made for you (away, Burn mode, EVANI AI, a switch to
// Bypass) never does. Cards and notes name keys and files only, never a value.
//
// Matching: case, / or \, Git Bash /c/ paths, quotes, escaped spaces, `..`, ~ and $HOME, wildcards
// (C:\VibeArea\OneDrive*\*), a `cd` earlier in the command, PowerShell -Path:x, --x=y, @file,
// powershell -Command / -EncodedCommand, cmd /c and bash -c are all followed; junctions, symlinks and
// 8.3 short names (ONEDRI~1) are resolved by the main process (`disk.real`); share, \\?\ and stream
// spellings are brought to one ("One spelling per place"), and what can't be asks. A folder with a similar
// name next to it (…-old) isn't covered. A path hidden in a variable built from pieces, or read by a
// script file the command runs, isn't seen (as with the data guard: that needs a sandbox).
//
// The folder is a setting (Settings.keysFolder; this default when unset), so tests use a fake one.
// Pure (no Node, no Electron): tests/keyFolder.test.mjs checks it.

import { covers, normPath } from './editGrant'

export const DEFAULT_KEYS_FOLDER = 'C:\\VibeArea\\OneDrive API Keys 2026-08-23'

export function keysFolderOf(settings?: { keysFolder?: unknown } | null): string {
  const f = settings?.keysFolder
  return typeof f === 'string' && f.trim() ? f.trim() : DEFAULT_KEYS_FOLDER
}

// What the main process can tell about the disk (tests leave it out or fake it).
export interface KeyDisk {
  real?(p: string): string // junctions, symlinks and 8.3 short names resolved; case as on disk
  exists?(p: string): boolean
  isDir?(p: string): boolean
  home?: string
  // This computer's own names and addresses (its host name, its network addresses): a share path
  // through one of them is a path on this computer. localhost, 127.x and ::1 are always included.
  localHosts?: readonly string[]
}

export type KeyStep =
  | { kind: 'none' } // doesn't touch the folder
  | { kind: 'list' } // only looks at names, sizes, dates
  | { kind: 'read'; files: string[] } // reads these key files (full paths)
  // reads the folder as a whole, or in a way that can't be pinned to files. `incidental`: only for a plain
  // name-only listing form (one listing command, no pipes, redirects, chained commands, sub-shells or
  // script blocks; see plainListing): it doesn't need the keys (keyFolderKeys.ts sends it back to be
  // redone without them, no card). Never decided from a name filter.
  | { kind: 'broad'; why: string; incidental?: { listed: string } }
  | { kind: 'write'; files: string[]; why: string } // changes, moves or deletes inside it

// ---- Paths ----

type Where = 'inside' | 'folder' | 'above'

interface Target {
  where: Where
  path: string // full path, case kept (real path when the disk could say)
  unknown?: boolean // a wildcard: which files isn't known
}

// A full Windows path with its case kept: / and \ alike, Git Bash /c/, relative to `base`, . and ..
// worked out. Null when it can't be placed (see normPath).
export function tidyPath(p: string, base?: string): string | null {
  if (!normPath(p, base)) return null
  let s = String(p).trim().replace(/\//g, '\\')
  const device = /^\\\\[?.]\\(.*)$/.exec(s)
  if (device) s = /^unc\\/i.test(device[1]) ? `\\\\${device[1].slice(4)}` : device[1]
  const gitBash = /^\\([a-z])(\\.*)?$/i.exec(s)
  if (gitBash) s = `${gitBash[1].toUpperCase()}:${gitBash[2] ?? '\\'}`
  if (!/^[a-z]:\\|^\\\\/i.test(s) && !/^[a-z]:$/i.test(s)) {
    const b = base ? tidyPath(base) : null
    if (!b) return null
    s = `${b.replace(/\\+$/, '')}\\${s}`
  }
  const unc = s.startsWith('\\\\')
  const parts = s.split('\\').filter((x) => x && x !== '.')
  const out: string[] = []
  for (const raw of parts) {
    if (raw === '..') {
      if (out.length > (unc ? 2 : 1)) out.pop()
      continue
    }
    out.push(out.length === 0 ? raw : raw.replace(/[. ]+$/, ''))
  }
  if (unc) return `\\\\${out.join('\\')}`
  return out.length === 1 ? `${out[0]}\\` : out.join('\\')
}

const segsOf = (n: string): string[] => n.split('\\').filter(Boolean)

function whereOf(n: string, folders: string[]): Where | null {
  for (const f of folders) {
    if (n === f) return 'folder'
    if (covers(f, n)) return 'inside'
  }
  for (const f of folders) if (covers(n, f)) return 'above'
  return null
}

const RANK: Record<Where, number> = { inside: 3, folder: 2, above: 1 }
const stronger = (a: Where | null, b: Where | null): Where | null => (!a ? b : !b ? a : RANK[a] >= RANK[b] ? a : b)

// A wildcard path against the folder, segment by segment ("**" spans any number).
function globSegment(seg: string): RegExp {
  let re = ''
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      const end = seg.indexOf(']', i + 1)
      if (end < 0) re += '\\['
      else {
        const body = seg.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')
        re += `[${body}]`
        i = end
      }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&')
  }
  try {
    return new RegExp(`^${re}$`, 'i')
  } catch {
    return /^.*$/
  }
}

function globWhere(pattern: string, cwd: string, folders: string[]): Where | null {
  let s = pattern.trim().replace(/\//g, '\\')
  const gitBash = /^\\([a-z])(\\.*)?$/i.exec(s)
  if (gitBash) s = `${gitBash[1]}:${gitBash[2] ?? '\\'}`
  if (!/^[a-z]:\\|^\\\\/i.test(s)) {
    const b = normPath(cwd)
    if (!b) return null
    s = `${b}\\${s}`
  }
  // . and .. in the fixed part.
  const raw = s.split('\\').filter((x) => x && x !== '.')
  const pat: string[] = []
  for (const x of raw) {
    if (x === '..') {
      if (pat.length > 1) pat.pop()
    } else pat.push(x.toLowerCase())
  }
  let best: Where | null = null
  for (const f of folders) {
    const fs = segsOf(f)
    const memo = new Map<string, Where | null>()
    const match = (i: number, j: number): Where | null => {
      const key = `${i},${j}`
      if (memo.has(key)) return memo.get(key)!
      let r: Where | null
      if (j === fs.length) r = i === pat.length ? 'folder' : 'inside'
      else if (i === pat.length) r = j > 0 ? 'above' : null
      else if (pat[i] === '**') r = stronger(match(i + 1, j), match(i, j + 1))
      else r = globSegment(pat[i]).test(fs[j]) ? match(i + 1, j + 1) : null
      memo.set(key, r)
      return r
    }
    best = stronger(best, match(0, 0))
  }
  return best
}

const HOME_VAR = /^(~|\$home|\$\{home\}|\$env:userprofile|%userprofile%|\$userprofile|\$\{userprofile\})(?=[\\/]|$)/i

// ---- One spelling per place (canonical paths) ----
//
// Before a path is compared with the keys folder it is brought to its one local spelling: / and \ alike,
// the \\?\ and \\.\ prefixes (and \??\) taken off, a share on this computer (\\localhost\C$\…,
// \\127.0.0.1\c$\…, \\<this computer's name>\c$\…, \\?\UNC\…) turned into its drive path, an admin
// share (C$) on any computer read as that drive (the safe side), a file's stream (:name, ::$DATA) taken
// off, C:x read from the current folder; then the main process's real path (junctions, links, 8.3 short
// names: fs.realpathSync.native), lower-cased by normPath. A path that can't be brought to one spelling
// (a device path, a named share on this computer, a short name the disk didn't resolve next to the keys
// folder) counts as possibly the keys folder: the step asks (the rule: when in doubt, the owner's card).

const LOOPBACK = /^(localhost|localhost\.|127(\.\d{1,3}){3}|::1|\[::1\]|0:0:0:0:0:0:0:1|0--1\.ipv6-literal\.net|\.|\?)$/i

// An IPv4 address the way Windows reads one (inet_aton): one to four parts, each decimal, hex (0x7f) or
// octal (0177), the last part filling the rest (127.1 is 127.0.0.1, 2130706433 is too). Dotted form, or null.
function ipv4Of(host: string): string | null {
  const parts = host.replace(/\.$/, '').split('.')
  if (parts.length < 1 || parts.length > 4) return null
  const nums: number[] = []
  for (const p of parts) {
    if (!/^(0x[0-9a-f]+|0[0-7]*|[1-9]\d*)$/i.test(p)) return null
    const n = /^0x/i.test(p) ? parseInt(p.slice(2), 16) : /^0\d/.test(p) ? parseInt(p.slice(1), 8) : Number(p)
    if (!Number.isFinite(n)) return null
    nums.push(n)
  }
  const last = nums.pop()!
  if (nums.some((n) => n > 255) || last >= 2 ** (8 * (4 - nums.length))) return null
  const bytes = [...nums]
  for (let i = 3 - nums.length; i >= 0; i--) bytes.push(Math.floor(last / 2 ** (8 * i)) % 256)
  return bytes.join('.')
}

export function isLocalHost(host: string, disk: KeyDisk): boolean {
  const h = host.toLowerCase()
  if (LOOPBACK.test(h)) return true
  // Loopback (and "this computer", 0.0.0.0) in any numeric spelling, short (127.1), hex or decimal.
  const v4 = ipv4Of(h)
  if (v4 && (v4.startsWith('127.') || v4 === '0.0.0.0')) return true
  // An IPv6 address spelled as a name (fe80--1s5.ipv6-literal.net): which computer it is can't be told
  // without looking it up, so it counts as this one (the safe side: the step asks).
  if (/(^|\.)ipv6-literal\.net\.?$/.test(h)) return true
  for (const own of disk.localHosts ?? []) {
    const o = String(own ?? '').toLowerCase()
    if (!o) continue
    // The computer's name, alone or with its network's name after it (pc.home.lan); its own address in
    // any numeric spelling.
    if (h === o || h.startsWith(`${o}.`) || (v4 && v4 === o)) return true
  }
  return false
}

type Spelled = { path: string } | { unresolved: true } | null

// \\?\, \\.\ and \??\ taken off (/ read as \): the path after them; null for a pipe, a mailslot or a
// bare device (NUL, COM1, PhysicalDrive0: they hold no folder); unresolved for any other device (a
// volume, GLOBALROOT): which folder it is can't be told.
function undevice(word: string): string | { unresolved: true } | null {
  const s = word.trim().replace(/\//g, '\\')
  const device = /^(?:\\\\[?.]\\|\\\?\?\\)(.*)$/.exec(s)
  if (!device) return s
  const rest = device[1]
  if (/^unc\\/i.test(rest)) return `\\\\${rest.slice(4)}`
  if (/^[a-z]:(\\|$)/i.test(rest)) return rest
  if (/^(pipe|mailslot)\\/i.test(rest) || !/\\./.test(rest)) return null
  return { unresolved: true }
}

// A path in its one local spelling (before the disk's real path). Null: not a path this can place.
function spell(word: string, cwd: string, disk: KeyDisk): Spelled {
  const plain = undevice(word)
  if (plain === null || typeof plain !== 'string') return plain
  let s = plain
  if (!s) return null
  // C:x (no \ after the colon): from the current folder when it is on that drive, else from the drive's top.
  const driveRel = /^([a-z]):(?!\\)(.*)$/i.exec(s)
  if (driveRel && /^[a-z]:\\/i.test(cwd) && cwd[0].toLowerCase() === driveRel[1].toLowerCase()) s = `${cwd.replace(/\\+$/, '')}\\${driveRel[2]}`
  else if (driveRel) s = `${driveRel[1]}:\\${driveRel[2]}`
  // \x (one \, not a Git Bash /c/ drive): the top of the current folder's drive.
  else if (/^\\(?!\\)/.test(s) && !/^\\[a-z](\\|$)/i.test(s) && /^[a-z]:/i.test(cwd)) s = `${cwd.slice(0, 2)}${s}`
  // A file's stream (name:stream, name::$DATA) is the file itself.
  const lead = /^([a-z]:\\|\\\\)/i.exec(s)?.[0] ?? ''
  s = lead + s.slice(lead.length).split('\\').map((part) => (part.includes(':') ? part.slice(0, part.indexOf(':')) : part)).join('\\')
  const t = tidyPath(s, cwd)
  // An absolute path that still can't be read (a stray character, a broken prefix): possibly the folder.
  if (!t) return /^([a-z]:\\[^\\]|\\\\[^\\]+\\[^\\])/i.test(s) ? { unresolved: true } : null
  // Shares (\\host\share\rest; also a relative path from a share's folder).
  const unc = /^\\\\([^\\]+)\\([^\\]+)(\\.*)?$/.exec(t)
  if (unc) {
    const [, host, share, rest] = unc
    const admin = /^([a-z])\$$/i.exec(share)
    // An admin share is that drive: on this computer it is, and on another it is read the same (the safe side).
    if (admin) return { path: tidyPath(`${admin[1].toUpperCase()}:${rest ?? '\\'}`) ?? `${admin[1].toUpperCase()}:\\` }
    // Any other share on this computer: which folder it is can't be told here.
    if (isLocalHost(host, disk)) return { unresolved: true }
  }
  return { path: t }
}

// Whether a path, as the disk gave it back, still has an 8.3 short name (PRETEN~1) where the keys folder
// (or a folder holding it) would be: the disk didn't resolve it, so it may be the keys folder.
function shortNameNear(n: string, folders: string[]): boolean {
  const segs = segsOf(n)
  for (const f of folders) {
    const fs = segsOf(f)
    for (let i = 0; i < segs.length && i < fs.length; i++) {
      if (/~\d+$/.test(segs[i]) && segs[i] !== fs[i]) return true
      if (segs[i] !== fs[i]) break
    }
  }
  return false
}

// The keys folder as compared: its one spelling and its real path.
function folderSpellings(keysFolder: string, disk: KeyDisk): string[] {
  const s = spell(keysFolder, '', disk)
  const shown = s && 'path' in s ? s.path : (tidyPath(keysFolder) ?? keysFolder)
  let real: string | null = null
  try {
    real = disk.real ? disk.real(shown) : null
  } catch {
    real = null
  }
  return [...new Set([normPath(keysFolder), normPath(shown), real ? normPath(real) : null].filter((x): x is string => !!x))]
}

// Where a word in a command (or a tool's path) points, relative to the keys folder.
function place(word: string, cwd: string, folders: string[], disk: KeyDisk): Target | null {
  let s = word.trim()
  if (!s) return null
  if (disk.home) s = s.replace(HOME_VAR, disk.home.replace(/\$/g, '$$$$'))
  s = s.replace(/^file:\/\/\/?/i, '')
  // \\?\ and \\.\ first (their ? is no wildcard).
  const plain = undevice(s)
  if (plain === null) return null
  if (typeof plain !== 'string') return { where: 'folder', path: tidyPath(folders[0]) ?? folders[0], unknown: true }
  s = plain
  if (/[*?]|\[[^\]]*\]/.test(s)) {
    // A wildcard: its fixed part in its one spelling first (a share, \\?\), then matched segment by segment.
    const fixed = s.replace(/\//g, '\\').split('\\')
    const at = fixed.findIndex((p) => /[*?]|\[[^\]]*\]/.test(p))
    const head = at > 0 ? spell(fixed.slice(0, at).join('\\') || '\\', cwd, disk) : null
    if (head && 'unresolved' in head) return { where: 'folder', path: tidyPath(folders[0]) ?? folders[0], unknown: true }
    const pattern = head && 'path' in head ? `${head.path.replace(/\\+$/, '')}\\${fixed.slice(at).join('\\')}` : s
    const w = globWhere(pattern, cwd, folders)
    return w ? { where: w, path: s, unknown: true } : null
  }
  const spelled = spell(s, cwd, disk)
  if (!spelled) return null
  // Can't be brought to one spelling: possibly the keys folder.
  if ('unresolved' in spelled) return { where: 'folder', path: tidyPath(folders[0]) ?? folders[0], unknown: true }
  const written = spelled.path
  let real = written
  if (disk.real) {
    try {
      real = disk.real(written) || written
    } catch {
      // There, but where it really leads can't be told (a link the disk won't read): possibly the keys folder.
      return { where: 'folder', path: tidyPath(folders[0]) ?? folders[0], unknown: true }
    }
  }
  const n1 = normPath(written)
  const n2 = normPath(real)
  const w = stronger(n1 ? whereOf(n1, folders) : null, n2 ? whereOf(n2, folders) : null)
  if (!w) {
    // A short name the disk didn't resolve, where the keys folder is: it may be the keys folder.
    if (n2 && shortNameNear(n2, folders)) return { where: 'folder', path: tidyPath(folders[0]) ?? folders[0], unknown: true }
    return null
  }
  const inReal = n2 ? whereOf(n2, folders) : null
  return { where: w, path: inReal === w ? real : written }
}

// A listing's target given as a wildcard its name doesn't match: the folder its wildcard is in. A listing
// is never judged by its wildcard (Windows matches short names too): when that folder holds the keys
// folder, the listing counts as reaching it (`unknown`: which entries, isn't known).
function wildcardFolder(word: string, cwd: string, folders: string[], disk: KeyDisk): Target | null {
  const s = word.trim().replace(/\//g, '\\')
  if (!/[*?]|\[[^\]]*\]/.test(s)) return null
  const parts = s.split('\\')
  const at = parts.findIndex((p) => /[*?]|\[[^\]]*\]/.test(p))
  const dir = at > 0 ? parts.slice(0, at).join('\\') || '\\' : '.'
  const t = place(dir, cwd, folders, disk)
  return t && (t.where === 'above' || t.where === 'folder') ? { where: t.where === 'folder' ? 'folder' : 'above', path: t.path, unknown: true } : null
}

// ---- Shell commands ----

export type Dialect = 'bash' | 'win'

export interface Segment {
  words: string[]
  outs: string[] // > and >> targets
  ins: string[] // < sources
  pipeIn: boolean // its input is the stage before it (|)
  raw: string // its text, for a mention the words didn't place
  depth: number // how deep in { } script blocks and ( ) brackets it starts (0: a stage of the command itself)
}

interface Tokens {
  segments: Segment[]
  subshell: boolean // $( ), `…` (Bash) or <( ): one command's output feeds another's arguments
}

// Words and stages, as the shell would split them (closely enough to find paths). `comments`: skip Bash and
// PowerShell comments (only the data guard's walker asks for it, never for text cmd.exe runs: # starts no comment
// there); left out, every character is read as before.
export function tokenize(command: string, dialect: Dialect, opts: { comments?: boolean } = {}): Tokens {
  const segments: Segment[] = []
  let subshell = false
  let depth = 0
  let seg: Segment = { words: [], outs: [], ins: [], pipeIn: false, raw: '', depth: 0 }
  let word = ''
  let has = false // a word is open (even an empty "")
  let redirect: 'out' | 'in' | null = null
  let start = 0
  const endWord = () => {
    if (has) {
      if (redirect === 'out') seg.outs.push(word)
      else if (redirect === 'in') seg.ins.push(word)
      else seg.words.push(word)
      redirect = null
    }
    word = ''
    has = false
  }
  const endSeg = (i: number, pipe: boolean) => {
    endWord()
    redirect = null
    seg.raw = command.slice(start, i)
    if (seg.words.length || seg.outs.length || seg.ins.length) segments.push(seg)
    seg = { words: [], outs: [], ins: [], pipeIn: pipe, raw: '', depth }
    start = i + 1
  }
  const s = String(command ?? '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    // A comment: a # that starts a word (at the start, or after a space, ; & | or an opening bracket; not ${#x} or
    // $(…)#x), to the end of its line (PowerShell's <# … #> too). A quote in it opens nothing.
    if (opts.comments && c === '#' && !has && (i === 0 || /[\s;&|(]/.test(s[i - 1]) || (dialect === 'win' && s[i - 1] === '{'))) {
      const nl = s.indexOf('\n', i)
      i = (nl < 0 ? s.length : nl) - 1
      continue
    }
    if (opts.comments && dialect === 'win' && c === '<' && s[i + 1] === '#') {
      endWord()
      const end = s.indexOf('#>', i + 2)
      i = end < 0 ? s.length - 1 : end + 1
      continue
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1)
      const stop = end < 0 ? s.length : end
      word += s.slice(i + 1, stop)
      has = true
      i = stop
      continue
    }
    if (c === '"') {
      let j = i + 1
      for (; j < s.length && s[j] !== '"'; j++) {
        if (dialect === 'bash' && s[j] === '\\' && (s[j + 1] === '"' || s[j + 1] === '\\' || s[j + 1] === '$' || s[j + 1] === '`')) word += s[++j]
        else if (dialect === 'win' && s[j] === '`' && j + 1 < s.length) word += s[++j]
        else {
          if (s[j] === '$' && s[j + 1] === '(') subshell = true
          if (dialect === 'bash' && s[j] === '`') subshell = true
          word += s[j]
        }
      }
      has = true
      i = j
      continue
    }
    if (dialect === 'bash' && c === '\\') {
      const n = s[i + 1]
      if (n === ' ' || n === '\t' || n === '"' || n === "'" || n === '\\' || n === ';' || n === '&' || n === '|' || n === '(' || n === ')') {
        word += n
        has = true
        i++
        continue
      }
      if (n === '\n') {
        i++
        continue
      }
      word += c
      has = true
      continue
    }
    if (dialect === 'win' && c === '`') {
      if (s[i + 1] === '\n' || s[i + 1] === '\r') {
        i++
        continue
      }
      if (i + 1 < s.length) word += s[++i]
      has = true
      continue
    }
    if (dialect === 'win' && c === '^' && i + 1 < s.length && /[\s&|<>^]/.test(s[i + 1])) {
      word += s[++i]
      has = true
      continue
    }
    if (c === ' ' || c === '\t' || c === '{' || c === '}' || c === ',') {
      // A comma splits PowerShell's lists (Get-Content a.txt,b.txt); in Bash a word with one is no path.
      endWord()
      if (c === '{') depth++
      else if (c === '}') depth = Math.max(0, depth - 1)
      continue
    }
    if (c === '\n' || c === '\r' || c === ';') {
      endSeg(i, false)
      continue
    }
    if (c === '|') {
      if (s[i + 1] === '|') {
        endSeg(i, false)
        i++
        continue
      }
      endSeg(i, true)
      continue
    }
    if (c === '&') {
      if (s[i + 1] === '&') {
        endSeg(i, false)
        i++
        continue
      }
      if (s[i + 1] === '>') {
        endWord()
        redirect = 'out'
        i += s[i + 2] === '>' ? 2 : 1
        continue
      }
      endSeg(i, false)
      continue
    }
    if (c === '(' || c === ')') {
      if (c === '(' && /\$$/.test(word)) {
        word = word.slice(0, -1)
        subshell = true
      }
      if (c === '(') depth++
      else depth = Math.max(0, depth - 1)
      endSeg(i, false)
      continue
    }
    if (dialect === 'bash' && c === '`') {
      subshell = true
      endSeg(i, false)
      continue
    }
    if (c === '>') {
      // 2>, 1>>: the number belongs to the redirect.
      if (/^\d$/.test(word) && has) {
        word = ''
        has = false
      }
      endWord()
      if (s[i + 1] === '>') i++
      // 2>&1, >&2
      if (s[i + 1] === '&' && /\d/.test(s[i + 2] ?? '')) {
        i += 2
        continue
      }
      redirect = 'out'
      continue
    }
    if (c === '<') {
      if (s[i + 1] === '(') {
        subshell = true
        endSeg(i, false)
        i++
        continue
      }
      endWord()
      if (s[i + 1] === '<') {
        // A here-document: the rest is text, not paths (a mention in it is still seen).
        i++
        continue
      }
      redirect = 'in'
      continue
    }
    word += c
    has = true
  }
  endSeg(s.length, false)
  return { segments, subshell }
}

const set = (s: string) => new Set(s.split(/\s+/).filter(Boolean))

const LIST = set(`ls dir gci get-childitem childitem tree stat du get-item gi get-itemproperty gp test-path resolve-path rvpa split-path
  join-path realpath readlink basename dirname echo write-host write-output get-acl ll la exa eza lsd get-location pwd printf
  cd chdir pushd popd set-location sl push-location pop-location`)
const CD = set('cd chdir pushd set-location sl push-location')
const DELETE = set('rm del erase remove-item ri rmdir rd rimraf shred unlink clear-content clc trash')
const MOVE = set('mv move move-item mi ren rename rename-item rni')
const COPY = set('cp copy copy-item cpi xcopy robocopy rsync scp ditto')
const WRITERS = set(`set-content sc add-content ac out-file new-item ni mkdir md touch truncate tee tee-object set-itemproperty sp
  new-itemproperty ln mklink chmod chown chattr set-acl takeown expand-archive unzip git dd`)
const ARCHIVE = set('tar zip 7z 7za compress-archive gzip bzip2 xz')
const SEARCH = set('grep egrep fgrep rg ag ack findstr select-string sls')
// After a stage that listed the folder: these only sort, filter or count the names it listed.
const SAFE_PIPE_BOTH = set(`select-object select sort-object sort format-table ft format-list fl format-wide fw measure-object measure
  where-object where ? out-string out-host out-null wc uniq cut column tr nl convertto-json convertto-csv group-object grep egrep
  findstr head tail`)
const SAFE_PIPE_BASH = set('cat less more')
export const WRAPPERS = set('sudo env time nohup command builtin exec nice start-process')

export const programName = (w: string): string =>
  w
    .replace(/^&/, '')
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com)$/, '')

export const isAssignment = (w: string): boolean => /^\$?[A-Za-z_][\w:]*=/.test(w)

export type Kind = 'list' | 'delete' | 'move' | 'copy' | 'write' | 'archive' | 'search' | 'read' | 'cd'

export function kindOf(prog: string, args: string[], dialect: Dialect): Kind {
  if (CD.has(prog)) return 'cd'
  if (prog === 'find') return dialect === 'win' ? 'search' : args.some((a) => /^-(delete)$/i.test(a)) ? 'delete' : args.some((a) => /^-(exec|execdir|ok|okdir)$/i.test(a)) ? 'read' : 'list'
  if (prog === 'attrib') return args.some((a) => /^[+-][rahsiolpux]$/i.test(a)) ? 'write' : 'list'
  if (prog === 'icacls' || prog === 'cacls') return args.some((a) => /^\/(grant|deny|remove|reset|setowner|inheritance|setintegritylevel|restore|e|g|r|p|d)/i.test(a)) ? 'write' : 'list'
  if ((prog === 'sed' || prog === 'perl' || prog === 'ruby') && args.some((a) => /^-[a-z]*i/i.test(a) || /^--in-place/.test(a))) return 'write'
  if (LIST.has(prog)) return 'list'
  if (DELETE.has(prog)) return 'delete'
  if (MOVE.has(prog)) return 'move'
  if (COPY.has(prog)) return 'copy'
  if (WRITERS.has(prog)) return 'write'
  if (ARCHIVE.has(prog)) return 'archive'
  if (SEARCH.has(prog)) return 'search'
  return 'read'
}

// The words a word can stand for as a path: itself, after "=" (--env-file=x, X=y), after a
// PowerShell "-Path:" and without a leading "@" (curl -d @file).
export function candidates(w: string): string[] {
  // A flag on its own (-la, --force) is no path; its value is (-Path:x, --env-file=x).
  const out = w.startsWith('-') ? [] : [w]
  const eq = w.indexOf('=')
  if (eq > 0 && eq < w.length - 1) out.push(w.slice(eq + 1))
  const ps = /^-[A-Za-z]+:(.+)$/.exec(w)
  if (ps) out.push(ps[1])
  for (const x of [...out]) if (x.startsWith('@')) out.push(x.slice(1))
  return out.filter(Boolean)
}

// Where the command's copy goes: -Destination / -t / the last word (robocopy: the second).
export function copyDestination(prog: string, args: string[]): number {
  for (let i = 0; i < args.length - 1; i++) if (/^-(destination|dest|destinationpath|target|t)$|^--target-directory$/i.test(args[i])) return i + 1
  const t = args.findIndex((a) => /^--target-directory=/.test(a))
  if (t >= 0) return t
  const positional = args.map((a, i) => (/^[-/]/.test(a) && !/^\/[a-z]\//i.test(a) && !/^\/[^/]+\/./.test(a) ? -1 : i)).filter((i) => i >= 0)
  if (prog === 'robocopy') return positional[1] ?? -1
  return positional[positional.length - 1] ?? -1
}

interface Acc {
  list: boolean
  reads: Map<string, string> // norm → full path
  broad: string | null
  whys: Set<string> // every reason the step reads the folder as a whole (broad is the first)
  parents: { listed: string; harmless: boolean }[] // listings of a folder holding it, handed on (PARENT_WHY)
  writes: Map<string, string>
  writeWhy: string | null
  disk: KeyDisk
}

const newAcc = (disk: KeyDisk): Acc => ({ list: false, reads: new Map(), broad: null, whys: new Set(), parents: [], writes: new Map(), writeWhy: null, disk })

function addBroad(acc: Acc, why: string): void {
  acc.broad ??= why
  acc.whys.add(why)
}

function addRead(acc: Acc, t: Target, why: string): void {
  if (t.where !== 'inside' || t.unknown) {
    addBroad(acc, why)
    return
  }
  let dir = false
  try {
    dir = !!acc.disk.isDir?.(t.path)
  } catch {
    dir = false
  }
  if (dir) addBroad(acc, why)
  else acc.reads.set(normPath(t.path) ?? t.path, t.path)
}

function addWrite(acc: Acc, t: Target | null, why: string): void {
  if (t && t.where !== 'above' && !t.unknown) acc.writes.set(normPath(t.path) ?? t.path, t.path)
  acc.writeWhy ??= why
}

const READ_WHY = 'it would read your keys folder as a whole'
const SEARCH_WHY = 'it would search through your keys folder'
const COPY_WHY = 'it would copy or pack your keys folder'
// A listing handed on to another command (a pipe), by what was listed:
//   the keys folder itself (or inside it): the names are key files, and the next command may open them;
export const LISTED_WHY = 'it would list your keys folder and pass the files it finds to another command, which could open them'
//   a folder holding it, with everything below it: the key files are among what it finds;
export const TREE_WHY = 'it would go through the folders that hold your keys folder, your keys folder included, and pass what it finds to another command'
//   a folder holding it, one level only: what it finds is folder names, the keys folder's among them.
export const PARENT_WHY = 'it would list the folder that holds your keys folder and pass what it finds, your keys folder included, to another command'

// ---- A listing of a folder holding the keys folder (how incidental is told apart) ----
//
// The step that started this (2026-10-23): a listing of the folder that holds the keys folder, its names
// filtered and handed on to a script block running git log. It names no key, but it hands the keys
// folder's name on to commands in a script block, and what those do can't be told for certain. The rule
// (2026-10-23 review): when in doubt, the step needs the owner's card. So:
//   - a listing is never judged by a name filter or a wildcard: not by its own -Filter / -Include / a
//     wildcard in its path (Windows matches 8.3 short names too), not by a Where-Object after it. A
//     listing whose folder holds the keys folder counts as reaching it;
//   - a command inside a script block or brackets after a listing ($_ is each name) counts as a stage
//     handed the names: one that could open or change a file (Get-Content, [IO.File]::…, a program)
//     reads what it is given;
//   - "incidental" (sent back with no card) is only for plain name-only listing forms (plainListing): one
//     listing command with plain switches and paths, and no pipes, redirects, chained commands,
//     sub-shells, script blocks or reading commands. A listing handed on to anything else asks.
// A plain listing on its own (no pipe) is a listing: seeing is free, no card and no send-back.
const RECURSE_WIN = /^-(r|re|rec|recu|recur|recurs|recurse|dep|dept|depth)(:.*)?$/i

function recursiveListing(prog: string, args: string[], dialect: Dialect): boolean {
  if (prog === 'tree' || prog === 'du') return true
  if (prog === 'find') {
    const i = args.findIndex((a) => /^-maxdepth$/i.test(a))
    return !(i >= 0 && /^[01]$/.test(args[i + 1] ?? ''))
  }
  if (dialect === 'win' && args.some((a) => RECURSE_WIN.test(a) || /^\/s$/i.test(a))) return true
  // ls -R, ls -laR (bash); `dir /s` above.
  return args.some((a) => /^-[A-Za-z]*R/.test(a) || /^--recursive$/.test(a))
}

// Plain name-only listing forms (the allow-list for "incidental"): the whole command is one listing
// program with switches from this list and paths. No pipe, redirect, chained command, sub-shell,
// script block, bracket, variable or reading command.
const PLAIN_LISTERS = set('ls dir gci get-childitem childitem')
const PLAIN_SWITCHES = /^(-(directory|ad|dir|file|af|name|force|hidden|h|attributes|a|1|l|la|al|a|d|f|p|c|t|r|lh|lah|alh)|--(all|almost-all|directory|classify|human-readable|color(=\w+)?|group-directories-first)|\/(a(d|-d)?|b|o(n|-n|d|-d)?|w|q))$/i

function plainListing(command: string, dialect: Dialect): boolean {
  const s = String(command ?? '')
  if (/[|;&<>(){}`$\r\n]|%[A-Za-z_]/.test(s)) return false
  const { segments, subshell } = tokenize(s, dialect)
  if (subshell || segments.length !== 1) return false
  const [seg] = segments
  if (seg.outs.length || seg.ins.length || seg.depth) return false
  const prog = programName(seg.words[0] ?? '')
  if (!PLAIN_LISTERS.has(prog)) return false
  // -r / -R is a recursive listing (ls -R; -r on ls only reverses, but the safe side is no).
  return seg.words.slice(1).every((w) => (/^[-/]/.test(w) && !/^\/[^/]*[\\/]/.test(w) ? PLAIN_SWITCHES.test(w) && !/^-r$/i.test(w) : !/[*?[\]]/.test(w)))
}

// ---- Not provably safe (PowerShell; second 2026-10-23 review) ----
//
// Brackets, a sub-expression, a script block, a pipeline or a .NET method can build or find a path and
// open it out of sight of the words (a file method on a bracketed listing, a reader given a bracketed
// listing or a joined path). Such a command near the keys folder asks unless namesOnly proves it is a
// plain name-only listing: listings, then only sorters and filters, with brackets holding only a listing
// followed by properties ((gci x).Name), and script blocks holding only conditions on $_'s properties
// ({ $_.Length -gt 10 }). No method call, variable, type, splat, call operator, redirect or expandable
// string anywhere in it.
const UNPROVEN_SHAPE = /[(){}|]|\]::/
export const UNPROVEN_WHY = 'it would build or find paths near your keys folder in a way Evani.App can’t check, so it could open your keys'
const NAME_LISTERS = set('ls dir gci get-childitem childitem get-item gi test-path resolve-path rvpa split-path join-path get-location gl pwd echo write-output write-host')
const CONDITION_WORD = /^(\$_(\.[A-Za-z_]\w*)*|\$(true|false|null)|-(not)?[ci]?(eq|ne|gt|ge|lt|le|like|match|contains|in)|-(and|or|xor|not)|!|-?\d+(\.\d+)?([kmgtp]b)?|''|"")$/i

function conditionOnly(body: string): boolean {
  return body
    .replace(/[()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => CONDITION_WORD.test(w))
}

// Statements (; or new lines) of stages (|): the first a name-only listing, the rest sorters and filters.
// Stand-ins for a proven bracket, a proven script block and an unproven bracket (a command can't hold \u0000).
const LISTED = '\u0000l'
const BLOCK = '\u0000b'
const UNSURE = '\u0000x'

function plainStages(text: string): boolean {
  for (const stmt of text.split(/[;\r\n]+/)) {
    if (!stmt.trim()) continue
    const stages = stmt.split('|')
    for (const [i, st] of stages.entries()) {
      const words = st.trim().split(/\s+/).filter(Boolean)
      if (!words.length) return false
      const [first, ...args] = words
      if (first === LISTED) {
        if (args.length || i > 0) return false
        continue
      }
      const prog = programName(first)
      if (i === 0 ? !NAME_LISTERS.has(prog) : !SAFE_PIPE_BOTH.has(prog)) return false
      if (args.some((a) => (a.includes('\u0000') && a !== LISTED && a !== BLOCK) || /^\$/.test(a) || commandLike(a))) return false
    }
  }
  return true
}

function namesOnly(command: string): boolean {
  // Quoted text: single quotes are literal; double quotes are only when nothing in them is filled in.
  if (String(command ?? '').includes('\u0000')) return false
  let s = String(command ?? '').replace(/'[^']*'/g, "''")
  if (/"[^"]*\$[^"]*"/.test(s)) return false
  s = s.replace(/"[^"]*"/g, '""')
  // Types ([IO.File]), indexes, splats and arrays (@), call operators and chains (&), redirects, escapes,
  // sub-expressions ($( ), ${ }), and method calls (a name or bracket right before "(").
  if (/[`&<>@[\]]|\$[({]|[\w\])}]\(/.test(s)) return false
  // Script blocks: only conditions on $_'s properties.
  let ok = true
  s = s.replace(/\{([^{}]*)\}/g, (_m, body: string) => {
    if (!conditionOnly(body)) ok = false
    return ` ${BLOCK} `
  })
  if (!ok || /[{}]/.test(s)) return false
  // Brackets: a plain listing inside, then only properties after it.
  for (let n = 0; n < 20 && /[()]/.test(s); n++) {
    const before = s
    s = s.replace(/\(([^()]*)\)((?:\.[A-Za-z_]\w*)*)/g, (_m, inner: string) => (plainStages(inner) ? ` ${LISTED} ` : ` ${UNSURE} `))
    if (s === before) break
  }
  if (/[()]/.test(s) || s.includes(UNSURE)) return false
  return plainStages(s)
}

// A word that could be a command opening, running or changing something: in a filter's arguments or a
// script block after a listing, it reads (or changes) what the listing hands on.
const OPEN_VERBS = set(`get set new remove copy move invoke import export start out read write add clear expand compress rename send save
  restore convertfrom unprotect protect install publish push register use open mount enter`)
const OPENERS = set(`iex icm gc cat type sls cpi ipcsv saps start sc ac ni ri mi rni more less source node python python3 py ruby perl php pwsh
  powershell cmd bash sh zsh wsl curl wget iwr irm xargs`)

function commandLike(word: string): boolean {
  const w = String(word ?? '')
  if (w === '&' || w === '.') return true
  if (/\]::/.test(w)) return true // [IO.File]::ReadAllText, [System.IO.File]::Copy
  if (/\.(exe|com|bat|cmd|ps1|psm1|py|js|mjs|cjs|sh|rb|pl)$/i.test(w)) return true
  const p = programName(w)
  if (!p || LOOK_ONLY.has(p) || SCRIPT_WORDS.has(p) || SAFE_PIPE_BOTH.has(p) || SAFE_PIPE_BASH.has(p)) return false
  if (OPENERS.has(p) || DELETE.has(p) || MOVE.has(p) || COPY.has(p) || ARCHIVE.has(p) || SEARCH.has(p)) return true
  const vn = /^([a-z]+)-[a-z]+$/.exec(p)
  return !!vn && OPEN_VERBS.has(vn[1])
}

// A word that is a command changing files (long names only, so a short value isn't taken for one).
function changesWord(word: string): boolean {
  const p = programName(String(word ?? ''))
  return (
    /^(remove-item|move-item|rename-item|set-content|add-content|out-file|clear-content|new-item|copy-item|set-itemproperty|tee-object|expand-archive|compress-archive)$/.test(p) ||
    /\]::(delete|move|write\w*|copy|replace|append\w*|create\w*)$/i.test(String(word ?? ''))
  )
}

// Commands that only look at names handed to them (after a listing of a folder holding the keys
// folder): nothing in them opens a file. Words that only shape the script (ForEach-Object, if, do, $x =,
// a quoted string) are skipped first.
const LOOK_ONLY = set(`ls dir gci get-childitem childitem stat get-item gi get-itemproperty gp test-path resolve-path rvpa split-path
  join-path realpath readlink basename dirname echo write-host write-output get-acl pwd printf get-location
  select-object select sort-object sort format-table ft format-list fl format-wide fw measure-object measure out-string out-host
  out-null wc uniq cut column tr nl convertto-json convertto-csv group-object head tail get-date read true false return break continue`)
const SCRIPT_WORDS = set(`foreach-object % where-object where ? if else elseif foreach for while until do done then fi in switch try
  catch finally begin process end -f`)
const GIT_LOOKS = set('log status rev-parse describe branch remote shortlog show-branch ls-remote')

function onlyLooks(seg: Segment): boolean {
  const w = seg.words
  // A filter's condition is no command (a command inside it, in brackets, is a stage of its own).
  if (/^(where-object|where|\?)$/i.test(w[0] ?? '')) return true
  let k = 0
  for (;;) {
    if (k >= w.length) return true
    const word = w[k]
    if (word === '' || /\s/.test(word) || /^[$@]/.test(word) || word === '=' || /^-?\d+$/.test(word) || /^-[A-Za-z]+$/.test(word) || SCRIPT_WORDS.has(word.toLowerCase())) {
      k++
      continue
    }
    break
  }
  const prog = programName(w[k])
  if (LOOK_ONLY.has(prog)) return !(prog === 'gci' || prog === 'get-childitem' || prog === 'childitem' || prog === 'ls' || prog === 'dir') || !w.slice(k + 1).some((a) => RECURSE_WIN.test(a) || /^-[A-Za-z]*R/.test(a))
  if (prog === 'git') {
    const sub = w.slice(k + 1).find((a, i, all) => !/^-/.test(a) && !/^-C$/i.test(all[i - 1] ?? '') && !/^-c$/.test(all[i - 1] ?? ''))
    return !!sub && GIT_LOOKS.has(sub.toLowerCase()) && !w.slice(k + 1).some((a) => /^-(d|D|m|M|-delete|-move)$/.test(a))
  }
  return false
}

// A piece of a script block or brackets after a listing: whether it only looks at the names. Any word in it
// that could be a command opening or changing something (Get-Content, [IO.File]::…, a program) and it
// doesn't; a piece that starts with an operator (-match 'x' after a bracket) is the rest of an expression.
function nestedLooks(seg: Segment): boolean {
  if (seg.words.some(commandLike) || seg.outs.length || seg.ins.length) return false
  if (/^-[A-Za-z]+$/.test(seg.words[0] ?? '')) return true
  return onlyLooks(seg)
}

// A mention of the folder's name the words didn't place (inside a script's text, a quoted
// program, a string built around it): the files named after it, with the folder's own path.
function mentions(raw: string, folderShown: string, disk: KeyDisk): Target[] | null {
  const name = folderShown.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  if (!name) return null
  const pat = name
    .split(/\s+/)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('(?:\\s+|\\\\ |` |%20)')
  const re = new RegExp(`(^|[^A-Za-z0-9._-])${pat}(?=$|[^A-Za-z0-9._-])`, 'gi')
  const text = raw.replace(/\//g, '\\')
  const out: Target[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const after = text.slice(m.index + m[0].length)
    const rest = after.startsWith('\\') ? (/^\\([^"'\r\n;|&<>(),`]*)/.exec(after)?.[1] ?? '') : ''
    const full = (r: string) => tidyPath(r ? `${folderShown}\\${r}` : folderShown)
    let pick = rest.trim()
    // "my key.txt": the longest piece that exists (a space may end the path or be part of it).
    if (pick && disk.exists) {
      const pieces = pick.split(/(?=\s)/)
      let found = ''
      for (let k = pieces.length; k > 0; k--) {
        const cand = pieces.slice(0, k).join('').trim()
        const f = full(cand)
        if (f && disk.exists(f)) {
          found = cand
          break
        }
      }
      pick = found || pick.split(/\s/)[0]
    } else pick = pick.split(/\s/)[0]
    pick = pick.replace(/[\\.]+$/, '')
    const f = full(pick)
    const n = f ? normPath(f) : null
    const folderN = normPath(folderShown)
    if (!f || !n || !folderN || !covers(folderN, n)) {
      out.push({ where: 'folder', path: folderShown })
      continue
    }
    out.push({ where: n === folderN ? 'folder' : 'inside', path: f })
  }
  return out.length ? out : null
}

interface ShellCtx {
  folders: string[]
  folderShown: string
  disk: KeyDisk
}

function shellStep(command: string, cwd: string, dialect: Dialect, ctx: ShellCtx, acc: Acc, depth: number): void {
  if (depth > 4) {
    if (mentions(command, ctx.folderShown, ctx.disk)) addBroad(acc, READ_WHY)
    return
  }
  const { segments, subshell } = tokenize(command, dialect)
  let here = cwd
  let touched = false
  let allQuiet = true // every program only lists, moves around or filters names
  let writeCapable = false
  // Paths kept in a variable: filled in where the command uses them ($KEYS/openai.txt), and judged
  // as a whole at the end when used some way Evani.App can't see.
  const vars = new Map<string, string>()
  const used = new Set<string>()
  const stashed: { name: string; t: Target }[] = []
  // Whether any word comes near the keys folder (any place: inside it, it, or a folder holding it), what
  // listings name, and the folders the stages run in (see "Not provably safe" below).
  let reached = false
  const listedTargets: Target[] = []
  const heres = new Set<string>()
  const keep = (name: string, value: string, t: Target | null) => {
    const n = name.replace(/^\$/, '').replace(/^env:/i, '').toLowerCase()
    if (!/\$/.test(value)) vars.set(n, value)
    if (t) stashed.push({ name: n, t })
  }
  const subst = (w: string): string =>
    w.replace(/\$\{?(?:env:)?([A-Za-z_]\w*)\}?/gi, (m, name: string) => {
      const v = vars.get(name.toLowerCase())
      if (v === undefined) return m
      used.add(name.toLowerCase())
      return v
    })
  // The listing whose names flow down the pipe now (see "A listing of a folder holding the keys folder").
  let listing = null as Listing | null // a cast, so TypeScript does not narrow it to null
  const parentsHere: Listing[] = []
  // The keys folder as an entry of a folder above it: its name there, and its full path (as set, and as on disk).
  const entriesUnder = (t: Target): { name: string; full: string }[] | null => {
    if (t.unknown) return null
    const n = normPath(t.path)
    if (!n) return null
    const depth = segsOf(n).length
    const out: { name: string; full: string }[] = []
    for (const f of [tidyPath(ctx.folderShown) ?? ctx.folderShown, ...ctx.folders]) {
      const fs = segsOf(f.replace(/\//g, '\\'))
      if (fs.length <= depth) continue
      const e = { name: fs[depth], full: fs.slice(0, depth + 1).join('\\') }
      if (!out.some((x) => x.name === e.name && x.full === e.full)) out.push(e)
    }
    return out.length ? out : null
  }
  const isSwitch = (a: string) => /^-/.test(a) || (dialect === 'win' && /^\/[A-Za-z?]{1,15}(:.*)?$/.test(a))
  // A stage (or a command in a stage's script block) that is handed the listed names: what it does with them.
  const fed = (reads: boolean, changes: boolean): void => {
    if (!listing) return
    const oneLevelAbove = listing.above && !listing.recursive && !listing.unknown
    if (oneLevelAbove && reads && !changes) {
      addBroad(acc, PARENT_WHY)
      if (!parentsHere.includes(listing)) parentsHere.push(listing)
    } else if (changes) addWrite(acc, null, listing.above ? 'it would change what it finds in the folder that holds your keys folder, your keys folder included' : 'it would change files it listed in your keys folder')
    else if (reads) addBroad(acc, listing.above ? TREE_WHY : LISTED_WHY)
  }
  for (const [segAt, seg] of segments.entries()) {
    // A new stage of the command (not a pipe's next stage, not inside a script block or brackets): no names flow in.
    if (!seg.pipeIn && seg.depth === 0) listing = null
    // Inside a script block or brackets after a listing ($_ is each name): a command there that could open
    // or change what it is given counts as a stage handed the names (a filter's block included).
    if (!seg.pipeIn && seg.depth > 0 && listing) fed(!nestedLooks(seg), seg.words.some(changesWord))
    let listedHere = null as Listing | null // set in the forEach below: a cast, so TypeScript does not narrow it to null
    heres.add(here)
    const placedHere: Target[] = []
    let unplacedMention = false
    const placeAll = (raw: string): Target | null => {
      if (dialect === 'win' && /^\/[A-Za-z?]{1,15}(:.*)?$/.test(raw)) return null // a switch (/s, /c:x)
      const w = vars.size ? subst(raw) : raw
      let best: Target | null = null
      let placeable = false
      for (const c of candidates(w)) {
        if (fixedPath(c, here, ctx.disk) || /[*?]/.test(c)) placeable = true
        const t = place(c, here, ctx.folders, ctx.disk)
        if (t && (!best || RANK[t.where] > RANK[best.where])) best = t
      }
      if (best) {
        placedHere.push(best)
        reached = true
      } else if (!placeable && mentions(w, ctx.folderShown, ctx.disk)) {
        unplacedMention = true
        reached = true
      }
      return best
    }
    // Redirects.
    for (const o of seg.outs) {
      writeCapable = true
      const t = placeAll(o)
      if (t && t.where !== 'above') {
        touched = true
        addWrite(acc, t, 'it would write a file in your keys folder')
      }
    }
    for (const i of seg.ins) {
      const t = placeAll(i)
      if (t && t.where !== 'above') {
        touched = true
        addRead(acc, t, READ_WHY)
      }
    }
    // Leading assignments (X=1 cmd; $x = "…").
    let k = 0
    const words = seg.words
    while (k < words.length && isAssignment(words[k])) {
      const eq = words[k].indexOf('=')
      keep(words[k].slice(0, eq), words[k].slice(eq + 1), placeAll(words[k]))
      k++
    }
    if (k < words.length && /^\$/.test(words[k]) && words[k + 1] === '=') {
      const rest = words.slice(k + 2)
      if (rest.length === 1) keep(words[k], rest[0], placeAll(rest[0]))
      else
        for (const w of rest) {
          const t = placeAll(w)
          if (t) stashed.push({ name: '', t })
        }
      k = words.length
    }
    while (k < words.length && WRAPPERS.has(programName(words[k]))) {
      k++
      while (k < words.length && (/^-/.test(words[k]) || isAssignment(words[k]))) k++
    }
    if (k >= words.length) {
      if (unplacedMention) addBroad(acc, READ_WHY)
      continue
    }
    const prog = programName(words[k])
    const args = words.slice(k + 1)
    // Wrapped commands: cmd /c, powershell -Command / -EncodedCommand, bash -c.
    if (prog === 'cmd' || prog === 'powershell' || prog === 'pwsh' || prog === 'bash' || prog === 'sh' || prog === 'zsh' || prog === 'wsl') {
      const inner = innerCommand(prog, args)
      if (inner) {
        shellStep(inner.text, here, inner.dialect, ctx, acc, depth + 1)
        allQuiet = false
        continue
      }
    }
    const kind = kindOf(prog, args, dialect)
    if (kind === 'delete' || kind === 'move' || kind === 'copy' || kind === 'write' || kind === 'archive') writeCapable = true
    if (kind !== 'list' && kind !== 'cd') allQuiet = false
    // cd: later words are placed from there (any folder, not only the keys folder's).
    if (kind === 'cd') {
      const to = args.find((a) => !isSwitch(a))
      const d = to ? fixedPath(to, here, ctx.disk) : null
      if (d) here = d
      else if (to && mentions(to, ctx.folderShown, {})) acc.list = true
      continue
    }
    // A program run from inside the folder (named by its path): it reads that file.
    const ran = /[\\/]/.test(words[k]) ? place(words[k].replace(/^&/, ''), here, ctx.folders, ctx.disk) : null
    if (ran) reached = true
    if (ran && ran.where !== 'above') {
      touched = true
      addRead(acc, ran, READ_WHY)
    }
    // A stage after one that listed the folder: does it only sort or count the names? Never judged by a
    // name filter (Where-Object Name -notmatch …): a filter that seems to leave the keys folder out still
    // counts as handed it, and any command in its arguments or script block that could open a file reads.
    if (seg.pipeIn && listing) {
      const safe = SAFE_PIPE_BOTH.has(prog) || (dialect === 'bash' && SAFE_PIPE_BASH.has(prog))
      const changes = kind === 'delete' || kind === 'move' || kind === 'write' || args.some(changesWord)
      fed(!safe || args.some(commandLike), changes)
    }
    const dest = kind === 'copy' ? copyDestination(prog, args) : -1
    args.forEach((a, idx) => {
      // A flag that isn't a path (-la, /s): skip when it doesn't place anywhere. A listing's wildcard that
      // doesn't match the keys folder's name: the folder it lists in, when that holds the keys folder.
      const t = placeAll(a) ?? (kind === 'list' && !isSwitch(a) ? wildcardFolder(vars.size ? subst(a) : a, here, ctx.folders, ctx.disk) : null)
      if (!t) return
      touched = true
      reached = true
      if (kind === 'list') {
        acc.list = true
        listedTargets.push(t)
        listedHere ??= { above: true, recursive: recursiveListing(prog, args, dialect), unknown: false, entries: [], listed: t.path, at: segAt }
        if (t.where !== 'above') listedHere.above = false
        else {
          const e = entriesUnder(t)
          if (e) listedHere.entries.push(...e)
          else listedHere.unknown = true
        }
        return
      }
      if (kind === 'delete' || kind === 'move') return addWrite(acc, t, kind === 'delete' ? 'it would delete something in your keys folder' : 'it would move or rename something in your keys folder')
      if (kind === 'write') return t.where === 'above' ? undefined : addWrite(acc, t, 'it would change a file in your keys folder')
      if (kind === 'copy') {
        if (idx === dest) return t.where === 'above' ? undefined : addWrite(acc, t, 'it would copy a file into your keys folder')
        if (prog === 'robocopy' && args.some((x) => /^\/(mov|move|purge|mir)$/i.test(x))) return addWrite(acc, t, 'it would move files out of your keys folder')
        return t.where === 'above' ? addBroad(acc, COPY_WHY) : addRead(acc, t, COPY_WHY)
      }
      if (kind === 'archive') return t.where === 'above' ? addBroad(acc, COPY_WHY) : addRead(acc, t, COPY_WHY)
      if (kind === 'search') return t.where === 'above' ? addBroad(acc, SEARCH_WHY) : addRead(acc, t, SEARCH_WHY)
      // Any other program given a path in the folder: it reads it (a folder above it: not this step's business).
      if (t.where !== 'above') addRead(acc, t, READ_WHY)
    })
    // This stage listed a folder: its names flow on down the pipe. Never judged by the listing's own name
    // filter (-Filter, -Include, -Name patterns, find -name): Windows matches 8.3 short names too, so a
    // filter that seems to leave the keys folder out may still list it.
    if (listedHere) listing = listedHere
    // A search with no path searches where it runs.
    if (kind === 'search' && !placedHere.length) {
      const t = place('.', here, ctx.folders, ctx.disk)
      if (t) {
        touched = true
        addBroad(acc, SEARCH_WHY)
      }
    }
    // The folder's name in a script's text or a string the words didn't place.
    if (unplacedMention || (!placedHere.some((t) => t.where !== 'above') && mentions(seg.raw, ctx.folderShown, ctx.disk) && !wordsPlaceElsewhere(seg, here, ctx))) {
      touched = true
      for (const t of mentions(seg.raw, ctx.folderShown, ctx.disk) ?? []) {
        if (kind === 'list') acc.list = true
        else if (kind === 'delete' || kind === 'move' || kind === 'write') addWrite(acc, t, 'it would change something in your keys folder')
        else addRead(acc, t, READ_WHY)
      }
    }
  }
  // Paths kept in a variable and used some way that wasn't filled in above.
  const unseen = stashed.filter((x) => !x.name || !used.has(x.name)).map((x) => x.t)
  if (unseen.length) {
    touched = true
    if (allQuiet) acc.list = true
    else if (writeCapable) for (const t of unseen) addWrite(acc, t.where === 'above' ? null : t, 'it would change something in your keys folder')
    else for (const t of unseen) if (t.where !== 'above') addRead(acc, t, READ_WHY)
  }
  // Output of one command used as another's arguments: only when every program just lists.
  if (subshell && touched && !allQuiet) addBroad(acc, READ_WHY)
  // Not provably safe (second 2026-10-23 review): in PowerShell, a sub-expression, brackets, a script
  // block, a pipeline or a .NET file or stream method can build or find a path and open it in ways the
  // words above don't show ((Get-Item x).OpenText(), Get-Content (Join-Path …), (gci x).ForEach({…})). When
  // such a command comes near the keys folder (a word placed in, at or above it, its name, or a stage run
  // from there), it asks unless it is provably a plain name-only listing (namesOnly). A listing that names
  // one key file asks for that key; anything else, for the whole folder.
  if (dialect === 'win' && UNPROVEN_SHAPE.test(command)) {
    const near = reached || !!mentions(command, ctx.folderShown, ctx.disk) || [...heres].some((h) => !!place('.', h, ctx.folders, ctx.disk))
    if (near && !namesOnly(command)) {
      const specific = listedTargets.filter((t) => t.where === 'inside' && !t.unknown)
      for (const t of specific) addRead(acc, t, UNPROVEN_WHY)
      if (specific.length < listedTargets.length || !(acc.broad || acc.reads.size || acc.writes.size || acc.writeWhy)) addBroad(acc, UNPROVEN_WHY)
    }
  }
  // A one-level listing above the folder handed on: harmless (incidental) only in a plain name-only
  // listing form (plainListing), never by what a filter or a later command seems to do with the names.
  for (const l of parentsHere) acc.parents.push({ listed: l.listed, harmless: depth === 0 && plainListing(command, dialect) })
}

interface Listing {
  above: boolean // every place it lists is a folder holding the keys folder
  recursive: boolean
  unknown: boolean // a wildcard: which entries isn't known
  entries: { name: string; full: string }[] // the keys folder (or the folder holding it) as one of its entries
  listed: string
  at: number // its stage in the command
}

// Whether every word in the segment that names the folder's name placed somewhere (a folder with
// the same name elsewhere, or one next to it: not ours, no fallback).
function wordsPlaceElsewhere(seg: Segment, cwd: string, ctx: ShellCtx): boolean {
  const named = [...seg.words, ...seg.outs, ...seg.ins].filter((w) => mentions(w, ctx.folderShown, {}))
  return named.length > 0 && named.every((w) => candidates(w).some((c) => !!fixedPath(c, cwd, ctx.disk) && !place(c, cwd, ctx.folders, ctx.disk)))
}

// A word as a path when nothing in it is filled in later ($x, %X%, ${…}): ~ and $HOME are.
function fixedPath(w: string, cwd: string, disk: KeyDisk): string | null {
  const s = disk.home ? w.replace(HOME_VAR, disk.home.replace(/\$/g, '$$$$')) : w
  if (/\$|%[A-Za-z_][\w()]*%/.test(s)) return null
  return tidyPath(s, cwd)
}

// The words after -Command / -c as one command: a single word is the script itself; several are
// joined back, quoted where they hold a space.
const rejoin = (words: string[]): string => (words.length === 1 ? words[0] : words.map((w) => (/\s/.test(w) ? `"${w.replace(/"/g, '')}"` : w)).join(' '))

export function innerCommand(prog: string, args: string[]): { text: string; dialect: Dialect } | null {
  if (prog === 'cmd') {
    const i = args.findIndex((a) => /^\/[ck]$/i.test(a))
    return i >= 0 ? { text: rejoin(args.slice(i + 1)), dialect: 'win' } : null
  }
  if (prog === 'powershell' || prog === 'pwsh') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (/^-(e|ec|enc|encodedcommand|en|encod)\w*$/i.test(a) && /^-e/i.test(a) && !/^-(executionpolicy|ex)/i.test(a)) {
        const decoded = decodeUtf16(args[i + 1] ?? '')
        return decoded ? { text: decoded, dialect: 'win' } : null
      }
      if (/^-(c|command)$/i.test(a)) return { text: rejoin(args.slice(i + 1)), dialect: 'win' }
      if (/^-(file|f)$/i.test(a)) return null
      if (/^-(executionpolicy|ep|ex|windowstyle|w|workingdirectory|wd|outputformat|of|inputformat|if|configurationname|version|v)$/i.test(a)) {
        i++
        continue
      }
      if (/^-/.test(a)) continue
      return { text: rejoin(args.slice(i)), dialect: 'win' }
    }
    return null
  }
  if (prog === 'wsl') return args.length ? { text: rejoin(args.filter((a) => !/^-/.test(a))), dialect: 'bash' } : null
  const i = args.findIndex((a) => /^-[a-z]*c$/i.test(a))
  return i >= 0 ? { text: rejoin(args.slice(i + 1)), dialect: 'bash' } : null
}

function decodeUtf16(b64: string): string | null {
  try {
    const bin = atob(b64.replace(/\s/g, ''))
    let out = ''
    for (let i = 0; i + 1 < bin.length; i += 2) out += String.fromCharCode(bin.charCodeAt(i) | (bin.charCodeAt(i + 1) << 8))
    return out
  } catch {
    return null
  }
}

// ---- The step ----

const LIST_TOOLS = new Set(['Glob', 'LS'])
const READ_TOOLS = new Set(['Read', 'NotebookRead'])
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
// Other tools: their path-like fields by name (any value), and every other string field, whatever it is
// called (filePath, imagePath, url, a list of assets, a nested object), whose value looks like a path
// (second 2026-10-23 review). Never a brief, a prompt or a message: those are prose, not one path.
const PATH_KEY = /(^|_)(path|paths|file|files|filename|dir|directory|folder|cwd|src|source|dest|destination|target|from|to|input|output|attachment|attachments)$/i
const MAX_SCAN_DEPTH = 8
const MAX_SCAN_PATHS = 500

// A value that looks like one path: one line, and a file: address, a drive, a share, a device prefix, a
// home or environment folder, a ./ or ../ start, or a / or \ between names. A web address (https:, …)
// is not one; prose with more than a few spaces isn't either (a path's own spaces are few).
export function looksLikePath(value: string): boolean {
  const v = value.trim()
  if (!v || v.length > 1024 || /[\r\n]/.test(v)) return false
  if (/^file:/i.test(v)) return true
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false
  if (/^([a-z]:([\\/]|$)|\\\\|\/\/|[\\/][^\s\\/]|~[\\/]?|\.{1,2}([\\/]|$)|\$(home|env:|\{)|%[a-z_][\w()]*%)/i.test(v)) return true
  return /[^\s\\/][\\/][^\s\\/]/.test(v) && (v.match(/\s/g) ?? []).length <= 4
}

export function keyStepOf(tool: string, input: unknown, cwd: string, keysFolder: string, disk: KeyDisk = {}): KeyStep {
  const folderShown = tidyPath(keysFolder) ?? keysFolder
  // The keys folder in its one spelling and as it really is on disk (see "One spelling per place").
  const folders = folderSpellings(keysFolder, disk)
  if (!folders.length) return { kind: 'none' }
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  const acc = newAcc(disk)
  if (LIST_TOOLS.has(tool)) {
    const spots = [str(i.path), str(i.pattern)].filter(Boolean)
    if (spots.some((p) => place(p, cwd, folders, disk) || mentions(p, folderShown, {}))) acc.list = true
  } else if (READ_TOOLS.has(tool) || EDIT_TOOLS.has(tool)) {
    const p = str(i.file_path) || str(i.notebook_path) || str(i.path)
    const t = p ? place(p, cwd, folders, disk) : null
    if (t && t.where !== 'above') {
      if (EDIT_TOOLS.has(tool)) addWrite(acc, t, 'it would change a file in your keys folder')
      // A path that can't be told apart from the keys folder (`unknown`) is read as if it were in it.
      else if (t.unknown) addRead(acc, t, READ_WHY)
      else if (t.where === 'folder') acc.list = true
      else {
        let dir = false
        try {
          dir = !!disk.isDir?.(t.path)
        } catch {
          dir = false
        }
        if (dir) acc.list = true
        else addRead(acc, t, READ_WHY)
      }
    } else if (!t && p && !tidyPath(p, cwd) && mentions(p, folderShown, {})) {
      if (EDIT_TOOLS.has(tool)) addWrite(acc, null, 'it would change a file in your keys folder')
      else addBroad(acc, READ_WHY)
    }
  } else if (tool === 'Grep') {
    const p = str(i.path) || cwd
    const t = place(p, cwd, folders, disk)
    if (t) addRead(acc, t.where === 'above' ? { ...t, unknown: true } : t, SEARCH_WHY)
  } else if (SHELL_TOOLS.has(tool)) {
    shellStep(str(i.command), cwd, tool === 'PowerShell' ? 'win' : 'bash', { folders, folderShown, disk }, acc, 0)
  } else {
    const seen = new Set<string>()
    // Nested deeper than this, or past this many paths: still never skipped, the folder's name is looked
    // for in the text instead (no disk checks).
    const nameOnly = (v: unknown) => {
      let text = ''
      try {
        text = typeof v === 'string' ? v : (JSON.stringify(v) ?? '')
      } catch {
        text = String(v)
      }
      if (mentions(text.replace(/\\\\/g, '\\'), folderShown, {})) addBroad(acc, READ_WHY)
    }
    const scan = (v: unknown, key: string, depth: number) => {
      if (depth > MAX_SCAN_DEPTH) return nameOnly(v)
      if (typeof v === 'string') {
        if (seen.has(v) || !(PATH_KEY.test(key) || looksLikePath(v))) return
        if (seen.size >= MAX_SCAN_PATHS) return nameOnly(v)
        seen.add(v)
        const t = place(v, cwd, folders, disk)
        if (t && t.where !== 'above') addRead(acc, t, READ_WHY)
        else if (!t && mentions(v, folderShown, {})) addBroad(acc, READ_WHY)
      } else if (Array.isArray(v)) v.forEach((x) => scan(x, key, depth + 1))
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) scan(x, k, depth + 1)
    }
    for (const [k, v] of Object.entries(i)) scan(v, k, 0)
  }
  if (acc.writes.size || acc.writeWhy) return { kind: 'write', files: [...acc.writes.values()], why: acc.writeWhy ?? 'it would change your keys folder' }
  if (acc.broad) {
    // Only a harmless listing of a folder above it: incidental (see "A listing of a folder holding the keys folder").
    const incidental = acc.whys.size === 1 && acc.whys.has(PARENT_WHY) && !acc.reads.size && acc.parents.length > 0 && acc.parents.every((p) => p.harmless)
    return incidental ? { kind: 'broad', why: PARENT_WHY, incidental: { listed: acc.parents[0].listed } } : { kind: 'broad', why: acc.broad }
  }
  if (acc.reads.size) return { kind: 'read', files: [...acc.reads.values()] }
  if (acc.list) return { kind: 'list' }
  return { kind: 'none' }
}

// ---- Words (file names only, never what is in them) ----

// A key file as cards and Settings name it: its path inside the keys folder.
export function keyFileName(file: string, keysFolder: string): string {
  const f = tidyPath(file)
  const k = tidyPath(keysFolder)
  if (f && k && normPath(f) !== normPath(k) && covers(normPath(k) ?? '', normPath(f) ?? '')) return f.slice(k.replace(/\\+$/, '').length + 1)
  return (f ?? file).split(/[\\/]/).filter(Boolean).pop() ?? file
}

// The Details line on a key card: the step as written, with anything that looks like a key masked.
export function maskSecrets(text: string): string {
  return String(text ?? '')
    .slice(0, 2000)
    .replace(/\b(?=[A-Za-z0-9_\-]{20,})(?=[A-Za-z0-9_\-]*\d)(?=[A-Za-z0-9_\-]*[A-Za-z])[A-Za-z0-9_\-]+\b/g, '••••')
}
