// Evani.App's own Mac check before a covered Mac publish (ASK-26; the third Launch Pad review's S5). Electron-free:
// tests/launchPadReview3.test.mjs runs it against stand-in release folders and stand-in check scripts.
//
// The Mac check's record (release/<v>/mac-check.json, scripts/release/macCheckRecord.mjs) is a file anyone can write, so
// on its own it only guards against mistakes. When the release grant covers the Mac publish (release-publish --only mac),
// Evani.App doesn't take that file's word: right then, in its own process, it runs the folder's Mac check itself (the
// script the grant has just proven is the main branch's as pinned at Start, src/main/launchPadGitCore.ts), and lets the
// step go ahead only when that run passed and the record it wrote, during that run, names exactly the Mac files there
// now, byte for byte. A record written by hand, an older pass, a failed check or a file changed since: the step is refused.
// In the app it runs with the trusted Node.js from its install folder (signature checked) in an environment built from
// nothing (launchPadGrant.ts, launchPadToolsCore.ts; the fourth review's S2), and the check itself fails a dmg without
// its licence (scripts/release/check-mac.mjs; the fourth review's S4).

import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const MAC_CHECK_SCRIPT = 'scripts/release/check-mac.mjs'
export const MAC_CHECK_RECORD = 'mac-check.json'
// As scripts/release/plan.mjs isMacFile.
const isMacFile = (n: string): boolean => /\.(dmg|zip)(\.blockmap)?$/i.test(n) || n === 'latest-mac.yml'
// The two installers and their update archives are hundreds of MiB each.
// Check every byte independently without loading a whole archive on the UI path.
async function sha512(file: string): Promise<string> {
  const hash = crypto.createHash('sha512')
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 256 * 1024 })) hash.update(chunk)
  return hash.digest('base64')
}

async function macSnapshot(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  for (const name of (await fs.promises.readdir(dir)).filter(isMacFile).sort()) {
    const stat = await fs.promises.lstat(path.join(dir, name), { bigint: true })
    if (!stat.isFile()) throw new Error('Expected a regular release file')
    files.set(name, [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/'))
  }
  return files
}
const lastLines = (text: string, n = 3): string => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-n).join(' / ').slice(0, 300)

export interface MacCheckOptions {
  signal?: AbortSignal
  node?: string // the node that runs the check (default: Evani.App's own)
  env?: NodeJS.ProcessEnv // the environment to start from (default: Evani.App's own, never the helper's shell)
  timeoutMs?: number
  now?: () => number
}

// Evani.App's own node, as a plain node (Electron's binary needs ELECTRON_RUN_AS_NODE), with nothing that changes how
// node runs a script (NODE_OPTIONS, NODE_PATH, npm settings).
function nodeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !/^NODE_(OPTIONS|PATH)$/i.test(k) && !/^npm_config_/i.test(k)) env[k] = v
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/**
 * Runs the release folder's Mac check for `version` itself and says why its Mac files may not publish (null: it passed
 * just now, on exactly the Mac files there now). See the top of this file.
 */
export async function runMacCheckIn(folder: string, version: string, o: MacCheckOptions = {}): Promise<string | null> {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !path.isAbsolute(folder)) return 'Evani.App couldn’t read which Mac check to run, so the Mac files weren’t published'
  const now = o.now ?? Date.now
  const dir = path.join(folder, 'release', version)
  const startedAt = now()
  const ran = await new Promise<{ code: number; out: string }>((resolve) => {
    execFile(o.node ?? process.execPath, [path.join(folder, MAC_CHECK_SCRIPT), version], { cwd: folder, signal: o.signal, env: nodeEnv(o.env ?? process.env), timeout: o.timeoutMs ?? 15 * 60_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
      resolve({ code, out: `${stdout ?? ''}\n${stderr ?? ''}` })
    })
  })
  if (ran.code !== 0) return `Evani.App ran the Mac check itself just now and it didn’t pass (${lastLines(ran.out) || `exit ${ran.code}`}), so the Mac files weren’t published`
  let rec: { version?: unknown; checkedAt?: unknown; files?: unknown } | null = null
  try {
    rec = JSON.parse(await fs.promises.readFile(path.join(dir, MAC_CHECK_RECORD), 'utf8'))
  } catch {
    return 'the Mac check Evani.App ran left no record of what it checked, so the Mac files weren’t published'
  }
  if (!rec || rec.version !== version || !rec.files || typeof rec.files !== 'object' || Array.isArray(rec.files)) return `the Mac check record isn’t for ${version}, so the Mac files weren’t published`
  // Written by the run Evani.App just watched (check-mac removes any older record when it starts).
  const at = Date.parse(String(rec.checkedAt ?? ''))
  if (!Number.isFinite(at) || at < startedAt - 1000) return 'the Mac check record is older than the check Evani.App just ran, so the Mac files weren’t published'
  const files = rec.files as Record<string, unknown>
  try {
    const initial = await macSnapshot(dir)
    if (!initial.size) return `there are no Mac files in release/${version}, so nothing was published`
    for (const n of initial.keys()) {
      const want = Object.prototype.hasOwnProperty.call(files, n) ? files[n] : null
      if (typeof want !== 'string' || !want) return `${n} wasn’t checked by the Mac check Evani.App ran, so the Mac files weren’t published`
      if (want !== await sha512(path.join(dir, n))) return `${n} changed after the Mac check Evani.App ran, so the Mac files weren’t published`
    }
    const gone = Object.keys(files).find((n) => !initial.has(n))
    if (gone) return `the Mac check record names ${gone}, which isn’t there, so the Mac files weren’t published`
    // Other work may proceed during the reads. Refuse a changed file set,
    // including a file replaced after its own digest was read.
    const last = await macSnapshot(dir)
    if (initial.size !== last.size || [...initial].some(([name, stamp]) => last.get(name) !== stamp)) {
      return 'the Mac files changed during verification, so the Mac files weren’t published'
    }
  } catch {
    return `release/${version} couldn’t be read, so the Mac files weren’t published`
  }
  return null
}
