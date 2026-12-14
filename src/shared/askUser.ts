// "Needs you" requests: anything the user must do for work to continue, one
// item each, shown as a sidebar tag, a native notification and a card in the
// project's chat. Where they come from (AskSource):
//   ask         a thread or orchestrator called the ask_user tool
//               (mcp__vibedeck__ask_user, see src/main/askUserControl.ts)
//   permission  Claude Code is waiting for "Allow?" on a tool (chat.ts canUseTool)
//   blocked     the folder lock stopped a write outside the project ("Allow folder")
//   report      a finished thread's report asks a question or needs a decision
//   question    the orchestrator ended its turn by asking you something
//   schedule    a scheduled run was missed while Evani.App was closed: run or skip it
//   ready       a thread finished with changes to check (Threads "Ready for review"):
//               not a question, a heads-up with Looks good / Needs changes (your
//               feedback goes back to the thread word for word), Open thread / Git
//   xpost       Claude drafted a post or reply for the project's X account: Approve /
//               Edit / Reject (src/main/xWeb.ts); only Approve publishes it
//   xlogin      X needs you to finish signing in (a code, a puzzle, an unusual-login
//               check, or no saved login): open the X tab
//   publish     an agent called Claude Code's Artifact tool (puts a page on claude.ai):
//               Publish / Don't publish. Only your click on the card allows it; never
//               decided while you're away (src/main/publishGateCore.ts)
//   studio      an App Studio review (studio_review) waits for your OK: Approve /
//               Request changes, or Open in App Studio (src/main/appStudioReview.ts)
//   research    a Prior art card waits for your pick (src/main/research.ts): a tag and a
//               notification only, the Prior art card in the chat is its card
//   device      a test phone needs you (tap Allow on it, plug it in again) or another
//               project has waited for it a while (src/main/attentionSpotsCore.ts)
//   build       an App Studio build or publish finished (a heads-up, nothing waits) or
//               failed (waits on you), with Open in App Studio
//   brief       a confirmed-brief card started by voice or EVANI AI landed on a project you
//               aren't looking at
//   mail        an agent added an email account (or Cloudflare domain) to the project's
//               Mail tab: enter its password or token on the card, in a secure field that
//               goes straight to the main process (src/main/mailAgentCore.ts)
//   reset       an account ran out of usage and has a free usage reset: Open claude.ai /
//               Not now. The app never uses it; the card only opens claude.ai's usage page
//               (src/main/usageResetOfferCore.ts)
//   evani       Claude wants to publish a folder of the project to the Evani library
//               (evani_publish / evani_publish_version): Publish / Not now. Only your own
//               click uploads; never decided while you're away (src/main/evaniToolsCore.ts)
//   resource    the PC is above its computer-use budget (70%) because of Evani.App's own jobs: Yes please,
//               pause to reduce load and restart later (the orchestrators pause what they choose: src/main/jobFreeze.ts)
//               / No, leave them running for 30 minutes (src/main/resourceGuardCore.ts)
//   restart     the orchestrator asked to Restart & update (or Pause all and close): Restart now / Later
//               on a plain card; it answers the same pending request as the confirm window
//               (src/main/restartConfirmCore.ts, src/shared/restartAsk.ts)
// (src/main/attention.ts and attentionSpots.ts raise the ones that aren't ask_user calls.)
// Shared by the main process and the window. Plain data and small helpers, no imports
// (but a type).

import type { CardFiles } from './cardFiles'
import type { VisualCard } from './visualReview'
import type { ReadyWords } from './readyWords'

//   resolved  sorted elsewhere, so no longer needed (allowed in Threads, the
//             thread resumed, you wrote to the orchestrator, ...)
export type AskState = 'pending' | 'answered' | 'dismissed' | 'resolved'

export type AskSource = 'ask' | 'permission' | 'blocked' | 'report' | 'question' | 'schedule' | 'ready' | 'xpost' | 'xlogin' | 'publish' | 'studio' | 'research' | 'device' | 'build' | 'brief' | 'mail' | 'realinput' | 'failed' | 'reset' | 'evani' | 'commons' | 'resource' | 'qqloop' | 'qqreview' | 'restart' | 'lookguard' | 'tabaccess' | 'browsersite' | 'modeluse' | 'register' | 'spend' | 'adminjob' | 'desktop'

// What the agent wrote, kept for the transcript and for what goes back to it.
export interface AskOriginal {
  question: string
  reason: string
  impact: string
  options?: string[]
  // Plain consequences in the same order as options; labels remain the answer values.
  optionDescriptions?: string[]
  // The send button's words for each option (ask_user option_buttons), same order; unset: worded from the option.
  optionButtons?: string[]
  // ASK-20: the situation the question comes from, in the asking agent's plain words (which job, what it was doing), so
  // the card and "While you were away" explain themselves. Unset on cards made before it, and on Evani.App's own cards.
  situation?: string
  // ASK-23: the job or thing the card is about, in a few plain words, when its thread name doesn't say it (an
  // Evani.App card raised for the orchestrator, whose thread is just "Orchestrator"). src/shared/cardContext.ts.
  subject?: string
  // The agent's own words around it (a report or reply excerpt), so the plain-words
  // rewrite can tell what's really being asked when the question is vague.
  context?: string
  // Technical detail the agent gave (ask_user details; a report block's Details): only under the card's closed Details.
  details?: string
}

