// A turn refused for a usage limit (a real 429, error "rate_limit") on Automatic
// accounts: the session moves to the Claude account with the most room and the
// turn's messages go again there, once, with no error shown (chat.ts onLimitHit,
// wired in accountAuto.ts).
//
//   wants   at once, from the refusal: Automatic, a Claude chat, not pinned, not
//           already a retry, not moved for a limit in the last LIMIT_MOVE_GAP_MS,
//           not switching, and no workers running (they run on the same account:
//           the usage pause and the between-turn check see to them).
//   take    fresh readings for the other accounts (an idle one has none recent),
//           then accountPolicy.ts exhaustedTarget (the refused account counts as
//           used up). A target: move there ("Switched to …") and send the turn's
//           messages again. None (every account used up): a refusal for the
//           usage pause, which waits for the first account to come free and says
//           when; the error shows. Something else took it on meanwhile (the usage
//           pause, a move, a message you sent): left to that.
//
// Pure (no Electron): tests/accountPool.test.mjs loads it.

import { exhaustedTarget, type AccountReading } from '../shared/accountPolicy'
import { switchedNote } from '../shared/usagePause'
import { limitResetAt } from '../shared/limitHit'

export const LIMIT_MOVE_GAP_MS = 2 * 60_000 // never bounce a project back and forth
export const LIMIT_PAUSE_GRACE_MS = 30_000 // the usage pause's own move or hold, before the error shows after all

export interface LimitProject {
  id: string
  accountId: string // its Claude account now
  pin?: string
  chatAccount?: string // its chat runs on OpenAI
  chatProvider?: string // its chat runs on a model of your own
}

export interface LimitSent {
  options?: { limitRetry?: boolean; limitAccounts?: string[] }
}

export interface LimitFailoverDeps<S extends LimitSent> {
  automatic(): boolean
  project(projectId: string): LimitProject | undefined
  workersRunning(projectId: string): boolean
  switching(projectId: string): boolean // switching accounts or burning
  busy(projectId: string): boolean // a new turn started
  pauseHandling(account: string): boolean // the usage pause is deciding about, pausing or holding it
  pauseHolds(projectId: string): boolean
  refresh(accounts: string[]): Promise<unknown> // fresh readings, each bounded in time
  readings(): AccountReading[] // the Claude accounts
  target?(projectId: string, from: string): string | undefined
  safe?(projectId: string): boolean
  resume?(projectId: string, sent: readonly S[], from: string): void
  label(account: string): string
  move(projectId: string, to: string, note: string): Promise<void>
  resend(projectId: string, sent: S, toLabel: string): void
  notTaken(projectId: string): void // the error after all; the chat is ready again
  rateLimited(account: string, info: { status: 'rejected'; rateLimitType: 'five_hour' | 'seven_day'; resetsAt?: number }): void
  later(ms: number, fn: () => void): void
  now(): number
  epoch?(projectId: string): number // Stop while refreshing cancels this continuation
  log?(line: string): void
}

