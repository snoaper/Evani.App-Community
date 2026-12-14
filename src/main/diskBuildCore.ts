// Disk clean-up: Cargo's build folders, told by proof, not by name (no Electron).
//
// Why (the audit of 20 Nov 2026, R1; Fable's aggressive plan, the owner's yes the same day): 141 GB of idle Cargo
// build folders sat in Evani.App's own work folder, kept for 30 days because the job that made each one could not be
// placed, or kept for good because its job was paused. A Cargo build folder is rebuildable by proof: Cargo writes the
// standard cache tag in it and nothing in it is anyone's work, so only rebuild time is ever lost.
//
// A folder is a Cargo build folder only on Cargo's own proof, both of these together (the safety review of 21 Nov
// 2026, M1: the standard signature line alone is written by every tagging tool, Evani.App included, so it proves
// nothing):
//   - its CACHEDIR.TAG is the text Cargo writes: the standard signature line (https://bford.info/cachedir/) and then
//     Cargo's own words, "# This file is a cache directory tag created by cargo."; and
//   - Cargo's layout: `.rustc_info.json` at its top and a `debug` or `release` folder (at the top or under a target
//     triple) holding both a `.fingerprint` and a `deps` folder;
// and it holds no `.git` at its top, and is not a link. Anything less is not a Cargo build folder at all.
// It is 'cargo' when every entry at its top is one of Cargo's own (CARGO_OWN, or a target triple folder), else
// 'mixed' (something else is in it, which may be someone's: it waits for the owner's tick).
//
// At removal (diskCleanCore.ts and diskScanCore.ts ask again): its newest change, and Cargo's build locks: each
// `.cargo-lock`, `.cargo-build-lock` and `.cargo-artifact-lock` it holds is opened and one byte is written and taken
// off again; Windows refuses that write while any build holds the lock (LockFileEx), so a folder a build is using is
// never removed. The probe puts the lock's file times back afterwards (review S1: a probe that moved them made every
// check see a build "just now", so no Cargo folder ever went). Tests: tests/diskBuild.test.mjs (temp folders only).

import fs from 'node:fs'
import path from 'node:path'

export const CARGO_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55'
// Cargo's own words, the line after the signature in every CACHEDIR.TAG Cargo writes.
export const CARGO_TAG_WORDS = '# This file is a cache directory tag created by cargo.'
// Cargo's lock files: the build lock every Cargo takes, and the finer build-folder locks newer Cargo adds beside it.
export const CARGO_LOCK_NAMES = ['.cargo-lock', '.cargo-build-lock', '.cargo-artifact-lock'] as const
const CARGO_OWN = /^(debug|release|tmp|doc|package|build|\.rustc_info\.json|cachedir\.tag|\.cargo-lock|\.cargo-build-lock|\.cargo-artifact-lock|\.package-cache|\.future-incompat-report\.json|flycheck\d*|llvm-cov-target|nextest|criterion|wasm32-unknown-unknown|wasm32-wasip?\d?)$/i
// A target triple: `x86_64-pc-windows-msvc`, `aarch64-linux-android`, `x86_64-unknown-linux-gnu` …
const TRIPLE = /^[a-z0-9_]+-(?:unknown|pc|apple|linux|fortanix|wasi|sun|ibm|nintendo)-[a-z0-9_]+(?:-[a-z0-9_]+)?$/i
const PROFILE_DIRS = ['debug', 'release']

export type CargoKind = 'cargo' | 'mixed'

// Is this the CACHEDIR.TAG text Cargo writes? The signature line exactly, then Cargo's own words on the next line.
// Another tool's tag (the same standard signature with its own words) is not Cargo's.
export function isCargoTagText(text: string): boolean {
  const lines = String(text ?? '')
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
  return lines[0] === CARGO_SIGNATURE && lines[1] === CARGO_TAG_WORDS
}

function cargoTagged(dir: string): boolean {
  try {
    const f = path.join(dir, 'CACHEDIR.TAG')
    const st = fs.lstatSync(f)
    if (!st.isFile() || st.size > 4096) return false
    return isCargoTagText(fs.readFileSync(f, 'utf8'))
  } catch {
    return false
  }
}

