// The one earlier version Settings › Recover can put back (src/main/recover.ts,
// shell-updater.mjs --recover). Exactly one is kept, never the build that runs:
// each update that works replaces it with the version it replaced.
//
// The slot, <data>/update/previous/:
//   previous.json   what it holds (below); written last, so a half-made slot never counts
//   files/          kind 'app-files': the app files a fast Restart & update replaced
//                   (resources/app/out, src, resources, resources/bridge, package.json,
//                   node_modules only when the update changed it), about 90 MB
//   registry/       kind 'install': the uninstall entries of that install
// and, for kind 'install', <install>.previous-version/: the whole earlier install a
// full Restart & update replaced (next to the install, so putting it back is a rename).
// Kind 'release' holds no files: a released version the download updater replaced.
// Recover fetches its address and signature from the release site
// (shell/latest-<version>.json), writes them into the record, downloads it and
// checks that signature (releaseVerify.mjs), and the updater checks it again.
//
// previous.json: { kind, version, product, label, stamp, over, keptAt, fromRun,
//   installDir, modules, url, signature }
//   stamp  the kept build's stamp (vibedeck-build.json; null for a release)
//   over   the build it was replaced by: { fingerprint, version } (it must still run)
//   label  "410fd3e + 3 uncommitted changes", or the version for a release
//
// Plain helpers (tests/previousVersion.test.mjs); the file moves are the updater's.

import fs from 'node:fs'
import path from 'node:path'

export const KINDS = ['app-files', 'install', 'release']

export function previousLayout({ dataDir, installDir }) {
  const dir = path.join(dataDir, 'update', 'previous')
  return {
    dir,
    file: path.join(dir, 'previous.json'),
    files: path.join(dir, 'files'),
    registry: path.join(dir, 'registry'),
    install: `${path.resolve(installDir)}.previous-version`
  }
}

const samePath = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()

// Two builds are the same when their fingerprints match (self builds keep their
// version across builds); without fingerprints, when product and version match.
// `a`, `b`: { fingerprint?, version?, product? } (a stamp, or what readInstall says).
export function sameBuild(a, b) {
  if (!a || !b) return false
  if (a.fingerprint && b.fingerprint) return a.fingerprint === b.fingerprint
  if (!a.version || !b.version) return false
  return a.version === b.version && (!a.product || !b.product || a.product === b.product)
}

// What an install is, for these checks: its stamp's fields with readInstall's version and product.
export function buildOf(installed) {
  if (!installed) return null
  return { ...(installed.stamp ?? {}), version: installed.version ?? installed.stamp?.version ?? null, product: installed.product ?? installed.stamp?.product ?? null }
}

// After an update that worked: keep the version it replaced? Never the build now
// running, and never one nothing is known about. Returns { keep, why }.
export function keepDecision({ before, after }) {
  if (!before || (!before.fingerprint && !before.version)) return { keep: false, why: 'nothing is known about the version before the update (no build stamp or version)' }
  if (sameBuild(before, after)) return { keep: false, why: 'the update installed the same build again' }
  return { keep: true, why: '' }
}

// "410fd3e + 3 uncommitted changes" (shellInstall.mjs buildLabel), or the version.
export function labelOf(stamp, version) {
  if (stamp?.short) return stamp.dirty ? `${stamp.short} + ${stamp.changedFiles} uncommitted change${stamp.changedFiles === 1 ? '' : 's'}` : stamp.short
  return version ? `version ${version}` : 'an unknown build'
}

