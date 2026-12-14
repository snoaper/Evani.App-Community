// Trying again by itself after Claude's safety check stops a turn (the rules:
// src/shared/safeguardRetry.ts). Plain logic with everything passed in, so a fake
// chat can drive it (tests/safeguardRetry.test.mjs); wired up in safeguardControl.ts.
//
// The budget is per request of yours: the tries so far, the models tried and each
// stop's IDs, kept in memory only (never written anywhere or sent anywhere). It
// starts again when you send a new message (newRequest), and ends when a try gets
// through (one small note) or the card is shown (each stop in its closed Details).

import {
  MAX_AUTO_TRIES,
  RETRY_FAILED_NOTE,
  MAX_DONE,
  planSafeguardRetry,
  resendOf,
  retriedDetail,
  retriedNote,
  retryLead,
  type RetryPlan,
  type SentMessage
} from '../shared/safeguardRetry'
import { condensedExchanges, type Exchange, type SafeguardAttempt, type SafeguardBlock } from '../shared/safeguardBlock'
import { NO_ACTION, PICK_ACTION, type NoticeSource } from '../shared/noticeSource'

export interface Stop<O extends object> {
  block: SafeguardBlock
  fallback: string
  sent: SentMessage<O>[]
  queued: number
  model?: string // the model the stopped turn was on
  done?: string[] // what the stopped turn already did (safeguardRetry.ts doneStepsOf)
  source?: NoticeSource // the job and message it stopped (noticeSource.ts): named on the card and the notes
}

export interface RetryDeps<O extends object> {
  on(): boolean // the setting
  workersLive(projectId: string): number
  paused(projectId: string): string | null
  lastSentId(projectId: string): string | undefined // the chat's latest message (something sent meanwhile wins)
  stops?(projectId: string): number // how often the chat was stopped (a Stop meanwhile wins)
  blockedNow(projectId: string): string | null // why a start can't go ahead now
  schedule(ms: number, fn: () => void): void
  // The Claude models that are on (Automatic in Settings > Models), in the catalog's order.
  enabledModels?(): string[]
  modelName?(id: string): string
  // A fresh session on the same account, on `model` when given; `then` gets the visible
  // messages so far and sends the first message. `note`: a notice to show, if any.
  freshStart(projectId: string, then: (exchanges: Exchange[]) => void, note?: string, model?: string): Promise<void>
  send(projectId: string, text: string, images: SentMessage<O>['images'], options: SentMessage<O>['options']): void
  showCard(projectId: string, block: SafeguardBlock, fallback: string, attempts?: SafeguardAttempt[], source?: NoticeSource): void
  // extra: where the stop came from, and whether you need to do anything (plain words).
  notice(projectId: string, text: string, detail?: string, extra?: { source?: NoticeSource; next?: string }): void
  log?(line: string): void
}

// One request's tries (in memory only).
export interface Budget {
  used: number // automatic tries made
  tried: string[] // model ids tried (the first stop's included)
  stops: SafeguardAttempt[] // every stop, oldest first: Details only
  kept?: Exchange[] // the summary, made once from the first session
  done: string[] // what the stopped turns already did
  category?: string
  lastModel?: string // the model of the latest try
  source?: NoticeSource // the request's first stop: where it came from
}

