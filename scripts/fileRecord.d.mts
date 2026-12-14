// Types for fileRecord.mjs (the record of what Evani.App and its helpers make in a project), so the app's code uses
// the same implementation as the check scripts (src/main/diskRecordCore.ts).
export const RECORD_DIR: string
export const RECORD_FILE: string
export const RECORD_MAX: number
export const RECORD_MAX_BYTES: number
export const RECORD_SAME_MS: number
export const RECORD_JOBS_MAX: number
export const WORK_PREFIX: string
export const RECORD_RULES: Readonly<Record<string, string>>

export interface MadeEntry {
  path: string // from the project folder (forward slashes), `work:<path>` in its work folder, else the full path
  category: string
  by: string
  purpose: string
  rule: string
  at: number // when it was last noted
  since?: number // when it was first noted (a note says who wrote there from then on, not who made what was there before)
  job?: string // the job that wrote there last
  jobs?: string[] // every job that wrote there, the newest last (at most RECORD_JOBS_MAX)
  more?: boolean // more jobs wrote there than the entry can name
  created?: boolean // proof that the step made it: the path was not there before the step and was there after it
  again?: boolean // it can be made again by the same command (build output, temp files): every note of it said so
  end?: MadeEnd // the jobs it names had all ended then (written when a job ends; a job writing there again takes it off)
  hold?: MadeHold // what keeps the thing from then on, and when that ends
}

// How the jobs an entry names ended: every one finished; one was paused, put on hold or stopped; or one can no longer
// be found (its thread left the list of threads before it was settled).
export type MadeEndHow = 'finished' | 'stopped' | 'gone'
export interface MadeEnd {
  at: number
  how: MadeEndHow
}
// What keeps something, and when the keep ends: on a date (`until`, ms) or when something happens (`when`, in words).
export interface MadeHold {
  why: string
  until?: number
  when?: string
}

export interface MadeInput {
  path: string
  category: string
  by?: string
  purpose?: string
  rule?: string
  job?: string
  created?: boolean
  again?: boolean
}

type Env = Record<string, string | undefined>

export function recordPath(projectRoot: string): string
export function recordKey(projectRoot: string, target: string, env?: Env): string
export function resolveKey(projectRoot: string, key: string, env?: Env): string | null
export function isOutsideKey(key: string): boolean
export function readMade(projectRoot: string, strict?: boolean): Map<string, MadeEntry>
export function madeFor(made: Map<string, MadeEntry>, projectRoot: string, target: string, env?: Env): MadeEntry | null
export function recordMade(projectRoot: string, entry: MadeInput, o?: { now?: () => number; env?: Env; max?: number; maxBytes?: number }): boolean
export function forgetMade(projectRoot: string, targets: readonly string[], o?: { env?: Env }): number
export function pruneMade(projectRoot: string, o?: { env?: Env; exists?: (abs: string) => boolean; max?: number }): { kept: number; dropped: number }
export function forgetRecent(): void
export const END_HOWS: readonly MadeEndHow[]
export function cleanEnd(x: unknown): MadeEnd | null
export function cleanHold(x: unknown): MadeHold | null
// A job's list of what it made or wrote in (each with its full path).
export function manifestOf(projectRoot: string, job: string, o?: { env?: Env }): (MadeEntry & { abs: string })[]
export function stampEnd(projectRoot: string, target: string, end: MadeEnd, hold?: MadeHold | null, o?: { env?: Env }): boolean
export function recordHold(projectRoot: string, target: string, hold: MadeHold | null, o?: { env?: Env }): boolean