// The record previous.json holds.
export function slotRecord({ kind, before, after, runId = null, installDir, modules = false, url = null, signature = null, time = new Date().toISOString() }) {
  if (!KINDS.includes(kind)) throw new Error(`unknown kind ${kind}`)
  const stamp = before?.fingerprint ? Object.fromEntries(Object.entries(before).filter(([, v]) => v !== undefined)) : null
  return {
    kind,
    version: before?.version ?? null,
    product: before?.product ?? null,
    label: labelOf(stamp, before?.version),
    stamp,
    over: { fingerprint: after?.fingerprint ?? null, version: after?.version ?? null },
    keptAt: time,
    fromRun: runId,
    installDir: path.resolve(installDir),
    modules: !!modules,
    ...(kind === 'release' ? { url, signature } : {})
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// previous.json, or null.
export function readRecord(layout) {
  const r = readJson(layout.file)
  return r && KINDS.includes(r.kind) ? r : null
}

// Written last (a temp file, then renamed), so a slot is either whole or absent.
export function writeRecord(layout, record) {
  fs.mkdirSync(layout.dir, { recursive: true })
  const tmp = `${layout.file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2))
  fs.renameSync(tmp, layout.file)
}

// What is installed in `installDir`: { exists, stamp, version, product }, as
// shellInstall.mjs readInstall says it (tests check they agree), without loading
// that library into the app.
export function readInstalled(installDir) {
  const app = path.join(installDir, 'resources', 'app')
  const stamp = readJson(path.join(app, 'out', 'main', 'vibedeck-build.json'))
  let product = null
  try {
    const hit = fs.readdirSync(installDir).find((n) => /^Uninstall .+\.exe$/i.test(n))
    product = hit ? hit.slice('Uninstall '.length, -'.exe'.length) : null
  } catch {
    // No folder.
  }
  return {
    exists: fs.existsSync(path.join(installDir, 'evani-shell.exe')) && fs.existsSync(path.join(app, 'package.json')),
    stamp,
    version: readJson(path.join(app, 'package.json'))?.version ?? stamp?.version ?? null,
    product: product ?? stamp?.product ?? null
  }
}

// The release site keeps a feed file per version (package.mjs --release):
// <base>/shell/latest-<version>.json, next to shell/<version>/<installer>.
export function releaseFeedUrl(base, version) {
  return `${String(base).replace(/\/+$/, '')}/shell/latest-${encodeURIComponent(version)}.json`
}

// The installer's address and signature in that feed, for `version` on Windows.
// Only an https address on the release site's own host. { ok, url, signature } or { ok: false, why }.
export function pickRelease(feed, { version, feedBase, platform = 'windows-x86_64' }) {
  if (!feed || typeof feed !== 'object') return { ok: false, why: "the release site's answer wasn't an update feed" }
  if (feed.version !== version) return { ok: false, why: `the release site listed version ${feed.version ?? '(none)'}, not ${version}` }
  const entry = feed.platforms?.[platform]
  const url = typeof entry?.url === 'string' ? entry.url : ''
  const signature = typeof entry?.signature === 'string' ? entry.signature.trim() : ''
  if (!url || !signature) return { ok: false, why: `the release site has no Windows download of ${version}` }
  let u
  let base
  try {
    u = new URL(url)
    base = new URL(feedBase)
  } catch {
    return { ok: false, why: "the release's download address isn't an address" }
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname))) return { ok: false, why: "the release's download address isn't a secure one" }
  if (u.host !== base.host) return { ok: false, why: "the release's download address isn't on the release site" }
  return { ok: true, url, signature }
}

// The updater's files a download install carries (package.mjs: resources/app/resources/updater/),
// copied out to <data>/update/runtime/updater/ before Recover (the install folder is replaced).
// One list for every copy of the updater (package.mjs, the known-good copy, the journal's kit, the
// launcher's own kit, the Sandbox tests): shell-updater.mjs and every file it imports from rust-shell/scripts/.
export const UPDATER_SCRIPTS = ['shell-updater.mjs', 'shellInstall.mjs', 'previousVersion.mjs', 'releaseVerify.mjs', 'slots.mjs', 'updateJournal.mjs', 'gateCore.mjs']
export const UPDATER_FILES = [...UPDATER_SCRIPTS, 'update-popup/progressCore.mjs']

const stampAt = (root) => readJson(path.join(root, 'resources', 'app', 'out', 'main', 'vibedeck-build.json'))
const nodeModulesHash = (s) => s?.modulesHash ?? null

// Can Recover put the kept version back on `installed` (readInstall of the
// install now)? Facts are read from disk unless given (`exists`, `stampAt`).
// Returns { ok, why (plain, for Settings), kind, modules, record }.
export function recoverCheck({ layout, record = readRecord(layout), installed, installDir, exists = fs.existsSync, readStamp = stampAt }) {
  const no = (why) => ({ ok: false, why, kind: record?.kind ?? null, modules: false, record: record ?? null })
  if (!record) return no('No earlier version is kept yet. Evani.App keeps one each time it updates.')
  if (!installed?.exists) return no("Evani.App isn't installed where Recover expects it.")
  const now = buildOf(installed)
  const kept = record.stamp ? { ...record.stamp, version: record.version, product: record.product } : { version: record.version, product: record.product }
  if (sameBuild(kept, now)) return no('The kept version is the one running now, so there is nothing to go back to.')
  if (record.product && now.product && record.product !== now.product) return no('The kept version belongs to another edition of Evani.App.')
  if (installDir && record.installDir && !samePath(record.installDir, installDir)) return no('The kept version was installed in another folder.')
  if (record.kind === 'app-files') {
    // Only the app files: the shell, Node and the version must be the ones they ran with.
    const s = installed.stamp
    if (!s || !record.stamp) return no("The kept app files can't be matched to this version.")
    if (record.over?.fingerprint && s.fingerprint !== record.over.fingerprint) return no('Evani.App was changed another way since the earlier version was kept, so it can no longer go back to it.')
    if (s.nativeFingerprint !== record.stamp.nativeFingerprint || (record.version && now.version !== record.version)) return no("Evani.App's program itself changed since then, so the kept app files no longer fit it.")
    // node_modules goes back too when its hash differs (or either is unknown), as the fast path does.
    const modules = !nodeModulesHash(s) || !nodeModulesHash(record.stamp) || nodeModulesHash(s) !== nodeModulesHash(record.stamp)
    if (!exists(path.join(layout.files, 'resources', 'app', 'out', 'main', 'index.js')) || readStamp(layout.files)?.fingerprint !== record.stamp.fingerprint) return no('The kept copy is incomplete, so it was not used.')
    if (modules && !exists(path.join(layout.files, 'resources', 'app', 'node_modules'))) return no('The kept copy is incomplete (its add-on files are missing), so it was not used.')
    return { ok: true, why: '', kind: record.kind, modules, record }
  }
  if (record.kind === 'install') {
    if (!exists(path.join(layout.install, 'evani-shell.exe')) || !exists(path.join(layout.install, 'resources', 'app', 'package.json'))) return no('The kept copy is incomplete, so it was not used.')
    const s = readStamp(layout.install)
    if (record.stamp?.fingerprint && s?.fingerprint !== record.stamp.fingerprint) return no("The kept copy doesn't match what was recorded, so it was not used.")
    return { ok: true, why: '', kind: record.kind, modules: false, record }
  }
  // A release: downloaded again (its address and signature from the release site's
  // feed for that version, shell/latest-<version>.json) and checked first.
  if (!record.version) return no("The earlier release's version isn't known, so it can't be fetched.")
  if (record.url && !/^https:\/\//i.test(record.url)) return no("The earlier release's download address isn't a secure one.")
  return { ok: true, why: '', kind: record.kind, modules: false, record }
}

// What else in <data>/update/backups to empty once the slot holds the previous
// version: every other run's kept app files (`names`: the backup folders; `keep`: this run's).
export function backupFilesToDrop(names, keep) {
  return [...names].filter((n) => n !== keep).sort()
}

const rmDir = async (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 })

// A folder rename, tried again for a few seconds while Windows briefly holds a
// file in it (a virus scanner or the search indexer looking at new files: EPERM, EBUSY).
export async function renameDir(from, to, { attempts = 20, waitMs = 150 } = {}) {
  for (let i = 1; ; i++) {
    try {
      fs.renameSync(from, to)
      return
    } catch (e) {
      if (i >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e
      await new Promise((r) => setTimeout(r, waitMs))
    }
  }
}
const recordBuild = (r) => (r ? (r.stamp ? { ...r.stamp, version: r.version, product: r.product } : { version: r.version, product: r.product }) : null)

// Empty the slot: the record first (so a half-emptied slot never counts), then its files.
export async function clearSlot(layout, { removeDir = rmDir } = {}) {
  fs.rmSync(layout.file, { force: true })
  if (fs.existsSync(layout.install)) await removeDir(layout.install)
  fs.rmSync(layout.dir, { recursive: true, force: true, maxRetries: 3 })
}

// After an update that worked (shell-updater.mjs succeed): the version it replaced
// becomes the one kept, replacing whatever was kept before. `kind` 'fast' keeps
// `fastFiles` (the run's backup files), 'full' keeps `aside` (the old install
// renamed aside) with `registryDir` (its registry entries). A kept version that is
// the build now running is let go. Returns { kept: 'app-files' | 'install' | null,
// why, letGo, usedAside }.
export async function keepAfterUpdate({ layout, before, after, kind, fastFiles = null, aside = null, registryDir = null, runId = null, installDir, modules = false, sizeMb = () => null, removeDir = rmDir, time }) {
  const decision = keepDecision({ before, after })
  let kept = null
  let why = decision.why
  let usedAside = false
  if (decision.keep && kind === 'fast' && fastFiles && fs.existsSync(path.join(fastFiles, 'resources', 'app', 'out'))) {
    await clearSlot(layout, { removeDir })
    fs.mkdirSync(layout.dir, { recursive: true })
    await renameDir(fastFiles, layout.files)
    writeRecord(layout, { ...slotRecord({ kind: 'app-files', before, after, runId, installDir, modules, time }), sizeMb: sizeMb(layout.files) })
    kept = 'app-files'
  } else if (decision.keep && kind === 'full' && aside && fs.existsSync(path.join(aside, 'evani-shell.exe'))) {
    await clearSlot(layout, { removeDir })
    fs.mkdirSync(layout.dir, { recursive: true })
    await renameDir(aside, layout.install)
    usedAside = true
    if (registryDir && fs.existsSync(registryDir)) fs.cpSync(registryDir, layout.registry, { recursive: true })
    writeRecord(layout, { ...slotRecord({ kind: 'install', before, after, runId, installDir, time }), sizeMb: sizeMb(layout.install) })
    kept = 'install'
  } else if (decision.keep) why = "its copy isn't complete"
  let letGo = false
  const left = readRecord(layout)
  if (!kept && left && sameBuild(recordBuild(left), after)) {
    await clearSlot(layout, { removeDir })
    letGo = true
  }
  return { kept, why: kept ? '' : why, letGo, usedAside }
}

// The download updater (src/main/recover.ts, before a released version is
// installed): the running released version becomes the one kept, as a 'release'
// record (downloaded again on Recover), replacing any kept local copy.
export async function keepRelease({ layout, before, after, installDir, removeDir = rmDir, time }) {
  const decision = keepDecision({ before, after })
  if (!decision.keep) return { kept: null, why: decision.why }
  await clearSlot(layout, { removeDir })
  writeRecord(layout, slotRecord({ kind: 'release', before, after, installDir, time }))
  return { kept: 'release', why: '' }
}
