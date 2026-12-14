// A crash file found at the next start, in plain words (crashReport.ts scanDumpsAtStart): which
// part of Evani.App crashed, how, and whether the computer was short of memory at the time, from
// the file itself (minidumpCore.ts) and the last health snapshot the crashed run left
// (freezeWatch.ts last-activity.json, kept as last-activity.previous.json). Electron-free
// (tests/minidump.test.mjs).
//
// Before (2026-11-06, @jdholst): every such report said "unknown crashed", whatever crashed and
// however; the three on his Mac shared one signature only because they said nothing.

import { addressHint, type CrashWhere, type DumpFacts } from './minidumpCore'
import { nodeReportPlain, type UnreadableKind } from './nodeReportCore'
import { snapshotLow, type SnapshotMemory } from './systemMemoryCore'
import { heapNear, type HeapReading } from './heapWatchCore'

export interface NativeCrashInfo {
  plain: string // what happened, in a few plain sentences
  exception?: string // e.g. EXC_BAD_ACCESS, EXCEPTION_ACCESS_VIOLATION
  oom?: true // the crash itself says it ran out of memory
  inferred?: true // the part that crashed was worked out (the app closed when the file was written), not read
  memory?: { totalMB: number; availMB?: number; freeMB?: number; pressure?: string; swapUsedMB?: number; low: 'yes' | 'maybe' | 'no' }
  // Newer (0.4.1, optional; schema 2 readers ignore what they don't know): where it crashed, from the
  // crash file (minidumpCore.ts readCrashWhere), and the crashed run's last steps before it (crashTrail).
  where?: CrashWhere
  trail?: string[]
  // Newer (0.7.2): why the crash file gave no facts (nodeReportCore.ts unreadableWhy), and the main process's last
  // JavaScript memory reading before it ended (heapWatchCore.ts, the crashed run's marker).
  unreadable?: UnreadableKind
  heap?: { usedMB: number; limitMB: number }
}

export interface TrailMarker {
  activities?: { at: number; what: string }[]
  browser?: { at: number; what: string }[]
}

export const TRAIL_MAX = 15
export const TRAIL_WINDOW_MS = 10 * 60_000

// The crashed run's last steps (its "last things it was doing", with the Browser tab's own steps kept
// apart: freezeWatch.ts), oldest first, each with how long before the crash file it was: "-4s Browser: ...".
// Only steps from the 10 minutes before the crash (or a few seconds after: the file is written a moment late).
export function crashTrail(marker: TrailMarker | null | undefined, crashAt: number, max = TRAIL_MAX): string[] {
  if (!marker) return []
  const seen = new Set<string>()
  const all: { at: number; what: string }[] = []
  for (const list of [marker.activities, marker.browser]) {
    if (!Array.isArray(list)) continue
    for (const a of list) {
      if (!a || typeof a.at !== 'number' || typeof a.what !== 'string') continue
      if (a.at < crashAt - TRAIL_WINDOW_MS || a.at > crashAt + 10_000) continue
      const k = `${a.at}|${a.what}`
      if (seen.has(k)) continue
      seen.add(k)
      all.push(a)
    }
  }
  all.sort((a, b) => a.at - b.at)
  return all.slice(-max).map((a) => {
    const s = Math.round((crashAt - a.at) / 1000)
    return `${s >= 0 ? `-${s}s` : `+${-s}s`} ${a.what.slice(0, 200)}`
  })
}

// The module a crash happened in, in a few plain words.
function placeOf(where: CrashWhere | undefined): string {
  const top = where?.frames[0]
  if (!top) return ''
  const m = /^(?:\(lr\) )?(.+?) \+0x/.exec(top)
  if (!m) return 'It happened outside every part of the program it knows about.'
  const name = m[1]
  if (/^(Electron Framework|electron(\.exe)?|Electron)$/i.test(name)) return 'It happened inside Electron, the framework Evani.App is built on.'
  if (/^(Evani\.App|evani)/i.test(name)) return 'It happened in Evani.App’s own program file.'
  return `It happened in ${name}.`
}

// Chromium's process types, in the words the reports use elsewhere (Electron's child-process-gone types).
const TYPE: Record<string, string> = {
  browser: 'main',
  renderer: 'renderer',
  'gpu-process': 'GPU',
  utility: 'Utility',
  'crashpad-handler': 'crash-reporter',
  zygote: 'zygote',
  ppapi: 'Pepper Plugin'
}

const WHO: Record<string, string> = {
  main: 'Evani.App’s main process crashed, which closes the whole app.',
  renderer: 'A window or page inside Evani.App crashed.',
  GPU: 'Evani.App’s graphics process crashed.',
  Utility: 'One of Evani.App’s helper processes (a utility process) crashed.',
  'crash-reporter': 'Evani.App’s crash reporter crashed.'
}

function how(name: string | undefined): string {
  if (!name) return ''
  if (/BAD_ACCESS|ACCESS_VIOLATION|IN_PAGE_ERROR|SIGSEGV|SIGBUS/.test(name)) return 'It tried to use memory it couldn’t reach (a bad memory access).'
  if (/BREAKPOINT|BAD_INSTRUCTION|ILLEGAL_INSTRUCTION|SIGTRAP|SIGILL|STACK_BUFFER_OVERRUN/.test(name))
    return 'It stopped itself on purpose after an internal check failed (Chromium also does this when it can’t get memory).'
  if (/EXC_CRASH|SIGABRT/.test(name)) return 'It was aborted.'
  if (/EXC_RESOURCE/.test(name)) return 'macOS stopped it for using too much memory or processor time.'
  if (/EXC_GUARD/.test(name)) return 'macOS stopped it for misusing a protected resource.'
  if (/STACK_OVERFLOW/.test(name)) return 'It ran out of stack space.'
  if (/HEAP_CORRUPTION/.test(name)) return 'Its memory was corrupted.'
  if (/NO_MEMORY|COMMITMENT_LIMIT|OUT_OF_MEMORY/.test(name)) return 'It ran out of memory.'
  return ''
}

