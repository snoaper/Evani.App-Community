// The Rust app's build fingerprint: one hash of everything an installed
// Evani.App (the Rust shell, rust-shell/) is built from, so "is there anything
// to update?" stays a cheap comparison, as for the Electron build
// (scripts/buildFingerprint.mjs, src/main/updatePending.ts).
//
// What counts: the Electron build's inputs (src/, scripts/, resources/, the
// root build files; isBuildInput), plus
//   - native: the shell and the helper programs (rust-shell/shell/, procown/,
//     guard/, strip/, admin/ and the admin deny list they embed), Evani.Link's carried source (rust-shell/evani-link/, its pin
//     and linkBuild.mjs), the Cargo files, node-pin.json and package.mjs,
//     which decide the exe, the installer and its hooks. A change here needs
//     cargo and the installer (shell-updater.mjs's full path).
//   - bridge: rust-shell/bridge/ (the sidecar's boot file, the shim, the page
//     bridge): plain files copied into the install, like the app build.
// Not counted: docs (*.md), tests (*.test.*, procown/tests/), gitignored and
// temp folders (target, .tmp-*), the Sandbox and the check scripts.
//
// Used by package.mjs (recorded in out/main/vibedeck-build.json as
// `fingerprint` and `nativeFingerprint`), shell-updater.mjs (fast or full
// path) and the running app (src/main/updatePending.ts, through the shell).
// Plain JavaScript, Node's built-ins only.

import { execFile, spawnSync } from 'node:child_process'
import { fingerprintFiles, fingerprintFilesAsync, fingerprintOfHashes, isBuildInput } from '../../scripts/buildFingerprint.mjs'

// rust-shell/evani-link/: Evani.Link's source, built into the package by package.mjs step 3b (linkBuild.mjs).
// rust-shell/guard/, strip/ and admin/: the other helper programs built into resources/bin (package.mjs step 3). Restart & update's
// quick path doesn't replace resources/bin (or admin-helper.json, written from the admin programs), so a change to any of
// them must count as native and take the full path (admin-prompts review R1). src/shared/adminDenyList.json is embedded in
// the admin helper (rust-shell/admin/src/deny.rs include_str!).
const NATIVE_DIRS = ['rust-shell/shell/', 'rust-shell/procown/', 'rust-shell/evani-link/', 'rust-shell/guard/', 'rust-shell/strip/', 'rust-shell/admin/']
const NATIVE_FILES = new Set(['rust-shell/Cargo.toml', 'rust-shell/Cargo.lock', 'rust-shell/node-pin.json', 'rust-shell/scripts/package.mjs', 'rust-shell/evani-link.json', 'rust-shell/scripts/linkBuild.mjs', 'src/shared/adminDenyList.json'])
const BRIDGE_DIR = 'rust-shell/bridge/'

const posix = (rel) => String(rel).replace(/\\/g, '/').replace(/^\.\//, '')
const isDocOrTest = (p) => /\.md$/i.test(p) || /\.test\.[cm]?[jt]s$/i.test(p) || /(^|\/)tests\//.test(p)

// The shell and the helpers: a change needs cargo and the installer.
export function isNativeInput(rel) {
  const p = posix(rel)
  if (!p || p.endsWith('/') || isDocOrTest(p)) return false
  if (p.startsWith('rust-shell/shell/gen/')) return false // Tauri writes it during the build
  return NATIVE_FILES.has(p) || NATIVE_DIRS.some((d) => p.startsWith(d))
}

// The bridge: copied into the install as it is.
export function isBridgeInput(rel) {
  const p = posix(rel)
  return !!p && !p.endsWith('/') && p.startsWith(BRIDGE_DIR) && !isDocOrTest(p)
}

export function isShellBuildInput(rel) {
  return isBuildInput(rel) || isNativeInput(rel) || isBridgeInput(rel)
}

const LS_ARGS = ['ls-files', '-z', '--cached', '--others', '--exclude-standard']
const parseList = (out) => [...new Set(String(out).split('\0').filter(isShellBuildInput))].sort()

// The files, from git (null: not a git repo, or git isn't there). package.mjs
// calls this on a possibly very busy PC (it took 30.3 s on 17 Nov 2026 against
// a 30 s limit), so the limit is long: a time-out silently drops the stamp's
// fingerprint.
export function listShellBuildInputs(root) {
  const r = spawnSync('git', ['-C', root, ...LS_ARGS], { encoding: 'utf8', windowsHide: true, timeout: 180_000, maxBuffer: 64 * 1024 * 1024 })
  return r.status === 0 ? parseList(r.stdout) : null
}

export function listShellBuildInputsAsync(root) {
  return new Promise((resolve) => {
    execFile('git', ['-C', root, ...LS_ARGS], { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) =>
      resolve(err ? null : parseList(stdout))
    )
  })
}

// { fingerprint, native, files, hashes }: `fingerprint` covers everything,
// `native` only the shell's own inputs (equal native: no cargo needed).
const withNative = (all) => {
  const native = Object.fromEntries(Object.entries(all.hashes).filter(([rel]) => isNativeInput(rel)))
  return { fingerprint: all.fingerprint, native: fingerprintOfHashes(native), files: all.files, hashes: all.hashes }
}

export function shellFingerprintOf(root, files, cache) {
  return withNative(fingerprintFiles(root, files, cache))
}

// The same, without holding the caller's thread (buildFingerprint.mjs fingerprintFilesAsync): the running app's check.
export async function shellFingerprintOfAsync(root, files, cache) {
  return withNative(await fingerprintFilesAsync(root, files, cache))
}

export function computeShellFingerprint(root, cache) {
  const files = listShellBuildInputs(root)
  return files ? shellFingerprintOf(root, files, cache) : null
}

export async function computeShellFingerprintAsync(root, cache) {
  const files = await listShellBuildInputsAsync(root)
  return files ? shellFingerprintOfAsync(root, files, cache) : null
}
