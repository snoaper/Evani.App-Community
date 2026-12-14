// Evani.Collaborate's basic scan of what a peer sends (design §5). Everything from a peer waits in
// quarantine (outside the shared folder; agents can't open it) and goes through:
//   1. path: inside the shared folder, no "..", no drive or absolute path, no links, no Windows
//      reserved names, no alternate data streams, nothing inside .git;
//   2. type: the first bytes must match the name (a "PDF" that is really a program is blocked);
//      programs, Windows scripts, installers, shortcuts and macro-enabled Office files are blocked,
//      and so are double extensions like "setup.pdf.exe";
//   3. size and archives: one file at most 50 MB here; a zip at most 500 entries and 1 GB unpacked,
//      with no paths that escape and no archives inside archives;
//   4. Windows Defender's own command-line scan, where it runs without admin ("scan unavailable"
//      otherwise, and then the file needs a person's review);
//   5. agent tricks: files that tell agents how to behave (CLAUDE.md, AGENTS.md, .mcp.json, .claude/,
//      .codex/ …) and prompt-injection words or hidden characters in text.
// Result: clean (accepted into the shared folder), review (waits for the owner's Accept or Reject), or
// blocked (never accepted; the group is told). A basic scan only: it will miss things, which is why the
// consent gate says so. Ideas from OWASP (LLM01) and YARA-style rules; no code copied.
// Pure except for the Defender call, which is passed in (defender.ts). tests/collabScan.test.mjs.

import { readZipDirectory } from './zip'
import { hiddenMarkup, injectionHits, stripHidden } from './injection'

export const SCAN_LIMITS = {
  maxFileBytes: 50 * 1024 * 1024,
  archiveMaxEntries: 500,
  archiveMaxUnpacked: 1024 * 1024 * 1024,
  maxPathChars: 240,
  maxDepth: 24
}

export type Level = 'ok' | 'review' | 'block'
export interface Finding {
  code: string
  level: Level
  label: string // plain words for the tab
}
export type Verdict = 'clean' | 'review' | 'blocked'
export type DefenderResult = 'clean' | 'threat' | 'unavailable'

export interface ScanReport {
  verdict: Verdict
  findings: Finding[]
  defender: DefenderResult | 'skipped'
  text: boolean // treated as text
  stripped?: { removed: number } // hidden characters taken out of the accepted copy
}

// ---- 1. Paths ----

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\.|$)/i

export type PathCheck = { ok: true; path: string } | { ok: false; why: string }

