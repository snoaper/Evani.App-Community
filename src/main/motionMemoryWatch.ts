// The memory watch on a running Evani.Motion export (the decisions: src/shared/motionMemory.ts createExportMemoryWatch).
// Every WATCH_MS it reads the PC's memory and, on Windows, each of the window's page processes: those that started after
// the export was admitted are its stages (each stage is its own page process, on its own loopback address). It then asks
// the export (through the hidden MotionHost) to swap stages past the ceiling for fresh ones, to run one section fewer, or
// to stop, and tells the memory warning what the export holds (appMemoryUsers.ts). One small process listing per look,
// only while an export runs.

import { execFile } from 'node:child_process'
import { createExportMemoryWatch, isRendererCmd, stagesOf, WATCH_MS, type PageProc, type WatchStep } from '../shared/motionMemory'
import { memoryNow } from './systemMemory'
import { dropAppMemoryUser, setAppMemoryUser } from './appMemoryUsers'

// The window's page processes: id, private memory (bytes) and command line, one per line.
const PAGE_PROCS_SCRIPT =
  "$ErrorActionPreference='SilentlyContinue';Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\"|ForEach-Object{'{0}|{1}|{2}' -f $_.ProcessId,$_.PrivatePageCount,(([string]$_.CommandLine) -replace '[\\r\\n|]',' ')}"

export function parsePageProcs(text: string): PageProc[] {
  const out: PageProc[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+)\|(\d+)\|(.*)$/.exec(line.trim())
    if (m) out.push({ pid: Number(m[1]), privBytes: Number(m[2]) || 0, cmd: m[3] })
  }
  return out
}

// null: not Windows, or the listing failed (the watch then goes by the PC's memory alone).
export function readPageProcs(marker: string, timeoutMs = 15_000): Promise<PageProc[] | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PAGE_PROCS_SCRIPT, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err && !stdout) return resolve(null)
        const all = parsePageProcs(String(stdout))
        // Only this window's (its WebView2 folder in the command line); another app's WebView2 is never counted.
        const mine = marker ? all.filter((p) => p.cmd.toLowerCase().includes(marker)) : all
        resolve(mine)
      }
    )
  })
}

export interface WatchOptions {
  jobId: string
  label: string // "Satoshi's Deep, MP4"
  projectId: string
  sections: number
  marker: string // the window's WebView2 folder, lower case (in every one of its processes' command lines)
  ask: (req: { recycle?: number; shed?: boolean; stop?: boolean }) => void
  stop: () => void // the owner's Stop on the memory warning
  log: (line: string) => void
  budget: () => number
  every?: number
}

export function startMotionMemoryWatch(o: WatchOptions): { ready: Promise<void>; end(): void } {
  const watch = createExportMemoryWatch()
  let before: Map<number, number> | null = null
  let sections = Math.max(1, Math.floor(o.sections) || 1)
  let ended = false
  let busy = false
  let stopped = false
  let timer: NodeJS.Timeout | null = null
  const userId = `motion-export:${o.jobId}`

  async function look(): Promise<void> {
    if (busy || ended) return
    busy = true
    try {
      const procs = before ? await readPageProcs(o.marker) : null
      if (ended) return
      const m = memoryNow()
      const stages = procs && before ? stagesOf(procs, before) : []
      const step: WatchStep = watch.look({ totalBytes: m.totalBytes, availBytes: m.availBytes, budget: o.budget(), stages, sections })
      setAppMemoryUser({ id: userId, kind: 'motion-export', label: 'An Evani.Motion export', detail: o.label, projectId: o.projectId, bytes: step.exportBytes, at: Date.now(), stop: o.stop, stopLabel: 'Stop the export' })
      if (step.why) o.log(`motion export ${o.jobId}: ${step.why}`)
      if (step.stop && !stopped) {
        stopped = true
        o.ask({ stop: true })
      } else if (step.recycle || step.shed) {
        o.ask({ ...(step.recycle ? { recycle: step.recycle } : {}), ...(step.shed ? { shed: true } : {}) })
        if (step.shed) sections = Math.max(1, sections - 1)
      }
    } catch (e) {
      o.log(`motion export ${o.jobId}: memory look failed: ${(e as Error)?.message ?? e}`)
    } finally {
      busy = false
    }
  }

  // What was there before the export's stages opened: the window, its tabs, the preview.
  const ready = readPageProcs(o.marker, 8_000).then((p) => {
    before = p ? new Map(p.filter((x) => isRendererCmd(x.cmd)).map((x) => [x.pid, x.privBytes])) : null
    if (ended) return
    timer = setInterval(() => void look(), o.every ?? WATCH_MS)
    timer.unref?.()
  })
  return {
    ready,
    end() {
      ended = true
      if (timer) clearInterval(timer)
      dropAppMemoryUser(userId)
    }
  }
}
