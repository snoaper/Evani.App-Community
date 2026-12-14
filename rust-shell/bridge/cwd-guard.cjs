// The sidecar (and everything it starts) never works inside Evani.App's install
// folder. The shell starts the sidecar in <install>/resources/app; a child that
// inherits that working folder and outlives Evani.App (a document opened in
// Word, whose helper kept it for a day) stops the next update from moving the
// install folder aside (shell-updater.mjs, "Back up the current version";
// rust-shell/procown/src/holders.rs does the same for the shell itself).
//
//   const { leaveInstallFolder } = require('./cwd-guard.cjs')
//   leaveInstallFolder({ installDir, to: profile })

'use strict'
const path = require('node:path')
const os = require('node:os')

const norm = (p, platform) => {
  const r = path.resolve(String(p)).replace(/[\\/]+$/, '')
  return platform === 'win32' ? r.toLowerCase() : r
}

// `p` is `dir` or inside it ("…\Evani.App Beta" is not inside "…\Evani.App").
function insideDir(p, dir, platform = process.platform) {
  if (!p || !dir) return false
  const a = norm(p, platform)
  const d = norm(dir, platform)
  return a === d || a.startsWith(d + path.sep) || a.startsWith(d + '/')
}

// The installed copy's folder (the shell's exe is at its top), or null when
// this isn't an installed copy (a run from the repo).
function installDirOf(env = process.env) {
  if (env.EVANI_SHELL_PACKAGED !== '1' || !env.EVANI_SHELL_EXE) return null
  return path.dirname(env.EVANI_SHELL_EXE)
}

// The working folder a child should get: `wanted` unless it's missing or inside
// the install folder, then `fallback` (the project, the data folder, home).
function safeCwd(wanted, { installDir, fallback = os.homedir() } = {}) {
  if (wanted && !insideDir(wanted, installDir)) return wanted
  return fallback && !insideDir(fallback, installDir) ? fallback : os.homedir()
}

// Moves this process's working folder out of the install folder. Returns the
// new folder, or null when it was already outside (or the move failed).
function leaveInstallFolder({ installDir, to, cwd = process.cwd(), chdir = (d) => process.chdir(d) } = {}) {
  if (!installDir || !insideDir(cwd, installDir)) return null
  const target = safeCwd(null, { installDir, fallback: to })
  try {
    chdir(target)
    return target
  } catch {
    return null
  }
}

module.exports = { insideDir, installDirOf, safeCwd, leaveInstallFolder }