// ASK-19: the document a decision depends on, too long to put on the card (ask_user's `reading`), checked when the card
// was made and kept by Evani.App (src/main/cardReadingCore.ts). The card shows only "Open <name>"; the rest is data.
export interface AskReading {
  name: string // the plain document name
  target: string // as the caller gave it
  kind: 'file' | 'page' // opened in the reader or viewer, or in the Browser tab
  original: string // the full file path, or the address
  keptId?: string // Evani.App's own copy: <data>/card-reading/<keptId>/<keptName>
  keptName?: string
  madeAt: number
}

export interface AskRequest {
  promptStage?: { request: import('./submittedRequest').SubmittedRequest; stage: 'concept' }
  id: string
  source?: AskSource // unset: 'ask' (requests saved before there were other sources)
  // The waiting thing it stands for (e.g. "permission:<project>:<item id>"), so it's
  // raised once and cleared when that's sorted. Unset for ask_user calls.
  key?: string
  // Pick one of the options; no free answer and no Dismiss (e.g. Allow / Don't allow).
  choicesOnly?: boolean
  // Made under the card contract (src/shared/cardContract.ts): a plain question, each option's
  // effect and a recommendation were checked before it was shown. Unset on every card made before.
  cardRules?: 1
  // A heads-up, not a question: nothing waits on you (state 'resolved' from the start). It still
  // notifies and shows a card for a few hours; Dismiss clears it (e.g. "The Android build finished").
  fyi?: boolean
  projectId: string
  agentId: string // 'orchestrator' or a worker's agent_id
  thread: string // the thread's title when it asked ("Orchestrator" for the orchestrator)
  original: AskOriginal
  reading?: AskReading // ASK-19: its Open button, for as long as the card is open
  // ASK-22: an update or deploy approval's "What changes" line and its before and after, side by side in one expandable
  // viewer of the chat (src/shared/cardChange.ts).
  change?: import('./cardChange').CardChange
  // Plain words for the user. Agent decisions use their source words and a
  // deterministic clarity fallback; other card types may use a model rewrite.
  question: string
  summary: string // at most two short sentences: why it's asking and what happens if nobody answers
  options?: string[] // plain labels, same order as original.options
  // The suggested option ("Recommended"): its place in `options` (counting from 0), and a short
  // plain reason. Optional: cards without one look as before. Questions to the user, and Evani.App's
  // own permission and publish cards (src/shared/cardSuggest.ts), can have one (recommendationOf);
  // it is only a mark, and nothing is picked for you.
  recommended?: number
  recommendedWhy?: string
  // Several options recommended at once (they combine well): all their places, in the agent's order
  // (`recommended` is always the first of them), and a short reason for some or each, by place.
  // Unset: only `recommended` (every card made before this, and every single recommendation).
  recommendedList?: number[]
  recommendedReasons?: Record<number, string>
  // The user may tick several options and send them together (ask_user `multi`). Unset: one option.
  multi?: boolean
  // A multi card whose options each free an amount (the "which work should pause to make room" card,
  // src/main/bundleFallback.ts): the amount per option, what is needed and its unit ("of Account #2's
  // session"). The card adds up what is ticked against what is needed as you tick.
  tally?: { values: number[]; needed: number; unit: string }
  // A multi answer: the options picked (their places, ascending) and the agent's own words for each.
  // `answer` still holds the readable joined text, so anything that only knows `answer` keeps working.
  answerOptions?: number[]
  answers?: string[]
  rewritten?: boolean // the small model's rewrite is in
  // Not shown yet: held for a few seconds until its plain-words version is in (or the original is
  // kept), so the words on a card never change after you see it. The window leaves such cards out.
  holding?: boolean
  state: AskState
  // The agent asked to wait for the answer (its tool call blocks until you answer).
  wait: boolean
  // A tool call is waiting right now. Off once it gave up (the longest wait
  // passed, Evani.App is updating, the call died); the answer is then sent as a message.
  blocking: boolean
  createdAt: number
  updatedAt: number
  // ASK-17: the orchestrator raised this card for one helper question (that request's id): the user's own answer
  // on it, and on no other card, goes back to that helper word for word.
  forRequest?: string
  repeats?: number // the agent asked (nearly) the same thing again
  answer?: string
  answeredAt?: number
  // How the answer (or dismissal) reached the agent ('app': Evani.App acted on it,
  // e.g. allowed the tool or the folder).
  delivery?: 'tool' | 'thread' | 'orchestrator' | 'app'
  resolvedWhy?: string // state 'resolved': what sorted it, in plain words
  // 'ready' items: how many files the thread changed that aren't committed, and
  // whether the project is Evani.App itself (then trying it may need Restart & update).
  files?: number
  vibedeck?: boolean
  // 'ready' items: where its changes are (the app, online-side code, or checks and notes
  // only; src/shared/readyState.ts), which decides what the card asks of you.
  where?: import('./readyState').ReadyWhere
  // 'ready' items: you chose "Check after restart". It waits (no tag) and comes back once
  // the running Evani.App has the change (askUserCore.backAfterRestart).
  later?: { at: number }
  // 'ready' items that came back after Restart & update (they had been set to wait): when. The
  // temporary local preview addresses of the earlier run are no longer offered (readyBrowserUrls).
  cameBack?: { at: number }
  // 'ready' items whose changed files are in an app attached to App Studio: "Open in App Studio".
  studioApp?: { id: string; name: string }
  // 'ready' items whose thread changed web pages (or an app App Studio reviews): "Compare
  // before & after", scoped to the thread's own commits or edits (src/shared/visualReview.ts).
  visual?: VisualCard
  // 'ready' items: the card's three plain lines (what's different, what to check, what it
  // means; src/shared/readyWords.ts). Unset on cards made before them (they still show).
  plain?: ReadyWords
  // 'ready' items: "Not checked: …" and the brief's acceptance ticks ("Done means checked",
  // src/shared/doneCheck.ts). Unset when that add-in is off or there's nothing to say.
  doneCheck?: import('./doneCheck').ReadyDoneCheck
  // The actual submitted message, independent of the generated summary/report.
  submittedRequest?: import('./submittedRequest').SubmittedRequest
  // 'ready' items: a page on this computer's dev server that answered when the card was
  // made, opened in the Browser tab when there's nothing to compare (readyPreviewOf).
  previewUrl?: string
  // 'xpost' items: the post exactly as it would go out (never reworded).
  xpost?: XPostCard
  // 'permission' items: what kind of step it is (src/shared/safety.ts), for the safety level.
  step?: import('./safety').SafetyStep
  // A card of the one card desk (Stage 6 T3, src/main/cardDesk.ts): its job and action, and whether it spends money or
  // publishes. While you're away only those wait for you (away.ts planAuto); it survives a restart as its task's wait.
  desk?: { job: string; action: string; outward: 'money' | 'publish' | null }
  // 'permission' items: a step of a job the owner switched to ask-first mode (src/shared/askFirst.ts, SAFE-29). Only
  // his own click answers it: nothing decides it for him while he is away (away.ts planAuto).
  ownerOnly?: true
  // 'permission' items: a card only the owner's own click may allow (src/main/chat.ts askChoiceInChat `userOnly`: an MCP
  // server, a paid picture, a collab grant, an own-session helper's step ...). CEO mode leaves it for him (OWN-13).
  ownerClick?: true
  // 'publish' items: what would go to claude.ai (src/shared/publishGuard.ts).
  publish?: import('./publishGuard').PublishCard
  // 'mail' items: the account or domain to finish setting up. Never the secret itself.
  mail?: import('./mail').MailSetupCard
  // 'evani' items: what would go to the Evani library (src/shared/evaniPlatform.ts). Never a token.
  evani?: import('./evaniPlatform').EvaniPublishCard
  // 'commons' items: an Evani.commons version to share (src/shared/commons.ts). Never a token.
  commons?: import('./commons').CommonsShareCard
  // 'qqloop' items: one QQloop review in plain words (expected, found, gaps, pass or not yet; src/shared/qqLoop.ts).
  qqReview?: import('./qqLoop').QQReviewCard
  // 'qqreview' and 'qqloop' cards: the review's full findings and pictures, opened by the card's "See pictures" button
  // (src/shared/qqReviewDetail.ts). The card's own lines stay short.
  reviewDetail?: import('./qqReviewDetail').QQReviewDetail
  // 'qqloop' heads-ups: a kit review card that passed QQ's gate (src/shared/kitReview.ts, src/main/kitReview.ts).
  kitReview?: import('./kitReview').KitReviewCard
  // 'restart' items: the orchestrator asked to Restart & update (or Pause all and close). Restart now / Later
  // confirm or decline the real request (src/main/restartConfirmCore.ts). whatsNew: the tool's one-line reason.
  restart?: { quit?: boolean; live?: boolean; disruptive?: boolean; whatsNew?: string }
  // 'lookguard' items: the Evani.dev engine asks to approve a look's limits or a flagged bake
  // (src/main/lookGuard.ts). Only your own Approve click approves; `outcome` is the engine's answer.
  lookGuard?: LookGuardCard
  // 'spend' items: CEO mode refused a step that would spend real money (src/main/moneyGuard.ts): what, how much, why
  // and the owner's steps (an agent asks about a purchase on its own ask_user card: SPEND_ASK). Only the owner answers
  // it (OWN-13).
  spend?: import('./spendRequest').SpendCard
  // 'permission' items: the step would spend money (src/shared/moneyGuard.ts), and a key card's kind and the keys it
  // names (src/shared/keyFolderKeys.ts), for CEO mode's gate (src/shared/ceoMode.ts ceoPlan).
  spendStep?: true
  pushStep?: true // the step would push to GitHub or add or change a git remote (src/shared/pushGuard.ts): the owner decides it, never CEO mode
  // The step sends mail, messages or posts for him, signs in, deletes his own data or publishes held work
  // (src/shared/ownerSteps.ts, its kind): the owner decides it, never CEO mode.
  ownerStep?: 'send' | 'signin' | 'delete' | 'hold' | 'outside'
  keyKind?: 'read' | 'broad' | 'write'
  keyNames?: string[]
  // 'permission' items: the tool its step calls, for CEO mode's mail, message and sign-in check (ceoToolKeepsWhy).
  ceoTool?: string
  // Held-work cards (heldForOwnerCore.ts): who held it, recorded when it was held. CEO mode says Yes only to 'rule'.
  heldOrigin?: 'owner' | 'rule'
  // A card of a job the owner switched to ask-first mode (SAFE-29), marked when it was raised: CEO mode keeps it for him.
  askFirst?: true
  // CEO mode asked the asker for its own pick on this question (no recommended option, S6): when.
  ceoPick?: { at: number }
  // CEO mode left it for the owner (src/shared/ceoMode.ts ceoPlan): when, and why in plain words.
  ceoHeld?: { at: number; why: string }
  // 'modeluse' items: an agent asks to spend Evani credits on a paid model (src/main/modelUseCore.ts).
  // Only your own Approve click makes a one-use grant; never an automatic or EVANI AI answer.
  modelUse?: import('./modelUse').ModelUseCard
  // 'adminjob' items: a job asks for owner-approved admin work (src/main/adminJobsCore.ts, SAFE-33). Evani.App's own
  // fixed words, the job's own line quoted apart, the code the phone shows too. Only your own click answers it here
  // (the weaker way); your phone answers it on its own admin card.
  adminJob?: import('./adminJobs').AdminJobCard
  // 'ready' items you answered: Looks good, or Needs changes with your words.
  check?: ReadyCheck
  // "What to check": files on this computer the card asks you to look at or listen
  // to (src/shared/cardFiles.ts), with Open / Show in folder and Open folder.
  outputs?: CardFiles
  // Decided by Evani.App while you were away ("I'm away", src/shared/away.ts). Never your
  // own answer: 'continue' items are answered (by EVANI AI, or from a lesson you taught); 'reject'
  // ask_user items got the safe answer but stay open (pending) for you.
  auto?: AutoDecision
  // Who decided it: you ('user'), EVANI AI while you were away ('tess'), or Evani.App itself
  // ('auto': a lesson you taught, the safe answer, a permission). Unset on older saves.
  decidedBy?: 'user' | 'tess' | 'auto'
  // Answered on Evani Remote's phone (remote.ts): the PC's card says "Chosen on your phone".
  answeredOn?: 'phone'
  // Opened from the notification list (the sidebar's tags, or the phone's bell), on the computer or a phone: the one
  // mark both show (src/shared/noticeList.ts). Only the new count uses it; the list itself is unchanged.
  noticed?: boolean
  // The status words of its row in that list. Never stored: the computer adds it to the list it sends a phone, so the
  // phone says exactly what the sidebar says (an older computer doesn't send it; the phone works it out).
  notice?: string
  // EVANI AI couldn't decide it while you were away (unavailable, failed, out of time, unsure,
  // or past your safety level or guide), so it waits for you (src/shared/tessDecides.ts).
  // `undoable`: held while deciding under away.ts's "can be undone" rule (an older hold gets one more look under it).
  tessHeld?: { at: number; why: string; undoable?: boolean }
}