// A path inside the shared folder, as peers send it: forward slashes, relative. Normalised and checked.
export function checkSharedPath(input: unknown): PathCheck {
  if (typeof input !== 'string' || !input) return { ok: false, why: 'no file name' }
  if (input.length > SCAN_LIMITS.maxPathChars) return { ok: false, why: 'the name is too long' }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(input)) return { ok: false, why: 'the name has control characters' }
  if (/[‪-‮⁦-⁩]/.test(input)) return { ok: false, why: 'the name hides its real extension (a direction override)' }
  const p = input.replace(/\\/g, '/')
  if (p.startsWith('/') || /^[a-z]:/i.test(p) || p.startsWith('//')) return { ok: false, why: 'path escapes the shared folder (an absolute path)' }
  const parts = p.split('/')
  if (parts.length > SCAN_LIMITS.maxDepth) return { ok: false, why: 'the folders go too deep' }
  for (const part of parts) {
    if (!part) return { ok: false, why: 'the name has an empty folder' }
    if (part === '..' || part === '.') return { ok: false, why: 'path escapes the shared folder' }
    if (part.toLowerCase() === '.git') return { ok: false, why: 'files inside .git are never accepted (they can run code)' }
    if (/[<>:"|?*]/.test(part)) return { ok: false, why: part.includes(':') ? 'the name hides a second stream of data' : 'the name has characters Windows refuses' }
    if (/[ .]$/.test(part)) return { ok: false, why: 'the name ends with a space or dot (Windows would change it)' }
    if (RESERVED.test(part)) return { ok: false, why: 'the name is a reserved Windows device name' }
    if (/~\d$/.test(part.split('.')[0])) return { ok: false, why: 'the name looks like a Windows short name' }
  }
  return { ok: true, path: parts.join('/') }
}

// ---- 2. Types ----

const ext = (name: string) => {
  const base = name.split('/').pop() ?? ''
  const i = base.lastIndexOf('.')
  return i > 0 ? base.slice(i + 1).toLowerCase() : ''
}
const exts = (name: string) => (name.split('/').pop() ?? '').toLowerCase().split('.').slice(1)

// Never accepted from a peer: they run as programs on Windows, or run code when opened.
export const BLOCKED_EXT = new Set([
  'exe', 'dll', 'com', 'scr', 'pif', 'cpl', 'sys', 'drv', 'ocx', 'msi', 'msix', 'msixbundle', 'msp', 'mst', 'appx', 'appxbundle', 'application', 'gadget',
  'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'ps1xml', 'psc1', 'vbs', 'vbe', 'jse', 'wsf', 'wsh', 'wsc', 'hta', 'msc', 'reg', 'inf', 'scf', 'lnk', 'url', 'website', 'library-ms', 'searchconnector-ms',
  'docm', 'dotm', 'xlsm', 'xltm', 'xlam', 'pptm', 'potm', 'ppam', 'ppsm', 'sldm', 'xll', 'chm', 'hlp',
  'jar', 'iso', 'img', 'vhd', 'vhdx', 'appref-ms', 'settingcontent-ms', 'diagcab', 'msh', 'msh1', 'msh2', 'mshxml', 'ws'
])
const DOC_OR_MEDIA = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'mp3', 'mp4', 'mov', 'avi', 'wav', 'zip', 'csv', 'md', 'html', 'htm', 'glb', 'gltf'])

// Text the scanner reads as text (and checks for agent tricks).
const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'mdx', 'json', 'jsonc', 'json5', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'csv', 'tsv', 'xml', 'svg', 'html', 'htm', 'css', 'scss', 'less',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'vue', 'svelte', 'astro', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'fs', 'lua', 'gd', 'glsl', 'wgsl', 'hlsl', 'shader', 'sql', 'graphql', 'gql', 'proto',
  'sh', 'bash', 'zsh', 'fish', 'env', 'gitignore', 'gitattributes', 'editorconfig', 'lock', 'log', 'tex', 'rst', 'adoc', 'gltf', 'obj', 'mtl', 'license', 'properties', 'gradle', 'cmake', 'make', 'mk', 'dockerfile'
])
const ARCHIVE_EXT = new Set(['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'cab', 'arj', 'lz', 'lzma'])
const ZIP_BASED = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'epub', 'apk', 'aar', 'whl', 'nupkg', 'vsix', 'xpi'])

type Magic = 'program' | 'elf' | 'macho' | 'pdf' | 'png' | 'jpeg' | 'gif' | 'webp' | 'wav' | 'avi' | 'zip' | '7z' | 'rar' | 'gzip' | 'bzip2' | 'xz' | 'ole' | 'mp3' | 'ogg' | 'flac' | 'mp4' | 'glb' | 'bmp' | 'ico' | 'webm' | 'wasm' | 'class' | 'lnk' | 'woff' | 'ttf' | 'psd' | null

