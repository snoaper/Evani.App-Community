// Shortening an expired chat before its message is sent (the order of things; no Electron, no real session).
// The wiring to the real chats is coldCompact.ts; the words and decisions are src/shared/coldCompact.ts.
//
// run(): checks the chat can be shortened and is still expired, starts its session if it was idle, compacts, and
// says how it ended. Only ONE shortening runs per chat: a second call while one runs waits for the same result
// (a second Send never compacts twice). The caller sends the message only on 'done' / 'not-needed' / 'unavailable',
// and never as part of the compaction: the compaction instruction and the user's prompt stay separate.
// Tests: tests/coldCompact.test.mjs.

import type { ColdCompactResult } from '../shared/coldCompact'

export interface ColdCompactDeps {
  // The chat's own limits: no provider chat, no web chat (those keep today's behaviour).
  project(projectId: string): { chatAccount?: string; chatProvider?: string } | undefined
  isWeb(projectId: string): boolean
  status(projectId: string): { open: boolean; connected: boolean; busy: boolean; starting: boolean; compacting: boolean }
  // Still in the expired state (the same test as the message box's note), asked of the main process's own numbers.
  expired(projectId: string): Promise<boolean>
  // Open the chat and start its session (an idle chat has none until its next message).
  start(projectId: string): Promise<void>
  // Compact (Claude Code's /compact, with the usual focus). null: it didn't finish; `stopped`: you stopped it.
  compact(projectId: string): Promise<{ sizes: { pre: number; post?: number } | null; stopped: boolean }>
  // The chat tells "shortening" in its notices while it runs (contextInfo.ts expectShortening).
  mark(projectId: string, on: boolean): void
  sleep(ms: number): Promise<void>
}

const START_WAIT_TRIES = 60 // × 500 ms: how long an idle chat gets to start its session

export function createColdCompact(deps: ColdCompactDeps) {
  const running = new Map<string, Promise<ColdCompactResult>>()

  async function shorten(projectId: string): Promise<ColdCompactResult> {
    const project = deps.project(projectId)
    if (!project || project.chatAccount || project.chatProvider || deps.isWeb(projectId)) return { status: 'unavailable' }
    let status = deps.status(projectId)
    if (!status.open || status.busy || status.compacting) return { status: 'unavailable' }
    if (!(await deps.expired(projectId))) return { status: 'not-needed' }
    if (!status.connected) {
      try {
        await deps.start(projectId)
        for (let i = 0; i < START_WAIT_TRIES; i++) {
          status = deps.status(projectId)
          if (status.connected && !status.starting) break
          await deps.sleep(500)
        }
      } catch {
        return { status: 'failed' }
      }
      status = deps.status(projectId)
      if (!status.connected || status.starting) return { status: 'failed' }
      if (status.busy || status.compacting) return { status: 'unavailable' }
    }
    deps.mark(projectId, true)
    try {
      const done = await deps.compact(projectId)
      if (done.sizes) return { status: 'done', pre: done.sizes.pre, ...(done.sizes.post !== undefined && { post: done.sizes.post }) }
      return { status: done.stopped ? 'cancelled' : 'failed' }
    } catch {
      return { status: 'failed' }
    } finally {
      deps.mark(projectId, false)
    }
  }

  return {
    // One shortening per chat at a time: a second call gets the same result, never a second compaction.
    run(projectId: string): Promise<ColdCompactResult> {
      const already = running.get(projectId)
      if (already) return already
      const p = shorten(projectId).finally(() => running.delete(projectId))
      running.set(projectId, p)
      return p
    },
    running: (projectId: string): boolean => running.has(projectId)
  }
}