// A look guard approval card (Evani.Dev's LIVE_API.md 15.7), in plain words.
export interface LookGuardCard {
  kind: 'limits' | 'bake'
  look: string
  note: string
  rows: { text: string; looser?: boolean }[]
  extra?: number // rows not shown
  expiry: number // unix ms
  outcome?: { ok: boolean; text: string }
}

// One decision made while you were away (the decision log).
export interface AutoDecision {
  action: 'continue' | 'reject'
  risk: 'low' | 'medium' | 'high' | 'unknown'
  riskWhy: string // plain words
  level: 'none' | 'low' | 'most' | 'full' // the slider stop at the time
  choice: string // what was chosen, in plain words
  option?: string // the agent's own option, if one was picked
  reason: string // why, in plain words
  waitedMinutes: number
  at: number
  // A plan (ExitPlanMode) approved for you as a reading step: counted on its own in "While you were away".
  plan?: boolean
  // A usage or capacity card answered with Continue on the same model (src/shared/away.ts sameModelPlan).
  sameModel?: boolean
  // Decided under the "anything that can be undone goes ahead" rule (away.ts undoableAway), and how to undo it (the
  // words "While you were away"'s Undo button sends to whoever asked; unset when there is nothing to undo by hand).
  undoable?: boolean
  undo?: string
  seen?: boolean // you've looked at it ("While you were away")
  followUp?: { text: string; at: number } // your own answer afterwards, sent to the agent
  // Decided from a lesson you taught (src/shared/awayLessons.ts): which, when and for what.
  lesson?: import('./away').AppliedLesson
  // Decided by EVANI AI (src/shared/tessDecides.ts): her one-line reason, how sure she was, the model.
  tess?: import('./tessDecides').TessDecisionInfo
  // What you said about it afterwards ("Right call" / "I'd have done it differently").
  feedback?: AwayFeedback
  // "Recall & apply new answer" (OWN-14, src/shared/awayRecall.ts): your new answer over this decision, sent to the job
  // that asked. Added beside the decision: nothing above is changed by it, and it is never your approval of anything.
  override?: AwayOverride
  // Decided by the orchestrator in CEO mode (OWN-13, src/shared/ceoMode.ts): the full record its log keeps.
  ceo?: import('./ceoMode').CeoRecord
}

