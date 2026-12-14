// "Needs you" requests, the logic. A thread (worker agent) or an orchestrator
// calls the ask_user tool when it's truly blocked or needs a decision. The
// request is kept (pending -> answered / dismissed), shown to the user as a
// tag in the sidebar, a native notification and a card in the project's chat,
// and the answer goes back to whoever asked:
//
//   wait: true   The tool call waits until the user answers or dismisses, and
//                returns the answer. It gives up after the longest wait
//                (Settings > General), when Evani.App pauses for Restart &
//                update, or when the call dies; the request stays open and its
//                answer is then sent as a message instead.
//   wait: false  The tool returns at once. The answer is sent as a message:
//                to a thread through the orchestrator (the queue's thread
//                relay, queue.ts), or straight to the orchestrator if it asked.
//
// Near-identical repeats update the open request instead of adding another,
// and each thread can have only a few open at once. Requests are saved, so
// they outlive a restart (a request whose tool call was waiting becomes one
// whose answer is sent as a message).
//
// Agent decisions use their source words and deterministic clarification
// (decisionCard.ts). Other card types may use the plain-words rewrite.
//
// Plain logic with everything it touches passed in, so it runs in Node tests
// without Electron (tests/askUser.test.mjs). askUserControl.ts wires it up.

import { z } from 'zod'
import { CHANGE_LIMITS, type CardChange } from '../shared/cardChange'
import type { SafetyLevel, SafetyStep } from '../shared/safety'
import { browserTabWording, browserUrls } from '../shared/cardLinks'
import { cardFilesForPrompt, type CardFiles } from '../shared/cardFiles'
import { isWorkerOpenAiCard } from '../shared/openAiHeldStart'
import type { VisualCard } from '../shared/visualReview'
import type { PublishCard } from '../shared/publishGuard'
import type { MailSetupCard } from '../shared/mail'
import type { EvaniPublishCard } from '../shared/evaniPlatform'
import type { QQReviewCard } from '../shared/qqLoop'
import { ASK_LIMITS, READY_LOOKS_GOOD, askCanDismiss, multiAnswerJson, multiAnswerText, recommendedIndex, recommendedIndexes, recommendedReason, recommendedReasonsFor, recommendationOf, sourceOf, type AskOriginal, type AskReading, type AskRequest, type AskSource, type ReadyCheck, type XPostCard } from '../shared/askUser'
import { NOTHING_PAUSED_ANSWER, RECOMMENDED_SOURCES, SAME_MODEL_CHOICE, autoAnswerText, autoChoiceText, autoReasonText, awayLeaveWhy, followUpText, undoHint, type AwaySettings } from '../shared/away'
import { checkFeedbackInput, teachOptions, lessonWhere, planWithLessons, teachLesson, type AwayLesson, type LessonScope } from '../shared/awayLessons'
import { checkRecallInput, recallAvailability, recallText, type RecallInput } from '../shared/awayRecall'
import { decisionText } from '../shared/awayReview'
import { recallFollowed, type RecallSent } from './awayRecallCore'
import { isPlainText, plainOr } from '../shared/plainWords'
import { decisionCardView } from '../shared/decisionCard'
import { decisionAnswerNote, isApprovalCard, isNoOption } from '../shared/decisionRule'
import { DISMISSED_DECISION_TEXT } from '../shared/cardDismiss'
import { PLAIN_CARD_RULE } from '../shared/plainCard'
import { fillAskTemplate, SITUATION_MAX, unclearAnswerNote, type AskCardArgs } from '../shared/cardContract'
import { isApprovalOnly } from '../shared/approval'
import { guardLines, mergeWords, type ReadyWords } from '../shared/readyWords'
import type { ReadyWhere } from '../shared/readyState'
import type { ReadyDoneCheck } from '../shared/doneCheck'
import { suggestCard } from '../shared/cardSuggest'
import { recommendedHeldBy, tessAnswerText, tessChoiceText, tessReasonText, type TessOutcome } from '../shared/tessDecides'
import type { AutoPlan } from '../shared/away'
import type { ImageAttachment } from '../shared/types'
import { neutraliseOwnerMarks, ownerHeader, type OwnerVia } from '../shared/ownerWord'
import { REPORT_NO_TRY } from '../shared/bible/reports' // words: the Evani Bible
import { withCardContext } from '../shared/cardContext'
import { scheduledAskDecision, scheduledAskReply } from '../shared/scheduledAsk'
import { QQ_ASK_KEY_PREFIX, qqDetailDecide, qqReviewView, qqSentLine, type QQReviewSent, type QQReviewView, type QQSentTo } from '../shared/qqReviewDetail'
import { qqRewordSavedAsk } from '../shared/qqChangeCard'
import type { QQDecision, QQDecisions } from '../shared/qqFindings'
import { ceoAnswerText, ceoChoiceText, ceoOwnerText, ceoPickText, ceoPlan, ceoReasonText, ceoUndo, RISKY_CLASSES, type CeoLogLine, type CeoMark, type CeoPlan, type CeoRiskClass, type CeoState } from '../shared/ceoMode'

export const ASK_TOOL_NAME = 'ask_user'
export const ASK_TOOL_FULL_NAME = 'mcp__vibedeck__ask_user'
const KEEP_RESOLVED_MS = 7 * 24 * 3600 * 1000
const MAX_KEPT = 300
const HOLD_CARD_MS = 4000 // a new card waits this long for its plain-words version, then shows as it is, for good
const NOTIFY_FALLBACK_MS = 8000 // notify with the original words if the rewrite takes longer
const SIMILAR = 0.7

// ---- The tool's input ----

// How ask_user works. How to word a card and when to ask are rules every agent's instructions carry once (the Evani Bible:
// ASK-01 the asking rule, ASK-03 the card rule, ASK-12 never asking leave to use a tool); the description points to them.
export const ASK_TOOL_DESCRIPTION =
  'Ask the user for a decision or a piece of information you cannot work out or decide yourself: Evani.App shows it to them as a notification and a card in their chat. ' +
  'When to ask and how to word it are rules in your instructions (ASK-01, ASK-03, ASK-12; rules_read gives them in full). ' +
  'wait=true: the call waits until the user answers (up to a time limit) and returns the answer; use it when you cannot continue without it. ' +
  'wait=false (default): returns at once and the answer reaches you later as a message; use it when you can carry on with other parts meanwhile. ' +
  `Each thread can have at most ${ASK_LIMITS.perThread} open questions; asking nearly the same question again updates it instead of adding another. ` +
  'question, reason and impact_if_unanswered: one short plain sentence each. situation: which job you are doing and what was happening, one or two plain sentences (ASK-20). options: the answers to pick from (they can still write their own); ' +
  'option_descriptions: one consequence per option, in the same order. recommended: the option you recommend (as written in options), with recommended_reason; ' +
  'the user sees it marked "Recommended"; nothing is picked for them. Give it even when the choice is close. ' +
  'When several options can be done together, set multi=true (the user ticks any of them and sends them together); you may then recommend more than one ' +
  '(recommended as a list, with recommended_reasons giving each its own reason), only when they combine well; when they are alternatives, recommend one. ' +
  'A card with choices but no plain question, no option_descriptions entry for each option or no recommendation comes back refused with what to fix; ' +
  'a helper’s second unclear try goes to its orchestrator first (ASK-17); the orchestrator’s second becomes Evani.App’s own plain card for the user. ' +
  'action (for an approval): the specific action; Evani.App builds the headline "Allow <action>?" from it. option_buttons (optional): the send button’s words per option. ' +
  'Only spending money needs a card (ASK-27): paid credits, pay-as-you-go API billing, purchases, plan overage, Evani Cloud Manual credits; a plan’s included allowance is not money. ' +
  'A card whose choices are all free, or free against waiting, is turned away: take the free route that finishes soonest and say so in one line. ' +
  'For an approval (spending money, or a step that stays the owner’s own), the options must include an explicit Yes and an explicit No, and the No explains what will not happen. ' +
  'A question asking leave to use a tool or run a command is turned away (Evani.App’s Allow card asks that). ' +
  'reading: what the owner must read to choose, when it is too long for the card; see ASK-19. ' +
  'An update or deploy approval needs changes, before and after (ASK-22) or it is refused; details: technical detail, only under Details.'

// One side of an update or deploy approval's before and after (ASK-22, src/shared/cardChange.ts).
const changeSideSchema = z.object({
  text: z.string().trim().max(CHANGE_LIMITS.side).optional().describe('One plain line, e.g. "The approval link says Not found."'),
  picture: z.string().trim().max(CHANGE_LIMITS.picture).optional().describe('When the change has a page or picture: a screenshot file in the project, or a page address.')
})

export const askInputShape = {
  prompt_stage: z.object({ stage: z.literal('concept'), artifact: z.string().trim().min(1).max(2000) }).optional().describe('Only for the shared parent concept decision: actual concept artifact path. Use exactly Approve concept / Request changes as options.'),
  action: z
    .string()
    .trim()
    .min(3)
    .max(ASK_LIMITS.option)
    .optional()
    .describe('For an approval: the specific action, e.g. "publishing the shop page". Evani.App builds the headline "Allow <action>?" from it (then question can be left out).'),
  question: z
    .string()
    .trim()
    .min(5)
    .max(ASK_LIMITS.question)
    .optional()
    .describe('What you need from the user, as one plain question. No code, paths or jargon. Required unless action is given.'),
  reason: z
    .string()
    .trim()
    .min(5)
    .max(ASK_LIMITS.reason)
    .describe('Why you need it, in one plain sentence a non-technical person understands.'),
  impact_if_unanswered: z
    .string()
    .trim()
    .min(3)
    .max(ASK_LIMITS.impact)
    .describe('What happens if the user does not answer, in one plain sentence.'),
  situation: z
    .string()
    .trim()
    .max(SITUATION_MAX)
    .optional()
    .describe(
      'The situation, for someone who has not followed your work: which job you are doing and what was happening when this came up, in one or two plain sentences ' +
        '(e.g. "I am rebuilding the disk clean-up. It found files it cannot identify, like stray pictures and notes."). Required for a helper’s card with options (ASK-20).'
    ),
  options: z
    .array(z.string().trim().min(1).max(ASK_LIMITS.option))
    .max(ASK_LIMITS.options)
    .optional()
    .describe(`Up to ${ASK_LIMITS.options} short answers the user can pick from (they can still write their own).`),
  option_descriptions: z
    .array(z.string().trim().min(1).max(400))
    .max(ASK_LIMITS.options)
    .optional()
    .describe('One short plain explanation of what each choice will do, in exactly the same order as options. Keep technical evidence in your report.'),
  option_buttons: z
    .array(z.string().trim().min(1).max(40))
    .max(ASK_LIMITS.options)
    .optional()
    .describe('Optional: the send button’s words for each option, same order, a short verb phrase (e.g. "Publish it", "Keep it private"). Left out: Evani.App words it from the option.'),
  recommended: z
    .union([z.string(), z.array(z.string()).max(ASK_LIMITS.options)])
    .optional()
    .describe(
      'The option you recommend, written exactly as in options (or its number, counting from 1). Always give one; the safest when the facts are thin. ' +
        'A list when several options combine well (with multi=true); one when they are alternatives.'
    ),
  recommended_reason: z
    .string()
    .optional()
    .describe('A short factual reason tied to these options, one plain line. Do not invent benefits or authority. When the facts are thin, say it is the safest choice.'),
  recommended_reasons: z
    .record(z.string(), z.string())
    .optional()
    .describe('When you recommend several options: a short plain reason for each, keyed by the option exactly as written in options (or its number).'),
  multi: z
    .boolean()
    .optional()
    .describe('true: the user may tick several of the options and send them together (the options can be done together). false or left out: they pick one.'),
  wait: z
    .boolean()
    .optional()
    .describe('true: wait for the answer before returning (when you cannot continue without it). false or left out: return at once.'),
  request_id: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe('Orchestrator only: the worker request or card check this card is for (ASK-17). The user’s own answer then goes to that helper by itself.'),
  reading: z
    .object({
      name: z.string().trim().min(3).max(60).describe('A plain document name for the button, e.g. "the full list" (the button reads "Open the full list").'),
      target: z.string().trim().min(1).max(1000).describe('A file in the project (e.g. "docs/list.md": a note, web page, picture or video, not in a hidden folder) or a page address. Data behind the button, never shown.')
    })
    .optional()
    .describe('The document this choice depends on, when it is too long to put on the card (ASK-19). Evani.App checks it opens and keeps its own copy.'),
  changes: z
    .string()
    .trim()
    .max(CHANGE_LIMITS.summary)
    .optional()
    .describe('Required for an update or deploy approval (ASK-22): one plain sentence on what will be different for the owner. Shown above the choices.'),
  before: changeSideSchema.optional().describe('Required for an update or deploy approval (ASK-22): how it is now. Shown side by side with after in the chat.'),
  after: changeSideSchema.optional().describe('Required for an update or deploy approval (ASK-22): how it will be once the change is made, shown from the fix itself (see ASK-22).'),
  details: z
    .string()
    .max(CHANGE_LIMITS.details)
    .optional()
    .describe('Technical detail (changed files or routes, a dry run’s result): shown only under the card’s closed Details, never on its face.')
}

// The call as it is kept: the template filled in first (fillAskTemplate: an action builds the question), so
// the question is always there.
export const askInputSchema = z
  .object({ ...askInputShape, question: askInputShape.question.unwrap() })
  .refine((v) => !v.option_descriptions || v.option_descriptions.length === (v.options?.length ?? 0), {
    path: ['option_descriptions'],
    message: 'Give one explanation per option, in the same order.'
  })
  .refine((v) => !v.option_buttons || v.option_buttons.length === (v.options?.length ?? 0), {
    path: ['option_buttons'],
    message: 'Give one button wording per option, in the same order (or leave option_buttons out).'
  })
export type AskInput = z.infer<typeof askInputSchema>

// ---- Plain words ----

const oneLine = (text: string) => text.replace(/`+/g, '').replace(/\s+/g, ' ').trim()

function clip(text: string, max: number): string {
  const t = oneLine(text)
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:\s]+$/, '')}…`
}

// At most `count` sentences.
export function sentences(text: string, count = 2): string {
  // A sentence ends at . ! or ? followed by a space (so "app.ts" or "1.5" don't split).
  return oneLine(text)
    .split(/(?<=[.!?])\s+/)
    .slice(0, count)
    .join(' ')
}

const sentence = (text: string) => {
  const t = oneLine(text)
  return t && !/[.!?…]$/.test(t) ? `${t}.` : t
}

// What the user sees until (or if) the rewrite comes back: the agent's words, trimmed.
// A review's suggested-change card (qqLoopControl.ts toUser): its words are made by qqChangeCard.ts.
const isChangeCard = (r: { source?: string; key?: string }): boolean => r.source === 'qqloop' && !!r.key?.startsWith(QQ_ASK_KEY_PREFIX)

// `change`: a review's suggested-change card (qqChangeCard.ts): its body lists each change, before → after, and says what
// each choice does, so it keeps all its sentences (up to 900 characters) instead of the first two.
export function plainFallback(original: AskOriginal, decision = false, change = false): { question: string; summary: string; options?: string[] } {
  return {
    question: decision ? oneLine(original.question) : clip(original.question, 200),
    summary: change
      ? clip(`${sentence(original.reason)} ${sentence(original.impact)}`, 900)
      : clip(sentences(`${sentence(original.reason)} ${sentence(original.impact)}`, 2), 320),
    ...(original.options?.length ? { options: original.options.map((o) => decision ? oneLine(o) : clip(o, 60)) } : {})
  }
}

// Already plain as asked: a short question, reason and outcome (and short
// options) with none of the words the plain-words guard catches, and no
// surrounding context to work out. Then the card shows it as written and the
// rewrite call is skipped (docs/deterministic-audit.md). The guard is the same
// one that checks the rewrite's own output.
const wordCount = (text: string) => oneLine(text).split(' ').filter(Boolean).length
export function plainAsAsked(original: AskOriginal): boolean {
  if (original.context?.trim()) return false
  const { question, reason, impact, options = [] } = original
  if (!question?.trim() || wordCount(question) > 25 || !oneLine(question).endsWith('?')) return false
  if (wordCount(reason ?? '') > 30 || wordCount(impact ?? '') > 25) return false
  if (options.some((o) => wordCount(o) > 40)) return false
  return [question, reason, impact, ...options, ...(original.optionDescriptions ?? [])].every((t) => isPlainText(t))
}

