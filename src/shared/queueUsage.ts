// The computer queue's live numbers (owner's request, 2026-10-30: "show the percentage of the RAM usage, the CPU usage,
// and the GPU usage" on each running job, and "the total usage of those three": the whole computer, then what Evani
// uses). Measured in the main process only while the panel is open (src/main/queueUsage.ts, queueUsageCore.ts); shown
// by src/renderer/src/components/ComputerQueuePanel.tsx. Pure: no Electron, no fs (tests/queueUsage.test.mjs).
//
// Every number is a share of the whole computer, like Task Manager: CPU over all logical cores (100% = every core
// busy), RAM over total physical memory, GPU as the system reports its busiest engine. A number that can't be measured
// is null, with a note saying why; the panel shows a red dash with that note on hover, never 0% or an error.

export const USAGE_EVERY_MS = 2000
/** The window renews its watch this often while the panel is open; the main process stops sampling after USAGE_LEASE_MS without one. */
export const USAGE_RENEW_MS = 10_000
export const USAGE_LEASE_MS = 25_000
/** After the panel closes the sampler runs on this long, so it opens again with numbers (not dashes while it starts). */
export const USAGE_LINGER_MS = 60_000
/** The sampler's second look comes this soon after its first: CPU needs two looks, so the first numbers come at once. */
export const USAGE_FIRST_GAP_MS = 500

export interface UsageCell {
  value: number | null // percent of the whole computer, 0-100; null: not measured
  note?: string // why it is not measured (shown on hover)
}

export interface UsageTriple {
  cpu: UsageCell
  ram: UsageCell
  gpu: UsageCell
}

export interface QueueUsageView {
  at: number
  machine: UsageTriple // the whole computer
  evani: UsageTriple // Evani.App and everything it started (the helper host and helper sessions too, even after a restart)
  other: UsageTriple // the rest of the computer: Windows, Defender, search indexing, your own programs. Never guessed as Evani's.
  /** Programs that run on after the helper that started them ended, in Evani's work folders (counted in `evani`). */
  leftovers: { pid: number; label: string }[]
  jobs: Record<string, UsageTriple> // by queue entry id (running jobs only)
}

export const unknownCell = (note: string): UsageCell => ({ value: null, note })
export const unknownTriple = (note: string): UsageTriple => ({ cpu: unknownCell(note), ram: unknownCell(note), gpu: unknownCell(note) })

/** "12%", "<1%" for a little above nothing, "0%"; "—" when not measured. */
export function percentText(cell: UsageCell | undefined): string {
  const v = cell?.value
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  if (v > 0 && v < 1) return '<1%'
  return `${Math.round(Math.min(100, Math.max(0, v)))}%`
}

/** What "Other" means, for its row's hover. */
export const OTHER_NOTE = "Everything on the computer that isn't Evani.App's: Windows itself, Windows Defender and search indexing (they react to Evani's files but aren't Evani), and your own programs."

export const USAGE_LABELS ={ cpu: 'CPU', ram: 'RAM', gpu: 'GPU' } as const
export type UsageKey = keyof typeof USAGE_LABELS
export const USAGE_KEYS: readonly UsageKey[] = ['cpu', 'ram', 'gpu']

/** The hover text of one number: what it measures, or why it isn't measured. */
export function cellTitle(key: UsageKey, cell: UsageCell | undefined, whose: 'job' | 'machine' | 'evani' | 'other'): string {
  const what =
    whose === 'other'
      ? { cpu: `CPU used by everything else. ${OTHER_NOTE}`, ram: `Memory used by everything else. ${OTHER_NOTE}`, gpu: `Graphics card used by everything else. ${OTHER_NOTE}` }[key]
      : whose === 'job'
      ? { cpu: "This job's share of all the computer's CPU (its helper's command and every program it started)", ram: "This job's share of the computer's memory", gpu: "This job's load on the graphics card" }[key]
      : whose === 'evani'
        ? { cpu: "Evani.App's share of all the computer's CPU (the app, its helpers and their jobs)", ram: "Evani.App's share of the computer's memory", gpu: "Evani.App's load on the graphics card" }[key]
        : { cpu: 'How busy the whole CPU is (all cores), like Task Manager', ram: 'How much of the computer’s memory is in use', gpu: 'How busy the graphics card is (its busiest engine), like Task Manager' }[key]
  if (!cell || cell.value === null) return `${USAGE_LABELS[key]}: not measured. ${cell?.note ?? 'No reading yet.'}`
  return `${what}: ${percentText(cell)}`
}

/** A job's line, as plain text (tests and the tooltip): "CPU 12% · RAM 4% · GPU 0%". */
export const usageLine = (t: UsageTriple): string => USAGE_KEYS.map((k) => `${USAGE_LABELS[k]} ${percentText(t[k])}`).join(' · ')