// How a recalled answer reached the job that asked: one message into its live session ('running'), its finished
// session resumed with it as the first prompt ('restarted'), or a new job started with the original task and the new
// answer because the finished one couldn't be reopened ('new').
export type RecallHow = 'running' | 'restarted' | 'new'

export interface AwayOverride {
  answer: string // the new answer: one of the original choices, or your own instruction
  option?: number // the original choice you picked (its place in the options)
  at: number // when it was sent
  how: RecallHow
  agentId?: string // 'new': the job that carries it on
  // It hasn't gone yet (a passing problem: a usage limit, offline, a pause): the plain reason. It sends itself.
  waiting?: string
  // Its message in the thread queue: the record follows it, so a restart that fails later reads as the new job it became.
  messageId?: string
}

// Your verdict on a decision made while you were away. It only becomes a lesson
// when you then say Yes to "Next time I'm away, do this...?" (src/shared/awayLessons.ts).
export interface AwayFeedback {
  verdict: 'right' | 'different'
  option?: number // 'different': the option you'd have picked (its place in `options`)
  wait?: boolean // 'different': you'd have left it for yourself to decide
  text?: string // 'different': what you'd have done, in your own words
  at: number
  lesson?: 'taught' | 'once' // your answer to the offer: Yes (a lesson), or Just this once
  lessonId?: string
  where?: string // where the lesson applies ("Nesty" or "all projects")
}

