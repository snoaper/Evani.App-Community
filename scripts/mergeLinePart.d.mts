// Types for mergeLinePart.mjs (the merge line's check part that outlives a restart), so src/main/mergeLine.ts and
// src/main/mergeLineCore.ts read its record with the same rules that write it.
export const PART_RECORD_VERSION: number
export const PART_BEAT_MS: number
export const PART_STALE_MS: number
export interface PartExpect { candidate: string; tip: string; part: string }
export interface PartState { v: number; pid: number; startedAt: number; candidate: string; tip: string; part: string; attempt: number }
export interface PartResultRecord { v: number; code: number | null; ms: number; at: number; candidate: string; tip: string; part: string; attempt: number }
export type PartRecordView =
  | { kind: 'none' }
  | { kind: 'done'; result: PartResultRecord; state?: PartState }
  | { kind: 'running'; state: PartState }
  | { kind: 'gone'; state: PartState; stillAlive?: true }
export function partRecordDir(lineDir: string, o: { entryId: string; candidate: string; tip: string; part: string }): string
export function entryRecordsDir(lineDir: string, entryId: string): string
export function pidAlive(pid: number): boolean
export function readPartRecord(dir: string, expect: PartExpect, o?: { now?: number; alive?: (pid: number) => boolean; staleMs?: number }): PartRecordView
export function partOutput(dir: string, keep?: number): string
export function passedSoFar(dir: string, root: string): Set<string>
export function runRecordedPart(root: string, plan: unknown, part: string, o: { dir: string; candidate: string; env?: Record<string, string | undefined>; now?: () => number; smoke?: string[]; limits?: string[] }): Promise<number>