export function describeNativeCrash(o: {
  facts: DumpFacts | null
  platform: string // the system the app runs on (process.platform)
  snapshot?: SnapshotMemory | null // the crashed run's last health snapshot (its pc block), when it was taken shortly before
  appClosed: boolean // the crashed run's last sign of life was within moments of the crash file: the app itself went
  trail?: string[] // the crashed run's last steps (crashTrail), only when it is that run's (appClosed)
  unreadable?: { kind: UnreadableKind; plain: string } | null // why the file gave no facts (nodeReportCore.ts unreadableWhy)
  heap?: HeapReading | null // the crashed run's last JavaScript memory reading (its marker), only when it is that run's
}): { process: { type: string; reason: string }; crash: NativeCrashInfo } {
  const f = o.facts
  const ptype = f?.ptype ? (TYPE[f.ptype] ?? f.ptype) : null
  const type = ptype ?? (o.appClosed ? 'main' : 'unknown')
  const oom = !!f?.oom
  const exception = f?.exception?.name
  const low = o.snapshot ? snapshotLow(o.snapshot, o.platform) : 'no'
  const s = o.snapshot
  const memory: NativeCrashInfo['memory'] | undefined =
    s && Number(s.totalMB) > 0
      ? {
          totalMB: Number(s.totalMB),
          ...(typeof s.availMB === 'number' ? { availMB: s.availMB } : {}),
          ...(typeof s.freeMB === 'number' ? { freeMB: s.freeMB } : {}),
          ...(s.pressure ? { pressure: s.pressure } : {}),
          ...(typeof s.swapUsedMB === 'number' ? { swapUsedMB: s.swapUsedMB } : {}),
          low
        }
      : undefined

  const gb = (mb: number) => `${Math.round(mb / 1024)} GB`
  const parts: string[] = []
  parts.push(WHO[type] ?? (type === 'unknown' ? 'A part of Evani.App crashed, and the crash file doesn’t say which.' : `Evani.App’s ${type} process crashed.`))
  if (!f) parts.push(`The crash file couldn’t be read on this computer.${o.unreadable ? ` ${o.unreadable.plain}` : ''}`)
  else if (f.node) parts.push(nodeReportPlain(f.node))
  else if (oom) parts.push('It ran out of memory.')
  else {
    const h = how(exception)
    if (h) parts.push(h)
  }
  const where = f?.where
  if (where) {
    const place = placeOf(where)
    if (place) parts.push(place)
    const hint = addressHint(where.address)
    if (hint) parts.push(`It reached for ${hint}.`)
  }
  // The main process's own JavaScript memory at its last reading: near its limit, the likeliest cause when the file
  // itself can't say (it ran out of memory on 16 Nov 2026 with 4,081 of 4,288 MB in use).
  const heap = o.heap && o.heap.limitMB > 0 ? { usedMB: o.heap.usedMB, limitMB: o.heap.limitMB } : undefined
  if (heap && heapNear(heap) && !oom && !f?.node)
    parts.push(`Its JavaScript memory was at ${heap.usedMB.toLocaleString('en-GB')} of ${heap.limitMB.toLocaleString('en-GB')} MB at its last reading, close to the limit at which Node stops it: it most likely ran out of that memory.`)
  if (memory && low === 'yes')
    parts.push(
      `The computer was very short of memory at the time (${typeof memory.availMB === 'number' ? `${memory.availMB} MB` : `${memory.freeMB} MB`} of ${gb(memory.totalMB)} available${memory.pressure === 'critical' ? ', and macOS said memory was critical' : ''}), the most likely cause.`
    )
  else if (memory && low === 'maybe')
    parts.push(
      `Free memory looked very low at the time (${memory.availMB ?? memory.freeMB} MB of ${gb(memory.totalMB)}), but that reading can’t say for sure on a Mac, where memory used for caches counts as not free.`
    )
  return {
    process: { type, reason: oom ? 'out-of-memory' : 'crashed' },
    crash: {
      plain: parts.join(' '),
      ...(exception ? { exception } : {}),
      ...(oom ? { oom: true as const } : {}),
      ...(!ptype && o.appClosed ? { inferred: true as const } : {}),
      ...(memory ? { memory } : {}),
      ...(where && where.frames.length ? { where } : {}),
      ...(o.trail?.length ? { trail: o.trail.slice(-TRAIL_MAX) } : {}),
      ...(!f && o.unreadable ? { unreadable: o.unreadable.kind } : {}),
      ...(heap ? { heap } : {})
    }
  }
}

// The crashed run's last sign of life (its marker's heartbeat) against the crash file's time: the
// app itself went when the file was written (a few seconds' write, a little clock slack).
export const appClosedNear = (heartbeatAt: unknown, dumpAt: number): boolean =>
  typeof heartbeatAt === 'number' && heartbeatAt <= dumpAt + 10_000 && heartbeatAt >= dumpAt - 120_000