export function createLimitFailover<S extends LimitSent>(d: LimitFailoverDeps<S>) {
  const movedAt = new Map<string, number>()
  const pending = new Set<string>()

  function wants(projectId: string, sent: readonly S[]): boolean {
    if (!d.automatic()) return false
    if (pending.has(projectId) || d.safe?.(projectId) === false) return false
    const p = d.project(projectId)
    if (!p || p.pin || p.chatAccount || p.chatProvider) return false
    if (sent.some(s => s.options?.limitRetry && !s.options.limitAccounts || s.options?.limitAccounts?.includes(p.accountId))) return false
    if (!sent.some(s => s.options?.limitAccounts) && d.now() - (movedAt.get(projectId) ?? -Infinity) < LIMIT_MOVE_GAP_MS) return false
    if (d.switching(projectId)) return false
    return !d.workersRunning(projectId)
  }

  // A refusal the hand-over doesn't take (workers running on the same account, a retry chain,
  // a move just now, not at a safe point): the limit is still reached, so the usage pause hears
  // of it, once per account and limit window. It parks this account's work at a safe point and
  // moves it inside the Claude bundle when another account has room, or waits for the reset;
  // the workers are never left to die on the 429. `text` is the refusal's own words (its reset).
  const refusedWindows = new Set<string>()
  function refused(projectId: string, text = ''): boolean {
    if (pending.has(projectId)) return false
    const p = d.project(projectId)
    if (!p || p.chatAccount || p.chatProvider) return false
    const week = /week/i.test(text)
    const resetsAt = limitResetAt(text, d.now())
    // No reset in the words: one per hour, so a long wait is heard again but never in a loop.
    const key = `${p.accountId}|${week ? 'week' : 'session'}|${resetsAt ?? `h${Math.floor(d.now() / 3_600_000)}`}`
    if (refusedWindows.has(key)) return false
    refusedWindows.add(key)
    if (refusedWindows.size > 200) refusedWindows.delete(refusedWindows.values().next().value as string)
    d.rateLimited(p.accountId, { status: 'rejected', rateLimitType: week ? 'seven_day' : 'five_hour', ...(resetsAt ? { resetsAt: Math.round(resetsAt / 1000) } : {}) })
    d.log?.(`${projectId} was refused for a usage limit on ${p.accountId} and the hand-over can't take it now; the usage pause handles it`)
    return true
  }

  // Resolves with what happened (for tests and the log).
  async function take(projectId: string, sent: readonly S[]): Promise<'moved' | 'left' | 'paused' | 'none' | 'failed'> {
    if (!wants(projectId, sent)) return 'left'
    const from = d.project(projectId)?.accountId
    if (!from) return 'failed'
    pending.add(projectId)
    const epoch = d.epoch?.(projectId)
    let taken = false
    try {
      await d.refresh(d.readings().filter((a) => a.id !== from).map((a) => a.id))
      if (epoch !== d.epoch?.(projectId)) { taken = true; return 'left' }
      const p = d.project(projectId)
      if (!p || p.pin || !d.automatic() || p.chatAccount || p.chatProvider || p.accountId !== from || d.switching(projectId) || d.busy(projectId) || d.workersRunning(projectId) || d.safe?.(projectId) === false) {
        taken = true
        return 'left'
      }
      if (d.pauseHandling(from)) {
        taken = true
        d.later(LIMIT_PAUSE_GRACE_MS, () => {
          const still = d.project(projectId)
          if (still && still.accountId === from && !d.pauseHolds(projectId) && !d.pauseHandling(from) && !d.busy(projectId)) d.notTaken(projectId)
        })
        return 'left'
      }
      const accounts = d.readings()
      const selected = d.target?.(projectId, from)
      const target = d.target ? selected ? { to: selected, toLabel: d.label(selected) } : null : exhaustedTarget(from, accounts, d.now())
      if (target && target.to !== undefined) {
        movedAt.set(projectId, d.now())
        await d.move(projectId, target.to, switchedNote(target.toLabel, d.label(from)))
        taken = true
        d.log?.(`${projectId} was refused for a usage limit on ${from}; moved to ${target.to} and sending its turn again`)
        if (d.resume) d.resume(projectId, sent, from)
        else for (const s of sent) d.resend(projectId, s, target.toLabel)
        return 'moved'
      }
      // Every account of the bundle is used up (or it is the only one): the usage pause
      // waits for the first to come free, and says when.
      const own = accounts.find((a) => a.id === from)
      const week = (own?.weeklyPercent ?? 0) >= (own?.sessionPercent ?? 0)
      const resetsAt = week ? own?.weeklyResetsAt : own?.sessionResetsAt
      d.rateLimited(from, { status: 'rejected', rateLimitType: week ? 'seven_day' : 'five_hour', ...(resetsAt ? { resetsAt: Math.round(resetsAt / 1000) } : {}) })
      return target ? 'paused' : 'none'
    } catch (e) {
      d.log?.(`couldn't move ${projectId} after a usage-limit refusal: ${(e as Error).message}`)
      return 'failed'
    } finally {
      pending.delete(projectId)
      if (!taken) d.notTaken(projectId)
    }
  }

  return { wants, take, refused }
}