export const REWRITE_SYSTEM = `You rewrite a question that a software agent wants to ask its user, so a non-technical person understands it at a glance.
${PLAIN_CARD_RULE}
Reply with only a JSON object, no other text: {"question": "...", "summary": "..."}
- "question": what the user needs to decide or tell, as one short plain question (at most 20 words).
- "summary": at most two short sentences (at most 40 words in all): the general reason it is asking, then what happens if nobody answers.
- "options": do not rewrite, reorder or add options. The source labels and consequences are retained separately.
- Do not add a recommendation or its reason. Only the source request can supply these.
- No code, file names, folder paths (except as said below for "Files to check"), commands, version numbers, error messages or technical jargon, and no names of programming tools, libraries, frameworks or services (such as databases, OAuth, shaders, three.js, CI). Say what each thing does for the user instead (for example "the app", "the website", "your saved data", "the sign-in", "the 3D graphics", "the Google sign-in details", "the automatic checks").
- If the user is asked to open a web address (such as http://localhost:5173/), keep it exactly as written and say "in the Browser tab", never "in your browser".
- If "Files to check" are listed (the card shows them with Open buttons) and the question is about them, name them briefly in plain words with the folder they're in (for example "the two logo pictures in the designs folder"), not full paths or long file names.
- Keep the meaning. Don't add advice, greetings or anything that isn't in the request, and don't make the decision.
- Never ask the user to open or read a log, a script, a code file or terminal output, or to judge whether something is technically correct. If the agent asks that, ask instead about the result it describes, in plain words (for example "Both test phones opened the app signed in and shut down cleanly. Is that what you wanted?").
- Never turn a status narrative or an incomplete report into a decision. If the question is missing, say the exact question and choices need clarification. Never derive new selectable options from context or infer a recommendation.
Example. In: "Should I bump the Postgres schema to add a NOT NULL FK, or keep it nullable? 40 rows violate it. CI stays red." Out: {"question": "Should every order be linked to a customer, even old ones that aren't?", "summary": "Some old orders have no customer, which blocks a change. Until you choose, the latest version can't go live."}`

export const REWRITE_MODEL = 'haiku' // small and fast: the rewrite must cost next to nothing
export const REWRITE_TIMEOUT_MS = 60_000

// `claude -p` arguments for the rewrite: no tools, no saved session.
// `settingsFile` turns thinking off.
export function rewriteArgs(settingsFile: string, system = REWRITE_SYSTEM): string[] {
  return [
    '-p',
    '--safe-mode',
    '--model',
    REWRITE_MODEL,
    '--settings',
    settingsFile,
    '--system-prompt',
    system,
    '--tools',
    '',
    '--no-session-persistence',
    '--output-format',
    'json'
  ]
}

export function rewritePrompt(original: AskOriginal, files?: CardFiles): string {
  const options = original.options?.length ? `\nOptions:\n${original.options.map((o, i) => `${i + 1}. ${o}`).join('\n')}` : ''
  const context = original.context?.trim() ? `\nContext:\n${original.context.trim()}` : ''
  const listed = files?.files.length ? `\n${cardFilesForPrompt(files)}` : ''
  return `Question: ${original.question}\nWhy it is asking: ${original.reason}\nIf nobody answers: ${original.impact}${options}${context}${listed}\n`
}

// The small model's reply, checked and trimmed; null if it's unusable.
export interface Rewritten {
  question: string
  summary: string
  options?: string[]
  // The option the agent's words recommend (its place in `options`) and why.
  recommended?: number
  recommendedWhy?: string
}

export function parseRewrite(text: string, original: AskOriginal): Rewritten | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let data: any
  try {
    data = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  const question = typeof data?.question === 'string' ? browserTabWording(clip(data.question, 200)) : ''
  const summary = typeof data?.summary === 'string' ? clip(sentences(data.summary, 2), 320) : ''
  if (question.length < 3 || summary.length < 3) return null
  const count = original.options?.length ?? 0
  let options: string[] | undefined
  if (count) {
    // A matching count does not prove that rewritten labels retain their meaning
    // or order. Keep the actual answers intact, including their consequences.
    options = original.options!.map(oneLine)
  }
  return {
    question,
    summary,
    ...(options ? { options } : {})
  }
}

// ---- A finished thread to check ('ready' items) ----
// The card's three plain lines (src/shared/readyWords.ts): what's different for
// the user, what to look at or try (ending where natural with a question the user
// answers on the card: Looks good / Needs changes), and what it means for them.
// Never "open the log": the thread checks the technical side itself, and the card
// states the result.

export const READY_REWRITE_SYSTEM = `A software agent finished a task for a non-technical user and wrote the report below. Write the three lines of the user's card in plain everyday words.
${PLAIN_CARD_RULE}
Reply with only a JSON object, no other text: {"changed": "...", "check": "...", "impact": "..."}
- "changed": one or two short sentences (at most 35 words) on what now behaves differently for the user, as they would notice it, for example "The Save button now keeps your draft when you close the app." Never describe code or files ("rewrote the JS", "updated the script"). If the agent checked something itself (tests, logs, a trial run), state the result plainly, for example "Both test phones started, opened the app signed in to the demo, and shut down cleanly."
- "check": one or two short sentences (at most 35 words) on what the user can look at or try to check it. Where it fits, end with a short yes-or-no question the user can answer after looking, for example "Open Settings. Does the new layout look right?" or "Open http://localhost:5188/ in the Browser tab. Do the flames look natural and smooth?" Only things a person can see or try: a screen, a page, a game, a picture, a video, a sound, a document. NEVER ask them to open or read a log, a script, a code file, a folder of files or terminal output, or to judge whether something is technically correct: the agent has checked that. Name one concrete thing, never a general "is it what you wanted". If there is nothing the user can see or try (behind-the-scenes work, code that runs online and is not published yet, checks or notes), ${REPORT_NO_TRY}, for example "Nothing to try yet: it goes live on the website once it is published."
- "impact": one short sentence on what it means for the user or the people who use their app, for example "Testers never get a half-uploaded build."
- No code, file names, folder paths, commands or technical jargon, and no names of programming tools, libraries or services. The version number of the user's own app is fine.
- If "Files to check" are listed (pictures, videos, sounds or documents the card shows with Open buttons), say briefly which ones to look at or listen to and the folder they're in, in plain words (for example "Watch the two karaoke videos in the output folder"), never full paths or long file names. Without that list, don't name files.
- If the report gives a web address to open (for example http://localhost:5188/), keep that address exactly as written and say to open it in the Browser tab (Evani.App's own browser), never "in your browser".
- If the card has "Compare before & after" (a button on the card), say to look at the before and after side by side, and end with a yes-or-no question about it (for example "Look at the before and after side by side. Does the new wording read clearly?"). Don't list the pages or files then.
- Only what is in the report. Don't add advice or greetings.
Example. Report: "Patched play-promote-alpha.js to poll the edits API until the bundle upload is processed before promoting 2.0.292 to alpha. Verified with a dry run." Out: {"changed": "Nesty 2.0.292 is ready for your alpha testers. It now waits until the new version has finished uploading to Google Play before sending it to them.", "check": "Nothing to try yet: it is used the next time a version goes to your testers.", "impact": "Testers never get a half-uploaded build."}`

export function readyRewritePrompt(original: AskOriginal, files?: CardFiles): string {
  const listed = files?.files.length ? `\n${cardFilesForPrompt(files)}\n` : ''
  // The card's own line too, when it has something to open (Compare before & after, the Browser tab).
  const card = original.context?.trim() && /Compare before & after|Open in Browser/.test(original.reason) ? `Card: ${original.reason}\n` : ''
  return `Task: ${original.question}\n${card}Report:\n${original.context?.trim() || original.reason}\n${listed}`
}

// The small model's lines, each through the plain-words guard (a line that isn't
// plain is left out, and the card keeps the one it had). An older reply with only
// "check" still works. Null if nothing usable came back.
export function parseReadyRewrite(
  text: string,
  original: AskOriginal
): { question: string; summary: string; plain?: Partial<Record<'changed' | 'check' | 'impact', string>> } | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let data: any
  try {
    data = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  const hasAddress = browserUrls([], [original.context, original.question]).length > 0
  // "in your browser" → "in the Browser tab" when there's an address to open.
  const raw = clip(sentences(str(data?.check), 2), 280)
  const check = raw.length >= 8 ? browserTabWording(raw, hasAddress) : ''
  if (!str(data?.changed) && !str(data?.impact)) {
    if (!check) return null
    return { question: check, summary: plainFallback(original).summary }
  }
  const lines = guardLines({ changed: str(data.changed), check, impact: str(data.impact) })
  if (!lines.changed && !lines.check && !lines.impact) return null
  return { question: lines.changed || lines.check || lines.impact, summary: lines.check || plainFallback(original).summary, plain: lines }
}

// ---- Near-identical requests ----

const words = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2)
  )

// Word overlap (0..1) between two texts.
export function similarity(a: string, b: string): number {
  const x = words(a)
  const y = words(b)
  if (!x.size && !y.size) return a.trim().toLowerCase() === b.trim().toLowerCase() ? 1 : 0
  let shared = 0
  for (const w of x) if (y.has(w)) shared++
  return shared / (x.size + y.size - shared)
}

export const isRepeat = (a: AskOriginal, b: AskOriginal) => similarity(a.question, b.question) >= SIMILAR

// ---- CEO mode: the same thing, asked again in other words (the second security review's S3) ----
// A card CEO mode left for the owner stays his, and so does another card of the same asker about the same thing, however
// it is worded: by its source (a step of the same tool, the same card of Evani.App's own) or by its meaning (its words).
// Cautious on purpose: two cards that share a name, a version, an address or a couple of their real words count as one
// thing, so a card can't be freed by rewording it. Only ever keeps cards for the owner.
export const CEO_NEAR_MS = 24 * 3600_000
const COMMON = new Set(
  'shall should would could will with from that this these those have been them they their your yours mine what when which where there here about into onto then than also just only some more most like want need needs does done make made ready okay please thanks owner chris card cards option options asks asked again ahead carry keep start stop first next last before after still very much many each every other another same thing things work works working task tasks thread project step steps give take know show tell wait waits today tomorrow now yes not can may might must ask it\'s let allow allowed don\'t deny once freely time held hold going'.split(' ')
)
const realWords = (text: string): Set<string> =>
  new Set(
    String(text ?? '')
      .toLowerCase()
      .replace(/[’‘]/g, "'")
      .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !COMMON.has(w))
  )
// Names, versions and addresses: a word with a digit, dot or @ inside (0.5.3, evani.games, chris@...), or a capitalised
// word that doesn't start a sentence (Codemagic, Stripe).
function namesIn(text: string): Set<string> {
  const out = new Set<string>()
  const t = String(text ?? '')
  // A version's "v" is dropped (v0.5.3 is 0.5.3).
  for (const m of t.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_-]*[.@\d][\p{L}\p{N}._@-]*/gu)) {
    const n = m[0].replace(/[.]+$/, '').toLowerCase().replace(/^v(?=\d)/, '')
    if (n.length >= 3) out.add(n)
  }
  for (const m of t.matchAll(/(?<=[\p{L}\p{N},;:)'’"”] )\p{Lu}[\p{L}\p{N}]{3,}/gu)) if (!COMMON.has(m[0].toLowerCase())) out.add(m[0].toLowerCase())
  return out
}
// A card's own words; the options only on an agent's own question (Evani.App's cards share fixed button words).
const cardText = (r: AskRequest): string =>
  [r.original.question, r.original.reason, r.original.situation, r.original.context, r.original.details, r.original.subject, ...(['ask', 'question', 'report'].includes(sourceOf(r)) ? (r.original.options ?? r.options ?? []) : [])].filter(Boolean).join('\n')

/** Whether two cards of the same asker are about the same thing (CEO mode keeps the second for the owner, S3). */
export function ceoSameThing(held: AskRequest, r: AskRequest): boolean {
  const a = sourceOf(held)
  const b = sourceOf(r)
  // By source: a step of the same tool, or the same card of Evani.App's own (the same key).
  if (a === 'permission' && b === 'permission' && held.ceoTool && held.ceoTool === r.ceoTool) return true
  if (held.key && r.key && held.key === r.key) return true
  // By meaning: a shared name, version or address; two real words in common; or most of their words alike.
  const x = cardText(held)
  const y = cardText(r)
  const nx = namesIn(x)
  for (const n of namesIn(y)) if (nx.has(n)) return true
  const wx = realWords(x)
  const wy = realWords(y)
  let shared = 0
  for (const w of wy) if (wx.has(w)) shared++
  if (shared >= 2) return true
  return similarity(x, y) >= 0.3
}

// ---- What goes back to the agent ----

export interface ToolReply {
  text: string
  isError?: boolean
  images?: ImageAttachment[] // pictures you sent with your answer (image blocks in the tool result)
}

// The ask_user tool's MCP result: pictures you sent with your answer as MCP image
// blocks (base64 with their media type), before its words. Words only: as before.
export function toolResultOf(reply: ToolReply) {
  const pictures = (reply.images ?? []).map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mediaType }))
  return { content: [...pictures, { type: 'text' as const, text: reply.text }], ...(reply.isError ? { isError: true } : {}) }
}

const quoted = (r: AskRequest) => `"${clip(r.original.question, 160)}"`
const viaMessage = (r: AskRequest) =>
  r.agentId === 'orchestrator' ? 'as a message from the user' : 'as a message from the user, passed on by the orchestrator'

// A multi answer also carries the list on its own line (the readable text before it is the same picks).
const multiList = (r: AskRequest): string =>
  r.answerOptions?.length && r.answers?.length === r.answerOptions.length ? `\n${multiAnswerJson(r.answerOptions, r.answers)}` : ''

// The message sent to an agent whose tool call isn't waiting (wait: false, or it gave up).
export function relayText(r: AskRequest): string {
  // Decided while the user was away (src/shared/away.ts): the words say so themselves.
  if (r.state === 'answered' && r.auto && !r.auto.followUp && r.answer) return r.answer
  if (r.state === 'answered') return `[Answer from the user] Your question ${quoted(r)} (ask_user ${r.id}) was answered: ${r.answer}${multiList(r)}${approvalNote(r)}${unclearAnswerNote(r.original.options, r.answer)}`
  return (
    `[Answer from the user] The user dismissed your question ${quoted(r)} (ask_user ${r.id}) without answering. ` +
    dismissedAdvice(r, 'relay')
  )
}

// What a dismissal tells the agent (the owner, 2026-11-17: every card can be dismissed; src/shared/cardDismiss.ts): a card
// that asked to choose is Not now, never a Yes, and what it asked about is not started. A free-text question keeps the
// plain wording: carry on, don't ask it again.
const isApproval = (r: AskRequest): boolean => isApprovalCard({ question: r.original.question, reason: r.original.reason, options: r.original.options })
function dismissedAdvice(r: AskRequest, via: 'tool' | 'relay'): string {
  if ((r.original.options?.length ?? 0) >= 2 || isApproval(r))
    return `${DISMISSED_DECISION_TEXT.trim()}${r.agentId === 'orchestrator' && isApproval(r) ? ' This was an approval: do not start the action it asked about.' : ''}`
  return via === 'relay'
    ? "Don't ask it again: decide yourself if it's safe to, otherwise carry on without it and mention it in your report."
    : "Don't ask it again: decide yourself if it's safe to, otherwise carry on with what you can and mention it in your report."
}

// The owner's own answer on a card (src/shared/ownerWord.ts): typed or picked by them, not decided for them
// while they were away (by Evani.App or EVANI AI), so it carries their last word.
export const ownerAnswered = (r: AskRequest): boolean => r.state === 'answered' && r.decidedBy === 'user' && !!r.answer && !(r.auto && !r.auto.followUp)

export function toolAnswer(r: AskRequest): ToolReply {
  if (r.state === 'answered' && r.auto && !r.auto.followUp && r.answer) return { text: neutraliseOwnerMarks(r.answer) }
  const said = () => `The user answered: ${neutraliseOwnerMarks(r.answer ?? '')}${neutraliseOwnerMarks(multiList(r))}${approvalNote(r)}${unclearAnswerNote(r.original.options, r.answer)}`
  if (r.state === 'answered' && ownerAnswered(r)) return { text: `${ownerHeader('card')}\n${said()}` }
  if (r.state === 'answered') return { text: said() }
  return { text: `The user dismissed this question without answering. ${dismissedAdvice(r, 'tool')}` }
}

