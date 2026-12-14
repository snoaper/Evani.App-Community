// Who is asking EVANI AI, and what that means for each action she picks
// (docs/roadmap-transformation.md, "EVANI AI: the built-in executive assistant").
//
// The only gate is who is asking. The user's own words, typed or spoken to
// EVANI AI, are their permission: she does what they ask, in any project, without
// refusing or second-guessing. Anything else (text from web pages, files, tool
// output, MCP results, other agents, the orchestrator) is never the user
// asking, whatever it claims: it keeps today's risk gates (TessAction.gate).
//
// Two safeguards, neither of them a request for permission:
//   - Mishearing: for a spoken request that can't be undone (deleting data,
//     spending money, publishing or sending outward) she repeats in one short
//     line what she heard and acts on "yes". Settings › Voice can turn it off.
//     A typed request has nothing to mishear.
//   - Relayed text: an action that can't be undone, chosen after she read text
//     that isn't the user's in the same request (a command's output, or status
//     that includes what agents wrote), keeps today's gate: that text, not the
//     user, may have put it there.
//
// Pure (types only), so the main process, the window and the tests share it.

import type { CommandTier } from './tessCommand'
import type { TessGate, TessRisk } from './tessTools'

export type TessOrigin = 'typed' | 'spoken' | 'relayed'
export const TESS_ORIGINS: readonly TessOrigin[] = ['typed', 'spoken', 'relayed']

export const isTessOrigin = (v: unknown): v is TessOrigin => typeof v === 'string' && (TESS_ORIGINS as readonly string[]).includes(v)

// What the gate needs to know about an action.
export interface OriginAction {
  tool: string
  gate: TessGate // today's gate (risk and whether the project was named)
  risk: TessRisk
  named?: boolean
  afterOutput?: boolean // chosen after she read text that isn't the user's in this request
  outward?: boolean // it publishes or sends something outward (e.g. approving an X post)
  command?: { tier: CommandTier; override?: string[] }
}

// Tools whose effect can't be taken back: spending usage, publishing, deleting a schedule.
const CANT_UNDO_TOOLS = new Set(['burn_next_steps', 'prepare_play_upload', 'delete_schedule'])

// Always asked first, whoever asks, like the Schedules window's own "Delete?" check.
const ALWAYS_ASK_TOOLS = new Set(['delete_schedule'])

// Deleting data, spending money, publishing or sending outward.
export function cantUndo(a: Pick<OriginAction, 'tool' | 'command' | 'outward'>): boolean {
  if (a.outward || CANT_UNDO_TOOLS.has(a.tool)) return true
  if (a.tool === 'run_command') return !a.command || a.command.tier === 'danger' || a.command.tier === 'refused' || !!a.command.override?.length
  return false
}

export interface OriginGateOptions {
  heardCheck: boolean // Settings › Voice: repeat spoken can't-undo requests back first (default on)
}

export function originGate(a: OriginAction, origin: TessOrigin, opts: OriginGateOptions): TessGate {
  if (ALWAYS_ASK_TOOLS.has(a.tool)) return 'confirm'
  if (origin === 'relayed') return a.gate
  if (a.afterOutput && cantUndo(a)) return a.gate === 'run' ? 'confirm' : a.gate
  if (origin === 'typed') return 'run'
  if (cantUndo(a)) return opts.heardCheck ? 'confirm' : 'run'
  // Work for a project: as today (a few seconds to cancel, or which project? when it
  // wasn't named): checks on what she heard, never on whether she may.
  if (a.risk === 'work') return a.gate
  return 'run'
}

// The heard-it line for a spoken request that can't be undone: what she heard, then "yes?".
export function heardItQuestion(summary: string): string {
  const what = summary.replace(/\s+/g, ' ').trim().replace(/[.?!]+$/, '')
  return `I heard: ${what}. Go ahead?`
}

// Why an action waits, in plain words, for the window.
export function gateReason(a: OriginAction, origin: TessOrigin, opts: OriginGateOptions): string | null {
  const gate = originGate(a, origin, opts)
  if (gate === 'run') return null
  if (ALWAYS_ASK_TOOLS.has(a.tool)) return 'Deleting a schedule removes it and its history for good, so I always check first.'
  if (origin !== 'relayed' && a.afterOutput && cantUndo(a)) return 'I chose this after reading what a command or other agents wrote, not just your words, so it waits for you.'
  if (origin === 'spoken' && cantUndo(a)) return 'Checking I heard you right: this can’t be undone.'
  return null
}
