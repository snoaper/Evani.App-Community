// Claude Code's Artifact tool (publishes a page to claude.ai) is held for the user's
// click: the PreToolUse hook below goes on every orchestrator and web chat
// (orchestrator.ts, webChats.ts). The rules are in publishGateCore.ts; the card is
// raised and answered in attention.ts (it can't be imported here: that would loop
// back through chat.ts), which calls setPublishWiring.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk'
import { burnGate } from './burnGate'
import { createPublishGate, type PublishAsk } from './publishGateCore'
import { ownerWordLine } from './ownerGrants'

interface Wiring {
  away(): boolean
  bypassSkips?(projectId: string): boolean
  ceoHeld?(projectId: string): boolean
  waitMs(): number
  raise(ask: PublishAsk): boolean
  close(key: string, why: string): void
}

let wiring: Wiring | null = null
export function setPublishWiring(w: Wiring): void {
  wiring = w
}

const HEAD_BYTES = 64 * 1024
const PAGE_TYPES = /\.(html?|md|markdown|txt)$/i

// The page's size and start, for the card (a plain read; nothing in it is run).
function readPage(input: Record<string, unknown>, cwd: string | undefined): { bytes?: number; head?: string } | undefined {
  const file = typeof input.file_path === 'string' ? input.file_path : ''
  if (!file || !PAGE_TYPES.test(file)) return undefined
  try {
    const full = path.isAbsolute(file) ? file : path.resolve(cwd || process.cwd(), file)
    const stat = fs.statSync(full)
    if (!stat.isFile()) return undefined
    const fd = fs.openSync(full, 'r')
    try {
      const buf = Buffer.alloc(Math.min(HEAD_BYTES, stat.size))
      fs.readSync(fd, buf, 0, buf.length, 0)
      return { bytes: stat.size, head: buf.toString('utf8') }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return undefined
  }
}

export const publishGate = createPublishGate({
  away: () => wiring?.away() ?? true, // not wired yet: refuse rather than guess
  burning: (projectId) => burnGate.isOn(projectId),
  bypassSkips: (projectId) => wiring?.bypassSkips?.(projectId) ?? false,
  // Not wired yet: unknown, so held (fail closed).
  ceoHeld: (projectId) => (wiring?.ceoHeld ? wiring.ceoHeld(projectId) : true),
  readPage,
  ask: (ask) => wiring?.raise(ask) ?? false,
  close: (key, why) => wiring?.close(key, why),
  waitMs: () => wiring?.waitMs() ?? 30 * 60_000,
  later: (ms, fn) => {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  },
  newId: randomUUID,
  log: (message) => console.warn(message),
  // Stage 6 T4: the owner's own typed message named this page's publish (tools.ownerWord; shadow notes it only).
  ownerWord: (projectId, agentId, tool, input) => ownerWordLine(projectId, agentId, tool, input)
})

// The hook for a project's chat (null: a chat with no project, where Artifact is simply refused).
// It may wait as long as the longest wait for an answer, so its own timeout is a little longer.
export function publishGuard(projectId: string | null): HookCallbackMatcher {
  const seconds = Math.ceil((wiring?.waitMs() ?? 30 * 60_000) / 1000) + 120
  // (No matcher: the rule checks the tool's name itself, so a different matching style can't let one slip by.)
  return { timeout: seconds, hooks: [async (input, _toolUseId, options) => (await publishGate.hook(projectId, input, options?.signal)) as any] }
}