export function magicOf(b: Uint8Array): Magic {
  const at = (i: number, ...v: number[]) => v.every((x, j) => b[i + j] === x)
  const str = (i: number, s: string) => [...s].every((c, j) => b[i + j] === c.charCodeAt(0))
  if (b.length < 2) return null
  if (at(0, 0x4d, 0x5a)) return 'program' // MZ: a Windows program or library
  if (at(0, 0x7f, 0x45, 0x4c, 0x46)) return 'elf'
  if (at(0, 0xcf, 0xfa, 0xed, 0xfe) || at(0, 0xfe, 0xed, 0xfa, 0xcf) || at(0, 0xca, 0xfe, 0xba, 0xbe)) return b[4] === 0x00 && b[5] === 0x00 && at(0, 0xca, 0xfe, 0xba, 0xbe) ? 'class' : 'macho'
  if (at(0, 0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00)) return 'lnk'
  if (str(0, '%PDF')) return 'pdf'
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return 'png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'jpeg'
  if (str(0, 'GIF8')) return 'gif'
  if (str(0, 'BM') && b.length > 14) return 'bmp'
  if (at(0, 0x00, 0x00, 0x01, 0x00)) return 'ico'
  if (str(0, 'RIFF') && str(8, 'WEBP')) return 'webp'
  if (str(0, 'RIFF') && str(8, 'WAVE')) return 'wav'
  if (str(0, 'RIFF') && str(8, 'AVI ')) return 'avi'
  if (at(0, 0x50, 0x4b, 0x03, 0x04) || at(0, 0x50, 0x4b, 0x05, 0x06)) return 'zip'
  if (at(0, 0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)) return '7z'
  if (str(0, 'Rar!')) return 'rar'
  if (at(0, 0x1f, 0x8b)) return 'gzip'
  if (str(0, 'BZh')) return 'bzip2'
  if (at(0, 0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00)) return 'xz'
  if (at(0, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return 'ole'
  if (str(0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'mp3'
  if (str(0, 'OggS')) return 'ogg'
  if (str(0, 'fLaC')) return 'flac'
  if (str(4, 'ftyp')) return 'mp4'
  if (str(0, 'glTF')) return 'glb'
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return 'webm'
  if (at(0, 0x00, 0x61, 0x73, 0x6d)) return 'wasm'
  if (str(0, 'wOFF') || str(0, 'wOF2')) return 'woff'
  if (at(0, 0x00, 0x01, 0x00, 0x00) || str(0, 'OTTO')) return 'ttf'
  if (str(0, '8BPS')) return 'psd'
  return null
}

// Which magic each extension should have (extensions not listed here aren't checked this way).
export const EXPECTED_MAGIC: Record<string, Magic[]> = {
  pdf: ['pdf'], png: ['png'], jpg: ['jpeg'], jpeg: ['jpeg'], gif: ['gif'], bmp: ['bmp'], ico: ['ico', 'png'], webp: ['webp'], wav: ['wav'], avi: ['avi'],
  zip: ['zip'], docx: ['zip'], xlsx: ['zip'], pptx: ['zip'], odt: ['zip'], ods: ['zip'], odp: ['zip'], epub: ['zip'], apk: ['zip'], whl: ['zip'], nupkg: ['zip'], vsix: ['zip'],
  '7z': ['7z'], rar: ['rar'], gz: ['gzip'], tgz: ['gzip'], bz2: ['bzip2'], xz: ['xz'], doc: ['ole'], xls: ['ole'], ppt: ['ole'], msg: ['ole'],
  mp3: ['mp3'], ogg: ['ogg'], oga: ['ogg'], flac: ['flac'], mp4: ['mp4'], m4a: ['mp4'], mov: ['mp4'], heic: ['mp4'], avif: ['mp4'], glb: ['glb'], webm: ['webm'], mkv: ['webm'],
  wasm: ['wasm'], woff: ['woff'], woff2: ['woff'], ttf: ['ttf'], otf: ['ttf'], psd: ['psd']
}
export const RUNNABLE_MAGIC: ReadonlySet<Magic> = new Set<Magic>(['program', 'elf', 'macho', 'lnk', 'class'])

function looksText(b: Uint8Array): { text: boolean; decoded: string } {
  const sample = b.length > 8 * 1024 * 1024 ? b.subarray(0, 8 * 1024 * 1024) : b
  if (sample.includes(0)) return { text: false, decoded: '' }
  try {
    return { text: true, decoded: new TextDecoder('utf-8', { fatal: true }).decode(sample) }
  } catch {
    return { text: false, decoded: '' }
  }
}

// ---- 5. Agent-config files ----

const AGENT_FILES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'agent.md', 'gemini.md', '.mcp.json', 'mcp.json', '.cursorrules', '.windsurfrules', '.clinerules', 'copilot-instructions.md', '.aider.conf.yml', '.goosehints'])
const AGENT_DIRS = ['.claude', '.codex', '.cursor', '.windsurf', '.clinerules', '.roo', '.continue', '.gemini', '.vscode', '.idea', '.github', '.husky', '.devcontainer', '.evani', '.vibedeck']
const RUNS_ON_INSTALL = new Set(['package.json', '.npmrc', '.yarnrc', '.yarnrc.yml', 'pyproject.toml', 'setup.py', 'makefile', 'build.rs', '.gitmodules', '.gitattributes', '.envrc', 'justfile'])

export function agentConfigFlag(path: string): string | null {
  const parts = path.toLowerCase().split('/')
  const base = parts[parts.length - 1]
  if (AGENT_FILES.has(base)) return 'agent instructions file'
  const dir = parts.slice(0, -1).find((p) => AGENT_DIRS.includes(p))
  if (dir) return `inside ${dir}/ (settings that tools or agents follow)`
  if (RUNS_ON_INSTALL.has(base)) return 'a file that can run commands when a project is set up'
  return null
}

// ---- The whole scan ----

export interface ScanInput {
  path: string // the shared path as sent
  data: Uint8Array
  defender?: (data: Uint8Array, path: string) => Promise<DefenderResult> // writes a quarantine copy and scans it
  limits?: Partial<typeof SCAN_LIMITS>
}

export async function scanIncoming(input: ScanInput): Promise<ScanReport & { path: string | null; accepted?: Uint8Array }> {
  const L = { ...SCAN_LIMITS, ...input.limits }
  const findings: Finding[] = []
  const add = (level: Level, code: string, label: string) => findings.push({ level, code, label })
  const p = checkSharedPath(input.path)
  if (!p.ok) {
    add('block', 'path', p.why)
    return { verdict: 'blocked', findings, defender: 'skipped', text: false, path: null }
  }
  const path = p.path
  const data = input.data
  const e = ext(path)
  const all = exts(path)
  // Type by name.
  if (BLOCKED_EXT.has(e)) add('block', 'type', /^(docm|dotm|xlsm|xltm|xlam|pptm|potm|ppam|ppsm|sldm)$/.test(e) ? 'Office file with macros' : /^(bat|cmd|ps1|psm1|psd1|vbs|vbe|jse|wsf|wsh|wsc|hta|reg|msc|inf|scf)$/.test(e) ? 'Windows script' : /^(lnk|url|website|appref-ms|library-ms|searchconnector-ms|settingcontent-ms)$/.test(e) ? 'shortcut' : 'program file')
  if (all.length >= 2 && BLOCKED_EXT.has(all[all.length - 1]) && all.slice(0, -1).some((x) => DOC_OR_MEDIA.has(x))) add('block', 'double-ext', 'double extension')
  if (/\.(\w{2,5})\s{2,}\.\w+$/.test(path)) add('block', 'double-ext', 'extension hidden behind spaces')
  // Size.
  if (data.length > L.maxFileBytes) add('block', 'size', `bigger than ${Math.round(L.maxFileBytes / 1024 / 1024)} MB`)
  // Type by content.
  const magic = magicOf(data)
  if (magic && RUNNABLE_MAGIC.has(magic)) {
    const runnableName = BLOCKED_EXT.has(e) || ['so', 'dylib', 'class', 'bin', 'o', 'a', 'node'].includes(e)
    add('block', 'magic', runnableName ? 'contents are a program' : `name says ${e ? e.toUpperCase() : 'no type'}, contents are a program`)
  }
  const want = EXPECTED_MAGIC[e]
  if (want && magic !== null && !want.includes(magic) && !RUNNABLE_MAGIC.has(magic)) add('review', 'magic', `name says ${e.toUpperCase()}, contents look like ${magic.toUpperCase()}`)
  if (want && magic === null && data.length > 0) add('review', 'magic', `name says ${e.toUpperCase()}, contents don’t match`)
  const t = looksText(data)
  if (TEXT_EXT.has(e) && data.length > 0 && !t.text && !(magic && (e === 'svg' || e === 'gltf' || e === 'obj'))) add('review', 'not-text', 'name says text, contents are binary')
  if (magic === 'ole' && (e === 'doc' || e === 'xls' || e === 'ppt')) add('review', 'ole', 'older Office file (can hold macros)')
  // Archives.
  if (magic === 'zip') {
    const z = readZipDirectory(data, L.archiveMaxEntries + 1)
    if (!z.ok) add('review', 'archive', `archive: ${z.why}`)
    else {
      const unpacked = z.entries.reduce((n, x) => n + x.size, 0)
      if (z.truncated || z.entries.length > L.archiveMaxEntries || unpacked > L.archiveMaxUnpacked)
        add('review', 'archive-limit', `archive: ${z.truncated ? `over ${L.archiveMaxEntries}` : z.entries.length} files, ${(unpacked / 1024 / 1024 / 1024).toFixed(1)} GB unpacked (limit ${L.archiveMaxEntries} files or ${Math.round(L.archiveMaxUnpacked / 1024 / 1024 / 1024)} GB)`)
      if (z.entries.some((x) => /(^|[\\/])\.\.([\\/]|$)|^[\\/]|^[a-z]:/i.test(x.name))) add('block', 'zip-slip', 'archive has paths that escape its folder')
      else if (z.entries.some((x) => !x.isDir && !checkSharedPath(x.name).ok)) add('review', 'archive-names', 'archive has file names Windows would refuse or change')
      if (!ZIP_BASED.has(e) && z.entries.some((x) => ARCHIVE_EXT.has(ext(x.name)))) add('review', 'nested', 'archive holds another archive')
      if (z.entries.some((x) => BLOCKED_EXT.has(ext(x.name)))) add('review', 'archive-program', 'archive holds a program or script')
      if (z.entries.some((x) => x.encrypted)) add('review', 'archive-locked', 'archive has password-locked files (can’t be checked)')
    }
  } else if (magic && ['7z', 'rar', 'gzip', 'bzip2', 'xz'].includes(magic)) add('review', 'archive-unchecked', `${magic.toUpperCase()} archive (its contents can’t be checked here)`)
  // Agent tricks.
  const cfg = agentConfigFlag(path)
  if (cfg) add('review', 'agent-config', cfg)
  let accepted: Uint8Array | undefined
  let stripped: { removed: number } | undefined
  if (t.text) {
    for (const hit of injectionHits(t.decoded)) add('review', 'injection', `${hit.label} found`)
    if (/\.(html?|md|markdown|mdx|svg|xml)$/i.test(path) && hiddenMarkup(t.decoded)) add('review', 'hidden-markup', 'hidden text in the page or a long hidden comment')
    const s = stripHidden(t.decoded)
    if (s.removed) {
      add('review', 'hidden-chars', `${s.removed} hidden character${s.removed === 1 ? '' : 's'} (taken out of the copy that is accepted)`)
      accepted = new TextEncoder().encode(s.text)
      stripped = { removed: s.removed }
    }
  }
  // Windows Defender, unless the file is already blocked.
  let defender: DefenderResult | 'skipped' = 'skipped'
  if (!findings.some((f) => f.level === 'block')) {
    defender = input.defender ? await input.defender(data, path).catch(() => 'unavailable' as const) : 'unavailable'
    if (defender === 'threat') add('block', 'defender', 'Windows Defender found a threat')
    else if (defender === 'unavailable') add('review', 'defender', 'scan unavailable (Windows Defender couldn’t check it)')
    else add('ok', 'defender', 'Defender: nothing found')
  }
  if (!findings.some((f) => f.code === 'type' || f.code === 'magic' || f.code === 'not-text')) add('ok', 'type', t.text ? 'text file' : magic ? `real ${magic.toUpperCase()}` : 'file')
  if (!findings.some((f) => f.code === 'injection' || f.code === 'hidden-chars' || f.code === 'hidden-markup' || f.code === 'agent-config') && t.text) add('ok', 'tricks', 'no tricks found')
  const verdict: Verdict = findings.some((f) => f.level === 'block') ? 'blocked' : findings.some((f) => f.level === 'review') ? 'review' : 'clean'
  return { verdict, findings, defender, text: t.text, path, ...(accepted ? { accepted } : {}), ...(stripped ? { stripped } : {}) }
}
