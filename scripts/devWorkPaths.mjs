// Resolving a checkout's work directory never creates it or records a file.
// Both the file ledger and the creator can use these path checks directly.
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

const LIVE_NAMES = ['Evani.App', 'Evani.App Beta']

function inside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// The folder that holds every checkout's work folder (not created): one of the places Disk clean-up may clean
// (src/main/diskContainCore.ts), and where test runs keep their temp files (`test-tmp/<run>`, scripts/test.mjs).
export function devWorkBase(env = process.env) {
  return env.EVANI_DEV_WORK
    ? path.resolve(env.EVANI_DEV_WORK)
    : env.LOCALAPPDATA
      ? path.join(env.LOCALAPPDATA, 'Evani.App-dev')
      : path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'evani-app-dev')
}

// The base for this checkout (not created).
export function devWorkRoot(repoRoot, env = process.env) {
  const repo = path.resolve(repoRoot)
  const id = `${path.basename(repo).replace(/[^A-Za-z0-9._-]+/g, '-') || 'repo'}-${crypto.createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 8)}`
  const base = devWorkBase(env)
  const root = path.join(base, id)
  const live = [env.LOCALAPPDATA, env.APPDATA].filter(Boolean).flatMap((d) => LIVE_NAMES.map((n) => path.join(d, n)))
  const hit = live.find((l) => inside(root, l))
  if (hit) throw new Error(`The dev work folder (${root}) would be inside the live app's folder ${hit}; set EVANI_DEV_WORK elsewhere.`)
  if (inside(root, repo)) throw new Error(`The dev work folder (${root}) would be inside the project folder; it must be outside it.`)
  return root
}
