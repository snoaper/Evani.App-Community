// The app's data folder and its one-time move to the new name.
//
// It lives in the standard app-data place (%APPDATA% on Windows) and is now
// called "Evani.App". Before the rename it was "VibeDeck". The move:
//   - happens only while nothing has the folder open: in the updater once the
//     app has closed (scripts/updater.mjs), and at the very start of the app,
//     before it opens anything there (src/main/health.ts);
//   - is one rename on the same drive (atomic: all or nothing, never a copy);
//   - leaves a directory junction at the old path pointing to the new folder,
//     so anything that still uses the old path (running Claude sessions, saved
//     paths, scheduled tasks, an older build after a rollback) keeps working;
//   - never deletes or rewrites anything inside the folder. If the rename
//     can't be done (a file in it is open, anything), the old folder stays in
//     use and the next start tries again. If the junction can't be made, the
//     rename is undone.
// Only Node's built-in modules: the updater imports this from the app folder.
// Types: dataFolder.d.mts. Tests: tests/dataFolder.test.mjs.

import nodeFs from 'node:fs'
import path from 'node:path'

export const DATA_FOLDER_NAME = 'Evani Community'
export const LEGACY_DATA_FOLDER_NAME = 'Evani Community Legacy'

// Both names under the app-data folder (%APPDATA%).
export function dataFolderPaths(appData) {
  return { current: path.join(appData, DATA_FOLDER_NAME), legacy: path.join(appData, LEGACY_DATA_FOLDER_NAME) }
}

// 'missing' | 'link' (a junction or symlink) | 'dir' | 'other'
function kindOf(fs, p) {
  try {
    const st = fs.lstatSync(p)
    if (st.isSymbolicLink()) return 'link'
    return st.isDirectory() ? 'dir' : 'other'
  } catch {
    return 'missing'
  }
}

const isEmptyDir = (fs, p) => {
  try {
    return fs.readdirSync(p).length === 0
  } catch {
    return false
  }
}

// The folder that holds the data right now, changing nothing: the old one
// while it is still a real folder (not moved yet, or the move couldn't be
// done), otherwise the new one.
export function pickDataFolder(appData, fs = nodeFs) {
  const { current, legacy } = dataFolderPaths(appData)
  return kindOf(fs, legacy) === 'dir' ? legacy : current
}

// Is `dir` the standard data folder under either name?
export function isStandardDataFolder(dir, appData, platform = process.platform) {
  const { current, legacy } = dataFolderPaths(appData)
  return samePath(dir, current, platform) || samePath(dir, legacy, platform)
}

export function samePath(a, b, platform = process.platform) {
  const x = path.resolve(a)
  const y = path.resolve(b)
  return platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // No waiting here: just try again.
  }
}