// What you said after checking a thread's work (a 'ready' card).
//   good     Looks good: the thread is marked verified and told so
//   changes  Needs changes: your words go to the thread word for word (resuming it)
export interface ReadyCheck {
  verdict: 'good' | 'changes'
  feedback?: string // 'changes': what you wrote
  screenshot?: string // a picture of the Browser tab sent with it (a file path)
  shotUrl?: string // the page that picture shows
  noShot?: string // you asked for a screenshot but none could be taken: why
  // Decided in App Studio's review of the same app (approvalLinkCore.ts): recorded here, nothing sent to the thread.
  via?: 'studio'
  at: number
  // 'changes': the thread finished again (its new card takes over), so it no longer waits on it.
  cleared?: number
}

export const READY_LOOKS_GOOD = 'Looks good'

// A 'ready' card where you asked for changes and the thread hasn't finished
// them yet: it keeps its place in the chat until then, though nothing waits on
// you (so it has no sidebar tag: see sidebarTags).
export const changesRequested = (r: Pick<AskRequest, 'source' | 'state' | 'check'>): boolean =>
  sourceOf(r) === 'ready' && r.state === 'answered' && r.check?.verdict === 'changes' && !r.check.cleared

// The sidebar's "needs you" tags: only what still waits on you, oldest first.
// Once you've answered (Looks good, Needs changes, a reply) the tag goes; the
// thread's next report, card or question raises a new one.
// A ready card set to come back after Restart & update doesn't wait on you meanwhile.
export const sidebarTags = (list: AskRequest[]): AskRequest[] =>
  list.filter((r) => r.state === 'pending' && sourceOf(r) !== 'failed' && !(sourceOf(r) === 'ready' && r.later)).sort((a, b) => a.createdAt - b.createdAt)

