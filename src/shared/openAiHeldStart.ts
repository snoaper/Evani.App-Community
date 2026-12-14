// A helper start parked for the owner's OK to run on OpenAI (SAFE-14, ORCH-12; owner's default 2026-11-04: "Park it in
// Waiting with an account picker, with no automatic retries"). The start was refused and Evani.App raised ONE card
// (src/main/openAiWorkerConsentCore.ts workerOpenAiCard). This file reads that card as a row for the Threads tab's
// Waiting section and for list_threads: the task, the OpenAI model, and a picker of the signed-in ChatGPT accounts
// plus "Keep it on Claude".
//
// The row IS the card: picking there answers the same card with the same option the card's button sends, so it is
// the owner's own approval by the very same path (attention.ts tells the orchestrator once; the next start reads the
// card's Yes and the account it names). Answering either one settles the record, so both go. Nothing here retries:
// a parked start waits for the owner's click alone.
// Pure: no Electron, no React (the renderer and src/main both read it). Tests: tests/openAiHeldRow.test.mjs.

import type { AskRequest } from './askUser'

// The card's key (one per piece of work): `claude-placement:worker:<project>:job:<id>` or `…:task:<words>`.
export const WORKER_OPENAI_KEY_PREFIX = 'claude-placement:worker:'
export const OPENAI_YES = 'Yes, use ChatGPT' // the single Yes on cards raised before each Yes named its account
export const OPENAI_NO = 'No, keep it on Claude'
export const YES_USE = 'Yes, use '
// What the row's picker calls the No.
export const KEEP_ON_CLAUDE = 'Keep it on Claude'

export interface HeldOpenAiStart {
  askId: string
  projectId: string
  task: string // the helper's task, as the card names it
  model?: string // the OpenAI model it would run with, when the card names one
  accounts: { label: string; option: number }[] // one per signed-in ChatGPT account the card offers (its option place)
  keepOption: number // the card's No: it stays on Claude
  since: number
}

export const isWorkerOpenAiCard = (r: Pick<AskRequest, 'key'>): boolean => !!r.key?.startsWith(WORKER_OPENAI_KEY_PREFIX)

// The task the card's question quotes: `Start the helper "…" on your ChatGPT account?`
const QUOTED = /"([^"]+)"/
// The model the card's reason names: `… on OpenAI (gpt-6.1-sol), which …`
const MODEL = /\bon OpenAI \(([^)]+)\)/

// The card as a parked start, or null (not this kind of card, already answered, or no account to pick).
export function heldOpenAiStart(r: AskRequest): HeldOpenAiStart | null {
  if (r.state !== 'pending' || !isWorkerOpenAiCard(r) || r.holding) return null
  const options = r.original?.options ?? []
  const keepOption = options.findIndex((o) => o === OPENAI_NO)
  if (keepOption < 0) return null
  const accounts = options.flatMap((o, option) =>
    o === OPENAI_YES ? [{ label: 'ChatGPT', option }] : o.startsWith(YES_USE) ? [{ label: o.slice(YES_USE.length).trim(), option }] : []
  )
  if (!accounts.length) return null
  const fromThread = r.thread && r.thread !== 'Orchestrator' ? r.thread : ''
  const task = (fromThread || QUOTED.exec(r.original.question)?.[1] || 'A helper').replace(/\s+/g, ' ').trim()
  const model = MODEL.exec(r.original.reason ?? '')?.[1]?.trim()
  return { askId: r.id, projectId: r.projectId, task, ...(model ? { model } : {}), accounts, keepOption, since: r.createdAt }
}

// Every parked start in a project, oldest first.
export function heldOpenAiStarts(list: readonly AskRequest[], projectId: string): HeldOpenAiStart[] {
  return list
    .filter((r) => r.projectId === projectId)
    .flatMap((r) => {
      const h = heldOpenAiStart(r)
      return h ? [h] : []
    })
    .sort((a, b) => a.since - b.since)
}

// The picker's value: an account's label, or KEEP_ON_CLAUDE.
export type HeldPick = string
// What the row sends for a pick: the card's own option (never words of its own), or null for an unknown pick.
export function heldPickAnswer(h: HeldOpenAiStart, pick: HeldPick): { option: number } | null {
  if (pick === KEEP_ON_CLAUDE) return { option: h.keepOption }
  const a = h.accounts.find((x) => x.label === pick)
  return a ? { option: a.option } : null
}

// The row's plain line under the task.
export function heldOpenAiLine(h: HeldOpenAiStart): string {
  return `Waiting for your OK to run on ChatGPT${h.model ? ` · ${h.model}` : ''}. Nothing starts or retries until you pick.`
}

// list_threads: what the orchestrator reads for a parked start (status waiting-on-you).
export function heldOpenAiDetail(h: HeldOpenAiStart): string {
  const names = h.accounts.map((a) => a.label).join(', ')
  return `A helper start parked for the owner's OK to run on OpenAI${h.model ? ` (${h.model})` : ''}. He picks an account (${names}) or "${KEEP_ON_CLAUDE}" on its row in Waiting or on the card. Don't start it again and don't ask him: Evani.App tells you once when he picks.`
}