const isRealDir = (p: string): boolean => {
  try {
    const st = fs.lstatSync(p)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

// A profile folder Cargo built in: a `.fingerprint` and a `deps` folder in it.
const profileBuilt = (dir: string): boolean => isRealDir(path.join(dir, '.fingerprint')) && isRealDir(path.join(dir, 'deps'))

function cargoLayout(dir: string, entries: fs.Dirent[]): boolean {
  try {
    if (!fs.lstatSync(path.join(dir, '.rustc_info.json')).isFile()) return false
  } catch {
    return false
  }
  if (PROFILE_DIRS.some((p) => profileBuilt(path.join(dir, p)))) return true
  return entries.some((e) => e.isDirectory() && TRIPLE.test(e.name) && PROFILE_DIRS.some((p) => profileBuilt(path.join(dir, e.name, p))))
}

// The wasm build's own output beside Cargo's (wasm-bindgen's and wasm-opt's, which Evani.Dev's web build writes into
// the same target folder: 11 Dec 2026, brief "Disk clean-up totals and list", item 1). Such a folder counts as Cargo's
// own only while it holds nothing but `debug` or `release` folders (real folders, never links); anything else in it
// makes the target folder 'mixed' as before.
const WASM_OUT = /^(wasm-bindgen|wasm-opt)$/i
function wasmOutputOnly(dir: string): boolean {
  try {
    const st = fs.lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) return false
    return fs.readdirSync(dir, { withFileTypes: true }).every((e) => e.isDirectory() && !e.isSymbolicLink() && PROFILE_DIRS.includes(e.name.toLowerCase()))
  } catch {
    return false
  }
}

// Is this folder a Cargo build folder, and only Cargo's? Null: it is not one (or can't be read, or is a link).
export function cargoBuildKind(dir: string): CargoKind | null {
  let entries: fs.Dirent[]
  try {
    const st = fs.lstatSync(dir)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
    if (fs.realpathSync.native(dir).toLowerCase() !== path.resolve(dir).toLowerCase()) return null // reached through a link
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  if (!cargoTagged(dir) || !cargoLayout(dir, entries)) return null
  if (entries.some((e) => e.name === '.git')) return null
  for (const e of entries) {
    if (e.isSymbolicLink()) return 'mixed'
    if (CARGO_OWN.test(e.name)) continue
    if (e.isDirectory() && TRIPLE.test(e.name) && PROFILE_DIRS.some(p => isRealDir(path.join(dir, e.name, p)))) continue
    if (e.isDirectory() && WASM_OUT.test(e.name) && wasmOutputOnly(path.join(dir, e.name))) continue
    return 'mixed'
  }
  return 'cargo'
}

// Every lock Cargo keeps in it (CARGO_LOCK_NAMES): in each profile folder, at the top and under each target triple.
export function cargoLocks(dir: string): string[] {
  const out: string[] = []
  const take = (base: string): void => {
    for (const n of CARGO_LOCK_NAMES) {
      const f = path.join(base, n)
      try {
        fs.lstatSync(f)
        out.push(f)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') out.push(f)
      }
    }
  }
  const look = (base: string): void => {
    for (const p of PROFILE_DIRS) take(path.join(base, p))
  }
  take(dir)
  look(dir)
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && !e.isSymbolicLink() && TRIPLE.test(e.name)) look(path.join(dir, e.name))
  } catch {
    out.push(dir) // an unreadable root cannot prove the absence of a build
  }
  return out
}

// Is a lock file held by a running build? Its one-byte write is refused while it is (EBUSY on Windows). A file that
// is not empty is never written to: it is not Cargo's empty lock, so it counts as held. A lock that can't be opened
// counts as held. After the write its access and modified times are put back (once the handle is closed, so closing
// it can't stamp a new time), so the probe never makes the folder look built "just now" (review S1). A lock whose
// times can't be put back counts as held: the folder stays, and the check never reads its own probe as a build.
export function lockHeld(file: string): boolean {
  let fd: number | null = null
  let before: fs.Stats | null = null
  let held = true
  try {
    const original = fs.lstatSync(file)
    if (process.platform !== 'win32' || !original.isFile() || original.isSymbolicLink() || !original.ino ||
        original.nlink !== 1 || original.size !== 0 || fs.realpathSync.native(file).toLowerCase() !== path.resolve(file).toLowerCase()) return true
    fd = fs.openSync(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0))
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1 || st.size !== 0 || st.dev !== original.dev || st.ino !== original.ino) return true
    fs.writeSync(fd, Buffer.from([0]), 0, 1, 0)
    before = st // written to: its times are put back below
    fs.ftruncateSync(fd, 0)
    fs.futimesSync(fd, st.atime, st.mtime)
    held = false
  } catch (e) {
    held = true
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Closed already.
      }
    }
  }
  if (before) {
    try {
      const current = fs.lstatSync(file)
      if (!current.isFile() || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino ||
          current.nlink !== 1 || current.size !== 0 || Math.abs(current.mtimeMs - before.mtimeMs) > 2) return true
    } catch {
      return true
    }
  }
  return held
}

export const cargoBusy = (dir: string): boolean => cargoLocks(dir).some(lockHeld)

// (No "newest change" here by a folder's change time (ctime): the lock probe above, and any date reset, set that to
// "now", which would undo the lock-date fix (the second safety review, 21 Nov 2026, S3). A Cargo folder's last build
// is read from its own files' write times by the scan.)

// ---- How long such a folder is kept (Fable's aggressive plan, the owner's yes of 20 Nov 2026) ----

const HOUR = 3_600_000
const DAY = 86_400_000
// Idle this long after its last build, when every job that made it is finished (or none is on record).
export const CARGO_IDLE_MS = 6 * HOUR
// Its job can't be placed (its thread left the list before it was settled, or nothing says): two days idle.
export const CARGO_UNTRACED_DAYS = 2
// Its job is paused, on hold or was stopped: three days idle (only rebuild time is lost, never work). A job that is
// unfinished and running keeps it whatever its age.
export const CARGO_HELD_DAYS = 3

export const CARGO_WHY = {
  idle: 'A Cargo build folder that has not been built in for six hours: the next build makes it again',
  held: `A Cargo build folder of a paused or stopped job, not built in for ${CARGO_HELD_DAYS} days: only rebuild time is lost`,
  busy: 'A build is using it now (Cargo’s build lock is held)',
  mixed: 'A Cargo build folder that also holds other files, which may be someone’s: tick it yourself to remove it',
  recent: 'Built in the last six hours, so a build may still be using it'
} as const

export const cargoHeldGoes = (newest: number, now: number): boolean => now - newest >= CARGO_HELD_DAYS * DAY
export const cargoUntracedMs = CARGO_UNTRACED_DAYS * DAY