// What an 'xpost' card shows: the text verbatim, where it goes, and when.
export interface XPostCard {
  postId: string
  kind: 'post' | 'reply'
  text: string
  handle?: string // the account it goes out as (no @)
  replyTo?: { url: string; handle: string; text?: string }
  media: string[] // file names
  paths?: string[] // the files themselves (inside the project), for previews
  at?: number // to be posted at (ms), once approved
  note?: string // Claude's note
  why?: string // e.g. it was due while Evani.App was closed
}

export const sourceOf = (r: Pick<AskRequest, 'source'>): AskSource => r.source ?? 'ask'

// Whether a card's Dismiss (and a comment's "Send and dismiss") can close it. The owner, 2026-11-17: "we need to be able
// to dimiss all cards": every open card can be dismissed, choices-only ones too (src/shared/cardDismiss.ts). On a card
// that asks something, Dismiss is "Not now": never a Yes (each source's handler takes any answer that isn't its Yes
// option as No, later or carry on: attention.ts and its siblings), and work held for the answer stays held. One rule for
// the card, the phone and the app (askUserCore.ts dismiss).
export function askCanDismiss(r: Pick<AskRequest, 'source' | 'choicesOnly' | 'state' | 'fyi'>): boolean {
  return r.state === 'pending' || (!!r.fyi && r.state === 'resolved')
}

// Ordinary orchestrator conversation stays in the chat. Worker questions and
// concrete permission/approval cards retain their existing controls. So does an
// orchestrator's decision card: an ask_user call with choices to pick (Yes / No for an
// approval, src/shared/decisionRule.ts) is a real card, never hidden as conversation.
export function isOrchestratorQuestion(r: Pick<AskRequest, 'source' | 'agentId'> & { original?: Pick<AskOriginal, 'options'> }): boolean {
  if (r.agentId !== 'orchestrator') return false
  const source = sourceOf(r)
  if (source === 'question') return true
  return source === 'ask' && (r.original?.options?.length ?? 0) < 2
}

// The line under a waiting card: what happens while it waits, in plain words.
export function askNote(r: AskRequest): string {
  const who = r.agentId === 'orchestrator' ? 'orchestrator' : 'thread'
  switch (sourceOf(r)) {
    case 'permission':
      return `The ${who} is paused until you allow or refuse this.`
    case 'blocked':
      return 'It was stopped from saving there. Allow the folder and it tries again.'
    case 'report':
      return 'Your reply is sent to the thread.'
    case 'question':
      return 'The orchestrator is waiting. Your answer is sent to it as your next message.'
    case 'schedule':
      return "It won't run until you choose."
    case 'ready':
      // The card says what you can do now itself (src/shared/readyState.ts).
      return ''
    case 'xpost':
      return 'Nothing is posted unless you approve it.'
    case 'xlogin':
      return "The agent can't use this X account until you finish signing in, in the project's X tab."
    case 'publish':
      return `Nothing is published unless you click Publish. The ${who} is paused until you choose.`
    case 'studio':
      return 'Approving only records your OK. Nothing goes live until you say so.'
    case 'research':
      return 'Pick on its Prior art card: the orchestrator builds on what you choose.'
    case 'device':
      return 'The test carries on once the phone is sorted. This clears itself when it is.'
    case 'build':
      return r.fyi ? '' : 'This clears itself when it is built again.'
    case 'brief':
      return 'Nothing starts until you confirm the brief in that project.'
    case 'mail':
      if (r.fyi) return ''
      if (r.choicesOnly) return 'Nothing changes unless you say yes.'
      return 'What you type goes straight into Evani.App’s encrypted store. Agents never see it.'
    case 'evani':
      if (r.fyi) return ''
      return 'Nothing is uploaded unless you click Publish. To change who can see it or the licence, tell Claude.'
    case 'failed':
      return 'Evani.App tried three times. Nothing restarts unless you choose Try again. While “I’m away” is on, its recommended answer may be picked for you after the wait.'
    case 'reset':
      return 'Nothing is used unless you use it yourself on claude.ai. This clears itself when the limit resets.'
    case 'register':
      if (r.fyi) return ''
      return 'Nothing is sorted or deleted unless you choose Launch. What can go waits 7 days before it is deleted.'
    case 'resource':
      // The memory warning (memoryWarnCore.ts): only the owner's own click stops the job, "I'm away" never.
      if ((r as { ownerOnly?: boolean }).ownerOnly) return 'Nothing is stopped unless you choose to. This clears itself when memory is back under your limit. Only your own click answers it, even while “I’m away” is on.'
      return 'Nothing is paused unless you choose to. This clears itself if the load goes down. While “I’m away” is on, its recommended answer may be picked for you after the wait.'
    case 'qqreview':
      // "I'm away" never answers a review's own card (RECOMMENDED_SOURCES in away.ts), so it says nothing about it.
      return r.fyi ? '' : 'Nothing more is done to it until you choose. Dismiss closes this card and changes nothing: the work stays as it is, not passed.'
    case 'qqloop':
      return r.fyi ? '' : 'Nothing more is done to it until you choose. While “I’m away” is on, its recommended answer may be picked for you after the wait.'
    case 'restart':
      if (r.restart?.quit) return 'Nothing is paused or closed unless you choose.'
      // Restart & update waiting for unfinished work (src/main/updateWait.ts): it has no Later.
      if (r.key?.startsWith('updatewait:')) return 'Nothing restarts unless you choose.'
      return 'Nothing restarts unless you choose. You can still choose Later.'
    case 'lookguard':
      return 'Nothing is approved unless you click Approve. The AI can’t approve it.'
    case 'tabaccess':
      // request_tab's Install card for an optional tab (src/shared/tabCatalog.ts: its key starts tabinstall:).
      if (r.key?.startsWith('tabinstall:')) return 'Nothing is installed unless you click Install. The AI can’t install it.'
      return 'The tab stays hidden unless you click Show. Nothing in it changes either way.'
    case 'browsersite':
      return 'The helper can’t use this site unless you click Allow this site. The AI can’t allow it.'
    case 'modeluse':
      if (r.fyi) return ''
      return 'Nothing is spent unless you approve one choice. An approval covers one use only. The AI can’t approve it.'
    case 'adminjob':
      return 'Nothing runs as administrator for this job unless you say yes, here or on your phone. The AI can’t approve it.'
    case 'realinput':
      return `Nothing uses your mouse or keyboard unless you allow it. The ${who} is paused until you choose.`
    case 'desktop':
      return `Nothing is clicked, typed or read in that app unless you allow it, here or on your phone. The ${who} is paused until you choose.`
    default:
      if (r.auto?.action === 'reject') return 'It got the safe answer (not now) while you were away and carried on. Your answer is sent to it.'
      return r.blocking ? `The ${who} is paused until you answer.` : 'It carries on meanwhile; your answer is sent to it.'
  }
}

