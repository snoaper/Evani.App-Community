// Types for gateCore.mjs (used by src/main/safetyGate.ts and health.ts).

export type CheckLevel = 'required' | 'wanted'

export interface CheckSpec {
  id: string
  level: CheckLevel
  timeoutMs: number
  what: string
}

export interface CheckList {
  version: number
  budgetMs: number
  checks: CheckSpec[]
}

export type CheckStatus = 'passed' | 'failed' | 'skipped' | 'timed-out'

export interface CheckResult {
  id: string
  level: CheckLevel
  status: CheckStatus
  ms: number
  detail: string
}

export interface GateResults {
  list: number
  startedAt: string
  ms: number
  results: CheckResult[]
}

// `signal`: aborted when the check runs out of its time, so it stops what it started.
export type CheckFn = (signal: AbortSignal) => Promise<string | { skipped: string }>

export interface GateVerdict {
  ok: boolean
  failed: CheckResult[]
  warnings: CheckResult[]
  summary: string
}

export const GATE_FILE: string
export function parseCheckList(raw: unknown): CheckList
export function runChecks(list: CheckList, impls: Record<string, CheckFn>, o?: { now?: () => number; only?: string[] }): Promise<GateResults>
export function gateVerdict(gate: GateResults | null, holdTo: CheckList): GateVerdict
// Stage 6 T11: keeps the conformance smoke's records in the data folder (the newest per engine, family and source wins).
export function saveSmokeRecords(file: string, records: unknown, fsMod: typeof import('node:fs'), pathMod: typeof import('node:path')): number