// Move the old folder to the new name, once. Returns
//   { dir, outcome, message, warning? }
// dir: the folder to use now. outcome:
//   'moved'            renamed, junction made at the old path
//   'already-moved'    the old path is already a junction
//   'nothing-to-move'  no old folder (a fresh install, or moved long ago)
//   'both-exist'       a real folder under each name: both left alone, the old one stays in use
//   'locked'           the rename was refused (something has a file in it open): the old one stays in use
//   'link-failed'      renamed, but no junction could be made, so the rename was undone
//   'link-failed-kept' renamed, no junction, and undoing failed: the new one is in use
// An empty folder under the new name (nothing in it at all) is removed first,
// so a stray empty folder can't block the move; anything with content is never touched.
export function moveDataFolder({ appData, fs = nodeFs, tries = 4, waitMs = 250 } = {}) {
  const { current, legacy } = dataFolderPaths(appData)
  const legacyKind = kindOf(fs, legacy)
  if (legacyKind === 'link') return { dir: current, outcome: 'already-moved', message: `${legacy} already points to ${current}.` }
  if (legacyKind !== 'dir') return { dir: current, outcome: 'nothing-to-move', message: `No ${LEGACY_DATA_FOLDER_NAME} folder to move; using ${current}.` }

  let currentKind = kindOf(fs, current)
  if (currentKind === 'dir' && isEmptyDir(fs, current)) {
    try {
      fs.rmdirSync(current) // only ever succeeds on an empty folder
      currentKind = 'missing'
    } catch {
      // Leave it: treated as "both exist" below.
    }
  }
  if (currentKind !== 'missing') {
    return {
      dir: legacy,
      outcome: 'both-exist',
      message: `Kept using ${legacy}.`,
      warning: `Didn't rename the data folder: ${current} already exists, so both were left as they are and ${legacy} stays in use. Move or remove one of them by hand to finish the rename.`
    }
  }

  let lastError = null
  for (let attempt = 1; attempt <= Math.max(1, tries); attempt++) {
    try {
      fs.renameSync(legacy, current)
      lastError = null
      break
    } catch (e) {
      lastError = e
      // Someone else moved it in the meantime: nothing more to do here.
      if (kindOf(fs, legacy) !== 'dir') return moveDataFolder({ appData, fs, tries: 1, waitMs: 0 })
      if (attempt < tries) sleepSync(waitMs)
    }
  }
  if (lastError) {
    return {
      dir: legacy,
      outcome: 'locked',
      message: `Kept using ${legacy}.`,
      warning: `Couldn't rename the data folder to ${current} (${lastError.code || lastError.message}): something still has a file in it open. Kept using ${legacy}; the next start tries again.`
    }
  }

  try {
    fs.symlinkSync(current, legacy, 'junction')
  } catch (e) {
    try {
      fs.renameSync(current, legacy)
      return {
        dir: legacy,
        outcome: 'link-failed',
        message: `Kept using ${legacy}.`,
        warning: `Renamed the data folder but couldn't leave a link at the old path (${e.code || e.message}), so the rename was undone. Kept using ${legacy}; the next start tries again.`
      }
    } catch (back) {
      return {
        dir: current,
        outcome: 'link-failed-kept',
        message: `Using ${current}.`,
        warning: `Renamed the data folder to ${current}, but couldn't leave a link at ${legacy} (${e.code || e.message}) or undo the rename (${back.code || back.message}). The data is all in ${current}; anything still using the old path won't find it.`
      }
    }
  }
  return { dir: current, outcome: 'moved', message: `Renamed ${legacy} to ${current}, and left a link at the old path.` }
}

// A path saved before the move that points into the old folder, mapped to the
// folder in use (`active`). Paths elsewhere, and everything when the old
// folder is still the one in use, come back as they were.
export function resolveLegacyDataPath(p, { appData, active, platform = process.platform }) {
  if (typeof p !== 'string' || !p) return p
  const { legacy } = dataFolderPaths(appData)
  if (samePath(active, legacy, platform)) return p
  const win = platform === 'win32'
  const norm = (s) => (win ? s.replace(/\//g, '\\').toLowerCase() : s)
  const prefix = norm(legacy.replace(/[\\/]+$/, ''))
  const candidate = norm(p)
  if (candidate !== prefix && !candidate.startsWith(prefix + (win ? '\\' : '/'))) return p
  return path.join(active, p.slice(prefix.length))
}

// The same for every string in a saved JSON value (settings and the like).
// Returns the value itself when nothing needed mapping.
export function resolveLegacyDataPaths(value, options) {
  if (typeof value === 'string') return resolveLegacyDataPath(value, options)
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((v) => {
      const r = resolveLegacyDataPaths(v, options)
      if (r !== v) changed = true
      return r
    })
    return changed ? out : value
  }
  if (value && typeof value === 'object') {
    let changed = false
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      const r = resolveLegacyDataPaths(v, options)
      if (r !== v) changed = true
      out[k] = r
    }
    return changed ? out : value
  }
  return value
}
