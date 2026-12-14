// The memory warning: when the PC is over the owner's memory budget because of something Evani.App itself runs, one
// card names it ("An Evani.Motion export is using 36 GB of memory") with a Stop button for that job. Electron-free:
// tests/memoryWarn.test.mjs. Wired in resourceGuard.ts (its looks every 12 seconds; the answers).
//
// Why (2026-12-08): an export took the PC to 98% memory for half an hour and nothing told the owner. The busy-computer
// card (resourceGuardCore.ts) had fired 33 minutes earlier about the processor, and its once-every-12-hours limit
// (busyCard.ts, SAFE-43) then kept it silent; and it could not have named the export anyway, because work inside the
// window's own processes is never a census job. This card is separate:
//   - it is never held back by the busy card's 12 hours or its Settings switch (that switch is about asking to pause
//     jobs for a busy computer; this is a safety warning about running out of memory);
//   - it names the biggest thing Evani.App runs that holds memory (appMemoryUsers.ts), measured, with its size;
//   - Stop stops only that job, and only on the owner's click: the warning itself never stops anything, and it never
//     offers to stop a live stream or the merge line (appMemoryUsers.ts NEVER_STOP);
//   - it goes away by itself when memory is back under the budget (or the job has ended);
//   - "Leave it running" is kept for 30 minutes for that job, unless memory then gets close to running out.

import { memoryWords } from '../shared/procs'
import { normalizeBudgetPercent } from '../shared/resourceBudget'
import { isMemoryShort, usedPercent, GB } from '../shared/motionMemory'
import type { RaiseInput } from './askUserCore'
import { canStop, type AppMemoryUser } from './appMemoryUsers'

export const WARN_KEY = 'memory-warn:'
export const WARN_SUSTAIN_MS = 15_000 // over the budget this long first (about two looks): one high reading is no warning
export const WARN_QUIET_MS = 20_000 // an open card goes when memory has been back under the budget this long
export const WARN_LEAVE_MS = 30 * 60_000 // "Leave it running"
export const WARN_DISMISS_MS = 10 * 60_000 // closed without an answer
// Big enough to name: at least this much, and at least WARN_MIN_SHARE of the PC's memory.
export const WARN_MIN_BYTES = 2 * GB
export const WARN_MIN_SHARE = 0.05

export const WARN_AGENT = 'resource-guard'
export const WARN_THREAD = 'Computer use'

export interface WarnReading {
  totalBytes: number
  availBytes: number
  users: AppMemoryUser[] // heaviest first (appMemoryUsers)
}

export interface WarnDeps {
  now(): number
  budget(): number
  raise(item: RaiseInput): boolean
  settle(key: string, why: string): void
  projectFor(u: AppMemoryUser): string | null // which project's chat shows it
}

export type WarnOutcome = 'quiet' | 'watching' | 'card' | 'open' | 'left' | 'no-chat'

export const WARN_SITUATION = 'Evani.App watches your computer’s memory. Something Evani.App itself is running has pushed it over the limit you set.'

export function warnText(u: AppMemoryUser, used: number, budget: number): { question: string; reason: string; impact: string; options?: string[]; optionDescriptions?: string[]; context: string } {
  const size = memoryWords(u.bytes) || 'a lot'
  const what = `${u.label} is using ${size} of memory.`
  const reason = `Your computer is using ${Math.round(used)}% of its memory, over your ${budget}% limit, and this is the biggest part of it${u.detail ? ` (${u.detail})` : ''}.`
  const context = `Memory ${used}% in use (budget ${budget}%). ${u.kind} ${u.id}: ${size}.`
  if (!canStop(u)) return { question: what, reason, impact: 'If memory runs out, your computer can freeze and programs can close. Closing other programs frees memory.', context }
  return {
    question: `${what} Stop it?`,
    reason,
    impact: 'If memory runs out, your computer can freeze and programs can close. Nothing is stopped unless you choose to.',
    options: [u.stopLabel || 'Stop it', 'Leave it running'],
    optionDescriptions: ['Ends this one job now and frees its memory; nothing else is touched, and you can start it again later.', 'It keeps going. Evani.App warns again only if memory gets close to running out.'],
    context
  }
}