// An orchestrator's approval card: what the answer means for the action (src/shared/decisionRule.ts).
const approvalNote = (r: AskRequest): string => (r.agentId === 'orchestrator' ? decisionAnswerNote(r) : '')
// An answer that lets work go ahead: a clear Yes on an approval card, or an answer to any other
// question that isn't itself a No ("Not now", "Skip"...).
const userSaidGo = (r: AskRequest): boolean => {
  const note = decisionAnswerNote(r)
  return (!note || note.startsWith(' The user approved')) && !!r.answer?.trim() && !isNoOption(r.answer)
}

// ---- The controller ----

export interface AskContext {
  projectId: string
  agentId: string // 'orchestrator' or a worker's agent_id
  // The running orchestrator the call came through: a waiting call can only be
  // answered while it's still the one running (see isLive).
  token?: unknown
  signal?: AbortSignal // the tool call was cancelled
  // Checked against the card contract (src/main/cardGateCore.ts): the card is marked cardRules.
  cardRules?: boolean
  // Shown under the card's Details: the agent's own words when Evani.App's fixed card replaced its unclear one.
  context?: string
  // ASK-17: the orchestrator's card for one helper question (ask_user's request_id, checked by askUserControl.ts).
  forRequest?: string
  // ASK-19: the reading the choice depends on, checked and kept by askUserControl.ts (src/main/cardReadingCore.ts).
  reading?: AskReading
  // ASK-22: an update or deploy approval's what-changes line and its kept before and after (askUserControl.ts).
  change?: CardChange
}

export interface AskDeps {
  bindPromptStage?(request: AskRequest, input: AskInput): void
  load(): AskRequest[]
  save(list: AskRequest[]): void
  emit(list: AskRequest[]): void
  now(): number
  newId(): string
  threadTitle(projectId: string, agentId: string): string
  maxWaitMs(): number
  later(ms: number, fn: () => void): () => void // returns a function that cancels it
  // The small model's rewrite (null if it failed). `files`: the card's "What to check" list, for it to name.
  // `plain`: a thread to check's plain lines (parseReadyRewrite).
  rewrite(
    original: AskOriginal,
    projectId: string,
    source?: AskSource,
    files?: CardFiles
  ): Promise<(Rewritten & { plain?: Partial<Record<'changed' | 'check' | 'impact', string>> }) | null>
  // The files on this computer the card asks you to look at (src/main/cardFiles.ts), worked out
  // before the rewrite. Null or unset: none.
  outputs?(request: AskRequest): Promise<CardFiles | null | undefined>

  notify(request: AskRequest): void
  clearNotice(id: string): void
  // Send a message to a thread (relayed by its orchestrator) or to the orchestrator itself.
  // `images`: pictures you attached to your answer (image blocks with the message).
  // `owner`: the owner's own answer (ownerAnswered): it goes with the owner-message header (src/shared/ownerWord.ts).
  sendToThread(projectId: string, agentId: string, text: string, images?: ImageAttachment[], owner?: OwnerVia): Promise<void> | void
  sendToOrchestrator(projectId: string, text: string, images?: ImageAttachment[], owner?: OwnerVia): Promise<void> | void
  // "Recall & apply new answer" (OWN-14, awayRecallCore.ts deliverRecall): the owner's new answer goes to the job that
  // asked: one message into its live session, its finished session resumed with it, or a new job when that can't be
  // reopened. Never with the owner header. Resolves to how it went; throws when it couldn't be sent at all.
  // `answer`: the new answer alone, for the one line the chat shows.
  recall?(projectId: string, agentId: string, text: string, images: ImageAttachment[], answer: string): Promise<RecallSent>
  // Whether the agent is working right now (a dismissal is only worth telling a working agent).
  working(projectId: string, agentId: string): boolean
  // Evani.App is pausing for Restart & update (or holding messages): don't start waiting.
  holding(): boolean
  // Whether a waiting call made through `token` can still return its answer.
  isLive?(token: unknown): boolean
  // The user's own answer to the orchestrator's question (not a No, not an unclear answer to an
  // approval, never an away/automatic one or a worker's): told before the answer reaches the
  // orchestrator, so a turn with no request attached can link its next helper start to it
  // (completionRequestBridge.ts noteUserAnswer).
  userAnswered?(request: AskRequest): void
  // One of the orchestrator's ask_user cards was accepted and shown (never a refused one): Evani.App keeps the request
  // its turn was working on, so the owner's answer opens a turn that carries it (completionRequestBridge.ts noteCardShown).
  cardShown?(request: AskRequest): void
  // Stage 6 T4 (ownerGrants.ts): the owner's own answer on an agent's question (decidedBy 'user', on the PC or the
  // paired phone; never an away or EVANI AI decision): read for approvals like a message they typed.
  ownerAnswered?(request: AskRequest): void
  // CEO mode (OWN-13, the fourth review's M2): the owner's own answer on any card (decidedBy 'user'), for the holds it
  // gives ("Not yet" on a release, "hold it"): kept for good (ownerHolds.ts). Held-work cards are kept by their own
  // answer (attention.ts answerHeld), so they aren't passed here.
  ownerHeld?(request: AskRequest): void
  // Your answer to (or dismissal of) an item that isn't an ask_user call: do what
  // it says (allow the tool or folder, relay to the thread, ...). Returns how it
  // was delivered. Throws if that's no longer possible.
  // `images`: pictures you attached (a 'ready' card's Needs changes).
  act?(request: AskRequest, images?: ImageAttachment[]): Promise<AskRequest['delivery'] | void> | AskRequest['delivery'] | void
  log?(message: string): void
  // "I'm away" as it stands now (src/shared/away.ts). Unset: never decide anything.
  away?(): AwaySettings
  // Your safety level (src/shared/safety.ts): which permission requests may be allowed while you're away. Unset: none.
  safety?(): SafetyLevel
  // Your safety guide as agents get it, for a project ('' when there's none).
  safetyGuideNote?(projectId: string): string
  // Why a question shouldn't be decided now after all (its project is gone...), or null.
  stale?(request: AskRequest): string | null
  // The lessons you taught (src/shared/awayLessons.ts), and your safety guide's own words for a
  // project ('' when there's none), so a lesson is never used past it. Unset: no lessons.
  lessons?(): readonly AwayLesson[]
  safetyGuide?(projectId: string): string
  // Keep a new lesson (only ever from your Yes in the window: see teach).
  addLesson?(lesson: AwayLesson): void
  projectName?(projectId: string): string
  // EVANI AI decides what would otherwise be left to the agent's judgement while you're away
  // (src/shared/tessDecides.ts). Unset, or { held }: the question waits for you.
  tessDecide?(request: AskRequest, plan: AutoPlan, away: AwaySettings): Promise<TessOutcome>
  // Checked before your answer is taken: a reason it can't be taken yet (the card stays open), or null.
  check?(request: AskRequest, option: number | undefined): Promise<string | null> | string | null
  // The schedule whose run this agent is part of (ASK-16), or undefined in an interactive run. Unset: never.
  scheduledRun?(projectId: string, agentId: string): string | undefined
  // ASK-23: a card of Evani.App's own with choices but no subject or "about" line throws instead of being filled in
  // (tests: a card builder that skips its context fails). Unset: filled in from its own words and logged.
  strictCardContext?: boolean
  // CEO mode (OWN-13, src/shared/ceoMode.ts): the project's switch now (null: off). Unset: never on. `agentId`: the
  // asker; CEO mode can apply to it alone (a job typed in CEO mode on the owner's other PC; docs/sync-with.md).
  ceo?(projectId: string, agentId?: string): CeoState | null
  // Whether a helper's job was requested in CEO mode (src/main/jobPermissionRuns.ts jobCeo; OWN-13: each job keeps the
  // mode it was requested in): 'on' and 'off' decide for its cards, 'none' (no mark) leaves it to the project's switch,
  // 'unread' or a throw decides nothing for him. Unset: the project's switch, as before.
  ceoJob?(projectId: string, agentId: string): 'on' | 'off' | 'none' | 'unread'
  // Each CEO decision and hold, for Evani.App's own append-only log (outside every agent's reach). False, a throw or
  // unset: the line wasn't written, and CEO mode decides nothing (the card waits for the owner; review 5 S6).
  ceoLog?(line: CeoLogLine): boolean | void
  // CEO mode's decisions of the last hour from that log, read once at the start, so the hourly limit holds across a
  // restart (N1). Unset: none.
  ceoSeed?(): readonly CeoMark[]
  // The asking agent now, for CEO mode: its job is in ask-first mode (SAFE-29), the owner stopped it himself (ORCH-30),
  // or its project or thread is paused or held (his pause). Throws or unset: none known (a throw decides nothing).
  ceoAgent?(projectId: string, agentId: string): { askFirst?: boolean; stopped?: boolean; paused?: boolean }
  // Whether the owner gave holds of his own in the project, kept for good (ownerHolds.ts). Throws, unset or null: yes
  // (held work there waits for him).
  ceoOwnerHolds?(projectId: string): boolean | null
  // His kept holds' own words in the project (ownerHolds.ts), for the cards about the same thing (M5). Null or a throw:
  // not known (ceoOwnerHolds then says so, and publish, deploy and release cards wait). Unset: none checked.
  ceoOwnerHoldTexts?(projectId: string): readonly string[] | null
  // Whether the owner's switch lets publishing go ahead with no card for this asker (ASK-25, publishSwitch.ts). Throws
  // or unset: no (publish and deploy cards wait for him).
  ceoPublishFree?(projectId: string, agentId: string): boolean
}

// An item raised by Evani.App itself (not an ask_user call), see src/main/attention.ts.
export interface RaiseInput {
  source: Exclude<AskSource, 'ask'>
  key: string // the waiting thing it stands for: raised once, never again once sorted
  projectId: string
  agentId: string
  thread?: string // defaults to threadTitle()
  original: AskOriginal
  choicesOnly?: boolean
  cardRules?: 1 // checked against the card contract before it was raised (src/shared/cardContract.ts)
  fyi?: boolean // a heads-up, not a question: nothing waits on you (raised resolved, still notified)
  change?: CardChange // 'report' items: an update or deploy approval's what-changes line and before and after (ASK-22)
  files?: number // 'ready' items: files changed, not committed
  vibedeck?: boolean // 'ready' items: the project is Evani.App itself
  where?: ReadyWhere // 'ready' items: where its changes are (src/shared/readyState.ts)
  studioApp?: { id: string; name: string } // 'ready' items: the changes are in this App Studio app
  visual?: VisualCard // 'ready' items: its pages (or app) to compare before and after
  plain?: ReadyWords // 'ready' items: the card's plain lines (src/shared/readyWords.ts)
  doneCheck?: ReadyDoneCheck // 'ready' items: "Not checked: …" and acceptance ticks (src/shared/doneCheck.ts)
  submittedRequest?: import('../shared/submittedRequest').SubmittedRequest
  previewUrl?: string // 'ready' items: a dev-server page that answered, for the Browser tab
  xpost?: XPostCard // 'xpost' items: the post, verbatim
  publish?: PublishCard // 'publish' items: what would go to claude.ai (src/shared/publishGuard.ts)
  mail?: MailSetupCard // 'mail' items: the account or domain to finish setting up (never a secret)
  evani?: EvaniPublishCard // 'evani' items: what would go to the Evani library (never a token)
  commons?: AskRequest['commons'] // 'commons' items: an Evani.commons version to share (src/shared/commons.ts)
  qqReview?: QQReviewCard // 'qqloop' items: one review in plain words (src/shared/qqLoop.ts)
  reviewDetail?: AskRequest['reviewDetail'] // 'qqreview' / 'qqloop' items: the review's full findings and pictures (src/shared/qqReviewDetail.ts)
  kitReview?: AskRequest['kitReview'] // 'qqloop' heads-ups: a clean kit review card (src/main/kitReview.ts)
  restart?: AskRequest['restart'] // 'restart' items: Restart & update (or Pause all and close) waits for your OK
  lookGuard?: AskRequest['lookGuard'] // 'lookguard' items: a look's limits or a flagged bake to approve (lookGuard.ts)
  modelUse?: AskRequest['modelUse'] // 'modeluse' items: a paid Evani model an agent asks to use (modelUseCore.ts)
  adminJob?: AskRequest['adminJob'] // 'adminjob' items: a job asks for owner-approved admin work (adminJobsCore.ts)
  step?: SafetyStep // 'permission' items: what kind of step it is (safety level)
  desk?: AskRequest['desk'] // a card of the one card desk (Stage 6 T3): survives a restart; away rules (away.ts)
  ownerOnly?: true // a step of an ask-first job (SAFE-29): only the owner's own click answers it (away.ts planAuto)
  // 'permission' items: a card only the owner's own click may allow (chat.ts askChoiceInChat `userOnly`); CEO mode
  // leaves it for him (any other answer is refused, so deciding it would only close it unseen).
  ownerClick?: true
  spendStep?: true // 'permission' items: the step would spend money (CEO mode leaves it for the owner)
  pushStep?: true // 'permission' items: the step would push to GitHub or change a git remote (CEO mode leaves it for the owner)
  ownerStep?: 'send' | 'signin' | 'delete' | 'hold' | 'outside' // 'permission' items: a step that stays the owner's (src/shared/ownerSteps.ts)
  keyKind?: 'read' | 'broad' | 'write' // 'permission' items: a key card's kind (src/shared/keyFolderKeys.ts)
  keyNames?: string[] // ... and the keys it names, never their values
  ceoTool?: string // 'permission' items: the tool its step calls (CEO mode's mail, message and sign-in check)
  heldOrigin?: 'owner' | 'rule' // held-work cards: who held it (heldForOwnerCore.ts heldOriginOf)
  spend?: AskRequest['spend'] // 'spend' items: the spend request (src/shared/spendRequest.ts)
  // 'question' items: the option the reply itself recommends, and why (waitingOnYouCore.quickAnswers)
  recommended?: number
  recommendedWhy?: string
  // Tick several options and send them together (needs two or more), with an optional running total.
  multi?: boolean
  tally?: AskRequest['tally']
}

// Your answer on a 'ready' card (see checkReady).
export interface ReadyCheckInput {
  verdict: 'good' | 'changes'
  feedback?: string
  screenshot?: string // the Browser tab's picture, saved to this file
  shotUrl?: string
  noShot?: string // a screenshot was asked for but couldn't be taken: why
  via?: 'studio' // App Studio's review of the same app decided it (approvalLinkCore.ts)
  images?: ImageAttachment[] // pictures you attached to Needs changes (sent with your words, never stored on the card)
}

// Sources whose waiting thing doesn't outlive a restart (a tool call waiting
// for "Allow?", a blocked write): after a restart they're no longer needed.
const LIVE_ONLY: AskSource[] = ['permission', 'blocked', 'xlogin', 'publish', 'device', 'realinput', 'desktop', 'restart', 'lookguard', 'modeluse']

// Shown in Evani.App's own words, never reworded by the small model: a post
// waiting for approval must read exactly as it would go out.
const AS_WRITTEN: AskSource[] = ['xpost', 'xlogin', 'publish', 'studio', 'research', 'device', 'build', 'brief', 'mail', 'realinput', 'failed', 'reset', 'evani', 'resource', 'qqloop', 'qqreview', 'restart', 'lookguard', 'tabaccess', 'browsersite', 'modeluse', 'register', 'adminjob', 'desktop']

// Built from the agent's own words by plain rules (zero tokens): never sent to the small model.
const NO_REWRITE: AskSource[] = ['ask', 'question', 'report']

// Cards that may point at files on this computer ("What to check").
const OUTPUT_SOURCES: AskSource[] = ['ask', 'report', 'question', 'ready']

interface Waiter {
  resolve(reply: ToolReply): void
  cancelTimer(): void
  token?: unknown
}

