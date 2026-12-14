// The build fingerprint: one hash of everything Evani.App's build is made from,
// so "is there anything to update?" is a cheap comparison (see
// src/main/updatePending.ts). Plain JavaScript with no dependencies, because
// two very different places use it:
//   - scripts/updater.mjs records it with every build it makes (it loads this
//     file from the app folder; a missing or broken copy just means no
//     fingerprint, and then the app counts the build as "pending");
//   - the running app compares it with the working tree (src/main/updatePending.ts).
//
// What counts: the files git would see (tracked, plus untracked ones that
// aren't gitignored) under src/, scripts/, resources/, and the root build files
// (package.json, package-lock.json, electron.vite.config.ts, tsconfig*.json,
// index.html). Not counted:
//   - gitignored and temp folders (node_modules, out, dist, .tmp-*): git leaves them out;
//   - docs (*.md, e.g. README.md): they aren't part of the app;
//   - tests/: tests check the app but don't change what gets built.
// The hash is of file content (not dates), so committing changes that were
// already built, or touching a file without changing it, doesn't count.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'

export const FINGERPRINT_VERSION = 1

// The isolated app build imports these shared Cloud contracts too. A protocol-only
// change must offer Restart & update just like a renderer or main-process edit.
// rust-shell/safety/: the safety net's check list and switches' keys are bundled into the app (safetyGate.ts, featureFlags.ts).
const INPUT_DIRS = ['src/', 'scripts/', 'resources/', 'platform/protocol/', 'rust-shell/safety/']
const INPUT_FILES = new Set(['package.json', 'package-lock.json', 'electron.vite.config.ts', 'index.html', 'platform/package.json'])

