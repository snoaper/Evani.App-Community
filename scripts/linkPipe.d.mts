export const AGENT_EXE: string
export function agentExeFor(platform: string): string
export const MAX_REPLY_BYTES: number
export const PIPE_CS: string
export const PIPE_PS: string
export function powershellPath(env?: Record<string, string | undefined>): string
export function httpRequest(method: string, route: string, token: string, body?: unknown): Buffer
export function parseHttpReply(raw: Buffer | string | null | undefined): { status: number; body: string } | null

export type PipeAnswer = { kind: 'ok'; raw: Buffer } | { kind: 'refused' | 'agent-changed' | 'no-pipe' | 'failed'; why: string }
export interface PipeHelper {
  call(pipe: string, exeRule: string, pid: number, request: Buffer): Promise<PipeAnswer>
  stop(): void
  running(): boolean
}
export function createPipeHelper(o?: { spawn?: () => import('node:child_process').ChildProcess; timeoutMs?: number; startMs?: number; idleMs?: number }): PipeHelper
export type MacCheckAnswer = { kind: 'ok' } | { kind: 'refused' | 'agent-changed' | 'no-pipe' | 'failed'; why: string }
export function macCheck(sock: string, exeRule: string, pid: number, o?: { deps?: unknown; timeoutMs?: number; seen?: Map<string, number> }): Promise<MacCheckAnswer>

export interface CheckedClient {
  call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', route: string, body?: unknown): Promise<any>
}
export function sharingOff(client: CheckedClient): Promise<boolean>
export interface SharingWas {
  v: 2
  enabled: boolean
  allowed: string[]
  paired: string[]
  clipboard: boolean
  device: string
  offAt: number
}
export type SharingBackResult = 'done' | 'retry' | 'refused' | 'changed' | 'other-pc'
export function sharingWas(state: unknown, o?: { device?: string; offAt?: number }): SharingWas | null
export function parseSharingWas(text: unknown): SharingWas | null
export function sharingOffKept(client: CheckedClient, now?: number, o?: { identity?: boolean }): Promise<{ ok: boolean; was: SharingWas | null }>
export function sharingBack(client: CheckedClient, was: SharingWas | null, o?: { mine?: Set<string>; check?: () => Promise<boolean> }): Promise<SharingBackResult>
export function makeCheckedClient(ep: { address: string; token: string; pid: number | null }, helper: PipeHelper, exeRule?: string): CheckedClient