export function createAskController(d: AskDeps) {
  let list: AskRequest[] = d.load()
  const waiters = new Map<string, Waiter[]>()
  const notifiers = new Map<string, () => void>() // a new card's notification still to send (a newer rewrite of the card sends it)
  const rewriteGen = new Map<string, number>() // a card's latest rewrite: an older one never releases or reworded it

  // After a restart no tool call is waiting any more: their answers go as messages.
  {
    let changed = false
    for (const r of list) {
      if (r.state === 'pending' && r.blocking) {
        r.blocking = false
        changed = true
      }
      // A card desk card is its task's wait (Stage 6 T3): it stays, and its answer carries the task on (cardDesk.ts).
      if (r.state === 'pending' && LIVE_ONLY.includes(sourceOf(r)) && !(r.desk && r.agentId !== 'orchestrator')) {
        Object.assign(r, { state: 'resolved', resolvedWhy: 'Evani.App restarted, so it is no longer waiting.', answeredAt: d.now() })
        changed = true
      }
    }
    // A review's suggested-change card still waiting in the old words ("The review suggests a change to something you've
    // already seen: " and a quote cut short): re-worded in place to name the change, as a new card would be
    // (qqChangeCard.ts; the owner, 26 Nov 2026). Its options, recommendation and pending answer stay as they are; the
    // old headline is kept under its Details.
    for (const r of list) {
      if (r.state !== 'pending' || !isChangeCard(r)) continue
      let words: ReturnType<typeof qqRewordSavedAsk> = null
      try {
        words = qqRewordSavedAsk(r)
      } catch (e) {
        d.log?.(`A waiting review card couldn't be re-worded (it keeps its words): ${(e as Error).message}`)
      }
      if (!words) continue
      const was = r.original.question
      r.original = { ...r.original, ...words, details: [r.original.details, `Earlier wording: ${was}`].filter(Boolean).join('\n\n') }
      const plain = plainFallback(r.original, false, true)
      r.question = plain.question
      r.summary = plain.summary
      changed = true
    }
    // A card that was held when Evani.App stopped is shown as it is (its hold timer is gone).
    for (const r of list) {
      if (r.holding) {
        delete r.holding
        changed = true
      }
    }
    const before = list.length
    list = prune(list, d.now())
    if (changed || list.length !== before) d.save(list)
  }

  const find = (id: string) => list.find((r) => r.id === id)
  const commit = () => {
    list = prune(list, d.now())
    // The window, phone and watchers hear of the change even when the file couldn't be written this
    // time (a locked file): otherwise its cards and sidebar rows would stay as they were.
    try {
      d.save(list)
    } finally {
      d.emit(list)
    }
  }

  // Cards still open from before "What to check" existed (or a restart): look for their files once.
  if (d.outputs) {
    const missing = list.filter((r) => r.state === 'pending' && !r.outputs && OUTPUT_SOURCES.includes(sourceOf(r)))
    if (missing.length) {
      void (async () => {
        let found = false
        for (const r of missing) {
          const files = await Promise.resolve()
            .then(() => d.outputs!(r))
            .catch(() => null)
          if (files?.files.length && r.state === 'pending') {
            r.outputs = files
            found = true
          }
        }
        if (found) commit()
      })()
    }
  }

  function stopWaiting(id: string, reply: (r: AskRequest) => ToolReply): number {
    const r = find(id)
    const ws = waiters.get(id) ?? []
    waiters.delete(id)
    for (const w of ws) {
      w.cancelTimer()
      if (r) w.resolve(reply(r))
    }
    if (r) r.blocking = false
    return ws.length
  }

  // A new card whose words will be rewritten is held (not shown) for a few seconds: the rewrite is
  // in when it first appears, or, if it is late, the original stays for good. A card's words never
  // change after it is on screen. Call before the card's first commit().
  function holdForRewrite(r: AskRequest): void {
    const source = sourceOf(r)
    if (AS_WRITTEN.includes(source) || NO_REWRITE.includes(source) || (source === 'ready' && r.plain?.from === 'report')) return
    r.holding = true
  }

  // Rewrite in plain words, then notify (with the agent's words if the rewrite is slow).
  function rewriteAndNotify(r: AskRequest, notify: boolean): void {
    if (AS_WRITTEN.includes(sourceOf(r))) {
      if (notify) d.notify(r)
      return
    }
    const asked = JSON.stringify(r.original)
    let notified = !notify
    const notifyOnce = () => {
      if (notified) return
      notified = true
      const current = find(r.id)
      if (current?.state === 'pending') d.notify(current)
    }
    const owed = notify ? undefined : notifiers.get(r.id)
    if (notify) notifiers.set(r.id, notifyOnce)
    const sendNotice = () => {
      notifyOnce()
      owed?.()
    }
    const cancel = d.later(NOTIFY_FALLBACK_MS, notifyOnce)
    // Held: the rewrite counts only if it is back within the hold. Not held (a card already on screen
    // that the agent asked again in other words): never reworded later, it keeps its words.
    const gen = (rewriteGen.get(r.id) ?? 0) + 1
    rewriteGen.set(r.id, gen)
    const latest = () => rewriteGen.get(r.id) === gen
    const held = !!r.holding
    let late = !held
    const release = () => {
      const current = find(r.id)
      if (current?.holding) {
        delete current.holding
        commit()
      }
    }
    const cancelHold = held
      ? d.later(HOLD_CARD_MS, () => {
          if (!latest()) return
          late = true
          release()
          sendNotice()
        })
      : () => {}
    // First the files it asks you to look at (the card lists them; the rewrite names them).
    const files = async (): Promise<CardFiles | undefined> => {
      if (!d.outputs || !OUTPUT_SOURCES.includes(sourceOf(r))) return undefined
      const found = await Promise.resolve()
        .then(() => d.outputs!(r))
        .catch((e) => {
        d.log?.(`Looking for the files to check failed: ${(e as Error).message}`)
        return null
      })
      const current = find(r.id)
      if (!current || JSON.stringify(current.original) !== asked) return undefined
      if (found?.files.length) current.outputs = found
      else delete current.outputs
      commit()
      return current.outputs
    }
    // A thread to check whose report already says it all in plain words needs no rewrite.
    const fromReport = sourceOf(r) === 'ready' && r.plain?.from === 'report'
    // A question that's already short and plain (and names no files to check) is shown as asked.
    const asAsked = (listed?: CardFiles) =>
      NO_REWRITE.includes(sourceOf(r)) || (sourceOf(r) !== 'ready' && !listed?.files.length && plainAsAsked(r.original))
    Promise.resolve()
      .then(files)
      .then((listed) => (!held || fromReport || asAsked(listed) ? null : d.rewrite(r.original, r.projectId, sourceOf(r), listed)))
      .catch((e) => {
        d.log?.(`The plain-words rewrite failed: ${(e as Error).message}`)
        return null
      })
      .then((plain) => {
        // Asked again with other words meanwhile: that one owns the hold and the card's words now.
        if (!latest()) return
        rewriteGen.delete(r.id)
        const current = find(r.id)
        // Asked again with other words meanwhile: that started its own rewrite.
        const stale = !current || JSON.stringify(current.original) !== asked
        if (late) {
          // Too late: it is already on screen with the original words, which stay.
        } else if (plain && current && !stale && sourceOf(current) === 'ready' && current.plain) {
          // A thread to check: the rewrite's plain lines over the ones it had (each one guarded).
          const lines = plain.plain ?? { check: plainOr(plain.question, '', true) }
          const words = mergeWords(guardLines(lines), current.plain, 'rewrite')
          Object.assign(current, { plain: words, question: words.changed, summary: words.check, rewritten: true, updatedAt: d.now() })
          commit()
        } else if (plain && current && !stale) {
          // Fixed choices (Allow / Don't allow...) keep their labels.
          const { options, recommended, recommendedWhy, plain: _lines, ...rest } = plain
          const words = { ...rest, ...(options ? { options } : {}) }
          Object.assign(current, current.choicesOnly ? rest : words, { rewritten: true, updatedAt: d.now() })
          if (!current.choicesOnly && !options) delete current.options
          // The agent's own recommendation (ask_user) stays; otherwise the one its words gave.
          if (!current.choicesOnly && recommended !== undefined && current.recommended === undefined) {
            current.recommended = recommended
            if (recommendedWhy) current.recommendedWhy = recommendedWhy
          }
          if (recommendationOf(current) === undefined) {
            delete current.recommended
            delete current.recommendedWhy
            delete current.recommendedList
            delete current.recommendedReasons
          }
          commit()
        }
        cancel()
        cancelHold()
        release()
        sendNotice()
        notifiers.delete(r.id)
      })
  }

  function wait(r: AskRequest, ctx: AskContext): Promise<ToolReply> {
    r.blocking = true
    const minutes = Math.round(d.maxWaitMs() / 60000)
    return new Promise<ToolReply>((resolve) => {
      let done = false
      const waiter: Waiter = {
        token: ctx.token,
        resolve: (reply) => {
          if (done) return
          done = true
          resolve(reply)
        },
        cancelTimer: () => {}
      }
      const remove = () => {
        const left = (waiters.get(r.id) ?? []).filter((w) => w !== waiter)
        if (left.length) waiters.set(r.id, left)
        else waiters.delete(r.id)
        const current = find(r.id)
        if (current && !left.length && current.blocking) {
          current.blocking = false
          commit()
        }
      }
      waiter.cancelTimer = d.later(d.maxWaitMs(), () => {
        remove()
        waiter.resolve({
          text:
            `No answer yet after ${minutes} minute${minutes === 1 ? '' : 's'}. The question stays open for the user; if they answer ` +
            `later, the answer reaches you ${viaMessage(r)}. Carry on with anything that doesn't depend on it, or call ask_user ` +
            'again with the same question to keep waiting.' +
            (r.agentId === 'orchestrator' && isApprovalCard({ question: r.original.question, reason: r.original.reason, options: r.original.options })
              ? ' Do not start the action it asks about until the card is answered Yes.'
              : '')
        })
      })
      waiters.set(r.id, [...(waiters.get(r.id) ?? []), waiter])
      // The call was cancelled (the user pressed Stop, the agent was stopped...).
      const cancelled = () => {
        waiter.cancelTimer()
        remove()
        waiter.resolve({ text: 'Cancelled.', isError: true })
      }
      if (ctx.signal?.aborted) cancelled()
      else ctx.signal?.addEventListener('abort', cancelled, { once: true })
    })
  }

  // The agent's recommended option (ask_user): it has to be one of its options, else it's ignored.
  function setRecommendation(r: AskRequest, input: AskInput): void {
    delete r.recommended
    delete r.recommendedWhy
    delete r.recommendedList
    delete r.recommendedReasons
    // Ticks only make sense with at least two options.
    if (input.multi && (input.options?.length ?? 0) >= 2) r.multi = true
    else delete r.multi
    // Only the options of a multi card can be recommended together; a single-choice card keeps the first.
    const all = recommendedIndexes(input.options, input.recommended)
    const places = input.multi ? all : all.slice(0, 1)
    if (places.length === 0) return
    r.recommended = places[0]
    const reasons = recommendedReasonsFor(input.options, input.recommended_reasons)
    const why = recommendedReason(input.recommended_reason) ?? reasons[places[0]]
    if (why) r.recommendedWhy = why
    if (places.length > 1) {
      r.recommendedList = places
      if (Object.keys(reasons).length) r.recommendedReasons = reasons
    }
  }

  // The tool call. `raw` is checked again here (the tool's schema already has).
  async function ask(ctx: AskContext, raw: unknown): Promise<ToolReply> {
    const parsed = askInputSchema.safeParse(raw && typeof raw === 'object' ? fillAskTemplate(raw as AskCardArgs) : raw)
    if (!parsed.success) {
      return { text: `ask_user: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`, isError: true }
    }
    const input = parsed.data
    const original: AskOriginal = {
      question: input.question,
      reason: input.reason,
      impact: input.impact_if_unanswered,
      ...(input.option_descriptions ? { optionDescriptions: input.option_descriptions } : {}),
      ...(input.situation?.trim() ? { situation: input.situation.trim() } : {}),
      ...(input.options?.length ? { options: input.options } : {}),
      ...(input.option_buttons?.length && input.option_buttons.length === input.options?.length ? { optionButtons: input.option_buttons } : {}),
      ...(ctx.context?.trim() ? { context: ctx.context.trim() } : {}),
      ...(input.details?.trim() ? { details: input.details.trim() } : {})
    }
    // A scheduled run (ASK-16, the owner's rule of 2026-11-03): nobody is there to answer, so an everyday question
    // never becomes a card. Its recommended option goes back at once (no model call) and the agent notes it in its
    // thread; what can't be undone, security and permission questions, and anything the safety level or guide keeps
    // for the user go on to the card below as usual. A concept stage card is the stages' own and is left as it is.
    const schedule = input.prompt_stage ? undefined : d.scheduledRun?.(ctx.projectId, ctx.agentId)
    if (schedule) {
      const rec = recommendedIndexes(input.options, input.recommended)[0]
      const decision = scheduledAskDecision(original, rec === undefined ? undefined : input.options?.[rec], { safety: d.safety?.() ?? 'ask', guide: d.safetyGuide?.(ctx.projectId) ?? '' })
      if (decision.go) {
        d.log?.(`Scheduled run "${clip(schedule, 60)}": no card for "${clip(original.question, 80)}" (${decision.why}).`)
        return { text: scheduledAskReply(schedule, decision) }
      }
      d.log?.(`Scheduled run "${clip(schedule, 60)}": "${clip(original.question, 80)}" goes to the user (${decision.why}).`)
    }
    const now = d.now()
    // Only its own ask_user questions (not, say, a permission it's waiting for).
    const mine = list.filter(
      (r) => r.state === 'pending' && sourceOf(r) === 'ask' && r.projectId === ctx.projectId && r.agentId === ctx.agentId
    )
    let r = input.prompt_stage ? undefined : mine.find((x) => !x.promptStage && x.forRequest === ctx.forRequest && isRepeat(x.original, original))
    const repeat = !!r
    if (r) {
      const changedWords = JSON.stringify(r.original) !== JSON.stringify(original)
      r.original = original
      r.updatedAt = now
      r.repeats = (r.repeats ?? 0) + 1
      r.wait = r.wait || !!input.wait
      if (ctx.cardRules) r.cardRules = 1
      // The Open button never goes while the card is open: a repeat without reading keeps the one it had (ASK-19).
      if (ctx.reading) r.reading = ctx.reading
      // ASK-22: asked again in the new form, an older card without its before and after is replaced by the new one.
      if (ctx.change) r.change = ctx.change
      if (changedWords) Object.assign(r, plainFallback(original, true), { rewritten: false })
      if (!original.options) delete r.options
      setRecommendation(r, input)
      const decision = decisionCardView(r)!
      Object.assign(r, { question: decision.question, summary: decision.summary })
      commit()
      if (changedWords) rewriteAndNotify(r, false)
    } else {
      if (mine.length >= ASK_LIMITS.perThread) {
        return {
          text:
            `You already have ${mine.length} questions waiting for the user (${mine.map((x) => `"${clip(x.original.question, 80)}"`).join(', ')}). ` +
            "Don't ask more: carry on with what you can, wait for those answers, or ask again with the same words as one of them to update it.",
          isError: true
        }
      }
      r = {
        id: d.newId(),
        projectId: ctx.projectId,
        agentId: ctx.agentId,
        thread: d.threadTitle(ctx.projectId, ctx.agentId),
        original,
        ...plainFallback(original, true),
        state: 'pending',
        wait: !!input.wait,
        blocking: false,
        ...(ctx.cardRules ? { cardRules: 1 as const } : {}),
        ...(ctx.forRequest ? { forRequest: ctx.forRequest } : {}),
        ...(ctx.reading ? { reading: ctx.reading } : {}),
        ...(ctx.change ? { change: ctx.change } : {}),
        // A job the owner switched to ask-first mode (SAFE-29): its questions carry the mark (CEO mode keeps them for him).
        ...(ceoAgentNow(ctx.projectId, ctx.agentId).askFirst ? { askFirst: true as const } : {}),
        createdAt: now,
        updatedAt: now
      }
      d.bindPromptStage?.(r, input)
      setRecommendation(r, input)
      const decision = decisionCardView(r)
      if (decision) Object.assign(r, { question: decision.question, summary: decision.summary })
      holdForRewrite(r)
      list.push(r)
      commit()
      rewriteAndNotify(r, true)
      // Shown (every check above passed): the request the orchestrator's turn asked it under, for the answer's turn.
      if (r.agentId === 'orchestrator' && !r.promptStage) {
        try { d.cardShown?.(r) } catch (e) { d.log?.(`Keeping the card's request failed: ${(e as Error).message}`) }
      }
    }

    const again = repeat ? 'You had already asked this, so the open question was updated instead of asking again. ' : ''
    // CEO mode (OWN-13): decided at once for the owner; or (spending money, ...) left for him, and the asker carries on.
    if (!input.prompt_stage && ceoOn(ctx.projectId, ctx.agentId)) {
      const out = await ceoDecideOne(r, true)
      if (out?.text !== undefined) return { text: `${again}${out.text}` }
      if (out?.held) return { text: `${again}${ceoOwnerText(r.id)}` }
    }
    if (input.wait && d.holding()) {
      return {
        text:
          `${again}Evani.App is about to restart for an update, so it can't wait for the answer now. The question is with the user ` +
          `(ask_user ${r.id}); their answer will reach you ${viaMessage(r)}. Stop at a safe point and report what you've done.`
      }
    }
    if (input.wait) {
      const reply = wait(r, ctx)
      commit()
      return reply
    }
    return {
      text:
        `${again}Sent to the user (ask_user ${r.id}). Don't wait for it: carry on with anything that doesn't depend on it. ` +
        `Their answer will reach you ${viaMessage(r)}. If you finish first, say in your report that this question is still open.`
    }
  }

  // Hand the outcome to the agent: back through its waiting call if it's still
  // there, otherwise as a message.
  // `images`: pictures you attached to your answer: in the tool result, or with the message.
  async function deliver(r: AskRequest, images: ImageAttachment[] = []): Promise<void> {
    if (sourceOf(r) !== 'ask') {
      // Evani.App's own items: allow the tool or folder, relay to the thread...
      try {
        const how = await d.act?.(r)
        if (how) r.delivery = how
      } catch (e) {
        // It's no longer waiting (e.g. the turn was stopped): nothing to answer any more.
        Object.assign(r, { state: 'resolved', resolvedWhy: 'It was no longer waiting.', answer: undefined })
        throw e
      }
      return
    }
    const live = (waiters.get(r.id) ?? []).filter((w) => !d.isLive || d.isLive(w.token))
    if (live.length) {
      waiters.set(r.id, live)
      stopWaiting(r.id, images.length ? (x) => ({ ...toolAnswer(x), images }) : toolAnswer)
      r.delivery = 'tool'
    } else {
      stopWaiting(r.id, () => ({ text: 'Cancelled.', isError: true })) // dead calls, if any
      const tell = r.state === 'answered' || d.working(r.projectId, r.agentId)
      if (tell) {
        const owner = ownerAnswered(r) ? ('card' as const) : undefined
        if (r.agentId === 'orchestrator') await d.sendToOrchestrator(r.projectId, relayText(r), images, owner)
        else await d.sendToThread(r.projectId, r.agentId, relayText(r), images, owner)
        r.delivery = r.agentId === 'orchestrator' ? 'orchestrator' : 'thread'
      }
    }
  }

  function open(id: string): AskRequest {
    const r = find(id)
    if (!r) throw new Error('That request is gone.')
    if (r.state !== 'pending') throw new Error(`That request was already ${r.state}.`)
    return r
  }

  // A 'ready' card that is no longer open (answered, dismissed or settled, by any path): nothing is
  // done twice and its first answer stays as it was. Its notice is cleared and the list is sent again,
  // so a card or sidebar row that missed the change settles now instead of showing an error.
  function settledReady(id: string): AskRequest | null {
    const r = find(id)
    if (!r || r.state === 'pending' || sourceOf(r) !== 'ready') return null
    d.clearNotice(r.id)
    commit()
    return r
  }

  // Your answer: free text, or one of the options (by index: the agent gets its own words for it).
  // `images`: pictures with a free-text answer to an agent's question (only ask_user questions take them).
  // `from: 'phone'`: Evani Remote's phone answered it (the cards say "Chosen on your phone").
  async function answer(id: string, value: { text?: string; option?: number; options?: number[]; images?: ImageAttachment[]; from?: 'phone' }): Promise<AskRequest> {
    const r = open(id)
    const images = value.images ?? []
    if (images.length && sourceOf(r) !== 'ask') throw new Error('Pictures can only go with an answer to an agent’s question. Remove them and answer again.')
    let text = typeof value.text === 'string' ? value.text.trim() : ''
    if (Array.isArray(value.options)) {
      // Several options at once (a multi card): exactly the ones ticked, in their order on the card.
      if (!r.multi) throw new Error('This question takes one option.')
      const count = r.original.options?.length ?? r.options?.length ?? 0
      const places = [...new Set(value.options)].filter((p) => Number.isInteger(p) && p >= 0 && p < count).sort((a, b) => a - b)
      if (places.length !== new Set(value.options).size) throw new Error('Unknown option.')
      if (!places.length) throw new Error('Tick at least one option.')
      const words = places.map((p) => r.original.options?.[p] ?? r.options?.[p] ?? '')
      r.answerOptions = places
      r.answers = words
      text = multiAnswerText(places, words) + (text ? ` (${text})` : '')
    } else if (typeof value.option === 'number') {
      // The agent's own words for it, or (options worked out from its words) the plain label.
      const chosen = r.original.options?.[value.option] ?? (r.original.options?.length ? undefined : r.options?.[value.option])
      if (chosen === undefined) throw new Error('Unknown option.')
      if (r.promptStage) { r.answerOptions = [value.option]; r.answers = [chosen] }
      text = text ? `${chosen} (${text})` : chosen
    } else if (r.choicesOnly) throw new Error('Pick one of the options.')
    if (!text) throw new Error('Write an answer first.')
    // A card whose answer needs something true first (a paid model's Approve: enough credits): refused
    // here, before anything changes, so the card stays open for a later answer.
    const blocked = d.check ? await d.check(r, typeof value.option === 'number' ? value.option : undefined) : null
    if (blocked) throw new Error(blocked)
    if (r.state !== 'pending') throw new Error('That one was already answered.')
    r.state = 'answered'
    r.answer = text.slice(0, ASK_LIMITS.answer)
    r.answeredAt = d.now()
    r.updatedAt = r.answeredAt
    // It got the safe answer while you were away: this is your own answer to it.
    if (r.auto) Object.assign(r.auto, { followUp: { text: r.answer, at: r.answeredAt }, seen: true })
    r.decidedBy = 'user'
    if (value.from === 'phone') r.answeredOn = 'phone'
    if (sourceOf(r) === 'ask' && ownerAnswered(r)) {
      try { d.ownerAnswered?.(r) } catch (e) { d.log?.(`Reading the owner's answer for approvals failed: ${(e as Error).message}`) }
    }
    // A hold he gives by answering, on any kind of card (M2): kept for good, so CEO mode never releases it for him.
    if (!(r.key ?? '').startsWith('held:')) {
      try { d.ownerHeld?.(r) } catch (e) { d.log?.(`Keeping the owner's hold from his answer failed: ${(e as Error).message}`) }
    }
    d.clearNotice(r.id)
    if (sourceOf(r) === 'ask' && r.agentId === 'orchestrator' && !r.promptStage && userSaidGo(r)) {
      try { d.userAnswered?.(r) } catch (e) { d.log?.(`Linking the answer to a request failed: ${(e as Error).message}`) }
    }
    try {
      await deliver(r, images)
    } finally {
      commit()
    }
    return r
  }

  async function dismiss(id: string): Promise<AskRequest> {
    // A heads-up (nothing waits on it): Dismiss just clears its card.
    const heads = find(id)
    if (heads?.fyi && heads.state === 'resolved') {
      Object.assign(heads, { state: 'dismissed', answeredAt: d.now(), updatedAt: d.now() })
      d.clearNotice(heads.id)
      commit()
      return heads
    }
    // A ready card answered already: Dismiss just settles it, keeping that answer.
    const done = settledReady(id)
    if (done) return done
    const r = open(id)
    if (!askCanDismiss(r)) throw new Error('Pick one of the options.')
    r.state = 'dismissed'
    r.answeredAt = d.now()
    r.updatedAt = r.answeredAt
    d.clearNotice(r.id)
    try {
      await deliver(r)
    } finally {
      commit()
    }
    return r
  }

  // A thread's work, checked (a 'ready' card): Looks good, or Needs changes
  // with your words (and maybe a screenshot). d.act does it (marks it verified,
  // relays to the thread...); if that fails the card stays open as it was.
  async function checkReady(id: string, input: ReadyCheckInput): Promise<AskRequest> {
    // Already answered another way (the phone, App Studio, a second tap, or a window that missed the update):
    // the card settles as it is, keeping the first answer, and every view is told again.
    const done = settledReady(id)
    if (done) {
      const words = typeof input.feedback === 'string' ? input.feedback.trim() : ''
      if (input.verdict === 'changes' && words && words !== (done.answer ?? '').trim() && !isApprovalOnly(words))
        throw new Error(`That card was already answered ("${done.answer ?? done.state}"), so your words weren't sent. Write them to the thread in the chat instead.`)
      return done
    }
    const r = open(id)
    if (sourceOf(r) !== 'ready') throw new Error('Only a thread ready to check takes this.')
    const feedback = typeof input.feedback === 'string' ? input.feedback.trim().slice(0, ASK_LIMITS.answer) : ''
    if (input.verdict !== 'good' && input.verdict !== 'changes') throw new Error('Unknown answer.')
    if (input.verdict === 'changes' && !feedback) throw new Error('Write what needs changing first.')
    // Words that only approve, with no screenshot: that's Looks good (nothing for the thread to act on).
    if (input.verdict === 'changes' && !input.screenshot && !input.images?.length && !input.via && isApprovalOnly(feedback)) input = { verdict: 'good' }
    const now = d.now()
    const check: ReadyCheck = {
      verdict: input.verdict,
      at: now,
      ...(input.via === 'studio' ? { via: 'studio' as const } : {}),
      ...(input.verdict === 'changes' ? { feedback } : {}),
      ...(input.verdict === 'changes' && input.screenshot ? { screenshot: input.screenshot } : {}),
      ...(input.verdict === 'changes' && input.screenshot && input.shotUrl ? { shotUrl: input.shotUrl } : {}),
      ...(input.verdict === 'changes' && input.noShot ? { noShot: input.noShot } : {})
    }
    Object.assign(r, { state: 'answered', answer: input.verdict === 'good' ? READY_LOOKS_GOOD : feedback, answeredAt: now, updatedAt: now, check })
    const images = input.verdict === 'changes' ? (input.images ?? []) : []
    try {
      const how = await d.act?.(r, images.length ? images : undefined)
      if (how) r.delivery = how
    } catch (e) {
      Object.assign(r, { state: 'pending', answer: undefined, answeredAt: undefined, check: undefined, delivery: undefined })
      commit()
      throw e
    }
    d.clearNotice(r.id)
    commit()
    return r
  }

  // "Check after restart" on a ready card (Evani.App's own change, not running yet): it
  // stays open but stops waiting on you (no tag, no notification) until it comes back.
  function laterReady(id: string): AskRequest {
    const done = settledReady(id)
    if (done) return done
    const r = open(id)
    if (sourceOf(r) !== 'ready') throw new Error('Only a thread ready to check takes this.')
    r.later = { at: d.now() }
    r.updatedAt = r.later.at
    d.clearNotice(r.id)
    commit()
    return r
  }

  // Evani.App started on a build made at `builtAt` (ms): ready cards set to come back after
  // Restart & update whose change it has (built after the card) come back, and notify again.
  function backAfterRestart(builtAt: number | null | undefined): AskRequest[] {
    if (!builtAt || !Number.isFinite(builtAt)) return []
    const back = list.filter((r) => r.state === 'pending' && sourceOf(r) === 'ready' && r.later && builtAt > r.createdAt)
    for (const r of back) {
      delete r.later
      r.cameBack = { at: d.now() }
      r.updatedAt = r.cameBack.at
    }
    if (back.length) {
      commit()
      for (const r of back) d.notify(r)
    }
    return back
  }

  // Evani.App is pausing for Restart & update: every waiting call returns now
  // (so its agent can finish), and the answers will be sent as messages.
  // `projectIds`: only those projects' calls (a usage pause, why 'usage').
  function releaseAll(projectIds?: string[], why: 'update' | 'usage' | 'user' = 'update'): number {
    let released = 0
    for (const id of [...waiters.keys()]) {
      if (projectIds) {
        const r = find(id)
        if (!r || !projectIds.includes(r.projectId)) continue
      }
      released += stopWaiting(id, (r) => ({
        text:
          why === 'user'
            ? "The user paused this project's work, so this wait ended early. The question stays open for the user; their answer will reach " +
              `you ${viaMessage(r)} once they resume. Stop at a safe point now and report what you've done and that you're waiting on this answer.`
            : why === 'usage'
            ? "Evani.App is pausing this project's work because the plan usage limit is nearly used up, so this wait ended early. The question " +
              `stays open for the user; their answer will reach you ${viaMessage(r)} once work carries on. Stop at a safe point now and report ` +
              "what you've done and that you're waiting on this answer."
            : 'Evani.App is about to restart for an update, so this wait ended early. The question stays open for the user; their answer ' +
              `will reach you ${viaMessage(r)} after the restart. Stop at a safe point now and report what you've done and that you're ` +
              'waiting on this answer.'
      }))
    }
    if (released) commit()
    return released
  }

  // ---- Evani.App's own items (src/main/attention.ts) ----

  // Something is waiting on the user: one item for it, notified once. Nothing
  // happens if it's already open, or was answered or cleared before (no repeats).
  function raise(input: RaiseInput): AskRequest | null {
    const known = list.find((r) => r.key === input.key)
    if (known) {
      if (known.state !== 'pending') return null
      // Raised again with the recommendation it was missing (a Prior art item saved before its top
      // pick was marked): the same options, so it now carries that mark ("I'm away" can pick it).
      if (
        known.recommended === undefined &&
        input.recommended !== undefined &&
        !known.auto &&
        JSON.stringify(known.original.options ?? []) === JSON.stringify(input.original.options ?? []) &&
        known.original.options?.[input.recommended] !== undefined
      ) {
        known.recommended = input.recommended
        if (input.recommendedWhy) known.recommendedWhy = input.recommendedWhy
        known.updatedAt = d.now()
        commit()
      }
      return known
    }
    const now = d.now()
    // The orchestrator asks one thing at a time: a new question replaces the last.
    // Near the same words: it's the same question asked again, so just keep it.
    if (input.source === 'question') {
      const before = list.filter((r) => r.state === 'pending' && sourceOf(r) === 'question' && r.projectId === input.projectId)
      const same = before.find((r) => isRepeat(r.original, input.original))
      if (same) {
        same.key = input.key
        same.updatedAt = now
        same.repeats = (same.repeats ?? 0) + 1
        commit()
        return same
      }
      for (const r of before) close(r, 'The orchestrator asked something else since.')
    }
    // A thread whose card is already open and that stopped again without working in between (a second
    // stop with a later end time): the same card stays as it is, with the new key. It is never swapped
    // for a second one, and nothing notifies again. A parked OpenAI helper start is one card per piece of work (its
    // key), never folded into another helper's near-same card (src/shared/openAiHeldStart.ts: one Waiting row each).
    if ((input.source === 'ready' || input.source === 'report' || input.source === 'failed') && !isWorkerOpenAiCard(input)) {
      const open = list.find((r) => r.state === 'pending' && sourceOf(r) === input.source && r.projectId === input.projectId && r.agentId === input.agentId && (input.source === 'ready' || input.source === 'failed' || isRepeat(r.original, input.original)))
      if (open) {
        open.key = input.key
        commit()
        return open
      }
    }
    // The thread finished again after you asked for changes: its new card takes over.
    if (input.source === 'ready') markChangesDone(input.projectId, input.agentId)
    // Evani.App's own permission and publish cards: their suggested choice, from the card's own facts
    // (src/shared/cardSuggest.ts), unless the producer already gave one. Only a mark: nothing is picked.
    const suggested =
      input.recommended === undefined
        ? suggestCard({
            source: input.source,
            options: input.original.options ?? [],
            ...(input.fyi ? { fyi: true } : {}),
            ...(input.step ? { step: input.step } : {}),
      ...(input.desk ? { desk: input.desk } : {}),
            ...(input.desk ? { desk: input.desk } : {}),
            ...(input.publish ? { publish: input.publish } : {}),
            ...(input.evani ? { evani: input.evani } : {}),
            ...(input.restart ? { restart: input.restart } : {}),
            ...(input.lookGuard ? { lookGuard: input.lookGuard } : {})
          })
        : undefined
    if (suggested) {
      input = { ...input, recommended: suggested.index, recommendedWhy: suggested.why }
    }
    // ASK-23: every card says which job or thing it is about and what it is about. One of Evani.App's own without them
    // is filled in from its own words (never left blank), and the gap is logged and kept under its Details.
    {
      const thread = input.thread ?? d.threadTitle(input.projectId, input.agentId)
      const fixed = withCardContext({ ...input, thread }, d.projectName?.(input.projectId))
      if (fixed.problems.length) {
        const note = `Card context filled in by Evani.App (ASK-23): ${fixed.problems.join(' ')}`
        if (d.strictCardContext) throw new Error(`A "${input.source}" card (${input.key}) is missing its context: ${fixed.problems.join(' ')}`)
        d.log?.(`${note} Card "${clip(input.original.question, 80)}" (${input.source}, ${input.key}).`)
        input = { ...fixed.card, original: { ...fixed.card.original, details: [input.original.details, note].filter(Boolean).join('\n\n') } }
      }
    }
    const r: AskRequest = {
      id: d.newId(),
      source: input.source,
      key: input.key,
      ...(input.choicesOnly ? { choicesOnly: true } : {}),
      ...(input.cardRules ? { cardRules: 1 as const } : {}),
      ...(input.fyi ? { fyi: true } : {}),
      ...(input.change ? { change: input.change } : {}),
      ...(input.files !== undefined ? { files: input.files } : {}),
      ...(input.vibedeck ? { vibedeck: true } : {}),
      ...(input.where ? { where: input.where } : {}),
      ...(input.studioApp ? { studioApp: { id: String(input.studioApp.id), name: String(input.studioApp.name) } } : {}),
      ...(input.visual ? { visual: input.visual } : {}),
      ...(input.previewUrl ? { previewUrl: input.previewUrl } : {}),
      ...(input.doneCheck ? { doneCheck: input.doneCheck } : {}),
      ...(input.submittedRequest ? { submittedRequest: input.submittedRequest } : {}),
      ...(input.xpost ? { xpost: input.xpost } : {}),
      ...(input.publish ? { publish: input.publish } : {}),
      ...(input.mail ? { mail: { kind: input.mail.kind, id: String(input.mail.id), label: String(input.mail.label), signIn: input.mail.signIn, provider: String(input.mail.provider) } } : {}),
      ...(input.step ? { step: input.step } : {}),
      ...(input.ownerOnly ? { ownerOnly: true as const } : {}),
      ...(input.ownerClick ? { ownerClick: true as const } : {}),
      // CEO mode's gate (src/shared/ceoMode.ts): a step that spends money, a key card's kind and names, a spend request.
      ...(input.spendStep ? { spendStep: true as const } : {}),
      ...(input.pushStep ? { pushStep: true as const } : {}),
      ...(input.ownerStep ? { ownerStep: (['send', 'signin', 'delete', 'hold'] as const).find((k) => k === input.ownerStep) ?? 'send' } : {}),
      ...(input.keyKind ? { keyKind: input.keyKind } : {}),
      ...(input.keyNames?.length ? { keyNames: input.keyNames.map(String).slice(0, 20) } : {}),
      ...(input.ceoTool ? { ceoTool: String(input.ceoTool).slice(0, 200) } : {}),
      ...(input.heldOrigin === 'owner' || input.heldOrigin === 'rule' ? { heldOrigin: input.heldOrigin } : {}),
      ...(ceoAgentNow(input.projectId, input.agentId).askFirst ? { askFirst: true as const } : {}),
      ...(input.spend ? { spend: { ...input.spend, steps: [...input.spend.steps], ...(input.spend.blocked ? { blocked: input.spend.blocked.map((b) => ({ ...b })) } : {}) } } : {}),
      ...(input.evani ? { evani: input.evani } : {}),
      ...(input.commons ? { commons: input.commons } : {}),
      ...(input.qqReview ? { qqReview: input.qqReview } : {}),
      ...(input.reviewDetail ? { reviewDetail: input.reviewDetail } : {}),
      ...(input.kitReview ? { kitReview: input.kitReview } : {}),
      ...(input.restart ? { restart: input.restart } : {}),
      ...(input.lookGuard ? { lookGuard: { ...input.lookGuard, rows: input.lookGuard.rows.map((x) => ({ ...x })) } } : {}),
      ...(input.modelUse ? { modelUse: { ...input.modelUse, options: input.modelUse.options.map((x) => ({ ...x })) } } : {}),
      ...(input.adminJob ? { adminJob: { ...input.adminJob, steps: [...input.adminJob.steps] } } : {}),
      ...(input.multi && !input.choicesOnly && (input.original.options?.length ?? 0) >= 2 ? { multi: true } : {}),
      ...(input.tally && input.tally.values.length === (input.original.options?.length ?? -1)
        ? { tally: { values: input.tally.values.map(Number), needed: Number(input.tally.needed), unit: String(input.tally.unit) } } : {}),
      ...(input.recommended !== undefined && input.original.options?.[input.recommended] !== undefined
        ? { recommended: input.recommended, ...(input.recommendedWhy ? { recommendedWhy: input.recommendedWhy } : {}) }
        : {}),
      projectId: input.projectId,
      agentId: input.agentId,
      thread: input.thread ?? d.threadTitle(input.projectId, input.agentId),
      original: input.original,
      ...plainFallback(input.original, input.source === 'report' || input.source === 'question', isChangeCard(input)),
      // A thread to check: its plain lines lead (the notification says what's different).
      ...(input.plain ? { plain: input.plain, question: input.plain.changed, summary: input.plain.check || plainFallback(input.original).summary } : {}),
      // The report already had all three plain lines: nothing to rewrite.
      ...(input.plain?.from === 'report' ? { rewritten: true } : {}),
      // A heads-up waits on nothing: resolved from the start (so no tag), but it still notifies.
      state: input.fyi ? 'resolved' : 'pending',
      ...(input.fyi ? { resolvedWhy: 'A heads-up: nothing is waiting on you.', answeredAt: now } : {}),
      wait: false,
      blocking: false,
      createdAt: now,
      updatedAt: now
    }
    const view = decisionCardView(r)
    if (view) {
      r.question = view.question
      r.summary = view.summary
    }
    holdForRewrite(r)
    list.push(r)
    commit()
    // CEO mode decides it in a moment: no notification for a card the owner will never need to see (if it waits for
    // him after all, ceoHold tells him then).
    const ceoTakes = !!d.ceo && ceoOn(r.projectId, r.agentId) && ceoPlan(ceoCandidate(r), ceoMarks, now).kind === 'decide'
    if (ceoTakes) ceoSilent.add(r.id)
    rewriteAndNotify(r, !ceoTakes)
    ceoSoon(r)
    return r
  }

  // A thread you asked for changes finished again: those cards no longer wait on it.
  function markChangesDone(projectId: string, agentId: string): number {
    const now = d.now()
    const done = list.filter(
      (r) => sourceOf(r) === 'ready' && r.projectId === projectId && r.agentId === agentId && r.check?.verdict === 'changes' && !r.check.cleared
    )
    for (const r of done) {
      r.check!.cleared = now
      r.updatedAt = now
    }
    return done.length
  }

  function changesDone(projectId: string, agentId: string): void {
    if (markChangesDone(projectId, agentId)) commit()
  }

  function close(r: AskRequest, why: string): void {
    Object.assign(r, { state: 'resolved', resolvedWhy: why, answeredAt: d.now(), updatedAt: d.now() })
    d.clearNotice(r.id)
  }

  // What it stood for was sorted elsewhere (allowed in Threads, the thread
  // resumed, you wrote to the orchestrator...): clear the open items that match.
  function settle(match: (r: AskRequest) => boolean, why: string): number {
    const open = list.filter((r) => r.state === 'pending' && sourceOf(r) !== 'ask' && match(r))
    for (const r of open) close(r, why)
    if (open.length) commit()
    return open.length
  }

  // An agent's own open cards (ask_user) that the user no longer wants, e.g. they archived the thread:
  // closed with no answer (never answered for them). A call still waiting is told `waitText`.
  // Returns copies of what was closed.
  function closeAsks(match: (r: AskRequest) => boolean, why: string, waitText: string): AskRequest[] {
    const open = list.filter((r) => r.state === 'pending' && sourceOf(r) === 'ask' && match(r))
    for (const r of open) {
      stopWaiting(r.id, () => ({ text: waitText }))
      close(r, why)
    }
    if (open.length) commit()
    return open.map((r) => ({ ...r }))
  }

  // Stop, then Remove (stopWork.ts): take the matching requests out entirely
  // (a call still waiting is told "Cancelled."). Returns copies, for Undo.
  function remove(match: (r: AskRequest) => boolean): AskRequest[] {
    const gone = list.filter(match)
    if (!gone.length) return []
    for (const r of gone) {
      stopWaiting(r.id, () => ({ text: 'Cancelled.', isError: true }))
      d.clearNotice(r.id)
    }
    list = list.filter((r) => !gone.includes(r))
    commit()
    return gone.map((r) => ({ ...r, blocking: false }))
  }

  // Undo: put them back (no call waits for them any more).
  function restore(items: AskRequest[]): number {
    const fresh = items.filter((r) => r?.id && !list.some((x) => x.id === r.id)).map((r) => ({ ...r, blocking: false }))
    if (!fresh.length) return 0
    list = [...list, ...fresh].sort((a, b) => a.createdAt - b.createdAt)
    commit()
    return fresh.length
  }

  // ---- "I'm away" (src/shared/away.ts) ----
  // Each risk lane's timeout has passed with no answer: take its default action.
  // Only while "I'm away" is on; never while Evani.App holds messages (Restart &
  // update), never for a question that's no longer open or whose project is gone.

  let deciding = false

  // ---- CEO mode (src/shared/ceoMode.ts, OWN-13) ----
  // The orchestrator decides at once, for the owner, every card of a project in CEO mode that ceoPlan lets it; the rest
  // (spending money above all) wait for the owner, with a note. Never while Evani.App holds messages.
  // Its decisions of the last hour, for the breaker: seeded from Evani.App's own log, so a restart doesn't reset it (N1).
  const ceoMarks: CeoMark[] = (() => {
    try {
      return [...(d.ceoSeed?.() ?? [])].slice(-500)
    } catch {
      return []
    }
  })()
  // `agentId`: the asker. A helper's cards follow the mode its job was requested in (OWN-13), the orchestrator's own and
  // an unmarked helper's the project's switch now.
  const ceoOn = (projectId: string, agentId?: string): boolean => {
    try {
      const job = agentId && agentId !== 'orchestrator' && d.ceoJob ? d.ceoJob(projectId, agentId) : 'none'
      if (job === 'on') return true
      if (job !== 'none') return false // 'off', or 'unread': nothing is decided for the owner
      return !!d.ceo?.(projectId, agentId)
    } catch {
      return false // unknown: nothing is decided for the owner
    }
  }
  // The CEO switch can't be read for the project (it throws): "I'm away" doesn't decide its cards either (N4), so
  // nothing is decided for him there until it can be read.
  const ceoUnknown = (projectId: string): boolean => {
    try {
      d.ceo?.(projectId)
      return false
    } catch {
      return true
    }
  }
  // Cards raised without a notification because CEO mode was going to decide them: told to the owner if they wait after all.
  const ceoSilent = new Set<string>()
  // The asking agent's state for CEO mode (ask-first job, the owner's Stop, his pause). A failure to read it decides nothing.
  function ceoAgentNow(projectId: string, agentId: string): { askFirst?: boolean; stopped?: boolean; paused?: boolean; unknown?: boolean } {
    try {
      return d.ceoAgent?.(projectId, agentId) ?? {}
    } catch {
      return { unknown: true }
    }
  }
  // A card as CEO mode's gate reads it now: its own facts, the asker's Stop, whether it was asked for its pick, another
  // card of the same asker about the same thing that waits for the owner (S3), the owner's own holds in the project
  // (M1) and his publish switch (ASK-25). Each fails closed: a fact it can't read keeps the card for him.
  function ceoCandidate(r: AskRequest, agent = ceoAgentNow(r.projectId, r.agentId)) {
    const pickAsked = list.some((x) => x !== r && !!x.ceoPick && d.now() - x.ceoPick.at < 30 * 60_000 && x.projectId === r.projectId && x.agentId === r.agentId && isRepeat(x.original, r.original))
    let heldNear: string | undefined
    try {
      // Not Evani.App's own cards that wait for him by their kind alone (Restart & update, the "old holds" question): their
      // fixed words ("Evani.App", the project's name) say nothing about what another card is about.
      const kindOnly = (x: AskRequest) => sourceOf(x) === 'restart' || !!x.key?.startsWith('ceoholds:')
      const near = list.find((x) => x !== r && !!x.ceoHeld && !kindOnly(x) && x.projectId === r.projectId && x.agentId === r.agentId && d.now() - x.ceoHeld.at < CEO_NEAR_MS && ceoSameThing(x, r))
      if (near) heldNear = `it is about the same thing as a card that waits for you (${near.ceoHeld!.why})`
    } catch {
      heldNear = 'CEO mode couldn’t check it against the cards that wait for you, so it waits too'
    }
    let ownerHolds = true
    try {
      ownerHolds = d.ceoOwnerHolds ? d.ceoOwnerHolds(r.projectId) !== false : true
    } catch {
      ownerHolds = true
    }
    let publishFree = false
    try {
      publishFree = d.ceoPublishFree?.(r.projectId, r.agentId) === true
    } catch {
      publishFree = false
    }
    // One of his kept holds is about the same thing as this card (M5): a shared name or version, or two real words.
    let ownerHoldNear: string | undefined
    try {
      const holds = d.ceoOwnerHoldTexts ? d.ceoOwnerHoldTexts(r.projectId) : []
      if (holds?.length) {
        const text = cardText(r)
        const names = namesIn(text)
        const words = realWords(text)
        const near = holds.find((h) => {
          for (const n of namesIn(h)) if (names.has(n)) return true
          let shared = 0
          for (const w of realWords(h)) if (words.has(w) && ++shared >= 2) return true
          return false
        })
        if (near) ownerHoldNear = `it is about the same thing as a hold you gave (“${clip(near, 80)}”), and CEO mode never releases your holds`
      }
    } catch {
      ownerHoldNear = 'CEO mode couldn’t check it against your holds, so it waits for you'
    }
    return { ...r, ...(agent.askFirst ? { askFirst: true as const } : {}), ownerStopped: !!agent.stopped, pickAsked, ...(heldNear ? { heldNear } : {}), ...(ownerHoldNear ? { ownerHoldNear } : {}), ownerHolds, publishFree }
  }
  const planRisk = (plan: CeoPlan): CeoRiskClass =>
    plan.kind === 'decide' || plan.kind === 'pick' ? plan.risk : ((/^risk class: (\w+)$/.exec((plan.kind === 'owner' ? plan.facts : []).find((f) => f.startsWith('risk class: ')) ?? '')?.[1] as CeoRiskClass | undefined) ?? 'everyday')
  // The review window's risk badge for a risk class.
  const riskOfClass = (c: string): 'low' | 'medium' | 'high' => (RISKY_CLASSES.includes(c as never) || ['post', 'messages', 'install', 'credentials', 'outside', 'spend'].includes(c) ? 'high' : ['commit', 'restart', 'folder', 'key', 'access', 'look', 'step', 'change'].includes(c) ? 'medium' : 'low')
  // Whether the line was written (review 5 S6): a decision is logged before it is acted on, and one that can't be logged
  // isn't made. Holds and refusals stand either way.
  function ceoLine(r: AskRequest, outcome: CeoLogLine['outcome'], plan: CeoPlan, choice: string, reason: string): boolean {
    if (!d.ceoLog) return false
    try {
      return d.ceoLog({
        at: d.now(), projectId: r.projectId, agentId: r.agentId, card: r.id, outcome, by: 'ceo', cardType: sourceOf(r),
        question: r.original.question, options: r.original.options ?? r.options ?? [], choice, reason,
        risk: planRisk(plan), facts: plan.kind === 'skip' ? [] : plan.facts,
        undo: plan.kind === 'decide' && outcome === 'decided' ? ceoUndo(r.original, sourceOf(r), plan.risk) : 'Nothing was done.'
      }) !== false
    } catch (e) {
      d.log?.(`The CEO log line couldn't be written: ${(e as Error).message}`)
      return false
    }
  }
  const LOG_UNWRITTEN = 'CEO mode couldn’t write its decision log, and it decides nothing it can’t log, so this waits for you'
  // It waits for the owner: the note shows on the card (once), and he is told.
  function ceoHold(r: AskRequest, why: string, plan: CeoPlan, notify = false): void {
    if (r.ceoHeld?.why === why) return
    // Raised silently for CEO mode to decide, it waits for him after all: he is told now.
    const first = (notify || ceoSilent.has(r.id)) && !r.ceoHeld
    ceoSilent.delete(r.id)
    r.ceoHeld = { at: d.now(), why: clip(why, 200) }
    r.updatedAt = d.now()
    ceoLine(r, 'held', plan, 'Left for the owner', why)
    commit()
    if (first && !r.holding) d.notify(r)
  }
  const optionPlace = (r: AskRequest, option: string | undefined): number | undefined => {
    if (option === undefined) return undefined
    const i = (r.original.options ?? r.options ?? []).indexOf(option)
    return i >= 0 ? i : undefined
  }

  // One card, now. `inline`: an ask_user call still being made (its answer goes back as the call's result).
  async function ceoDecideOne(r: AskRequest, inline = false): Promise<{ text?: string; held?: string } | null> {
    if (!ceoOn(r.projectId, r.agentId) || r.state !== 'pending' || r.auto || d.holding()) return null
    // The owner's pause holds the project or the thread: nothing is decided for him until he lifts it (his pause wins).
    // Its state can't be read: nothing is decided either.
    const agent = ceoAgentNow(r.projectId, r.agentId)
    if (agent.paused || agent.unknown) return null
    const now = d.now()
    const plan = ceoPlan(ceoCandidate(r, agent), ceoMarks, now)
    if (plan.kind === 'skip') return null
    if (plan.kind === 'owner') {
      ceoHold(r, plan.why, plan)
      // The agent's own card about a purchase (the money block told it how to ask): it replaces that agent's guard card.
      if (sourceOf(r) === 'ask' && (plan.facts.includes('risk class: spend') || /spend|money|paid|purchase|upgrade/i.test(plan.why)))
        settle((x) => sourceOf(x) === 'spend' && x.projectId === r.projectId && x.agentId === r.agentId, 'The helper asked about it in full on its own card.')
      return { held: plan.why }
    }
    const source = sourceOf(r)
    // No recommended option (S6): the asker is asked for its own pick and reason, and asks again with them, so the
    // decision and its reason are recorded. The card is settled (not answered): nothing was decided on it.
    if (plan.kind === 'pick') {
      const text = ceoPickText(r.original, r.id)
      // Logged first (review 5 S6): a line that can't be written settles nothing, and the card waits for him.
      if (!ceoLine(r, 'asked', plan, 'Asked the asker for its own pick and reason', '')) {
        ceoHold(r, LOG_UNWRITTEN, plan, true)
        return { held: LOG_UNWRITTEN }
      }
      Object.assign(r, { state: 'resolved', resolvedWhy: 'CEO mode asked the asker for its own pick and reason first.', answeredAt: now, ceoPick: { at: now } })
      ceoSilent.delete(r.id)
      d.clearNotice(r.id)
      commit()
      if (!inline) {
        try {
          await sendAuto(r, text)
        } catch (e) {
          d.log?.(`CEO mode couldn't ask for the pick: ${(e as Error).message}`)
        }
      } else r.delivery = 'tool'
      return { text }
    }
    // An answer that needs something true first (a paid model's credits): when it can't be taken, the owner's (a top-up).
    const place = optionPlace(r, plan.option)
    if (d.check && source !== 'ask') {
      const blocked = await Promise.resolve(d.check(r, place)).catch((e) => (e as Error).message)
      if (blocked) {
        ceoHold(r, `it can't go ahead yet (${clip(blocked, 120)}), and paying for more is yours`, plan, true)
        return { held: blocked }
      }
      if (!list.includes(r) || r.state !== 'pending' || r.auto) return null
      // The check waited: CEO mode may have been switched off, or the owner paused or stopped the asker, meanwhile (S4).
      // Read them again, and the plan with them; anything changed decides nothing.
      if (!ceoOn(r.projectId, r.agentId)) return null
      const after = ceoAgentNow(r.projectId, r.agentId)
      if (after.paused || after.unknown || after.stopped) return null
      const again = ceoPlan(ceoCandidate(r, after), ceoMarks, d.now())
      if (again.kind !== 'decide' || again.option !== plan.option) return null
    }
    const held = r.key?.startsWith('held:')
    const own = source !== 'ask' && source !== 'question' && (source !== 'report' || held)
    // What the asker gets: an agent's question the decision in words; Evani.App's own cards (a permission, a folder,
    // Publish, Restart & update, a held card) the option itself, so they act on it.
    const text = own ? (plan.option ?? r.original.options?.[0] ?? 'Allow') : ceoAnswerText(plan, r.original)
    const choice = ceoChoiceText(plan, source)
    const reason = ceoReasonText(plan, r.recommendedWhy)
    const undo = ceoUndo(r.original, source, plan.risk)
    // The decision is logged before anything acts on it (review 5 S6): a line that can't be written decides nothing,
    // and the card waits for him. The gate's own reading first, then the asker's reason, as the card shows it (S6).
    if (!ceoLine(r, 'decided', plan, choice, reason)) {
      ceoHold(r, LOG_UNWRITTEN, plan, true)
      return { held: LOG_UNWRITTEN }
    }
    r.auto = {
      action: 'continue',
      risk: riskOfClass(plan.risk),
      riskWhy: `CEO mode: risk class ${plan.risk}`,
      level: 'full',
      choice,
      ...(plan.option ? { option: plan.option } : {}),
      reason,
      waitedMinutes: 0,
      at: now,
      ...((plan.risk === 'commit' || plan.risk === 'push') && undoHint(r.original, source) ? { undoable: true as const, undo: undoHint(r.original, source)! } : {}),
      ceo: { by: 'ceo', cardType: source, question: r.original.question, options: r.original.options ?? r.options ?? [], choice, reason: r.recommendedWhy ?? '', risk: plan.risk, facts: plan.facts, undo }
    }
    r.decidedBy = 'auto'
    delete r.ceoHeld
    if (plan.picks && (r.multi || r.promptStage)) Object.assign(r, { answerOptions: plan.picks.places, answers: plan.picks.words })
    try {
      Object.assign(r, { state: 'answered', answer: text, answeredAt: now })
      d.clearNotice(r.id)
      if (source === 'ask') {
        if (inline) r.delivery = 'tool'
        else await sendAuto(r, text)
      } else {
        const how = await d.act?.(r)
        if (how) r.delivery = how
      }
      ceoMarks.push({ projectId: r.projectId, at: now, risk: plan.risk })
      if (ceoMarks.length > 500) ceoMarks.splice(0, ceoMarks.length - 500)
      d.log?.(`Decided in CEO mode (${plan.risk}): ${clip(r.original.question, 80)}`)
    } catch (e) {
      delete r.auto
      delete r.decidedBy
      delete r.answerOptions
      delete r.answers
      if ((r.state as string) === 'answered') Object.assign(r, { state: 'resolved', resolvedWhy: 'It was no longer waiting.', answer: undefined })
      // The decided line is already written: the log says it then failed, and nothing was done.
      ceoLine(r, 'failed', plan, choice, `it couldn’t be carried out: ${clip((e as Error).message, 120)}`)
      d.log?.(`Deciding in CEO mode failed: ${(e as Error).message}`)
      commit()
      return null
    }
    commit()
    return { text }
  }

  let ceoDeciding = false
  // Every open card of a project in CEO mode (cards from before it was switched on, Evani.App's own items, permissions).
  async function ceoDecide(): Promise<AskRequest[]> {
    if (ceoDeciding || d.holding() || !d.ceo) return []
    ceoDeciding = true
    const done: AskRequest[] = []
    try {
      for (const r of [...list]) {
        if (r.state !== 'pending' || r.auto || !ceoOn(r.projectId, r.agentId)) continue
        const out = await ceoDecideOne(r)
        if (out?.text !== undefined) done.push(r)
      }
    } finally {
      ceoDeciding = false
    }
    return done
  }
  // After a card is raised: decided in a moment (its own act may need the card in the list first).
  const ceoSoon = (r: AskRequest): void => {
    if (!d.ceo || !ceoOn(r.projectId, r.agentId)) return
    d.later(0, () => void ceoDecideOne(r).catch((e) => d.log?.(`Deciding in CEO mode failed: ${(e as Error).message}`)))
  }

  async function autoDecide(now = d.now()): Promise<AskRequest[]> {
    const byCeo = await ceoDecide()
    const away = d.away?.()
    if (!away?.on || deciding || d.holding()) return byCeo
    deciding = true
    const decided: AskRequest[] = [...byCeo]
    try {
      for (const r of [...list]) {
        // A project in CEO mode: its own gate decided what it may; what it left is the owner's, not "I'm away"'s. One
        // whose CEO switch can't be read: the same (fail closed, the third review's N4).
        // A helper's job in CEO mode, or the project's switch on: CEO mode's, never "I'm away"'s (it only leaves more to him).
        if (ceoOn(r.projectId) || ceoOn(r.projectId, r.agentId) || ceoUnknown(r.projectId)) continue
        const plan = planWithLessons(r, away, now, d.safety?.(), d.lessons ? { lessons: d.lessons(), guideFor: (id) => d.safetyGuide?.(id) ?? '' } : undefined)
        if (!plan) {
          // A decision with no recommended option to pick (a Prior art card from an unranked report,
          // a brief to confirm): it waits for you, and its card says why (once).
          const leave = awayLeaveWhy(r, away, now)
          if (leave && r.tessHeld?.why !== leave) {
            r.tessHeld = { at: d.now(), why: leave }
            r.updatedAt = d.now()
            d.log?.(`Not deciding "${clip(r.original.question, 80)}" while away: ${leave}. It waits for you.`)
            commit()
          }
          continue
        }
        // The card's own Recommended option(s), picked as they are (no EVANI AI needed).
        const picks = plan.action === 'continue' && !plan.lesson ? plan.picks : undefined
        // EVANI AI couldn't decide it: it waits for you (never left to the agent's judgement),
        // unless the card recommends an option: that one is picked. Held in an earlier away spell
        // (before "I'm away" was switched on again): looked at once more now.
        // A hold from before the "can be undone" rule (plan.undoable) gets one more look under it.
        if (r.tessHeld && !picks && !plan.sameModel && r.tessHeld.at >= (away.since ?? 0) && !(plan.undoable && !r.tessHeld.undoable)) continue
        const why = d.stale?.(r)
        if (why) {
          d.log?.(`Not deciding "${clip(r.original.question, 80)}" while away: ${why}`)
          continue
        }
        const source = sourceOf(r)
        const who = r.agentId === 'orchestrator' ? 'orchestrator' : 'thread'
        // The same limits as EVANI AI's decisions: never past your safety level or guide, never anything risky.
        if (picks) {
          const held = recommendedHeldBy(picks.words, r, { level: away.level, safety: d.safety?.() ?? 'ask', guide: d.safetyGuide?.(r.projectId) ?? '' })
          if (held) {
            if (r.tessHeld?.why !== held) {
              r.tessHeld = { at: d.now(), why: clip(held, 200) }
              r.updatedAt = d.now()
              d.log?.(`Not picking the recommended answer to "${clip(r.original.question, 80)}" while away: ${held}. It waits for you.`)
              commit()
              d.notify(r)
            }
            continue
          }
        }
        // What would have been the agent's own judgement goes to EVANI AI (src/shared/tessDecides.ts).
        // Your lessons came first (plan.lesson); risky questions keep the safe answer or wait.
        let tess: Extract<TessOutcome, { decision: unknown }> | undefined
        // A usage or capacity card is never left to her: Continue on the same model (plan.sameModel).
        if (plan.action === 'continue' && !plan.lesson && !picks && !plan.sameModel && source !== 'permission') {
          const out: TessOutcome = d.tessDecide
            ? await d.tessDecide(r, plan, away).catch((e) => ({ held: `EVANI AI ran into a problem: ${clip((e as Error)?.message ?? String(e), 120)}` }))
            : { held: "EVANI AI isn't available" }
          // You answered it (or it went) while she was thinking: yours stands.
          if (!list.includes(r) || r.state !== 'pending' || r.auto) continue
          if ('held' in out) {
            r.tessHeld = { at: d.now(), why: clip(out.held, 200), ...(plan.undoable ? { undoable: true } : {}) }
            r.updatedAt = d.now()
            d.log?.(`EVANI AI didn't decide "${clip(r.original.question, 80)}": ${out.held}. It waits for you.`)
            commit()
            // Notified again: you may have dismissed the first one, expecting EVANI AI to handle it.
            d.notify(r)
            continue
          }
          tess = out
        }
        // A permission request: "Allow" when your safety level allows the step, else "Don't allow".
        // Evani.App's own fixed-choice cards (a review's change, a busy computer...): the option itself, so it acts on it.
        const ownCard = RECOMMENDED_SOURCES.includes(source)
        const text =
          source === 'permission'
            ? plan.action === 'continue'
              ? (r.original.options?.[0] ?? 'Allow')
              : (r.original.options?.[1] ?? "Don't allow")
            : plan.sameModel
              ? // An agent's own question gets the instruction in words; Evani.App's fixed cards, the option itself.
                plan.sameModel === 'ask'
                ? autoAnswerText(plan, r.original, away.waitMinutes, d.safetyGuideNote?.(r.projectId))
                : (plan.option ?? NOTHING_PAUSED_ANSWER)
              : (ownCard || source === 'restart') && picks
              ? picks.words[0]
              : tess
                ? tessAnswerText(tess.decision, away.waitMinutes, d.safetyGuideNote?.(r.projectId), !!plan.undoable)
                : autoAnswerText(plan, r.original, away.waitMinutes, d.safetyGuideNote?.(r.projectId))
        const option = tess ? tess.decision.option : plan.option
        // A plan (ExitPlanMode) approved as a reading step: recorded on its own for "While you were away".
        const plansApproved = source === 'permission' && plan.action === 'continue' && r.step?.tool === 'ExitPlanMode'
        r.auto = {
          action: plan.action,
          risk: plan.risk,
          riskWhy: plan.riskWhy,
          level: away.level,
          choice: tess ? tessChoiceText(tess.decision) : plansApproved ? 'Approved the plan (a reading step, your safety level allows it)' : autoChoiceText(plan, who, source),
          ...(plansApproved ? { plan: true } : {}),
          ...(option ? { option } : {}),
          reason: tess ? tessReasonText(tess.decision) : autoReasonText(plan, away.waitMinutes, picks ? r.recommendedWhy : undefined),
          waitedMinutes: away.waitMinutes,
          at: d.now(),
          ...(plan.sameModel ? { sameModel: true as const } : {}),
          // Decided under the "can be undone" rule (away.ts undoableAway): how to undo it, for the Undo button.
          ...(plan.undoable ? { undoable: true as const, ...(undoHint(r.original, source) ? { undo: undoHint(r.original, source) } : {}) } : {}),
          ...(plan.lesson ? { lesson: plan.lesson } : {}),
          ...(tess
            ? {
                tess: {
                  reason: tess.decision.reason,
                  confidence: tess.decision.confidence,
                  ...(tess.model ? { model: tess.model } : {}),
                  ...(typeof tess.costUsd === 'number' ? { costUsd: tess.costUsd } : {})
                }
              }
            : {})
        }
        r.decidedBy = tess ? 'tess' : 'auto'
        r.updatedAt = d.now()
        if (picks) {
          delete r.tessHeld
          // A multi card: the picks, as a ticked answer would have them. A concept card too, so its
          // shared stage records the recommended choice (promptStagesRuntimeCore.ts answers).
          if (r.multi || r.promptStage) Object.assign(r, { answerOptions: picks.places, answers: picks.words })
        }
        // "Which work should pause to make room?": nothing is ticked, so nothing pauses.
        if (plan.sameModel === 'pick') Object.assign(r, { answerOptions: [], answers: [] })
        try {
          if (source === 'ask' && plan.action === 'reject') {
            // The safe answer goes to the agent now; the question stays open for you.
            await sendAuto(r, text)
          } else if (source === 'ask') {
            Object.assign(r, { state: 'answered', answer: text, answeredAt: d.now() })
            d.clearNotice(r.id)
            await sendAuto(r, text)
          } else {
            // A question in a report or reply, or a permission prompt (only ever refused): Evani.App acts on it.
            Object.assign(r, { state: 'answered', answer: text, answeredAt: d.now() })
            d.clearNotice(r.id)
            const how = await d.act?.(r)
            if (how) r.delivery = how
          }
          decided.push(r)
          d.log?.(
            plan.sameModel
              ? `${SAME_MODEL_CHOICE}: ${clip(r.original.question, 80)}`
              : `Decided while away (${plan.risk}, ${plan.action}${tess ? ', by EVANI AI' : picks ? ', its recommended answer' : ''}): ${clip(r.original.question, 80)}`
          )
        } catch (e) {
          // It was no longer waiting: nothing was decided.
          delete r.auto
          delete r.decidedBy
          delete r.answerOptions
          delete r.answers
          if (r.state === 'answered') Object.assign(r, { state: 'resolved', resolvedWhy: 'It was no longer waiting.', answer: undefined })
          d.log?.(`Deciding while away failed: ${(e as Error).message}`)
        }
        commit()
      }
    } finally {
      deciding = false
    }
    return decided
  }

  // An auto-answer to an ask_user call: back through its waiting call if it's
  // still there, otherwise as a message (which resumes a finished thread).
  async function sendAuto(r: AskRequest, text: string): Promise<void> {
    const live = (waiters.get(r.id) ?? []).filter((w) => !d.isLive || d.isLive(w.token))
    if (live.length) {
      waiters.set(r.id, live)
      stopWaiting(r.id, () => ({ text }))
      r.delivery = 'tool'
      return
    }
    stopWaiting(r.id, () => ({ text: 'Cancelled.', isError: true }))
    if (r.agentId === 'orchestrator') await d.sendToOrchestrator(r.projectId, text)
    else await d.sendToThread(r.projectId, r.agentId, text)
    r.delivery = r.agentId === 'orchestrator' ? 'orchestrator' : 'thread'
  }

  // You answer something decided while you were away yourself ("Answer differently").
  // Still open (it got the safe answer): a normal answer. Otherwise your words go
  // to whoever asked, marked as yours.
  async function followUp(id: string, value: string, images: ImageAttachment[] = []): Promise<AskRequest> {
    const r = find(id)
    if (!r) throw new Error('That request is gone.')
    if (!r.auto) throw new Error('That one was not decided while you were away.')
    const text = String(value ?? '').trim().slice(0, ASK_LIMITS.answer)
    if (!text) throw new Error('Write an answer first.')
    if (r.state === 'pending') return answer(id, { text, images })
    const message = followUpText(clip(r.original.question, 160), r.id, text, r.auto.tess ? 'EVANI AI' : 'Evani.App')
    // Your own words over what was decided for you: they carry your last word.
    if (r.agentId === 'orchestrator') await d.sendToOrchestrator(r.projectId, message, images, 'card')
    else await d.sendToThread(r.projectId, r.agentId, message, images, 'card')
    Object.assign(r.auto, { followUp: { text, at: d.now() }, seen: true })
    r.decidedBy = 'user' // yours overrides what was decided for you
    r.updatedAt = d.now()
    commit()
    return r
  }

  // "Recall & apply new answer" (OWN-14) on a decision made while you were away: your new answer (another of the
  // original choices, or your own instruction) goes back to the job that asked, in a message that names the question,
  // the earlier answer and the new one (src/shared/awayRecall.ts recallText).
  // The decision is left exactly as it was: only `auto.override` is added (the new answer, when, how it went). Who
  // decided it stays as recorded, never 'user', and the recorded answer is unchanged, so nothing that reads an owner's
  // own answer on a card (ownerAnswered above, owner grants, a lifted stop) sees one here: the new answer is the answer
  // to that one question and no approval of anything the job does next.
  const recalling = new Set<string>()
  async function recall(id: string, input: RecallInput | null | undefined, images: ImageAttachment[] = []): Promise<AskRequest> {
    const r = find(id)
    if (!r) throw new Error('That request is gone.')
    if (!r.auto) throw new Error('That one was not decided while you were away.')
    const can = recallAvailability({ state: r.state, auto: r.auto })
    if (!can.can) throw new Error(can.why ?? 'This answer can’t be changed.')
    const checked = checkRecallInput({ ...r, auto: r.auto }, input, ASK_LIMITS.answer)
    if ('error' in checked) throw new Error(checked.error)
    if (!d.recall) throw new Error('A new answer can’t be sent right now.')
    if (recalling.has(id)) throw new Error('Your new answer is already on its way.')
    recalling.add(id)
    try {
      const message = recallText({ question: r.original.question || r.question, id: r.id, earlier: decisionText(r.auto), answer: checked.answer, by: r.auto.tess ? 'EVANI AI' : 'Evani.App' })
      const sent = await d.recall(r.projectId, r.agentId, message, images, checked.answer)
      r.auto.override = { answer: checked.answer, ...(checked.option !== undefined ? { option: checked.option } : {}), at: d.now(), ...sent }
      r.updatedAt = d.now()
      d.log?.(`Recall & apply new answer (${sent.how}${sent.waiting ? ', waiting to go' : ''}): ${clip(r.original.question || r.question, 80)}`)
      commit()
      return r
    } finally {
      recalling.delete(id)
    }
  }

  // A recalled answer's message moved in its project's thread queue (a restart that failed became a new job, a wait
  // cleared): its record says what it became (awayRecallCore.ts recallFollowed). Returns how many records changed.
  function recallFollow(projectId: string, queue: Parameters<typeof recallFollowed>[1]): number {
    let n = 0
    for (const r of list) {
      const override = r.projectId === projectId ? r.auto?.override : undefined
      const next = override ? recallFollowed(override, queue) : null
      if (!next) continue
      r.auto!.override = next
      r.updatedAt = d.now()
      n++
    }
    if (n) commit()
    return n
  }

  // "Right call" or "I'd have done it differently" on a decision made while you were
  // away. Only feedback: it becomes a lesson only when you then say Yes (teach).
  function feedback(id: string, input: { verdict?: unknown; option?: unknown; wait?: unknown; text?: unknown }): AskRequest {
    const r = find(id)
    if (!r?.auto) throw new Error('That one was not decided while you were away.')
    const verdict = input?.verdict === 'right' ? 'right' : input?.verdict === 'different' ? 'different' : null
    if (!verdict) throw new Error('Say whether it was the right call.')
    if (r.auto.feedback?.lesson === 'taught') throw new Error('You already taught this one; remove the lesson in Settings to change it.')
    // Checked against the choices the form showed (the card's own list, else the agent's).
    const checked = verdict === 'different' ? checkFeedbackInput(teachOptions(r), input, ASK_LIMITS.answer) : { wait: false, text: '' }
    if ('error' in checked) throw new Error(checked.error)
    const { option, wait, text } = checked as { option?: number; wait: boolean; text: string }
    r.auto.feedback =
      verdict === 'right'
        ? { verdict, at: d.now() }
        : { verdict, ...(wait ? { wait } : option !== undefined ? { option } : {}), ...(text && !wait ? { text } : {}), at: d.now() }
    r.updatedAt = d.now()
    commit()
    return r
  }

  // Your answer to "Next time I'm away, do this for questions like this?": Yes (scope: this
  // project or all projects) makes the lesson; null is "Just this once".
  function teach(id: string, scope: LessonScope | null, lessonId: string): { request: AskRequest; lesson?: AwayLesson } {
    const r = find(id)
    if (!r?.auto?.feedback) throw new Error("Say what you'd have done first.")
    if (scope === null) {
      if (r.auto.feedback.lesson !== 'taught') r.auto.feedback.lesson = 'once'
      r.updatedAt = d.now()
      commit()
      return { request: r }
    }
    if (!d.addLesson) throw new Error("Lessons can't be saved right now.")
    const lesson = teachLesson(r, scope, { id: lessonId, now: d.now(), projectName: d.projectName?.(r.projectId) ?? 'this project' })
    d.addLesson(lesson)
    Object.assign(r.auto.feedback, { lesson: 'taught', lessonId: lesson.id, where: lessonWhere(lesson) })
    r.updatedAt = d.now()
    commit()
    return { request: r, lesson }
  }

  // "While you were away": you've looked at these (all of them if no ids).
  function markSeen(ids?: string[]): number {
    let n = 0
    for (const r of list) {
      if (r.auto && !r.auto.seen && (!ids || ids.includes(r.id))) {
        r.auto.seen = true
        n++
      }
    }
    if (n) commit()
    return n
  }

  // The notification list (src/shared/noticeList.ts): these were opened, on this computer or on a phone. The one
  // mark is kept here, so both show the same new count. Only waiting requests carry it; a settled one has left the list.
  function markNoticed(ids?: string[]): number {
    let n = 0
    for (const r of list) {
      if (r.state === 'pending' && !r.noticed && (!ids || ids.includes(r.id))) {
        r.noticed = true
        n++
      }
    }
    if (n) commit()
    return n
  }

  // Put waiting cards in front of the owner again (a held card left a day, heldForOwnerCore.ts): shown as new and
  // notified once more. The card itself, its options and its answer are unchanged. Returns how many.
  function remind(match: (r: AskRequest) => boolean): number {
    const now = d.now()
    const due = list.filter((r) => r.state === 'pending' && match(r))
    for (const r of due) {
      r.noticed = false
      r.updatedAt = now
    }
    if (!due.length) return 0
    commit()
    for (const r of due) d.notify(r)
    return due.length
  }

  // A review card's dialog: Apply change / Keep current on findings by their keys (null takes it back), saved as it is made
  // on this card and on every waiting card of the same review round (QQ-19), so closing the dialog and opening it again,
  // from this card or a sibling, keeps them. Nothing is sent from here: the dialog's one final action sends the batch.
  function reviewDecide(id: string, keys: readonly string[], choice: QQDecision | null): QQDecisions {
    const r = find(id)
    const detail = r?.reviewDetail
    if (!r || !detail) throw new Error('This card has no review to decide on.')
    if (r.state !== 'pending') throw new Error('This card is settled.')
    const next = qqDetailDecide(detail, keys, choice)
    const now = d.now()
    for (const x of list) {
      if (x !== r && !(detail.reviewKey && x.state === 'pending' && x.reviewDetail?.reviewKey === detail.reviewKey)) continue
      x.reviewDetail = { ...x.reviewDetail!, decisions: next }
      x.updatedAt = now
    }
    commit()
    return next
  }

  // The review dialog's one final send (QQ-19): the batch is rebuilt here from the card's own saved decisions (never from
  // anything the page sends), only once every finding that needs a decision has one. `deliver` puts the applied findings'
  // agent parts in the asking thread (src/main/qqLoopControl.ts); then every waiting card of the round is settled, each
  // remembering what was sent and kept, so the dialog and the folded card say so. Nothing applied: nothing is delivered.
  const sending = new Set<string>()
  async function reviewSend(id: string, deliver: (r: AskRequest, view: QQReviewView, decisions: QQDecisions) => Promise<{ to: QQSentTo }>): Promise<QQReviewSent> {
    const r = find(id)
    const detail = r?.reviewDetail
    if (!r || !detail) throw new Error('This card has no review to send.')
    if (detail.sent) throw new Error('These decisions were already sent.')
    if (r.state !== 'pending') throw new Error('This card is settled.')
    const decisions = detail.decisions ?? {}
    const view = qqReviewView(detail, decisions)
    if (!view.batch.ready) throw new Error(`${view.batch.awaiting === 1 ? '1 finding still needs' : `${view.batch.awaiting} findings still need`} your decision.`)
    const round = detail.reviewKey ?? `card:${r.id}`
    if (sending.has(round)) throw new Error('These decisions are being sent already.')
    sending.add(round)
    try {
      const { to } = view.batch.applied.length ? await deliver(r, view, decisions) : { to: 'none' as const }
      const sent: QQReviewSent = { at: d.now(), applied: view.batch.applied, kept: view.batch.kept, to, line: qqSentLine(view.batch.applied.length, view.batch.kept.length, to) }
      for (const x of list) {
        if (x !== r && !(detail.reviewKey && x.state === 'pending' && x.reviewDetail?.reviewKey === detail.reviewKey)) continue
        x.reviewDetail = { ...x.reviewDetail!, decisions, sent }
        if (x.state === 'pending') close(x, sent.line)
      }
      commit()
      return sent
    } finally {
      sending.delete(round)
    }
  }

  return {
    ask,
    answer,
    dismiss,
    autoDecide,
    ceoDecide,
    reviewDecide,
    reviewSend,
    followUp,
    recall,
    recallFollow,
    feedback,
    teach,
    markSeen,
    markNoticed,
    remind,
    checkReady,
    laterReady,
    backAfterRestart,
    releaseAll,
    raise,
    settle,
    closeAsks,
    remove,
    restore,
    changesDone,
    list: () => list,
    pending: (projectId?: string) => list.filter((r) => r.state === 'pending' && (!projectId || r.projectId === projectId)),
    waitingCalls: () => [...waiters.values()].reduce((n, ws) => n + ws.length, 0)
  }
}