// Whether a file (posix path, relative to the app folder) is part of the build.
export function isBuildInput(rel) {
  const p = String(rel).replace(/\\/g, '/').replace(/^\.\//, '')
  if (!p || p.endsWith('/')) return false
  if (/\.md$/i.test(p)) return false // docs
  if (INPUT_FILES.has(p) || /^tsconfig[^/]*\.json$/.test(p)) return true
  return INPUT_DIRS.some((d) => p.startsWith(d))
}

const LS_ARGS = ['ls-files', '-z', '--cached', '--others', '--exclude-standard']

function parseList(out) {
  return [...new Set(String(out).split('\0').filter(isBuildInput))].sort()
}

// The build's files, from git (null: not a git repo, or git isn't there).
export function listBuildInputs(appDir) {
  const r = spawnSync('git', ['-C', appDir, ...LS_ARGS], { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
  return r.status === 0 ? parseList(r.stdout) : null
}

export function listBuildInputsAsync(appDir) {
  return new Promise((resolve) => {
    execFile('git', ['-C', appDir, ...LS_ARGS], { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) =>
      resolve(err ? null : parseList(stdout))
    )
  })
}

// Hash the files. `cache` (a Map, kept between calls) skips re-reading files
// whose size and modified time haven't changed. Files git lists but that are
// gone (deleted, not yet staged) are left out, which changes the hash.
// `hashes` is each file's own hash (the build's manifest): two manifests say
// which files changed between two builds (src/shared/updateKind.ts).
export function fingerprintFiles(appDir, files, cache) {
  const all = crypto.createHash('sha256')
  all.update(`vibedeck-build-v${FINGERPRINT_VERSION}\n`)
  let count = 0
  const seen = new Set()
  const hashes = {}
  for (const rel of files) {
    const full = path.join(appDir, rel)
    let stat
    try {
      stat = fs.statSync(full)
    } catch {
      continue
    }
    if (!stat.isFile()) continue
    const stamp = `${stat.size}:${stat.mtimeMs}`
    let hash = cache?.get(rel)?.stamp === stamp ? cache.get(rel).hash : null
    if (!hash) {
      try {
        hash = crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex')
      } catch {
        continue
      }
      cache?.set(rel, { stamp, hash })
    }
    seen.add(rel)
    hashes[rel] = hash
    all.update(`${rel}\0${hash}\n`)
    count++
  }
  if (cache) for (const key of [...cache.keys()]) if (!seen.has(key)) cache.delete(key)
  return { fingerprint: all.digest('hex').slice(0, 32), files: count, hashes }
}

// The same answer as fingerprintFiles, without holding the caller's thread: each file's look and read are async
// (a couple at a time, so Node's small file pool stays free for the rest of the app) and only hashing one file's
// bytes runs on the thread, so other work gets its turn between files. The running app's check uses this
// (src/main/updatePending.ts): on 17 Nov 2026 the sync one, over 3,448 files (101 MB), held a new version's main
// thread 20-30 s at start-up on a loaded PC and it never reported healthy (tests/startHealthStalls.test.mjs).
const READ_AT_ONCE = 2
export async function fingerprintFilesAsync(appDir, files, cache) {
  const list = [...files]
  const found = new Array(list.length) // per file: { stamp, hash } or null (gone, not a file, unreadable)
  let next = 0
  const reader = async () => {
    while (next < list.length) {
      const i = next++
      const full = path.join(appDir, list[i])
      let stat
      try {
        stat = await fs.promises.stat(full)
      } catch {
        found[i] = null
        continue
      }
      if (!stat.isFile()) {
        found[i] = null
        continue
      }
      const stamp = `${stat.size}:${stat.mtimeMs}`
      const kept = cache?.get(list[i])
      if (kept?.stamp === stamp) {
        found[i] = { stamp, hash: kept.hash }
        continue
      }
      try {
        found[i] = { stamp, hash: crypto.createHash('sha1').update(await fs.promises.readFile(full)).digest('hex') }
      } catch {
        found[i] = null
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_AT_ONCE, list.length) }, reader))
  // Put together in the list's order, exactly as fingerprintFiles does.
  const all = crypto.createHash('sha256')
  all.update(`vibedeck-build-v${FINGERPRINT_VERSION}\n`)
  let count = 0
  const seen = new Set()
  const hashes = {}
  list.forEach((rel, i) => {
    const f = found[i]
    if (!f) return
    cache?.set(rel, f)
    seen.add(rel)
    hashes[rel] = f.hash
    all.update(`${rel}\0${f.hash}\n`)
    count++
  })
  if (cache) for (const key of [...cache.keys()]) if (!seen.has(key)) cache.delete(key)
  return { fingerprint: all.digest('hex').slice(0, 32), files: count, hashes }
}

// The fingerprint of a manifest ({ file: hash }): the same value
// fingerprintFiles gives for those files, so a manifest can be checked against
// the build's fingerprint.
export function fingerprintOfHashes(hashes) {
  const all = crypto.createHash('sha256')
  all.update(`vibedeck-build-v${FINGERPRINT_VERSION}\n`)
  for (const rel of Object.keys(hashes).sort()) all.update(`${rel}\0${hashes[rel]}\n`)
  return all.digest('hex').slice(0, 32)
}

// Kept next to the build stamp (out/main/vibedeck-build.json): the manifest of
// the files the build was made from ({ version, fingerprint, files }).
export const MANIFEST_FILE = 'vibedeck-build-files.json'
// Written by the build into out/main, out/preload and out/renderer
// (electron.vite.config.ts): the source files each bundle was made from.
export const MODULES_FILE = 'vibedeck-modules.json'

// The working tree's fingerprint now (null when git can't list the files).
export function computeFingerprint(appDir, cache) {
  const files = listBuildInputs(appDir)
  return files ? fingerprintFiles(appDir, files, cache) : null
}

export async function computeFingerprintAsync(appDir, cache) {
  const files = await listBuildInputsAsync(appDir)
  return files ? fingerprintFilesAsync(appDir, files, cache) : null
}

// The newest modified time (ms) among the build's files: for builds recorded
// before fingerprints existed (src/main/updatePending.ts).
export function newestInputTime(appDir, files) {
  let newest = 0
  for (const rel of files) {
    try {
      newest = Math.max(newest, fs.statSync(path.join(appDir, rel)).mtimeMs)
    } catch {
      // Gone: a deletion can't be dated; the caller says how to treat that.
    }
  }
  return newest
}
