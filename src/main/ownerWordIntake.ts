// The owner's word: where the owner's own messages come in (Stage 6 T4; the rules: ownerGrants.ts, the reader:
// src/shared/ownerGrant.ts). These are the ONLY callers of the intake, and each is a place Evani.App itself marks as
// the owner's:
//   - a message to the project chat sent with the owner mark (chat.ts SendOptions.owner, set only where the owner typed:
//     the window's message box, Send now, a card's Comment, the paired phone);
//   - a message typed in a thread's own box (index.ts 'queue:thread' with its owner flag: ownerThreadMessage);
//   - the owner's own answer on a card, on the PC or the paired phone (askUserControl.ts: ownerCardAnswered);
//   - an approval word typed in a card's own Comment box (commentApproves, from the card itself).
// A relayed message (SendOptions.thread), Evani.App's own notices (auto), an agent's words, a page, a file or a tool's
// result never come here, whatever they say.

import { parseEngineered } from '../shared/promptEngineer'
import { isApprovalWord } from '../shared/ownerGrant'
import { noteDeskDifference } from '../shared/toolsShadow'
import * as chat from './chat'
import { getState } from './store'
import { submittedRequestForJob } from './completionRequestBridge'
import { noteCardAnswer, noteOwnerMessage, ownerWordLine, ownerWordMode } from './ownerGrants'
import { setKeyOwnerWord } from './keyFolderGate'
import { rememberOwnerSaid } from './ownerSaid'
import type { OwnerGrant } from './ownerGrantsCore'

const log = (line: string) => console.log(`[owner's word] ${line}`)

function currentRequest(projectId: string): string | undefined {
  try {
    const job = getState().projects.find((p) => p.id === projectId)?.activeWorkerModelJob
    return submittedRequestForJob(projectId, job, true)?.submissionId || undefined
  } catch {
    return undefined
  }
}

// The project chat: only owner-marked messages, and only the owner's own words of a prompt-engineered brief. Set up once
// at start-up (index.ts; the tests' stand-in world), after the chat module is ready.
let set = false
export function setupOwnerWordIntake(): void {
  if (set) return
  set = true
  // key_get: the owner's own message named the key ("use the Cloudflare key").
  setKeyOwnerWord((projectId, caller, keyName) => ownerWordLine(projectId, caller || 'orchestrator', 'key_get', { name: keyName }))
  chat.onMessageSent((projectId, text, options) => void ownerChatMessage(projectId, text, options))
}

/**
 * A message the project chat sent (chat.ts onMessageSent): read only when Evani.App marked it as the owner's own (the
 * owner header goes with exactly these), never a relay to a thread, never Evani.App's own (auto). Its grants.
 */
export function ownerChatMessage(projectId: string, text: string, options: Pick<chat.SendOptions, 'owner' | 'thread' | 'auto' | 'submissionId'>): OwnerGrant[] {
  try {
    // A card answer relayed to the orchestrator (owner 'card') quotes the agent's own question beside the answer: it is
    // read where only the owner's answer is (ownerCardAnswered), never here.
    if (!options.owner || options.owner === 'card' || options.thread !== undefined || options.auto) return []
    const words = parseEngineered(text)?.original ?? text
    // His words, kept for a day: thread_resume and thread_archive check an owner's pause against them (ORCH-36).
    rememberOwnerSaid({ projectId, via: options.owner, text: words })
    const current = currentRequest(projectId)
    return noteOwnerMessage(projectId, words, { via: options.owner, ...(options.submissionId ? { submissionId: options.submissionId, messageId: options.submissionId } : {}), ...(current ? { currentRequest: current } : {}) })
  } catch (e) {
    log(`couldn't read the owner's message: ${(e as Error).message}`)
    return []
  }
}

/** A message the owner typed in a thread's own box (index.ts 'queue:thread', owner flag set by the window; or the paired
 *  phone's thread box, remote.ts threads.message, via 'phone'): its grants. */
export function ownerThreadMessage(projectId: string, agentId: string, text: string, via: 'thread' | 'phone' = 'thread'): OwnerGrant[] {
  try {
    rememberOwnerSaid({ projectId, via, text, agentId })
    return noteOwnerMessage(projectId, text, { via, agentId })
  } catch (e) {
    log(`couldn't read the owner's thread message: ${(e as Error).message}`)
    return []
  }
}

/** The owner's own answer on an ask card (askUserCore.ts answer: decidedBy 'user'; never an away decision). */
export function ownerCardAnswered(projectId: string, agentId: string, question: string, answer: string, o: { phone?: boolean; cardId?: string } = {}): void {
  try {
    rememberOwnerSaid({ projectId, via: o.phone ? 'phone' : 'card', text: answer, agentId, question, ...(o.cardId ? { cardId: o.cardId } : {}) })
    noteCardAnswer(projectId, agentId, question, answer, { via: o.phone ? 'phone' : 'card', ...(agentId === 'orchestrator' && currentRequest(projectId) ? { currentRequest: currentRequest(projectId) } : {}), ...(o.cardId ? { cardId: o.cardId } : {}) })
  } catch (e) {
    log(`couldn't read the owner's card answer: ${(e as Error).message}`)
  }
}

// ---- A card's own Comment box ----

type CardAllow = (projectId: string, cardId: string) => boolean | Promise<boolean>
const allowers = new Map<string, CardAllow>()
/** A card kind whose Comment box can take an approval word as its Allow ('permission', 'ask'): how to allow one. */
export function onCommentAllow(kind: string, fn: CardAllow): void {
  allowers.set(kind, fn)
}

/**
 * An approval word ("allow", "yes", "ok", "approve") the owner typed in a card's own Comment box and sent: that card's
 * Allow, as their click on it would be. Only from the card itself (the window's IPC with the card's own key), only a
 * card still waiting, only with tools.ownerWord on. True: allowed (the comment then needn't go as a message).
 */
export async function commentApproves(projectId: string, cardKey: string, words: string): Promise<boolean> {
  const mode = ownerWordMode()
  if (mode === 'off' || !isApprovalWord(words)) return false
  const m = /^([a-z]+):(.+)$/.exec(String(cardKey ?? ''))
  const allow = m ? allowers.get(m[1]) : undefined
  if (!m || !allow) return false
  if (mode !== 'on') {
    noteDeskDifference({ at: new Date().toISOString(), kind: 'desk', engine: 'any', role: 'owner', tool: `comment:${m[1]}`, today: 'comment only', desk: 'allowed by the comment' })
    return false
  }
  try {
    const ok = await allow(projectId, m[2])
    if (ok) log(`a ${m[1]} card in ${projectId} was allowed by the owner's comment`)
    return ok
  } catch (e) {
    log(`couldn't allow the card from its comment: ${(e as Error).message}`)
    return false
  }
}

// The chat's Allow cards: the comment's approval word is the Allow click (only while the card still waits).
onCommentAllow('permission', (projectId, itemId) => {
  if (!chat.permissionWaiting(projectId, itemId)) return false
  chat.answerPermission(projectId, itemId, true, undefined, 'user')
  return true
})