export function createSafeguardRetry<O extends object>(d: RetryDeps<O>) {
  const budgets = new Map<string, Budget>()
  const nameOf = (id?: string): string | undefined => (id ? d.modelName?.(id) ?? id : undefined)

  function cardNow(projectId: string, stop: Stop<O>, b: Budget | undefined): void {
    d.showCard(projectId, stop.block, stop.fallback, b && b.used > 0 ? b.stops : undefined, b?.source ?? stop.source)
    budgets.delete(projectId)
  }

  async function run(projectId: string, stop: Stop<O>, plan: Extract<RetryPlan, { action: 'retry' }>, b: Budget): Promise<boolean> {
    const messages = resendOf(stop.sent, plan.attempt)
    const giveUp = (why: string) => {
      d.log?.(`${projectId}: no automatic try (${why})`)
      cardNow(projectId, stop, b)
      d.notice(projectId, RETRY_FAILED_NOTE, undefined, { source: b.source ?? stop.source, next: PICK_ACTION })
      return false
    }
    if (!d.on()) return giveUp('turned off meanwhile')
    b.used = plan.attempt
    b.lastModel = plan.model ?? stop.model
    if (plan.model && !b.tried.includes(plan.model)) b.tried.push(plan.model)
    d.log?.(`${projectId}: try ${plan.attempt} of ${MAX_AUTO_TRIES}${plan.model ? ` on ${plan.model}` : ''}${b.category ? ` (${b.category})` : ''}`)
    try {
      await d.freshStart(
        projectId,
        (exchanges) => {
          b.kept ??= condensedExchanges(exchanges)
          const lead = retryLead(b.kept, b.done)
          messages.forEach((m, i) => d.send(projectId, m.text, m.images, i === 0 ? { ...m.options, lead } : m.options))
        },
        undefined,
        plan.model
      )
      return true
    } catch (e) {
      return giveUp((e as Error).message)
    }
  }

  return {
    run,
    // The chat asks when a turn is stopped: true if a try is on its way (quietly; the card later if needed).
    // false: the chat shows the card (after tries, already shown here with each try in Details).
    stopped(projectId: string, stop: Stop<O>): boolean {
      let b = budgets.get(projectId)
      if (!b) budgets.set(projectId, (b = { used: 0, tried: [], stops: [], done: [] }))
      b.stops.push({ ...(nameOf(stop.model) ? { model: nameOf(stop.model) } : {}), ...stop.block })
      if (stop.model && !b.tried.includes(stop.model)) b.tried.push(stop.model)
      b.category = stop.block.category ?? b.category
      b.source ??= stop.source
      for (const s of stop.done ?? []) if (!b.done.includes(s) && b.done.length < MAX_DONE) b.done.push(s)
      const plan = planSafeguardRetry({
        on: d.on(),
        sent: stop.sent,
        queued: stop.queued,
        workersLive: d.workersLive(projectId),
        paused: d.paused(projectId),
        used: b.used,
        category: b.stops.some((s) => s.category === 'reasoning_extraction') ? 'reasoning_extraction' : b.category,
        current: stop.model,
        tried: b.tried,
        enabled: d.enabledModels?.() ?? []
      })
      if (plan.action !== 'retry') {
        d.log?.(`${projectId}: the card (${plan.why}; ${b.used} tr${b.used === 1 ? 'y' : 'ies'})`)
        cardNow(projectId, stop, b)
        return false
      }
      const before = d.lastSentId(projectId)
      const stopsBefore = d.stops?.(projectId) ?? 0
      const budget = b
      d.schedule(plan.delayMs, () => {
        // Something sent meanwhile (you, or the queue), or a Stop, wins: then the card instead.
        if (d.lastSentId(projectId) !== before || (d.stops?.(projectId) ?? 0) !== stopsBefore) return cardNow(projectId, stop, budget)
        void run(projectId, stop, plan, budget)
      })
      return true
    },
    // A try's turn ended well: one small note, the chat stays on that model.
    recovered(projectId: string, o: { attempt: number; model?: string }): void {
      const b = budgets.get(projectId)
      budgets.delete(projectId)
      const first = b?.stops[0]?.model
      const name = nameOf(o.model ?? b?.lastModel)
      d.notice(projectId, retriedNote(name), retriedDetail({ attempt: o.attempt, category: b?.category, modelChanged: !!name && !!first && name !== first, modelName: name }), { source: b?.source, next: NO_ACTION })
    },
    // You sent a new message: a new request, a new budget.
    newRequest(projectId: string): void {
      budgets.delete(projectId)
    },
    budget: (projectId: string): Budget | undefined => budgets.get(projectId)
  }
}
