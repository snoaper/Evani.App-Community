// Helpers grouped under one "Evani Inference" entry in Windows Task Manager (docs/task-manager-names.md). Task Manager
// folds a process under its parent only when both have the same file name, so Evani's own copies of the programs it
// starts for helpers (Claude Code, Codex, the host's Node, and the Evani Inference program above them) are all called
// evani-inference.exe, each in a folder of its own under <data>/helper-host/bin/inference/<program>-<size>-<date>/.
//
// Nothing is patched: a copy is a hard link to the same file where it can be, else a plain file copy, so its contents and
// its publisher's signature are the original's (scripts/inference-copies-check.mjs compares hashes and checks signatures).
// Only processes Evani.App starts run under this name; another copy of Claude Code on this PC keeps its own.
//
// Never in the way: a copy that can't be made, or that Windows or antivirus refuses to start, means the program runs
// under its original name, with a log line (host.mjs does the same at the moment it starts one).
// Electron-free. Tests: tests/inferenceCopies.test.mjs.

import fs from 'node:fs'
import path from 'node:path'

// THE UNDO SWITCH. false: every helper and the host run exactly as they did before this (each under its own name, as
// its own row in Task Manager), and nothing here makes a copy. EVANI_INFERENCE_COPIES=0 does the same for one start.
export const NAME_COPIES_ON = true

export const INFERENCE_EXE = 'evani-inference.exe'
const FOLDER = 'inference'
// Beside a copy Windows or antivirus refused to start (host.mjs writes it). It goes with the folder when the program
// updates, so a new version is tried again.
export const REFUSED_MARK = 'refused'

export function namedCopiesWanted(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
  return NAME_COPIES_ON && platform === 'win32' && env.EVANI_INFERENCE_COPIES !== '0'
}

const STAMPED = /-\d+-\d+$/

// The copy's folder: the program's name, size and date, so an updated program gets a new one before its next start. A
// program already in the host's folder has that name.
export function copyKey(file: string, st: { size: number; mtimeMs: number }): string {
  const base = path.basename(file, path.extname(file))
  return STAMPED.test(base) ? base : `${base}-${st.size}-${Math.trunc(st.mtimeMs)}`
}

// Codex checks its own package around itself (<root>/codex-package.json, bin/codex.exe, codex-resources/..., codex-path/rg.exe)
// and finds its sandbox helpers from there, so its copy is that whole package with the name added beside bin/codex.exe.
function codexPackage(file: string): string | null {
  const bin = path.dirname(file)
  if (path.basename(bin).toLowerCase() !== 'bin') return null
  const root = path.dirname(bin)
  return fs.existsSync(path.join(root, 'codex-package.json')) ? root : null
}

// A Codex without that package (an npm install) keeps its helpers beside it.
function companions(file: string): string[] {
  if (!/^codex\.exe$/i.test(path.basename(file))) return []
  return fs.readdirSync(path.dirname(file)).filter((n) => /^codex-.*\.exe$/i.test(n))
}

function filesUnder(root: string, rel = ''): string[] {
  const out: string[] = []
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name)
    if (e.isDirectory()) out.push(...filesUnder(root, r))
    else if (e.isFile()) out.push(r)
  }
  return out
}

export type CopyHow = 'hard link' | 'copy'

export interface CopyDeps {
  bin: string
  log?: (line: string) => void
  link?: (from: string, to: string) => void // tests: a drive that refuses hard links
}

// A hard link costs no disk and can't differ from the original. Across drives, or where the drive has no hard links, it
// is a plain copy, finished under another name so a half-made one is never run.
function place(from: string, to: string, o: CopyDeps): CopyHow {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  try {
    ;(o.link ?? fs.linkSync)(from, to)
    return 'hard link'
  } catch {
    const tmp = `${to}.${process.pid}.tmp`
    fs.copyFileSync(from, tmp)
    fs.renameSync(tmp, to)
    return 'copy'
  }
}