// A thread ready to check in Evani.App's own project: its changes only run in
// Evani.App after Restart & update, so the card says so while one is pending.
// (The card itself now decides with src/shared/readyState.ts, which also knows
// which files changed; these stay for older callers.)
export const READY_NEEDS_UPDATE = 'To try it, Evani.App needs a Restart & update first.'
export const readyNeedsUpdate = (r: Pick<AskRequest, 'source' | 'state' | 'vibedeck'>, updatePending: boolean | undefined): boolean =>
  sourceOf(r) === 'ready' && r.state === 'pending' && !!r.vibedeck && !!updatePending

export const ASK_LIMITS = {
  question: 300,
  reason: 500,
  impact: 300,
  option: 80,
  options: 5,
  recommendedWhy: 160,
  answer: 4000,
  perThread: 2, // pending requests per thread at once
  shownTags: 10 // (no longer a cap: the sidebar's notification room, which you can drag taller, decides when the tags scroll)
}

export const DEFAULT_ASK_MAX_WAIT_MINUTES = 30
export const MAX_ASK_MAX_WAIT_MINUTES = 24 * 60

// The longest a waiting tool call waits (Settings > Chat & agents > Longest wait for your answer), in minutes.
// "I'm away" has its own, separate wait before it decides for you (src/shared/away.ts).
export function askMaxWaitMinutes(settings: { askUserMaxWaitMinutes?: number } | null | undefined): number {
  const n = Number(settings?.askUserMaxWaitMinutes)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_ASK_MAX_WAIT_MINUTES
  return Math.min(Math.max(Math.round(n), 1), MAX_ASK_MAX_WAIT_MINUTES)
}

// The first few words, for a tag.
export function firstWords(text: string, words = 7): string {
  const all = text.replace(/\s+/g, ' ').trim().split(' ')
  return all.length > words ? `${all.slice(0, words).join(' ')}…` : all.join(' ')
}

// ---- Recommended option ----

const normal = (text: string) => text.toLowerCase().replace(/[`"'“”‘’]+/g, '').replace(/[\s.!]+/g, ' ').trim()

// Which option an agent (or the small model) recommends, as its place in `options`: the option's
// own words (any case), or its number counting from 1. Anything else (unknown words, a number
// out of range, no options) gives undefined: it is ignored, never an error.
export function recommendedIndex(options: readonly string[] | undefined, value: unknown): number | undefined {
  if (!options?.length) return undefined
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= options.length ? value - 1 : undefined
  }
  if (typeof value !== 'string' || !value.trim()) return undefined
  const wanted = normal(value)
  const same = options.map((o, i) => (normal(o) === wanted ? i : -1)).filter((i) => i >= 0)
  if (same.length === 1) return same[0]
  if (same.length > 1) return undefined // two options read the same: can't tell which
  return /^\d{1,2}$/.test(wanted) ? recommendedIndex(options, Number(wanted)) : undefined
}

// The short reason, one plain line (undefined if empty).
export function recommendedReason(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const t = text.replace(/`+/g, '').replace(/\s+/g, ' ').trim()
  if (!t) return undefined
  if (t.length <= ASK_LIMITS.recommendedWhy) return t
  return `${t.slice(0, ASK_LIMITS.recommendedWhy - 1).trimEnd()}…`
}