// ---- Native notifications ----

// What a notification says: who needs you, then the question in plain words.
export function noticeText(r: AskRequest, projectName: string): { title: string; body: string } {
  // A heads-up: not asking anything, so no "needs you".
  if (r.fyi) return { title: `${projectName} · ${r.thread}`, body: r.question }
  if (sourceOf(r) === 'ready') return { title: `${projectName} · ${r.thread} · ready to check`, body: r.question }
  if (sourceOf(r) === 'publish' && r.publish) return { title: `${projectName} · Publish to claude.ai?`, body: r.question }
  if (sourceOf(r) === 'evani' && r.evani) return { title: `${projectName} · Publish to the Evani library?`, body: r.question }
  if (sourceOf(r) === 'realinput') return { title: `${projectName} · Use your mouse and keyboard?`, body: r.question }
  if (sourceOf(r) === 'desktop') return { title: `${projectName} · ${r.question}`, body: r.original.reason ?? r.question }
  if (sourceOf(r) === 'tabaccess') return { title: `${projectName} · ${r.key?.startsWith('tabinstall:') ? 'Install an optional tab?' : 'Show a hidden tab?'}`, body: r.question }
  if (sourceOf(r) === 'browsersite') return { title: `${projectName} · Let a helper use a website?`, body: r.question }
  if (sourceOf(r) === 'modeluse' && r.modelUse)
    return { title: `${projectName} · Approve paid model use?`, body: `${r.question} ${r.modelUse.options.map((o, i) => `${i + 1}: ${o.label}, about ${o.estimateCredits} credits.`).join(' ')}${typeof r.modelUse.balance === 'number' ? ` You have ${Math.round(r.modelUse.balance * 100) / 100} credits.` : ''}` }
  if (sourceOf(r) === 'adminjob' && r.adminJob) return { title: `${projectName} · Admin rights for a job?`, body: `${r.question} Code ${r.adminJob.code}.` }
  if (sourceOf(r) === 'restart') return { title: `${projectName} · ${r.thread}`, body: `${r.question} Open the chat to choose.` }
  if (sourceOf(r) === 'xpost' && r.xpost)
    return { title: `${projectName} · Post this to ${r.xpost.handle ? `@${r.xpost.handle}` : 'X'}?`, body: clip(r.xpost.text, 200) || '(media only)' }
  if (r.tessHeld) return { title: `${projectName} · ${r.thread} needs you`, body: `${r.question}
EVANI AI didn't decide this one while you were away, so it waits for you.` }
  return { title: `${projectName} · ${r.thread} needs you`, body: `${r.question}
${r.summary}` }
}

// A notification (or tag) was clicked: bring Evani.App forward, then the window
// selects the project and scrolls its chat to the card (askStore.showAsk).
export function noticeClicked(id: string, d: { showWindow(): void; send(channel: string, id: string): void }): void {
  d.showWindow()
  d.send('ask:show', id)
}

// Drop answered and dismissed requests after a week, and keep the list short.
function prune(list: AskRequest[], now: number): AskRequest[] {
  const kept = list.filter((r) => r.state === 'pending' || now - (r.answeredAt ?? r.updatedAt) < KEEP_RESOLVED_MS)
  if (kept.length <= MAX_KEPT) return kept
  const pending = kept.filter((r) => r.state === 'pending')
  const resolved = kept.filter((r) => r.state !== 'pending').slice(-(MAX_KEPT - pending.length))
  return kept.filter((r) => r.state === 'pending' || resolved.includes(r))
}

export type AskController = ReturnType<typeof createAskController>
