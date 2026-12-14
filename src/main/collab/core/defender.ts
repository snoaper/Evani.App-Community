// Windows Defender's command-line scan of one quarantined file, without admin:
//   MpCmdRun.exe -Scan -ScanType 3 -File <file> -DisableRemediation
// Exit 0: nothing found. Exit 2: a threat (Defender's own real-time protection may also take the
// file away first, which counts as a threat). Anything else, no MpCmdRun, or not Windows: "scan
// unavailable", and the file waits for a person's review (design §9.8).
// The file is written to the quarantine folder first (never the shared folder) and removed after.
// Scan on arrival only (SAFE-22): one file at a time, at below-normal priority, each set of bytes once
// (the answer is kept by its fingerprint, so a second delivery or the Owner's later Accept never scans
// it again). Never a folder sweep, never on a timer, never what Evani.App made itself.
// tests/collabScan.test.mjs, tests/scanOnArrival.test.mjs (stand-in runners; no real threat is ever written).

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DefenderResult } from './scan'

export function findMpCmdRun(env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform !== 'win32') return null
  const candidates: string[] = []
  const pd = env.ProgramData ?? 'C:\\ProgramData'
  const platform = path.join(pd, 'Microsoft', 'Windows Defender', 'Platform')
  try {
    const versions = fs.readdirSync(platform).sort().reverse()
    for (const v of versions) candidates.push(path.join(platform, v, 'MpCmdRun.exe'))
  } catch {
    /* no platform folder */
  }
  candidates.push(path.join(env.ProgramFiles ?? 'C:\\Program Files', 'Windows Defender', 'MpCmdRun.exe'))
  return candidates.find((c) => fs.existsSync(c)) ?? null
}

// One file, never a folder: ScanType 3 is Defender's custom scan, given exactly this file.
export const scanArgs = (file: string): string[] => ['-Scan', '-ScanType', '3', '-File', file, '-DisableRemediation']

// The scan runs below normal priority, so it never competes with the user's work.
export function lowerPriority(pid: number | undefined): void {
  if (!pid) return
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {
    /* already ended */
  }
}

export type RunScan = (exe: string, file: string, timeoutMs: number) => Promise<number | null>

const runScan: RunScan = (exe, file, timeoutMs) =>
  new Promise((resolve) => {
    let done = false
    const child = spawn(exe, scanArgs(file), { windowsHide: true, stdio: 'ignore' })
    lowerPriority(child.pid)
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try {
        child.kill()
      } catch {
        /* gone */
      }
      resolve(null)
    }, timeoutMs)
    child.on('error', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(null)
    })
    child.on('exit', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(code)
    })
  })

// A scanner bound to a quarantine folder. exe: MpCmdRun's path (null: unavailable).
// Answers are kept by the bytes' fingerprint ("unavailable" isn't kept: it may work next time).
export function createDefenderScanner(o: { quarantineDir: string; exe?: string | null; run?: RunScan; timeoutMs?: number }) {
  const exe = o.exe === undefined ? findMpCmdRun() : o.exe
  const run = o.run ?? runScan
  let n = 0
  const known = new Map<string, DefenderResult>()
  let queue: Promise<unknown> = Promise.resolve()
  const scanOnce = async (data: Uint8Array, sharedPath: string): Promise<DefenderResult> => {
    const key = crypto.createHash('sha256').update(data).digest('hex')
    const had = known.get(key)
    if (had) return had
    const said = await scan(data, sharedPath)
    if (said !== 'unavailable') {
      known.set(key, said)
      while (known.size > 2000) known.delete(known.keys().next().value!)
    }
    return said
  }
  // One at a time: a second file waits for the first, and the same bytes arriving twice are scanned once.
  return (data: Uint8Array, sharedPath: string): Promise<DefenderResult> => {
    const next = queue.then(() => scanOnce(data, sharedPath))
    queue = next.catch(() => undefined)
    return next
  }
  async function scan(data: Uint8Array, sharedPath: string): Promise<DefenderResult> {
    if (!exe) return 'unavailable'
    fs.mkdirSync(o.quarantineDir, { recursive: true })
    // Keep the extension (Defender looks at it) but never the folders of the peer's path.
    const e = path.extname(sharedPath).replace(/[^.\w]/g, '').slice(0, 12)
    const file = path.join(o.quarantineDir, `scan-${process.pid}-${Date.now()}-${n++}${e}`)
    try {
      fs.writeFileSync(file, data)
    } catch {
      return 'threat' // real-time protection refused the write
    }
    try {
      const code = await run(exe, file, o.timeoutMs ?? 60_000)
      if (code === 2 || !fs.existsSync(file)) return 'threat'
      return code === 0 ? 'clean' : 'unavailable'
    } finally {
      try {
        fs.rmSync(file, { force: true })
      } catch {
        /* Defender may hold it a moment */
      }
    }
  }
}
