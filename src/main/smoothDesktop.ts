// "Keep my mouse and apps smooth while helpers work" (Settings › Computer use).
// Worker sessions and GPU helpers start in the owner's shared work job
// (procOwner.ts adds the launcher flags here); the owner caps that job's CPU
// and lowers its processes' disk, memory and GPU priority while the switch is
// on (rust-shell/procown/src/smooth.rs). Their environment also gets the build
// tools' "cores minus 2" (smoothDesktopCore.ts). Off: today's behaviour,
// below normal priority only. No Electron here (index.ts sets the switch).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { nextRequest, onWorkJobLine, ownerOn, sendWorkJob, workJobStatus } from './processJob'
import { buildToolEnv, cargoConfigSetsJobs, mergeEnv, smoothCommand, smoothDesktopOnByDefault, smoothLaunchFlags } from './smoothDesktopCore'

let on = smoothDesktopOnByDefault
let note: (line: string) => void = () => {}
let lastWords = ''

const readText = (f: string): string | null => {
  try {
    return fs.readFileSync(f, 'utf8')
  } catch {
    return null
  }
}

export const smoothDesktopIsOn = (): boolean => on

// The owner's work job, when there is one to join (Windows, owner running).
const workJob = (): string | null => (process.platform === 'win32' && ownerOn() ? (workJobStatus().workJob ?? null) : null)

// The launcher flags for a worker session or a GPU helper (procOwner.ts).
export const smoothFlags = (o: { gpuHelper?: boolean } = {}): string[] => smoothLaunchFlags({ workJob: workJob(), on, gpuHelper: o.gpuHelper })

// A worker's environment with the build tools' limits added (never over a value already set).
export function smoothEnv(env: Record<string, string | undefined> | undefined, project: string | undefined): Record<string, string | undefined> | undefined {
  if (!on) return env
  const base = env ?? { ...process.env }
  const cargoHome = base.CARGO_HOME || path.join(os.homedir(), '.cargo')
  const extra = buildToolEnv({ env: base, cores: os.availableParallelism?.() ?? os.cpus().length, cargoJobsSet: !!project && cargoConfigSetsJobs({ dir: project, cargoHome, readText }) })
  return Object.keys(extra).length ? mergeEnv(base, extra) : env
}

// Tell the owner the switch's state (on startup, after its restarts, and when you change it).
export function applySmoothDesktop(): void {
  if (!workJob()) return
  sendWorkJob(smoothCommand(nextRequest(), on))
}

// index.ts: the setting at startup and whenever Settings change it.
export function setSmoothDesktop(value: boolean, log?: (line: string) => void): void {
  if (log) note = log
  const changed = value !== on
  on = value
  if (changed) applySmoothDesktop()
}

// The owner says `ready` before it counts as on: tell it once that's settled.
onWorkJobLine((line) => {
  if (line.kind === 'ready') setImmediate(applySmoothDesktop)
  else if (line.kind === 'smooth') {
    const i = line.info
    const words = !i.on
      ? 'Helpers run as before (below normal priority only).'
      : i.how === 'none'
        ? `Helpers couldn't be capped${i.error ? ` (${i.error})` : ''}; they still run at low priority.`
        : i.how === 'affinity'
          ? `Helpers keep two cores free for you${i.mode === 'tight' ? ' (more while you use the PC)' : ''}.`
          : null
    // The cap's to and fro as you use the PC isn't news; a change of how it works is.
    if (words && words !== lastWords) note(words)
    lastWords = words ?? ''
  }
})
