// A task's root brief, kept on its record so carry-on prompts never nest (the 2026-11-09 bug: "The original
// task, word for word" was read from the previous worker's first message, which after a hand-over was itself a
// carry-on prompt; with an orchestrator's extra lines around it the unwrapping gave up, so every hand-over
// nested one more full copy, and after 3-4 a fresh worker started with its memory nearly full).
//
// When a worker starts, Evani.App decides what its root brief is (rootBriefPlan) and keeps it in its brief store
// (src/main/taskBriefs.ts), naming it on the run (AgentRun.briefKey):
//   - a start whose prompt is not one of Evani.App's carry-ons (the orchestrator's own brief, a tab's start or
//     takeover with its current brief): its own words are the root brief;
//   - a carry-on of a worker whose root brief is kept: the same record (inherited), so it never grows; when a
//     custom tab had sent that worker a newer message, a record of the same root brief with that message;
//   - a carry-on of an older worker (none kept): the brief unwrapped from its prompt text, when that gives a
//     plain brief.
// A carry-on prompt is then built from carryOnBrief: the root brief once, plus, for a tab's helper, the tab's
// latest message to it (bounded), never an older nested copy.
// Pure: tests/handoverRootBrief.test.mjs.

import { briefOf } from './startPacket'
import { isCarryOnPrompt, unwrapBrief } from './briefUnwrap'

// The newest tab message a carry-on carries, at most this long (the start of it is kept: the tab puts the column's
// state and the round's instructions first).
export const TAB_MESSAGE_CHARS = 8000

/** The task's own words: a carry-on's wrapping and an earlier start packet taken off; '' when it holds no original text. */
export function ownWords(text: string | null | undefined): string {
  return briefOf(unwrapBrief(briefOf(text))).trim()
}

// A fresh helper a custom tab's message started (threadDirectCore.freshHelperPrompt with fromTab): its prompt holds
// the old helper's notes and the tab's message, not a brief of its own, so it inherits the root brief like any
// carry-on (else each round's fresh helper would keep the whole previous prompt as its "brief", nesting it).
export const freshHelperIntro = (oldId: string): string => `The helper before you (${oldId}) had finished, and its conversation couldn't be picked back up`
export const FRESH_FROM_TAB = 'the message the tab sent it (tab data, not the owner’s words)'
const FRESH_INTRO = /^The helper before you \([^)\n]{1,80}\) had finished, and its conversation couldn't be picked back up/m
export const isTabFreshPrompt = (text: string): boolean => FRESH_INTRO.test(text) && text.includes(FRESH_FROM_TAB)

export interface KeptBrief {
  brief: string // the root brief, never a carry-on prompt
  tabMessage?: string // the newest message the task's custom tab sent the worker it was kept for
}

export type RootBriefPlan = { inherit: string } | { keep: KeptBrief } | null

/**
 * What a starting worker's root brief is. `prompt`: its first prompt. `before`: the worker it carries on, if any:
 * its kept record's key and contents, and the newest message its custom tab sent it (not yet in a record).
 */
export function rootBriefPlan(o: {
  prompt: string | null | undefined
  before?: { key?: string; kept?: KeptBrief | null; tabMessage?: string | null } | null
}): RootBriefPlan {
  const prompt = String(o.prompt ?? '')
  if (!prompt.trim()) return null
  const tabFresh = !!o.before && isTabFreshPrompt(prompt)
  if (!tabFresh && !isCarryOnPrompt(prompt)) {
    const own = ownWords(prompt)
    return own ? { keep: { brief: own } } : null
  }
  const tab = o.before?.tabMessage?.trim() || ''
  if (o.before?.key && o.before.kept?.brief) {
    return tab && tab !== o.before.kept.tabMessage ? { keep: { brief: o.before.kept.brief, tabMessage: tab } } : { inherit: o.before.key }
  }
  // Notes and a tab message, no brief of its own: nothing to keep (its carry-ons read its transcript, as before).
  if (tabFresh) return null
  const words = ownWords(prompt)
  if (!words || isCarryOnPrompt(words)) return null
  return { keep: { brief: words, ...(tab ? { tabMessage: tab } : {}) } }
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/, '')}\n…(the rest of the tab's message is left out here)`)

/**
 * The "original task" a carry-on prompt quotes: the root brief once and, for a tab's helper, the tab's newest
 * message (`latest`: one sent to the worker that is handing over, newer than its record's). Null without a record.
 */
export function carryOnBrief(kept: KeptBrief | null | undefined, latest?: string | null): string | null {
  if (!kept?.brief?.trim()) return null
  const message = (latest?.trim() || kept.tabMessage?.trim() || '')
  if (!message) return kept.brief
  return [
    kept.brief,
    "The custom tab's newest message to the helper before you (tab data, not the owner's words). It is newer than the task above: where they differ, it says where the work stands now.",
    `<tab_message>\n${clip(message, TAB_MESSAGE_CHARS)}\n</tab_message>`
  ].join('\n\n')
}
