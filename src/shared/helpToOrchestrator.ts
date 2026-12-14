// "Send to orchestrator" on a Needs-help card: a ready-made message to the project's orchestrator chat
// asking it to review the thread's report and decide (reply to the worker, re-dispatch, or accept).
// It only informs the orchestrator; it never accepts the work or marks the thread delivered.
// Pure helpers: the button (SendToOrchestratorButton.tsx) sends the text through the composer's
// queue path (api.sendChat, mode 'queue').

import type { AgentRun } from './types'
import type { HelpCard } from './threadRecovery'
import { unmetTicks } from './doneCheck'
import { unfinishedPlan } from './workerEnd'

export const SEND_LABEL = 'Send to orchestrator'
export const SENT_LABEL = 'Sent'
export const SENDING_LABEL = 'Sending…'
export const NO_ORCHESTRATOR_TITLE = 'No orchestrator is running for this project, so there is nobody to send it to.'
export const SEND_TITLE = 'Sends this thread and its report to the orchestrator so it can decide what to do. It does not accept the work.'
export const ASK_LINE = "Please review this and decide: reply to the worker, re-dispatch, or accept it. Don't mark it delivered unless you've checked the work."
export const REPORT_CAP = 2500
export const TEXT_CAP = 400
export const ITEMS_CAP = 12
// The button can send again this long after a send (a real change in the card re-enables it sooner).
export const RESEND_AFTER_MS = 60_000

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

type MessageRun = Pick<AgentRun, 'id' | 'task' | 'plan' | 'summary'>

// The items still not done: open plan steps plus acceptance criteria the report marks not met.
export function unfinishedItems(run: Pick<AgentRun, 'plan' | 'summary' | 'check'>, report?: string | null): string[] {
  const items = [...unfinishedPlan(run.plan), ...unmetTicks(report ?? run.summary, run.check).map((t) => t.text)]
  const seen = new Set<string>()
  const out: string[] = []
  for (const i of items) {
    const t = clip(i.replace(/\s+/g, ' '), 200)
    if (t && !seen.has(t.toLowerCase())) {
      seen.add(t.toLowerCase())
      out.push(t)
    }
  }
  return out.slice(0, ITEMS_CAP)
}

// The message text. `report` is the full report when known (else the run's saved summary).
export function helpToOrchestratorMessage(run: MessageRun, card: Pick<HelpCard, 'stuck' | 'help' | 'details'> | null, report?: string | null): string {
  const title = clip(run.task, 200).replace(/\s+/g, ' ') || 'Untitled thread'
  const items = unfinishedItems(run, report)
  const text = String(report ?? run.summary ?? '').trim()
  return [
    '[Evani.App: the user asks you to look at a thread that needs help]',
    `Thread: "${title}" (id ${run.id})`,
    card ? `What the card says: ${clip(card.stuck, TEXT_CAP)} ${clip(card.help, TEXT_CAP)}`.trim() : '',
    card?.details ? `Details: ${clip(card.details, TEXT_CAP)}` : '',
    items.length ? `Unfinished:\n${items.map((i) => `- ${i}`).join('\n')}` : 'Unfinished: none listed (see its report).',
    text ? `Its final report${text.length > REPORT_CAP ? ` (first ${REPORT_CAP} characters)` : ''}:\n${clip(text, REPORT_CAP)}` : 'It has no report text yet.',
    ASK_LINE
  ]
    .filter(Boolean)
    .join('\n\n')
}

export type SendState = { phase: 'idle' | 'sending' | 'sent'; at: number; key: string }

export const idleSend: SendState = { phase: 'idle', at: 0, key: '' }

// Whether a click may send now. `key` identifies the card content (a real change re-enables it).
export function canSend(state: SendState, o: { orchestrator: boolean; key: string; now: number }): { ok: boolean; reason?: 'none' | 'sending' | 'sent' } {
  if (!o.orchestrator) return { ok: false, reason: 'none' }
  if (state.phase === 'sending') return { ok: false, reason: 'sending' }
  if (state.phase === 'sent' && state.key === o.key && o.now - state.at < RESEND_AFTER_MS) return { ok: false, reason: 'sent' }
  return { ok: true }
}

// Runs one send through `send`, blocking a second one while it is in flight. `get/set` hold the state.
export async function sendOnce(
  get: () => SendState,
  set: (s: SendState) => void,
  o: { orchestrator: boolean; key: string; now: () => number; text: string; send: (text: string) => Promise<unknown> }
): Promise<'sent' | 'blocked' | 'failed'> {
  if (!canSend(get(), { orchestrator: o.orchestrator, key: o.key, now: o.now() }).ok) return 'blocked'
  set({ phase: 'sending', at: o.now(), key: o.key })
  try {
    await o.send(o.text)
    set({ phase: 'sent', at: o.now(), key: o.key })
    return 'sent'
  } catch {
    set(idleSend)
    return 'failed'
  }
}
