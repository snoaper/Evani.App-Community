// Wires "shorten an expired chat before its next message" (coldCompactCore.ts, src/shared/coldCompact.ts) to the
// real chats. The message box asks (chat:coldCompact) just before it sends; it sends the typed prompt itself,
// unchanged, only once this says it may. The compaction is Claude Code's /compact with the same focus as
// auto-tidy and the usage pause (shrinkControl.compactOne); the prompt is never part of it.

import type { ColdCompactResult } from '../shared/coldCompact'
import { COLD_SHORTENING_NOTICE } from '../shared/coldCompact'
import { coldSendNote } from '../shared/cacheWarmth'
import { COMPACT_FOCUS } from '../shared/handoffNote'
import * as chat from './chat'
import { expectShortening, getContextInfo } from './contextInfo'
import { createColdCompact } from './coldCompactCore'
import { compactOne } from './shrinkControl'
import { getState } from './store'
import { nextTurnEnd } from './turnEvents'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const cold = createColdCompact({
  project: (id) => getState().projects.find((p) => p.id === id),
  isWeb: (id) => chat.chatStatus(id).open && !chat.chatSummaries().some((c) => c.projectId === id),
  status: (id) => chat.chatStatus(id),
  expired: async (id) => {
    const project = getState().projects.find((p) => p.id === id)
    if (!project) return false
    const info = await getContextInfo(project).catch(() => null)
    return !!coldSendNote(info, Date.now())
  },
  start: async (id) => {
    const project = getState().projects.find((p) => p.id === id)
    if (!project) throw new Error('This project is no longer available.')
    await chat.openChat(project, undefined, { start: true })
  },
  compact: async (id) => {
    const ended = nextTurnEnd(id)
    const sizes = await compactOne(id, COMPACT_FOCUS, { wait: false, quiet: true, notice: COLD_SHORTENING_NOTICE })
    if (sizes) return { sizes, stopped: false }
    // The turn has ended by now (or soon): was it you who stopped it?
    const outcome = await Promise.race([ended, sleep(2000).then(() => 'timeout' as const)])
    return { sizes: null, stopped: outcome === 'stopped' }
  },
  mark: (id, on) => expectShortening(id, on),
  sleep
})

export function shortenBeforeSend(projectId: string): Promise<ColdCompactResult> {
  return cold.run(String(projectId))
}
