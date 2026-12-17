// One Gemini helper run: a real `agy` session, through ACP (`agy acp`, agyAcpCore.ts), or, when ACP
// can't start, agy's headless mode (`agy -p --output-format stream-json`) as the fallback. Starts,
// streams, answers agy's permission asks through the person's own Allow card (passed in), finishes,
// and resumes the same session later. Electron-free: the processes and the card are passed in
// (tests/googleAgyWorker.test.mjs drives a fake agy). The Electron side is src/main/geminiWorker.ts.
//
// Never: an automatic "always allow", a paid-credit Yes (any ask that would buy credits is answered no
// and told to the person), a model-only proxy (every turn is agy's own agent loop in the work folder).

import { ACP_PROTOCOL_VERSION, acpClient, acpOddAsk, acpPaidAsk, AcpError, type AcpModes, type AcpPermissionAnswer, type AcpPermissionAsk, type AcpProcess, type AcpUpdate } from './agyAcpCore'
import fs from 'node:fs'
import path from 'node:path'
import { agyProblem, agyProblemWords, type AgyRun } from '../shared/googleAgy'

// ---- One step agy asks about: what it is, Evani.App's own checks, then the person's own card ----

// The step kinds ACP names that Evani.App can show and check. Any other kind (think, other, a new one) is answered
// no with no card (review 4 H1): a card for a step nobody can read could be an offer.
export const GEMINI_STEP_KINDS = ['execute', 'edit', 'delete', 'move', 'read', 'search', 'fetch'] as const

// The words the person and the helper get when a step is refused before any card.
export const GEMINI_MONEY_REFUSAL = 'Google’s tool asked about a step that mentions credits, plans, limits or paid use. Evani.App said no without a card: Gemini helpers only ever use your plan’s own allowance, and nothing is bought.'

// agy's ask, read in full (security review 5 M2, review 6 N1): what the card shows and what Evani.App's checks see is
// everything agy will act on. The command, files or addresses come only from agy's own input, the step's locations and
// its content (diffs, links), never from its title (the model's words, not what runs: review 4 H2). Every field of the
// input is read, nested at any depth and in lists: each path or address in it is checked and shown, and a field the
// reader can't classify refuses the step with no card (fail closed). In detail:
//   - a command: only the keys below; any other non-empty part (args, argv, env, stdin, shell, ...) is refused, as are two
//     commands that disagree. Its working folder is read, where it really is (folder links followed), and must be inside
//     the project; the checks run in it. Files its step names (locations, diffs) are checked and shown too.
//   - a file step: every path it names, under any path-like key at any depth (path, file_path, DestinationPath, dir_path,
//     edits[].file_path, ...), every location and every link or diff in its content, and a search's folder in a pattern;
//     each checked as written and where it really leads, all shown; an edit naming more than one file is refused.
//   - a fetch: every address (url, uri, urls[], and any address written in its prompt), each http(s), checked and shown;
//     any other part (method, body, headers, ...) is refused.
//   - a path starting with ~, holding %VAR%, $VAR or %XX, a Windows name ending in a dot or space, an 8.3 short name or a
//     stream (file.txt:x): refused (agy could read it differently from the card).
//   - agy's own and other agents' settings and sign-in places (also as the working folder), and starting agy or another
//     agent's CLI: refused.
export interface GeminiCheck {
  tool: string
  input: Record<string, unknown>
}
export interface GeminiStep extends GeminiCheck {
  cwd: string // where it runs, really (the hooks' cwd)
  checks: GeminiCheck[] // each checked by Evani.App's hooks before the card
}