export function warnItem(key: string, projectId: string, u: AppMemoryUser, used: number, budget: number): RaiseInput {
  const t = warnText(u, used, budget)
  const stoppable = !!t.options
  return {
    source: 'resource',
    key,
    projectId,
    agentId: WARN_AGENT,
    thread: WARN_THREAD,
    ...(stoppable ? {} : { fyi: true }),
    original: { question: t.question, reason: t.reason, impact: t.impact, ...(stoppable ? { options: t.options, optionDescriptions: t.optionDescriptions } : {}), situation: WARN_SITUATION, context: t.context },
    // Stop is only ever the owner's own click: "I'm away" never picks it (away.ts planAuto).
    ...(stoppable ? { recommended: 0, recommendedWhy: 'Your computer is close to running out of memory; stopping this one job frees it at once.', ownerOnly: true as const } : {})
  } as RaiseInput
}

interface Open {
  key: string
  user: AppMemoryUser
  quietSince: number | null
}

export function createMemoryWarn(d: WarnDeps) {
  let overSince: number | null = null
  let open: Open | null = null
  const leftUntil = new Map<string, { until: number; short: boolean }>() // per job: "Leave it running" (short: it may warn once more when memory gets close to running out)
  let seq = 0

  function feed(r: WarnReading): WarnOutcome {
    const now = d.now()
    const budget = normalizeBudgetPercent(d.budget())
    const used = usedPercent(r)
    const over = r.totalBytes > 0 && used >= budget
    const short = isMemoryShort(r, budget)
    const big = (u: AppMemoryUser) => u.bytes >= Math.max(WARN_MIN_BYTES, WARN_MIN_SHARE * r.totalBytes)
    const top = r.users.filter(big).sort((a, b) => b.bytes - a.bytes)[0] ?? null

    if (open) {
      const card = open
      const still = r.users.find((u) => u.id === card.user.id)
      if (!still) {
        open = null
        d.settle(card.key, 'It has ended, so its memory is free again.')
        return 'quiet'
      }
      card.user = still
      if (over) card.quietSince = null
      else {
        card.quietSince ??= now
        if (now - card.quietSince >= WARN_QUIET_MS) {
          open = null
          overSince = null
          d.settle(card.key, 'Memory is back under your limit.')
          return 'quiet'
        }
      }
      return 'open'
    }
    if (!over || !top) {
      overSince = null
      return 'quiet'
    }
    overSince ??= now
    if (now - overSince < WARN_SUSTAIN_MS) return 'watching'
    const left = leftUntil.get(top.id)
    if (left && now < left.until && !(short && !left.short)) return 'left'
    const projectId = d.projectFor(top)
    if (!projectId) return 'no-chat'
    const key = `${WARN_KEY}${top.id}:${now}:${++seq}`
    if (!d.raise(warnItem(key, projectId, top, used, budget))) return 'no-chat'
    // A warning shown again because memory got close to running out while "Leave it running" held: only once.
    if (left && now < left.until) leftUntil.set(top.id, { until: left.until, short: true })
    open = { key, user: top, quietSince: null }
    return 'card'
  }

  return {
    feed,
    isOpen: () => open?.key ?? null,
    // The owner's answer: Stop (the first button), Leave it running, or the card closed without one. Stop stops only the
    // job the card names, and only if it may be stopped.
    answered(key: string, how: 'stop' | 'leave' | 'dismiss'): 'stopped' | 'left' | 'dismissed' | null {
      if (!open || open.key !== key) return null
      const card = open
      open = null
      overSince = null
      const now = d.now()
      if (how === 'stop' && canStop(card.user)) {
        card.user.stop!()
        return 'stopped'
      }
      // Already left running inside its 30 minutes: this was the one warning for memory nearly gone, so no more of those.
      const prev = leftUntil.get(card.user.id)
      leftUntil.set(card.user.id, { until: now + (how === 'leave' ? WARN_LEAVE_MS : WARN_DISMISS_MS), short: !!prev && now < prev.until })
      return how === 'leave' ? 'left' : 'dismissed'
    },
    forget(key: string): void {
      if (open?.key === key) open = null
    }
  }
}