// Evani.App's own fixed permission and publish cards: each marks one of its options with a plain reason,
// from zero-token rules over the card's own facts (src/shared/cardSuggest.ts SUGGESTED_SOURCES, kept the same).
// Shown only: "I'm away" never picks them (src/shared/away.ts RECOMMENDED_SOURCES leaves them out).
const SUGGESTED: AskSource[] = ['permission', 'blocked', 'publish', 'evani', 'restart', 'tabaccess', 'browsersite', 'lookguard', 'xpost', 'mail']
// The sources whose options can carry a suggestion to choose between.
const RECOMMENDABLE: AskSource[] = ['ask', 'question', 'report', 'device', 'realinput', 'desktop', 'failed', 'reset', 'resource', 'qqloop', 'qqreview', ...SUGGESTED]
// Fixed-choice cards (no free answer) that still mark a recommended option.
const FIXED_BUT_RECOMMENDED: AskSource[] = ['realinput', 'desktop', 'qqloop', 'qqreview', ...SUGGESTED]

// Every option an agent recommends, as places in `options`: one value or a list (each the option's own
// words or its number counting from 1), repeated and unknown ones dropped, the agent's order kept.
export function recommendedIndexes(options: readonly string[] | undefined, value: unknown): number[] {
  const values = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
  const out: number[] = []
  for (const v of values.slice(0, ASK_LIMITS.options)) {
    const i = recommendedIndex(options, v)
    if (i !== undefined && !out.includes(i)) out.push(i)
  }
  return out
}

// Reasons by option ("recommended_reasons": the option's words or number → why), for the places given.
export function recommendedReasonsFor(options: readonly string[] | undefined, value: unknown): Record<number, string> {
  const out: Record<number, string> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, text] of Object.entries(value as Record<string, unknown>)) {
    const i = recommendedIndex(options, key)
    const why = recommendedReason(text)
    if (i !== undefined && why) out[i] = why
  }
  return out
}

// The recommendations a card shows: none, one or several (an agent may recommend options that
// combine well). A fixed choice has one only when it is one of the cards above (a permission or publish
// card's suggestion: src/shared/cardSuggest.ts), and a recommendation that doesn't
// fit the options (an old or bad value) is ignored. Each has its own reason when it has one: its own
// line, else (for the first) the single reason the card was made with.
export function recommendationsOf(
  r: Pick<AskRequest, 'source' | 'options' | 'choicesOnly' | 'recommended' | 'recommendedWhy' | 'recommendedList' | 'recommendedReasons'>
): { index: number; why?: string }[] {
  // (The real mouse and keyboard card has fixed choices but still marks Not now: src/shared/realInput.ts;
  // so does a review's suggested change, whose recommended answer "I'm away" may pick: src/shared/away.ts.)
  if ((r.choicesOnly && !FIXED_BUT_RECOMMENDED.includes(sourceOf(r))) || !RECOMMENDABLE.includes(sourceOf(r))) return []
  const count = r.options?.length ?? 0
  const valid = (i: unknown): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < count
  const first = valid(r.recommended) ? [r.recommended] : []
  const listed = Array.isArray(r.recommendedList) ? r.recommendedList.filter(valid) : []
  const all = [...new Set([...first, ...listed])]
  return all.map((index, n) => {
    const why = recommendedReason(r.recommendedReasons?.[index]) ?? (n === 0 ? recommendedReason(r.recommendedWhy) : undefined)
    return { index, ...(why ? { why } : {}) }
  })
}

// The first recommendation (what a card with a single one shows; older callers).
export function recommendationOf(
  r: Pick<AskRequest, 'source' | 'options' | 'choicesOnly' | 'recommended' | 'recommendedWhy' | 'recommendedList' | 'recommendedReasons'>
): { index: number; why?: string } | undefined {
  return recommendationsOf(r)[0]
}

// A multi answer in the agent's hands: "Picked 2 options: 1. A; 5. E". `places` are 0-based places.
export function multiAnswerText(places: readonly number[], texts: readonly string[]): string {
  const parts = places.map((p, n) => `${p + 1}. ${texts[n]}`)
  return `Picked ${places.length} option${places.length === 1 ? '' : 's'}: ${parts.join('; ')}`
}

// The same, as a small JSON line for an agent to read the list from.
export function multiAnswerJson(places: readonly number[], texts: readonly string[]): string {
  return JSON.stringify({ picked: places.map((p, n) => ({ n: p + 1, option: texts[n] })) })
}