// Field names, compared lower-case with only letters and digits (DestinationPath, destination_path, destination-path).
const keyOf = (k: string): string => k.toLowerCase().replace(/[^a-z0-9]/g, '')
// A command's parts (review 7 R2: Gemini CLI's names and Antigravity's own, CommandLine, Cwd, SafeToAutoRun,
// WaitMsBeforeAsync). The command itself; its working folder (Gemini CLI's shell tool calls it dir_path); and settings
// that name nothing it touches, each a plain value (SafeToAutoRun is agy's own hint and changes nothing: every step still
// waits for the person's click). Any other part refuses the command.
const EXEC_COMMAND_KEYS = new Set(['command', 'cmd', 'commandline'])
const EXEC_SETTING_KEYS = new Set(['description', 'timeout', 'timeoutms', 'safetoautorun', 'waitmsbeforeasync'])
// A step's working folder; a command's may also be named dir_path (for a file step, dir_path is the folder it reads).
const CWD_KEYS = new Set(['cwd', 'workdir', 'workingdirectory', 'directory', 'dir'])
const EXEC_CWD_KEYS = new Set([...CWD_KEYS, 'dirpath'])
// A file or folder the step touches.
const PATH_KEYS = new Set(['path', 'paths', 'file', 'files', 'filepath', 'filepaths', 'abspath', 'absolutepath', 'absolutepaths', 'target', 'targets', 'targetfile', 'targetpath', 'targetfolder', 'dest', 'destination', 'destinationpath', 'destinationfile', 'destpath', 'to', 'topath', 'newpath', 'newfile', 'newfilepath', 'source', 'sources', 'sourcepath', 'sourcefile', 'src', 'from', 'frompath', 'oldpath', 'oldfile', 'oldfilepath', 'filename', 'filenames', 'folder', 'folderpath', 'location', 'locations', 'dirpath', 'directorypath', 'searchpath', 'searchdirectory', 'searchdir', 'root', 'rootpath', 'rootdir', 'output', 'outputpath', 'outputfile', 'outfile', 'out', 'uri', 'uris', 'url', 'urls', 'cwd', 'workdir', 'workingdirectory', 'directory', 'dir'])
// Words and settings of a step that name nothing it touches (the text it writes, what it looks for, how much).
const TEXT_KEYS = new Set(['description', 'title', 'explanation', 'reason', 'summary', 'instruction', 'instructions', 'timeout', 'timeoutms', 'offset', 'limit', 'line', 'lines', 'startline', 'endline', 'start', 'end', 'encoding', 'language', 'oldstring', 'newstring', 'oldtext', 'newtext', 'content', 'contents', 'text', 'codecontent', 'newcontent', 'oldcontent', 'targetcontent', 'replacementcontent', 'replacement', 'expectedreplacements', 'replaceall', 'allowmultiple', 'emptyfile', 'overwrite', 'query', 'regex', 'isregex', 'casesensitive', 'caseinsensitive', 'ignorecase', 'respectgitignore', 'respectgeminiignore', 'usedefaultexcludes', 'recursive', 'maxresults', 'maxdepth', 'matchperline', 'extensions', 'type', 'fixedstrings', 'multiline', 'contextlines', 'beforecontext', 'aftercontext', 'headlimit', 'outputmode'])
// Patterns: a search's own words, unless one starts with a folder (C:/data/**, ../x/*.ts): then that folder is a path.
const PATTERN_KEYS = new Set(['pattern', 'patterns', 'include', 'includes', 'exclude', 'excludes', 'glob', 'globs', 'filepattern', 'ignore', 'ignores', 'filter'])
const FETCH_KEYS = new Set(['url', 'uri', 'urls', 'prompt', 'description', 'title', 'format', 'timeout', 'timeoutms'])
const MAX_PATHS = 20
const MAX_NODES = 5000
// agy's own, and other agents', settings and sign-in folders, and their programs (review 5 L1).
export const AGENT_PLACE = /(?:^|[\\/])(?:\.gemini|\.antigravity|antigravity|\.agy|agy|\.claude|\.codex|\.openai)(?:[\\/]|$)/i
// The same places named in a command: also after a space, quote, = or ( (review 6 N2: `Set-Content .gemini/settings.json`).
export const AGENT_PLACE_IN_COMMAND = /(?:^|[\s"'=(`\\/])(?:\.gemini|\.antigravity|\.agy|\.claude|\.codex|\.openai)\.?(?=[\\/\s"'`;)|]|$)/i
export const AGENT_CLI =
  /(?:^|[;&|(`{\n]|\s(?:-c|\/c|-Command|-File|--)\b|\b(?:npx|bunx|dlx|call|start|exec|node|pnpm|yarn|uvx|pipx|wsl|bash|sh|pwsh|powershell|cmd)\b)\s*(?:\/b\s+)?["'&]?\s*(?:[\w.:~%$\\/-]*[\\/])?(?:agy|gemini|antigravity|claude|codex)(?:\.exe|\.cmd|\.ps1|\.bat|\.mjs|\.js)?["']?(?=$|[\s;&|)`'"}])|@google\/gemini-cli|@anthropic-ai\/claude-code|@openai\/codex/i

const nonEmpty = (v: unknown): boolean => v !== undefined && v !== null && v !== '' && v !== false && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v as object).length)

// Where a path really is on the disk: the nearest folder that exists, with its links and short names followed, and the
// rest as written. A minimal stand-in for the data guard's realPathOf (branch fix/data-guard-real-paths, in re-review and
// not merged when this was written): once that merges, this can use it. A path the disk can't place stays as written.
export function realPathNear(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== process.platform) return p
  const P = platform === 'win32' ? path.win32 : path.posix
  let cur = p
  const rest: string[] = []
  for (let i = 0; i < 256; i++) {
    try {
      const real = fs.realpathSync.native(cur)
      return rest.length ? P.join(real, ...rest.reverse()) : real
    } catch {
      // Not there (yet): try its folder.
    }
    const up = P.dirname(cur)
    if (up === cur) return p
    rest.push(P.basename(cur))
    cur = up
  }
  return p
}

// A path as agy wrote it, made a full path, or unread when agy could read it differently from the card (review 6 N2).
function pathOf(raw: string, base: string, platform: NodeJS.Platform): { path: string } | { unread: true } {
  const P = platform === 'win32' ? path.win32 : path.posix
  let s = raw
  if (!s.trim() || s.includes('\0')) return { unread: true }
  if (/^file:/i.test(s)) {
    let u: URL
    try {
      u = new URL(s)
      s = decodeURIComponent(u.pathname)
    } catch {
      return { unread: true }
    }
    const host = u.hostname && u.hostname !== 'localhost' ? u.hostname : ''
    if (platform === 'win32') s = host ? `\\\\${host}${s.replace(/\//g, '\\')}` : s.replace(/^\/([a-z]:)/i, '$1').replace(/\//g, '\\')
    else if (host) return { unread: true }
    if (!s.trim() || s.includes('\0')) return { unread: true }
  } else if (/^[a-z][a-z0-9+.-]+:/i.test(s)) return { unread: true } // another kind of address (http:, data:, ...)
  if (/^~|%[A-Za-z_][\w()]*%|%[0-9A-Fa-f]{2}|\$(?:env:|\{|\(|[A-Za-z_]\w*[\\/])/.test(s)) return { unread: true }
  if (platform === 'win32') {
    const segs = s.replace(/^(?:[\\/]{2}[?.][\\/])?(?:[a-z]:)?/i, '').split(/[\\/]+/)
    if (segs.some((g) => g !== '.' && g !== '..' && (/[. ]$/.test(g) || /~\d+(?:\.|$)/.test(g) || g.includes(':')))) return { unread: true }
  }
  return { path: P.resolve(base, s) }
}

// A glob's folder part when it starts with one (absolute, a parent folder, a home or variable form); else null.
function patternFolder(pat: string): string | null {
  if (!/^(?:[a-z]:|[\\/]|~|\.\.(?:[\\/]|$)|file:|%|\$)/i.test(pat) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(pat)) return null
  const cut = pat.search(/[*?[{]/)
  const head = cut < 0 ? pat : pat.slice(0, cut)
  return head.replace(/[^\\/]*$/, '') || head || pat
}

// A pattern's alternatives: each {a,b} brace choice, and each comma-separated part, read as a pattern of its own (review 7
// R3: `{C:/data,src}/**` searches C:/data too). Null when there are more than 64 (unread: refused).
const PATTERN_ALTERNATIVES_MAX = 64
function patternAlternatives(pat: string): string[] | null {
  const out: string[] = []
  const todo = [pat]
  for (let n = 0; todo.length; n++) {
    if (n > 4 * PATTERN_ALTERNATIVES_MAX) return null
    const p = todo.pop()!
    // The first brace pair (its own nested pairs inside), split at its top-level commas.
    const open = p.indexOf('{')
    let close = -1
    let depth = 0
    const cuts: number[] = []
    for (let i = open; open >= 0 && i < p.length; i++) {
      if (p[i] === '{') depth++
      else if (p[i] === '}' && --depth === 0) {
        close = i
        break
      } else if (p[i] === ',' && depth === 1) cuts.push(i)
    }
    if (open < 0 || close < 0) {
      // No (whole) brace pair: its comma-separated parts.
      for (const part of p.split(',')) if (part.trim()) out.push(part.trim())
    } else {
      const bounds = [open, ...cuts, close]
      for (let j = 0; j + 1 < bounds.length; j++) todo.push(p.slice(0, open) + p.slice(bounds[j] + 1, bounds[j + 1]) + p.slice(close + 1))
    }
    if (out.length + todo.length > PATTERN_ALTERNATIVES_MAX) return null
  }
  return out
}
// The folders a pattern's alternatives start with (none: it searches agy's working folder). Null: unread.
function patternFolders(pat: string): string[] | null {
  const alts = patternAlternatives(pat)
  if (!alts) return null
  return [...new Set(alts.map(patternFolder).filter((f): f is string => !!f))]
}

// The addresses written in a fetch's prompt (Gemini CLI's web fetch names them only there).
const ADDRESS_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\]]+|\bfile:[^\s"'<>`)\]]+|\bwww\.[^\s"'<>`)\]]+/gi

export function geminiPermissionTool(ask: AcpPermissionAsk, projectPath: string, platform: NodeJS.Platform = process.platform, realOf: (p: string) => string = (p) => realPathNear(p, platform)): GeminiStep | { refuse: string } {
  const P = platform === 'win32' ? path.win32 : path.posix
  const rawAny = ask.rawInput
  if (rawAny !== undefined && rawAny !== null && (typeof rawAny !== 'object' || Array.isArray(rawAny))) return { refuse: unreadWords(ask) }
  const unread = { refuse: unreadWords(ask) }
  // Content agy sent more of than Evani.App reads (over 200 blocks): refused (review 6 N1).
  if (ask.overflow) return unread
  const raw = (rawAny ?? {}) as Record<string, unknown>
  const title = ask.title.slice(0, 300)
  const root = P.resolve(projectPath)
  const realRoot = realOf(root)
  const within = (base: string, f: string): boolean => {
    const rel = P.relative(base, f)
    return rel === '' || (!rel.startsWith('..') && !P.isAbsolute(rel))
  }
  const placeRefusal = `Google’s tool wanted a step that touches its own or another AI tool’s settings, sign-in or program (“${title.slice(0, 80)}”), so Evani.App said no without asking you.`
  // The working folder: one, readable, inside the project where it really is (folder links followed), never agy's own.
  const cwdKeys = ask.toolKind === 'execute' ? EXEC_CWD_KEYS : CWD_KEYS
  const isCwdKey = (k: string): boolean => cwdKeys.has(keyOf(k))
  const cwds = Object.keys(raw).filter(isCwdKey).map((k) => raw[k]).filter(nonEmpty)
  if (cwds.some((c) => typeof c !== 'string')) return unread
  // A working folder holding $ and a letter anywhere ($HOME, $PWD): a shell could read it as somewhere else (review 7 I1).
  if ((cwds as string[]).some((c) => /\$[A-Za-z_]/.test(c))) return unread
  const cwdOf = (cwds as string[]).map((c) => pathOf(c, root, platform))
  const cwdPaths: string[] = []
  for (const c of cwdOf) {
    if ('unread' in c) return unread
    cwdPaths.push(c.path)
  }
  const cwdSet = new Set(cwdPaths)
  if (cwdSet.size > 1) return { refuse: `Google’s tool named two different working folders for one step (“${title.slice(0, 80)}”), so Evani.App said no without asking you.` }
  const cwdWritten = cwdSet.size ? [...cwdSet][0] : root
  const cwd = cwdWritten === root ? realRoot : realOf(cwdWritten)
  if (!within(root, cwdWritten) || !within(realRoot, cwd)) return { refuse: `Google’s tool wanted to run a step in ${cwd}, outside this project, so Evani.App said no without asking you.` }
  if (AGENT_PLACE.test(cwdWritten) || AGENT_PLACE.test(cwd)) return { refuse: placeRefusal }
  const where = cwdWritten === root ? '' : ` (in ${cwdWritten}${cwd !== cwdWritten ? `, really ${cwd}` : ''})`

  // Every file a step names, as written and where it really leads: what the checks see and the card shows.
  const fileList = (named: string[]): { shown: string[]; checked: string[]; real: string[] } | { refuse: string } => {
    const shown: string[] = []
    const checked: string[] = []
    const real: string[] = []
    for (const n of named) {
      const r = pathOf(n, cwd, platform)
      if ('unread' in r) return unread
      const at = realOf(r.path)
      shown.push(at === r.path ? r.path : `${r.path} (really ${at})`)
      checked.push(r.path, at)
      real.push(at)
    }
    const out = { shown: [...new Set(shown)], checked: [...new Set(checked)], real: [...new Set(real)] }
    if (out.shown.length > MAX_PATHS) return { refuse: `Google’s tool named more files than Evani.App can show on one card (${out.shown.length}), so it said no without asking you.` }
    if (out.checked.some((f) => AGENT_PLACE.test(f))) return { refuse: placeRefusal }
    return out
  }

  switch (ask.toolKind) {
    case 'execute': {
      const extra = Object.keys(raw).filter((k) => !EXEC_COMMAND_KEYS.has(keyOf(k)) && !EXEC_SETTING_KEYS.has(keyOf(k)) && !isCwdKey(k) && nonEmpty(raw[k]))
      if (extra.length) return { refuse: `Google’s tool gave this command parts Evani.App can’t check (${extra.slice(0, 5).join(', ')}), so it said no without asking you.` }
      // A setting is a plain value; an object or list there could carry more than the card shows.
      if (Object.keys(raw).some((k) => EXEC_SETTING_KEYS.has(keyOf(k)) && raw[k] !== null && typeof raw[k] === 'object')) return unread
      const said = Object.keys(raw).filter((k) => EXEC_COMMAND_KEYS.has(keyOf(k))).map((k) => raw[k]).filter(nonEmpty)
      if (!said.length || said.some((c) => typeof c !== 'string' || !c.trim() || c.includes('\0'))) return unread
      if (new Set(said).size > 1) return { refuse: `Google’s tool gave two different commands for one step (“${title.slice(0, 80)}”), so Evani.App said no without asking you.` }
      const command = said[0] as string
      if (AGENT_CLI.test(command) || AGENT_PLACE.test(command) || AGENT_PLACE_IN_COMMAND.test(command)) return { refuse: placeRefusal }
      // Files the step's locations or diffs name: checked and shown with it.
      const locs = (ask.locations ?? []).filter(nonEmpty)
      if (locs.some((l) => typeof l !== 'string')) return unread
      const files = fileList(locs as string[])
      if ('refuse' in files) return files
      const touches = files.shown.length ? ` (touches ${files.shown.join(', ')})` : ''
      const input = { command, description: `Gemini: ${title}${where}${touches}` }
      const tool = platform === 'win32' ? 'PowerShell' : 'Bash'
      return { tool, input, cwd, checks: [{ tool: 'PowerShell', input }, { tool: 'Bash', input }, ...files.checked.map((f) => ({ tool: 'Edit', input: { file_path: f } }))] }
    }
    case 'edit':
    case 'delete':
    case 'move':
    case 'read':
    case 'search': {
      const named: unknown[] = []
      const unknown: string[] = []
      let nodes = 0
      let tooBig = false
      // One field: a path, words, a pattern, or a group of fields (walked into). Anything else is a part the reader
      // can't classify, and the step is refused.
      const visit = (k: string, v: unknown, depth: number): void => {
        if (++nodes > MAX_NODES || depth > 32) {
          tooBig = true
          return
        }
        if (!nonEmpty(v)) return
        if (depth === 0 && isCwdKey(k)) return // the working folder, read above
        const nk = keyOf(k)
        const items = Array.isArray(v) ? v : [v]
        if (PATH_KEYS.has(nk)) {
          for (const x of items) {
            if (x && typeof x === 'object' && !Array.isArray(x)) walk(x as Record<string, unknown>, depth + 1)
            else if (nonEmpty(x)) named.push(x) // not text: unread below
          }
        } else if (PATTERN_KEYS.has(nk)) {
          for (const x of items) {
            if (typeof x !== 'string') {
              if (nonEmpty(x)) named.push(x)
            } else {
              const folders = patternFolders(x)
              if (folders === null) tooBig = true
              else named.push(...folders)
            }
          }
        } else if (TEXT_KEYS.has(nk)) {
          // Words, or a group of fields under a words key (content: [blocks], instruction: {...}): each field of the group
          // is read in its own right (review 7 R2: not the same value again until the depth cap).
          for (const x of items) {
            if (Array.isArray(x)) visit(k, x, depth + 1)
            else if (x && typeof x === 'object') walk(x as Record<string, unknown>, depth + 1)
          }
        } else if (Array.isArray(v)) {
          for (const x of v) {
            if (x && typeof x === 'object') visit(k, x, depth + 1)
            else if (nonEmpty(x)) unknown.push(k)
          }
        } else if (v && typeof v === 'object') walk(v as Record<string, unknown>, depth + 1)
        else unknown.push(k)
      }
      const walk = (o: Record<string, unknown>, depth: number): void => {
        for (const [k, v] of Object.entries(o)) visit(k, v, depth)
      }
      walk(raw, 0)
      if (tooBig) return unread
      if (unknown.length) return { refuse: `Google’s tool gave this step parts Evani.App can’t check (${[...new Set(unknown)].slice(0, 5).join(', ')}), so it said no without asking you.` }
      named.push(...(ask.locations ?? []))
      const all = named.filter(nonEmpty)
      if (all.some((f) => typeof f !== 'string')) return unread
      // A search that names no folder searches agy's working folder: every field of it was read above, so none is hidden.
      const list = !all.length && ask.toolKind === 'search' ? [cwdWritten] : (all as string[])
      if (!list.length) return unread
      const files = fileList(list)
      if ('refuse' in files) return files
      if (ask.toolKind === 'edit' && files.real.length > 1) return { refuse: `Google’s tool named ${files.real.length} different files for one edit (“${title.slice(0, 80)}”), so Evani.App said no without asking you.` }
      const writes = ask.toolKind !== 'read' && ask.toolKind !== 'search'
      const tool = writes ? 'Edit' : 'Read'
      const shownList = files.shown.length > 1 || files.shown[0] !== files.real[0] ? `: ${files.shown.join(', ')}` : ''
      return {
        tool,
        input: { file_path: files.real[0], ...(files.real.length > 1 ? { all_files: files.real } : {}), description: `Gemini (${ask.toolKind}): ${title}${shownList}${where}` },
        cwd,
        checks: files.checked.map((f) => ({ tool, input: { file_path: f } }))
      }
    }
    case 'fetch': {
      const extra = Object.keys(raw).filter((k) => !FETCH_KEYS.has(keyOf(k)) && nonEmpty(raw[k]))
      if (extra.length) return { refuse: `Google’s tool gave this fetch parts Evani.App can’t check (${extra.slice(0, 5).join(', ')}), so it said no without asking you.` }
      const said: unknown[] = []
      for (const [k, v] of Object.entries(raw)) {
        if (!nonEmpty(v)) continue
        const nk = keyOf(k)
        if (nk === 'url' || nk === 'uri' || nk === 'urls') said.push(...(Array.isArray(v) ? v : [v]))
        else if (nk === 'prompt' || nk === 'description' || nk === 'title' || nk === 'format') {
          if (typeof v !== 'string') return unread
          if (nk === 'prompt') said.push(...(v.match(ADDRESS_IN_TEXT) ?? []))
        } else if (typeof v !== 'number') return unread // a timeout
      }
      said.push(...(ask.locations ?? []))
      const urls = said.filter(nonEmpty)
      if (!urls.length || urls.some((u) => typeof u !== 'string')) return unread
      const list = [...new Set((urls as string[]).map((u) => u.trim().replace(/[.,;:!?]+$/, '')).map((u) => (/^www\./i.test(u) ? `https://${u}` : u)))]
      for (const u of list) {
        let parsed: URL
        try {
          parsed = new URL(u)
        } catch {
          return unread
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { refuse: `Google’s tool wanted to fetch ${u.slice(0, 120)}, which isn’t a web address, so Evani.App said no without asking you.` }
      }
      if (list.length > MAX_PATHS) return { refuse: `Google’s tool named more addresses than Evani.App can show on one card (${list.length}), so it said no without asking you.` }
      const input = { url: list[0], prompt: `${title}${list.length > 1 ? `: ${list.join(', ')}` : ''}` }
      return { tool: 'WebFetch', input, cwd, checks: list.map((url) => ({ tool: 'WebFetch', input: { url, prompt: title } })) }
    }
    default:
      return { refuse: `Google’s tool asked about a step of a kind Evani.App can’t check (“${title.slice(0, 80)}”), so it said no without asking you.` }
  }
}
const unreadWords = (ask: AcpPermissionAsk): string => `Google’s tool didn’t say exactly what this step would do (“${ask.title.slice(0, 80)}”), so Evani.App said no without asking you.`

export interface GeminiStepDeps {
  projectPath: string
  // Evani.App's own checks on a step, the ones every Claude and OpenAI helper's step passes (never closing Evani.App,
  // never deleting through a link, its data and keys, browsers, CEO mode's money block, the safety list, ...), run in
  // the step's own working folder: a refusal's words, or null. A command is checked as both shells' step.
  guard(tool: string, input: Record<string, unknown>, cwd: string): Promise<string | null>
  // The person's own Allow card (only their own click allows: the run is ask-first). null: nobody to ask.
  card(tool: string, input: Record<string, unknown>, askId: string): Promise<AcpPermissionAnswer> | null
  // Nobody is there to answer for real, read again at every step: CEO mode, away mode or Burn mode (review 4 M2, review
  // 5 M3). Its words, or null.
  unattended(): string | null
  // Stops the helper (its turn is cancelled): called when it is found running unattended.
  stopRun?(): void
  // A new id for this one ask, never reused (review 4 M4): the card ledger keys answers by it.
  nextAskId(): string
  onRefused?(why: string): void
}

// The ids of one run's asks: the run's own id and a count, never agy's toolCallId (unique only within one agy session),
// so an Allow kept for one ask (permissionDedupeCore.ts, 10 minutes) never answers another run's or another step's.
export function geminiAskIds(runId: string): () => string {
  let n = 0
  return () => `gemini-${runId}-${++n}`
}

// Money and odd asks never get here (runGemini answers them no first). The order: read the step, nobody there, Evani.App's
// checks on every part of it, then the card; any failure is no.
export async function geminiStepAnswer(ask: AcpPermissionAsk, d: GeminiStepDeps, platform: NodeJS.Platform = process.platform): Promise<AcpPermissionAnswer> {
  const refused = (why: string): AcpPermissionAnswer => {
    d.onRefused?.(why)
    return 'deny'
  }
  try {
    const step = geminiPermissionTool(ask, d.projectPath, platform)
    if ('refuse' in step) return refused(step.refuse)
    const away = d.unattended()
    if (away) {
      d.stopRun?.()
      return refused(away)
    }
    for (const c of step.checks) {
      const why = await d.guard(c.tool, c.input, step.cwd)
      if (why) return refused(why)
    }
    const answer = d.card(step.tool, step.input, d.nextAskId())
    if (!answer) return refused('Evani.App’s chat for this project isn’t running, so nobody could be asked: the step was refused.')
    return (await answer) === 'allow' ? 'allow' : 'deny'
  } catch (e) {
    return refused(`Evani.App couldn’t check this step (${(e as Error)?.message ?? 'an error'}), so it was refused.`)
  }
}

// agy's own asking mode (review 4 L1): a mode that approves steps by itself would never send a permission ask. Pick
// one that asks (its "default"), or say why the helper can't run. No modes reported: nothing to set.
const SELF_APPROVING = /auto|yolo|accept|bypass|always|trust|skip|unattended|agent[-_ ]?mode/i
const ASKING = /^(?:default|ask|ask[-_ ]?(?:first|every(?:time)?)|normal|manual|standard)$/i
export function geminiModePick(modes: AcpModes | undefined): { set?: string; refuse?: string } {
  if (!modes) return {}
  const asking = modes.available.find((m) => ASKING.test(m.id) || ASKING.test(m.name))
  const cur = modes.current ?? ''
  if (asking && cur === asking.id) return {}
  if (asking) return { set: asking.id }
  if (cur && !SELF_APPROVING.test(`${cur} ${modes.available.find((m) => m.id === cur)?.name ?? ''}`)) return {}
  return { refuse: `Google’s tool is set to approve its own steps (${cur || 'its mode can’t be read'}) and offers no mode that asks first, so the Gemini helper wasn’t run. Set agy back to its default mode, then start it again.` }
}

export interface GeminiRunDeps {
  startAcp(): AcpProcess // `agy acp` in the work folder (stdin is the protocol, so it stays open; closed at the end)
  runHeadless(args: string[], onLine: (line: string) => void, signal: AbortSignal): Promise<AgyRun> // `agy -p ...`, stdin closed, its own time limit; the signal stops it
  // The headless fallback only on the person's own OK (review 4 L2): there agy decides its permissions itself and
  // Evani.App can't check its steps. Not given, or no: the run ends with plain words instead.
  confirmHeadless?(why: string): Promise<boolean>
  askPermission(ask: AcpPermissionAsk, signal: AbortSignal): Promise<AcpPermissionAnswer> // Evani.App's checks, then the person's Allow card (geminiStepAnswer)
  onUpdate(u: AcpUpdate | { kind: 'note'; text: string }): void
  // Nobody there for real (away, Burn or CEO mode), read again as agy starts each step and before the headless fallback
  // (review 6 N6): its words stop the helper there, not only at its next permission ask. null: carry on.
  unattended?(): string | null
  timeoutMs?: number // the whole run (default 2 hours)
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
}

export interface GeminiResume {
  via: 'acp' | 'headless'
  sessionId: string // the ACP session or the headless conversation id
}

export interface GeminiRunInput {
  cwd: string
  prompt: string
  model?: string
  resume?: GeminiResume
}

export interface GeminiRunResult {
  via: 'acp' | 'headless'
  sessionId?: string
  report: string
  stopReason?: string
  failed?: string
  limit?: boolean
  paidRefused?: boolean
  stopped?: boolean
}

export const GEMINI_RUN_TIMEOUT_MS = 2 * 60 * 60_000
export const HEADLESS_PRINT_TIMEOUT = '110m'
// A brief longer than this can't go on a Windows command line: the headless fallback refuses it.
export const HEADLESS_MAX_PROMPT = 24_000

const limitError = (e: unknown): boolean => {
  const m = e instanceof AcpError ? `${e.code ?? ''} ${e.message}` : String((e as Error)?.message ?? e)
  return /\b429\b|RESOURCE_EXHAUSTED|quota|rate.?limit|usage limit/i.test(m)
}
const authError = (e: unknown): boolean => /authentication required|not signed in|unauthenticated|login required/i.test(String((e as Error)?.message ?? e))

// The headless command (fallback): stream-json out, a print time limit, the person's model, the same
// conversation again on a resume. The brief goes as one argument; stdin stays closed.
export function headlessArgs(prompt: string, o: { model?: string; conversation?: string } = {}): string[] {
  // The brief always starts with "Brief:", so nothing the person or the orchestrator wrote begins the argument: never a
  // flag, one of agy's own "/" commands, or its "!" and "@" forms (review 4 L3; agyArgsAllowed checks it too).
  return ['-p', `Brief:\n${prompt}`, '--output-format', 'stream-json', '--print-timeout', HEADLESS_PRINT_TIMEOUT, ...(o.model ? ['--model', o.model] : []), ...(o.conversation ? ['--conversation', o.conversation] : [])]
}

// One stream-json line: init (its conversation id), step_update (text or a tool step), result.
export function headlessEvent(line: string): { conversation?: string; text?: string; tool?: string; result?: { status?: string; text?: string } } | null {
  let e: any
  try {
    e = JSON.parse(line)
  } catch {
    return null
  }
  if (!e || typeof e !== 'object') return null
  const conv = typeof e.conversation_id === 'string' ? e.conversation_id : typeof e.result?.conversation_id === 'string' ? e.result.conversation_id : undefined
  if (e.event === 'init') return { ...(conv ? { conversation: conv } : {}) }
  if (e.event === 'step_update') {
    if (typeof e.text === 'string' && (!e.step_type || e.step_type === 'text')) return { text: e.text }
    if (e.step_type === 'tool') return { tool: String(e.tool_name ?? 'a tool') }
    return {}
  }
  if (e.event === 'result') return { ...(conv ? { conversation: conv } : {}), result: { status: e.result?.status, text: typeof e.result?.text === 'string' ? e.result.text : typeof e.result?.response === 'string' ? e.result.response : undefined } }
  return null
}

export function runGemini(d: GeminiRunDeps, input: GeminiRunInput): { done: Promise<GeminiRunResult>; stop(): void } {
  let stopNow: () => void = () => {}
  let stoppedByPerson = false
  function stop(): void {
    if (stoppedByPerson) return
    stoppedByPerson = true
    stopNow()
  }
  // Away, Burn or CEO mode came on while it runs: stopped at the step agy starts (review 6 N6). A check that throws stops it.
  let awayWhy: string | null = null
  const nobodyNow = (): string | null => {
    if (awayWhy || !d.unattended) return awayWhy
    try {
      awayWhy = d.unattended()
    } catch {
      awayWhy = 'Evani.App couldn’t tell whether you are there, so the Gemini helper was stopped.'
    }
    if (awayWhy) {
      d.onUpdate({ kind: 'note', text: awayWhy })
      stop()
    }
    return awayWhy
  }
  const done = (async (): Promise<GeminiRunResult> => {
    if (input.resume?.via === 'headless') {
      // Carrying on in headless mode, where agy decides its own permissions: only with someone there and on the
      // person's own OK, as for the fallback below (review 7 I4).
      const why = 'This helper ran in agy’s headless mode before, as Google’s ACP channel didn’t start.'
      if (nobodyNow()) return { via: 'headless', report: '', failed: `${why} ${awayWhy}` }
      const ok = d.confirmHeadless ? await d.confirmHeadless(why).catch(() => false) : false
      if (!ok || stoppedByPerson || nobodyNow()) return { via: 'headless', report: '', ...(awayWhy ? { failed: `${why} ${awayWhy}` } : stoppedByPerson ? { stopped: true } : { failed: `${why} Evani.App didn’t carry it on there, because you didn’t allow it.` }) }
      return headless(input.resume.sessionId)
    }
    const acp = await viaAcp()
    if (acp.fallback) {
      if (stoppedByPerson) return { via: 'acp', report: '', stopped: true }
      const why = `Google’s ACP channel didn’t start (${acp.fallback}).`
      const gone = nobodyNow()
      if (gone) return { via: 'acp', report: '', failed: `${why} ${gone}` }
      const ok = d.confirmHeadless ? await d.confirmHeadless(why).catch(() => false) : false
      if (!ok || stoppedByPerson || nobodyNow()) return { via: 'acp', report: '', ...(awayWhy ? { failed: `${why} ${awayWhy}` } : stoppedByPerson ? { stopped: true } : { failed: `${why} Evani.App didn’t run agy’s headless mode instead, where agy decides its own permissions, because you didn’t allow it. Update Google’s tool, then start the helper again.` }) }
      d.onUpdate({ kind: 'note', text: `${why} Running agy’s headless mode instead, as you allowed (agy decides its own permissions there).` })
      return headless()
    }
    return acp.result!
  })()

  async function viaAcp(): Promise<{ result?: GeminiRunResult; fallback?: string }> {
    let proc: AcpProcess
    try {
      proc = d.startAcp()
    } catch (e) {
      return { fallback: (e as Error).message }
    }
    let report = ''
    let paidRefused = false
    let sessionId: string | undefined
    const client = acpClient(
      proc,
      {
        onUpdate: (u) => {
          if (u.kind === 'text') report = (report + u.text).slice(-20_000)
          d.onUpdate(u)
          if (u.kind === 'tool' || u.kind === 'plan') nobodyNow()
        },
        onPermission: async (ask, signal) => {
          // Money, by meaning, and any option ACP doesn't define: no, with no card (review 4 H1).
          if (acpPaidAsk(ask) || acpOddAsk(ask)) {
            paidRefused = true
            d.onUpdate({ kind: 'note', text: GEMINI_MONEY_REFUSAL })
            return 'deny'
          }
          return d.askPermission(ask, signal)
        }
      },
      { timeoutMs: 60_000 }
    )
    let timer: unknown = null
    let forceClose: unknown = null
    const cancelTurn = () => {
      // Only a live prompt can acknowledge session/cancel. During startup
      // close immediately so a late handshake cannot dispatch a new prompt.
      if (!sessionId || timer === null) return client.close()
      if (forceClose !== null) return
      client.cancel(sessionId)
      forceClose = d.setTimeout(() => client.close(), 3000)
    }
    stopNow = cancelTurn
    const end = (r: GeminiRunResult): { result: GeminiRunResult } => {
      if (timer !== null) d.clearTimeout(timer)
      if (forceClose !== null) d.clearTimeout(forceClose)
      stopNow = () => {}
      client.close()
      return { result: { ...r, ...(awayWhy ? { failed: awayWhy } : {}), ...(paidRefused ? { paidRefused: true } : {}), ...(stoppedByPerson && !awayWhy ? { stopped: true } : {}) } }
    }
    try {
      const init = await client.initialize()
      if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
        client.close()
        return { fallback: `it speaks protocol version ${init.protocolVersion}` }
      }
      if (input.resume) {
        if (!init.loadSession) return end({ via: 'acp', report: '', failed: 'This agy can’t carry on an earlier session over ACP. Update Google’s tool, or start the helper fresh.' })
        await client.loadSession(input.resume.sessionId, input.cwd)
        sessionId = input.resume.sessionId
      } else {
        const s = await client.newSession(input.cwd)
        sessionId = s.sessionId
        // agy asks before its steps, or the helper doesn't run (review 4 L1).
        const mode = geminiModePick(s.modes)
        if (mode.set && !(await client.setMode(sessionId, mode.set))) return end({ via: 'acp', sessionId, report: '', failed: `Evani.App couldn’t set Google’s tool to ask before its steps (mode ${mode.set}), so the Gemini helper wasn’t run.` })
        if (mode.refuse) return end({ via: 'acp', sessionId, report: '', failed: mode.refuse })
        if (input.model && input.model !== s.currentModel) {
          if (s.models.length && !s.models.includes(input.model)) return end({ via: 'acp', sessionId, report: '', failed: `Google doesn’t offer ${input.model} on your plan. Its models: ${s.models.join(', ')}.` })
          await client.setModel(sessionId, input.model)
        }
      }
      timer = d.setTimeout(() => {
        d.onUpdate({ kind: 'note', text: 'The Gemini helper reached its time limit and was stopped.' })
        cancelTurn()
      }, d.timeoutMs ?? GEMINI_RUN_TIMEOUT_MS)
      const stopReason = await Promise.race([client.prompt(sessionId, input.prompt), client.exited.then((c) => Promise.reject(new AcpError(`Google’s tool stopped (exit code ${c ?? 'none'}).`)))])
      if (stopReason === 'cancelled') return end({ via: 'acp', sessionId, report, stopReason, ...(stoppedByPerson ? {} : { failed: 'It was stopped before it finished.' }) })
      if (stopReason === 'refusal') return end({ via: 'acp', sessionId, report, stopReason, failed: 'Gemini declined this task.' })
      if (!report.trim()) return end({ via: 'acp', sessionId, report, stopReason, failed: 'Google’s tool finished without a word of report (an empty answer is never taken as success).' })
      return end({ via: 'acp', sessionId, report, stopReason })
    } catch (e) {
      // No session yet: ACP itself didn't come up, so the headless fallback may take over.
      if (!sessionId && !input.resume && !limitError(e) && !authError(e) && !stoppedByPerson) {
        client.close()
        return { fallback: (e as Error).message }
      }
      if (limitError(e)) return end({ via: 'acp', ...(sessionId ? { sessionId } : {}), report, limit: true, failed: agyProblemWords(paidRefused ? 'paid-credit' : 'limit', '') })
      if (authError(e)) return end({ via: 'acp', report, failed: agyProblemWords('auth', '') })
      return end({ via: 'acp', ...(sessionId ? { sessionId } : {}), report, failed: stoppedByPerson ? undefined : (e as Error).message })
    }
  }

  async function headless(conversation?: string): Promise<GeminiRunResult> {
    if (input.prompt.length > HEADLESS_MAX_PROMPT) return { via: 'headless', report: '', failed: 'The brief is too long for agy’s headless mode, and its ACP channel didn’t start. Update Google’s tool, then try again.' }
    let report = ''
    let resultText = ''
    let conv = conversation
    let status: string | undefined
    const abort = new AbortController()
    stopNow = () => abort.abort()
    const r = await d.runHeadless(headlessArgs(input.prompt, { ...(input.model ? { model: input.model } : {}), ...(conversation ? { conversation } : {}) }), (line) => {
      const e = headlessEvent(line)
      if (!e) return
      if (e.conversation) conv = e.conversation
      if (e.text) {
        report = (report + e.text).slice(-20_000)
        d.onUpdate({ kind: 'text', text: e.text })
      }
      if (e.tool) {
        d.onUpdate({ kind: 'tool', id: '', title: e.tool })
        nobodyNow()
      }
      if (e.result) {
        status = e.result.status
        if (e.result.text) resultText = e.result.text
      }
    }, abort.signal)
    const final = resultText || report
    const p = agyProblem({ ...r, stdout: final ? r.stdout || final : r.stdout })
    if (awayWhy) return { via: 'headless', ...(conv ? { sessionId: conv } : {}), report: final, failed: awayWhy }
    if (stoppedByPerson) return { via: 'headless', ...(conv ? { sessionId: conv } : {}), report: final, stopped: true }
    if (p) return { via: 'headless', ...(conv ? { sessionId: conv } : {}), report: final, failed: agyProblemWords(p, 'running the helper'), ...(p === 'limit' ? { limit: true } : {}), ...(p === 'paid-credit' ? { paidRefused: true, limit: true } : {}) }
    if (!final.trim()) return { via: 'headless', ...(conv ? { sessionId: conv } : {}), report: '', failed: agyProblemWords('empty', 'running the helper') }
    if (status && !/^success/i.test(status)) return { via: 'headless', ...(conv ? { sessionId: conv } : {}), report: final, failed: `Google’s tool ended with ${String(status).toLowerCase()}.` }
    return { via: 'headless', ...(conv ? { sessionId: conv } : {}), report: final }
  }

  return { done, stop }
}