// Whether a program is running from this file (under any of its names), or something is holding it. Windows refuses to
// open a running program for writing; nothing is written.
export function fileBusy(file: string): boolean {
  try {
    fs.closeSync(fs.openSync(file, 'r+'))
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

export interface NamedCopy {
  path: string
  how: CopyHow | 'already there'
}

const toldRefused = new Set<string>()

// `file`, ready to run as evani-inference.exe. Null: it runs under its own name (said in the log, once for a refused one).
export function namedCopy(file: string, o: CopyDeps): NamedCopy | null {
  if (!path.isAbsolute(file) || !/\.exe$/i.test(file)) return null
  try {
    const real = fs.realpathSync(file)
    const st = fs.statSync(real)
    const key = copyKey(real, st)
    const folder = path.join(o.bin, FOLDER, key)
    const root = codexPackage(real)
    const exe = root ? path.join(folder, 'bin', INFERENCE_EXE) : path.join(folder, INFERENCE_EXE)
    if (fs.existsSync(path.join(path.dirname(exe), REFUSED_MARK))) {
      if (!toldRefused.has(key)) o.log?.(`Task Manager name: ${key} was refused under the Evani Inference name, so it runs under its own name`)
      toldRefused.add(key)
      return null
    }
    tidyOldCopies(o.bin, key, o)
    if (fs.existsSync(exe) && fs.statSync(exe).size === st.size) return { path: exe, how: 'already there' }
    let how: CopyHow
    if (root) {
      // Everything else first: the program's own name appears last, so its being there means the copy is whole.
      let main: CopyHow = 'hard link'
      for (const rel of filesUnder(root)) {
        const to = path.join(folder, rel)
        if (fs.existsSync(to) && fs.statSync(to).size === fs.statSync(path.join(root, rel)).size) continue
        fs.rmSync(to, { force: true })
        if (place(path.join(root, rel), to, o) === 'copy') main = 'copy'
      }
      // A second name for the file bin/codex.exe just got: no more disk, even when that was a copy.
      fs.rmSync(exe, { force: true })
      fs.linkSync(path.join(folder, path.relative(root, real)), exe)
      how = main
    } else {
      for (const n of companions(real)) {
        const to = path.join(folder, n)
        if (!fs.existsSync(to)) place(path.join(path.dirname(real), n), to, o)
      }
      fs.rmSync(exe, { force: true })
      how = place(real, exe, o)
    }
    if (fs.statSync(exe).size !== st.size) throw new Error('it came out a different size')
    o.log?.(`Task Manager name: ${key} ready as ${INFERENCE_EXE} (${how})`)
    return { path: exe, how }
  } catch (e) {
    o.log?.(`Task Manager name: couldn't make a copy of ${path.basename(file)} (${(e as Error).message}); it runs under its own name`)
    return null
  }
}

function removeFolder(folder: string): void {
  for (const rel of filesUnder(folder)) fs.rmSync(path.join(folder, rel), { force: true })
  fs.rmSync(folder, { recursive: true, force: true })
}

const TIDY_EVERY_MS = 10 * 60_000
const tidied = new Map<string, number>()

// Older versions of this program, once nothing runs from them. A hard link's name can be deleted while the program runs
// (Windows only refuses the last name), so "is it running" is asked first, or a running helper's folder would go; what's
// still running is left for a later look, which is every start of the program, at most every 10 minutes.
export function tidyOldCopies(bin: string, key: string, o: Pick<CopyDeps, 'log'> = {}, now = Date.now()): void {
  const base = key.replace(STAMPED, '')
  if (now - (tidied.get(base) ?? -Infinity) < TIDY_EVERY_MS) return
  tidied.set(base, now)
  const same = (n: string) => n !== key && STAMPED.test(n) && n.replace(STAMPED, '') === base
  const named = path.join(bin, FOLDER)
  try {
    for (const n of fs.existsSync(named) ? fs.readdirSync(named) : []) {
      if (!same(n)) continue
      const folder = path.join(named, n)
      if (filesUnder(folder).some((rel) => /\.exe$/i.test(rel) && fileBusy(path.join(folder, rel)))) continue
      removeFolder(folder)
      o.log?.(`Task Manager name: removed the old copy ${n}`)
    }
    for (const n of fs.existsSync(bin) ? fs.readdirSync(bin) : []) {
      if (!/\.exe$/i.test(n) || !same(n.slice(0, -4)) || fileBusy(path.join(bin, n))) continue
      fs.rmSync(path.join(bin, n), { force: true })
      o.log?.(`Task Manager name: removed the old copy ${n}`)
    }
  } catch (e) {
    // Only tidying: tried again later.
    o.log?.(`Task Manager name: old copies not all removed yet (${(e as Error).message})`)
  }
}

export interface HostedProgram {
  command: string
  fallback?: string // the same program under its own name, if this one is refused
}

// What the host, or a helper, runs: its named copy with today's program as the fallback, or just today's program.
export function hostedProgram(plain: string, wanted: boolean, o: CopyDeps): HostedProgram {
  const copy = wanted ? namedCopy(plain, o) : null
  return copy ? { command: copy.path, fallback: plain } : { command: plain }
}

// A named copy that didn't start: left in place (a running helper may use it) and not tried again for this version.
export function markRefused(exe: string): void {
  try {
    fs.writeFileSync(path.join(path.dirname(exe), REFUSED_MARK), `${new Date().toISOString()}\n`)
  } catch {
    // Its folder has gone: it will be made again, and refused again if it comes to that.
  }
}
