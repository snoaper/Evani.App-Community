// Wires "needs you" requests (askUserCore.ts) to the real chats, Threads, the
// message queue's thread relay, native notifications, the small model that
// rewrites them in plain words, and the window:
//
//   ask:update   every request (the sidebar's tags, the chat cards, Threads)
//   ask:show     a notification was clicked: show that request's card
//
// Which agent called the tool: Claude Code passes the call's tool_use id to
// in-process MCP tools (_meta "claudecode/toolUseId"), and the PreToolUse hook
// before it (activity.ts, with agent_id) says whose call that is.

import { app, BrowserWindow, Notification, shell, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Query } from '@anthropic-ai/claude-agent-sdk'
import type { ImageAttachment, Project } from '../shared/types'
import { checkImages } from '../shared/imageAttach'
import { askMaxWaitMinutes, changesRequested, sourceOf, isOrchestratorQuestion, type AskReading, type AskRequest, type AskSource } from '../shared/askUser'
import {
  ASK_TOOL_FULL_NAME,
  REWRITE_TIMEOUT_MS,
  createAskController,
  noticeClicked,
  noticeText,
  ownerAnswered,
  parseReadyRewrite,
  parseRewrite,
  READY_REWRITE_SYSTEM,
  readyRewritePrompt,
  rewriteArgs,
  relayText,
  rewritePrompt,
  toolAnswer,
  toolResultOf,
  type RaiseInput
} from './askUserCore'
import { askUserTool, setAskHandlers } from './askUserTool'
import { readReviewPicture } from './qqReviewDetailCore'
import { qqReviewDecideSchema } from '../shared/qqFindingsSchema'
import { CODEX_RUN_META } from './deviceMcpHttpCore'
import { decisionCardProblem, isApprovalCard, NATIVE_QUESTION_META, type DecisionInput } from '../shared/decisionRule'
import { noCostCardProblem, type NoCostCard } from '../shared/noCostRoute'
import { bypassAsksOf } from '../shared/bypass'
import { fillAskTemplate, type AskCardArgs } from '../shared/cardContract'
import { createCardGate, LAST_RESORT_NOTE } from './cardGateCore'
import { checkTie, tieClosed, tieOpened, unclearRoute } from './unclearRoute'
import { unclearAnsweredText, UNCLEAR_ORCHESTRATOR_WAIT_MS } from '../shared/unclearQuestion'
import * as chat from './chat'
import { getActivity, liftStopsForOwnerCard, onHookEvent, updateExternalRun } from './activity'
import { replayedCaller } from './qqCallWatchCore'
import { ownSessionWorkers } from './ownSessionWorkers'
import { onQueueUpdate, queue, threadWorking } from './queueControl'
import { deliverRecall } from './awayRecallCore'
import { recallShown } from '../shared/awayRecall'
import { findProject, getState, loadAskRequests, saveAskRequests, updateState } from './store'
import { noteCardShown, noteUserAnswer, scheduledTurn } from './completionRequestBridge'
import { awayChange, awayOf, type AwaySettings } from '../shared/away'
import { awayReturnText } from './attentionSpotsCore'
import { setHeldCardList, staleHeld } from './heldForOwnerCore'
import { runModel } from './runModel'
import { accountOf } from './accountDirs'
import { headless } from './health'
import { redactSecrets } from './secretRedact'
import { keyGetFor } from './keyFolderGate'
import { askShowsInChat, createReadyBatcher, permissionItem, readyBatchText, readyItem } from './attentionCore'
import { plainPermission } from '../shared/plainPermission'
import { cardCheckFromStudio, readyCardsForApp } from './approvalLinkCore'
import { capture, pageState } from './browser'
import { readyBrowserUrls, samePage } from '../shared/cardLinks'
import { withoutComparedPages } from '../shared/visualReview'
import { splitCardFiles } from '../shared/readyWords'
import type { CardFiles } from '../shared/cardFiles'
import { isPageFile } from './htmlServeCore'
import { gatherCardFiles, gitIgnored, probeDuration } from './cardFiles'
import { cardTargets, copyForCard, copyState, listWorktrees, locate, openCardUrl, tabPageOf } from './cardTargetCore'
import { CARD_WORDS, MORE_WORDS, type CardOpenResult, type CardTargets } from '../shared/cardTarget'
import { canOpenFile } from '../shared/cardFiles'
import { servePage } from './artifactsControl'
import { answerKept } from './artifactsCore'
import type { ArtifactOpenResult } from '../shared/artifacts'
import { READING_DIR_NAME, READING_WORDS, checkReading, openReadingPlan, pointerRefusal, readingButtonLabel, readingPointers, sweepReadingCopies, targetRefusal } from './cardReadingCore'
import { phoneFileView, phonePageView } from './phoneCardsCore'
import type { EmbedOpen } from '../shared/chatEmbeds'
import { keysFolder } from './keyFolderGate'
import { isRepeat } from './askUserCore'
import { findProjectDevServers } from './viewer'
import { findFfmpeg as findFfmpegForVideo, prepareKitVideo, resolveVideoToOpen, runLowPriority } from './kitVideoCore'
import { threadFiles } from './threadReview'
import { safetyGuideFor, safetyGuideNote, safetyLevel, sealWithSafetyKey } from './safety'
import { createLessonStore } from './awayLessonsCore'
import { lessonHeld, lessonText, type LessonScope } from '../shared/awayLessons'
import { onUpdatePendingChange, runningBuild } from './updatePending'
import { completionRequest } from './completionRequest'
import { requestInProject } from '../shared/submittedRequest'
import { promptStagesRuntime, bindPromptStageAnswers } from './promptStagesBridge'
import { onCommentAllow, ownerCardAnswered } from './ownerWordIntake'
import { onOpenCards, ownerWordFor, type OpenCard } from './ownerGrants'
import { choicesOfCard } from './ownerGrantsCore'
import { affirmativeOption } from '../shared/ownerGrant'
import { changeOf, changeProblems, changeRefusal, type CardChange } from '../shared/cardChange'
import { keepCardChange } from './cardChangeCore'
import { CHAT_EMBEDS_DIR, chatEmbedsBase } from './chatEmbedsCore'
import { ceoMarksFromLog, ceoOf } from '../shared/ceoMode'
import { appendCeoLog, readCeoLogTail } from './ceoLog'
import { askFirstRun } from './askFirstRuns'
import { ownerStoppedCaller } from './startRefusalsCore'
import { ownerHoldsAreKnown, ownerHoldsKept, ownerHoldsKnown, ownerHoldsReadFailed, ownerHoldsUnread, readInOwnerHolds, rememberOwnerHold } from './ownerHolds'
import { jobCeo } from './jobPermissionRuns'
import { heldAnswerHold, ownerOldHoldsCard } from './ownerHoldsCore'
import { publishFreeFor } from './publishSwitch'
import { syncCeoFor } from './syncJobLookup'

const MAX_CALLERS = 200

// "I'm away" lessons (src/shared/awayLessons.ts): signed like your safety settings, so only
// your own clicks in this window add them (awayLessonsCore.ts).
const lessonsFile = () => path.join(app.getPath('userData'), 'away-lessons.json')
const lessonStore = createLessonStore({
  read: () => {
    try {
      return fs.readFileSync(lessonsFile(), 'utf8')
    } catch {
      return null
    }
  },
  write: (text) => {
    fs.mkdirSync(path.dirname(lessonsFile()), { recursive: true })
    fs.writeFileSync(`${lessonsFile()}.tmp`, text)
    fs.renameSync(`${lessonsFile()}.tmp`, lessonsFile())
  },
  seal: sealWithSafetyKey,
  now: Date.now
})

// The lessons as Settings lists them: each in plain words, and why it isn't used now (if so).
function lessonsView() {
  const away = awayOf(getState().settings)
  const safety = safetyLevel()
  return {
    changedOutside: lessonStore.changedOutside(),
    lessons: lessonStore.list().map((l) => {
      const held = lessonHeld(l, { level: away.level, safety, guide: safetyGuideFor(l.projectId) })
      return { ...l, text: lessonText(l), ...(held ? { held } : {}) }
    })
  }
}

let ui: WebContents | null = null

export function setAskUi(webContents: WebContents): void {
  ui = webContents
}

function send(channel: string, ...args: unknown[]): void {
  if (ui && !ui.isDestroyed()) ui.send(channel, ...args)
}

// ---- Who called: tool_use id -> agent, from the PreToolUse hook ----

const callers = new Map<string, { projectId: string; agentId: string; input: string }>()

onHookEvent((project, event, _activity, input) => {
  if (event !== 'PreToolUse' || input?.tool_name !== ASK_TOOL_FULL_NAME || !input.tool_use_id) return
  callers.set(String(input.tool_use_id), { projectId: project.id, agentId: input.agent_id || 'orchestrator', input: JSON.stringify(input.tool_input ?? {}) })
  while (callers.size > MAX_CALLERS) callers.delete(callers.keys().next().value!)
})

function whoCalled(projectId: string, toolUseId: string | undefined, args: unknown): string {
  const byId = toolUseId ? callers.get(toolUseId) : undefined
  if (byId && byId.projectId === projectId) {
    callers.delete(toolUseId!)
    replayedCaller(projectId, toolUseId)
    return byId.agentId
  }
  // A call a taken-back helper made before a restart, asked again of this window (its hook ran in the window before):
  // its replayed conversation names it (qqCallWatchCore.ts), never the orchestrator by default.
  const replayed = replayedCaller(projectId, toolUseId)
  if (replayed) return replayed
  // No id passed: the latest call in this project with the same input.
  const wanted = JSON.stringify(args ?? {})
  const match = [...callers.entries()].reverse().find(([, c]) => c.projectId === projectId && c.input === wanted)
  if (match) {
    callers.delete(match[0])
    return match[1].agentId
  }
  return 'orchestrator'
}

// ---- Native notifications ----

const notices = new Map<string, Notification>()

export function showWindow(): void {
  const win = ui && !ui.isDestroyed() ? BrowserWindow.fromWebContents(ui) : null
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function projectName(projectId: string): string {
  return getState().projects.find((p) => p.id === projectId)?.name ?? 'A project'
}

// Always, even when Evani.App is in front showing that very chat: anything that
// waits on you gets a notification (once; repeats update the card, not this).
// Test instances (VIBEDECK_CHAT_TEST) show none: they note what would have been shown.
const testNotices: { id: string; title: string; body: string }[] = []

function notify(r: AskRequest): void {
  if (headless && process.env.VIBEDECK_CHAT_TEST === '1') testNotices.push({ id: r.id, ...noticeText(r, projectName(r.projectId)) })
  if (headless || !Notification.isSupported()) return
  // Threads ready to check aren't waiting on you: several at once make one notification.
  if (sourceOf(r) === 'ready') return readyNotices.add(r.id)
  showNotice([r.id], noticeText(r, projectName(r.projectId)))
}

// One notification for one or more items (clicking it shows the newest one's card).
function showNotice(ids: string[], text: { title: string; body: string }): void {
  for (const id of ids) notices.get(id)?.close()
  // Key-vault secrets masked (secretRedact.ts).
  const n = new Notification({ title: redactSecrets(text.title), body: redactSecrets(text.body) })
  n.on('click', () => noticeClicked(ids[ids.length - 1], { showWindow, send }))
  n.on('close', () => {
    for (const id of ids) if (notices.get(id) === n) notices.delete(id)
  })
  for (const id of ids) notices.set(id, n) // kept, or Windows may drop the click handler
  n.show()
}

const readyNotices = createReadyBatcher<string>({
  later: (ms, fn) => void setTimeout(fn, ms),
  show: (ids) => {
    const open = ids.map((id) => controller.list().find((r) => r.id === id)).filter((r): r is AskRequest => r?.state === 'pending')
    if (!open.length) return
    if (open.length === 1) return showNotice([open[0].id], noticeText(open[0], projectName(open[0].projectId)))
    showNotice(
      open.map((r) => r.id),
      readyBatchText(
        open.map((r) => r.thread),
        open.map((r) => projectName(r.projectId))
      )
    )
  }
})

// Its notification goes once nothing else it stands for is still open.
function clearNotice(id: string): void {
  const n = notices.get(id)
  notices.delete(id)
  if (n && ![...notices.values()].includes(n)) n.close()
}

// ---- The plain-words rewrite (a small model, on the project's account) ----

function rewriteSettings(): string {
  const file = path.join(app.getPath('userData'), 'ask-rewrite-settings.json')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ alwaysThinkingEnabled: false }))
  }
  return file
}

async function rewrite(original: AskRequest['original'], projectId: string, source?: AskSource, files?: CardFiles) {
  const project = findProject(projectId)
  const ready = source === 'ready' // a thread to check: what to try, not a question
  const args = ready ? rewriteArgs(rewriteSettings(), READY_REWRITE_SYSTEM) : rewriteArgs(rewriteSettings())
  // A thread to check names only what the user can open, watch or listen to (never its logs or code).
  const prompt = ready ? readyRewritePrompt(original, splitCardFiles(files).shown ?? undefined) : rewritePrompt(original, files)
  const raw = await runModel({ kind: 'Question in plain words', args, cwd: project.path, timeoutMs: REWRITE_TIMEOUT_MS, input: prompt, account: accountOf(project), projectId })
  const result = JSON.parse(raw)
  if (result.is_error) throw new Error(String(result.result || 'Claude reported an error'))
  return ready ? parseReadyRewrite(String(result.result ?? ''), original) : parseRewrite(String(result.result ?? ''), original)
}

// ---- "What to check": the files on this computer a card points at ----
// A finished thread (ready / report): the files its report names, then what it
// made. A thread's ask_user question: what it names, and what it made if the
// question is about looking at or listening to something. The orchestrator: only
// what it names. (The rules: cardFiles.ts.)

const ABOUT_LOOKING = /\b(listen|hear|watch|look|see|view|preview|open|play|check|compare|review|which (one|version|take|design|image|picture|logo|video|song))\b/i

async function cardOutputs(r: AskRequest): Promise<CardFiles | null> {
  const project = findProject(r.projectId)
  const source = sourceOf(r)
  const texts = [r.original.question, r.original.reason, ...(r.original.options ?? []), r.original.context]
  const run = r.agentId === 'orchestrator' ? undefined : getActivity(r.projectId).runs.find((x) => x.id === r.agentId)
  const finished = source === 'ready' || source === 'report'
  const attribution = !!run && (finished || (source === 'ask' && ABOUT_LOOKING.test(`${r.original.question} ${r.original.reason}`)))
  const scan = run ? await threadFiles(project, run).catch(() => null) : null
  // The whole report (the card keeps only its start, and the list of files is often at the end).
  if (scan?.report && finished) texts.push(scan.report)
  // A helper that worked in its own copy of the project (a git worktree): its change is there, not in the
  // project folder yet, so the card's files are looked up there while it lasts (cardTargetCore.ts).
  const writes = attribution ? (scan?.writes ?? []).map((w) => w.path) : []
  const worktrees = writes.length ? await listWorktrees(project.path) : []
  const copy = writes.length ? copyForCard(project.path, writes, [], worktrees) : null
  const root = copy && (await copyState(copy, worktrees)) === 'live' ? copy : project.path
  // Pages the card compares before and after aren't listed again (src/shared/visualReview.ts).
  const found = await gatherCardFiles({
    root,
    texts,
    writes: attribution ? scan?.writes : undefined,
    named: attribution ? scan?.named : undefined,
    since: run?.startedAt,
    attribution,
    codeFallback: source === 'ready',
    probe: probeDuration,
    ignored: (rels) => gitIgnored(root, rels)
  })
  const shown = withoutComparedPages(found, r.visual) ?? null
  return shown && copy ? { ...shown, copy } : shown
}

// ---- Where a card's files are now, on show and on every click (src/shared/cardTarget.ts) ----

async function targetsOf(r: AskRequest): Promise<CardTargets | null> {
  if (!r.outputs?.files.length) return null
  const project = findProject(r.projectId)
  const copy = r.outputs.copy ?? null
  return cardTargets({ projectPath: project.path, copy, worktrees: copy ? await listWorktrees(project.path) : [], rels: r.outputs.files.map((f) => f.path), folder: r.outputs.folder })
}

// The card's file (or folder) where it is now: the helper's copy while it lasts, else the project folder.
// Gone from both: the card's plain words, never a bare "Not found".
async function cardLocate(projectId: string, rel: string, want: 'file' | 'dir') {
  const card = cardListed(projectId, rel, want === 'dir')
  if (!card) throw new Error(want === 'dir' ? "That folder isn't on a card." : "That file isn't on a card.")
  const project = findProject(card.projectId)
  const copy = card.outputs?.copy ?? null
  const live = !!copy && (await copyState(copy, await listWorktrees(project.path))) === 'live'
  const at = await locate(project.path, copy, live, rel, want)
  if (!at.full || !at.root) throw new Error(want === 'dir' ? CARD_WORDS.folderMissing : CARD_WORDS.missingOne)
  return { project, at: { where: at.where, full: at.full, root: at.root } }
}

// "Open in Browser tab" on a card's page: served from where it is now. A page that is one of Evani.App's
// tabs only works inside its tab, so the card is told which tab instead of a page that can't work.
export async function openCardPage(projectId: string, rel: string): Promise<CardOpenResult> {
  try {
    const { project, at } = await cardLocate(projectId, rel, 'file')
    const tab = await tabPageOf(at.full)
    if (tab) return { ok: false, state: 'tab-page', message: at.where === 'copy' ? `${CARD_WORDS.tabPage(tab.name)} ${MORE_WORDS.tabPageCopy}` : CARD_WORDS.tabPage(tab.name), tab }
    const r = await servePage(at.full, at.where === 'copy' ? at.root : project.path)
    return { ok: true, url: r.url, where: at.where, ...(at.where === 'copy' ? { note: CARD_WORDS.copyLive } : {}) }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return { ok: false, state: message === CARD_WORDS.missingOne ? 'missing' : 'error', message }
  }
}

// The card's own files: what may be opened, shown or played from it (nothing else in the project).
function cardListed(projectId: string, rel: string, folder = false): AskRequest | undefined {
  const want = rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()
  return controller.list().find(
    (r) =>
      r.projectId === projectId &&
      !!r.outputs &&
      (folder
        ? r.outputs.folder.toLowerCase() === want || r.outputs.files.some((f) => f.folder.toLowerCase() === want)
        : r.outputs.files.some((f) => f.path.toLowerCase() === want))
  )
}

// ---- ASK-19: the reading a decision depends on (src/main/cardReadingCore.ts) ----

const readingBase = () => path.join(app.getPath('userData'), READING_DIR_NAME)

// Checked when the card is made: the reading it attaches must open in Evani.App now (and is kept), and a card whose
// words point at reading outside it must attach it. A refusal's words (null: the card may be made, with `reading`).
async function readingForCard(project: Project, agentId: string, args: Record<string, unknown>): Promise<{ refuse: string } | { reading?: AskReading }> {
  if (args.reading !== undefined) {
    const checked = await checkReading(args.reading, {
      projectPath: project.path,
      worktrees: await listWorktrees(project.path).catch(() => [] as string[]),
      keptBase: readingBase(),
      blocked: [keysFolder(), app.getPath('userData')],
      now: Date.now
    })
    return checked.ok ? { reading: checked.reading } : { refuse: targetRefusal(checked.why) }
  }
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : '')) : [])
  const pointers = readingPointers([args.question, args.reason, args.impact_if_unanswered, args.action, ...list(args.options), ...list(args.option_descriptions)].map((v) => (typeof v === 'string' ? v : '')))
  if (!pointers.length) return {}
  // Asking an open card again: the reading it already carries stays (its button never goes while it is open).
  const question = typeof args.question === 'string' ? args.question : ''
  const open = controller.list().some((r) => r.state === 'pending' && r.projectId === project.id && r.agentId === agentId && !!r.reading && isRepeat(r.original, { question } as AskRequest['original']))
  return open ? {} : { refuse: pointerRefusal(pointers) }
}

// ---- ASK-22: an update or deploy approval says what changes and shows its before and after (src/shared/cardChange.ts) ----

// Checked when the card is made: an update or deploy approval without its "what changes" line and a before and after is
// refused with what to add; one with them gets its Before and After kept as one viewer of the chat (cardChangeCore.ts).
async function changeForCard(project: Project, args: Record<string, unknown>): Promise<{ refuse: string } | { change?: CardChange }> {
  const problems = changeProblems(args)
  if (problems.length) return { refuse: changeRefusal(problems) }
  const change = changeOf(args)
  if (!change) return {}
  const kept = await keepCardChange(chatEmbedsBase() ?? path.join(app.getPath('userData'), CHAT_EMBEDS_DIR), project, change, { keysFolders: [keysFolder()].filter(Boolean) })
  return kept.ok ? { change: kept.change } : { refuse: `No card was created. ${kept.message}` }
}

// A report's decision card (attention.ts, the restate loop): its before and after kept for the chat's viewer before it
// is raised. Its block already passed, so it can't be sent back here: a picture that can't be kept leaves the two lines.
export async function withKeptChange<T extends { projectId: string; change?: CardChange }>(item: T): Promise<T> {
  const change = item.change
  if (!change || change.embed) return item
  try {
    const project = findProject(item.projectId)
    const base = chatEmbedsBase() ?? path.join(app.getPath('userData'), CHAT_EMBEDS_DIR)
    const o = { keysFolders: [keysFolder()].filter(Boolean) }
    let kept = await keepCardChange(base, project, change, o)
    if (!kept.ok && change.before.text && change.after.text) kept = await keepCardChange(base, project, { ...change, before: { text: change.before.text }, after: { text: change.after.text } }, o)
    return kept.ok ? { ...item, change: kept.change } : item
  } catch {
    return item
  }
}

// Told once a minute at most per card: the owner pressed Open and it failed.
const readingToldAt = new Map<string, number>()
function tellReadingFailed(r: AskRequest, why: string): void {
  const now = Date.now()
  if (now - (readingToldAt.get(r.id) ?? 0) < 60_000) return
  readingToldAt.set(r.id, now)
  const text =
    `The owner pressed "${readingButtonLabel(r.reading!.name)}" on your card "${r.original.question}" (ask_user ${r.id}) and it could not be opened${why ? ` (${why})` : ''}. ` +
    'Attach a reading Evani.App can open and ask the same question again, so the card updates (see ASK-19).'
  const toOrchestrator = () => void queue.send(r.projectId, text, [], 'steer')
  if (r.agentId === 'orchestrator') return toOrchestrator()
  void queue.sendToThread(r.projectId, r.agentId, text, 'steer', [], false).catch(toOrchestrator)
}

export async function openReading(askId: string): Promise<ArtifactOpenResult> {
  const r = controller.list().find((x) => x.id === askId)
  if (!r?.reading) return { action: 'error', message: `${READING_WORDS.failed} The card has nothing to open.` }
  const fail = (why: string): ArtifactOpenResult => {
    tellReadingFailed(r, why)
    return { action: 'error', message: `${READING_WORDS.failed} ${why}`.trim() }
  }
  try {
    const project = findProject(r.projectId)
    const step = await openReadingPlan(r.reading, { projectPath: project.path, keptBase: readingBase() })
    const deps = { openPath: (f: string) => shell.openPath(f), servePage: async (f: string, root: string) => (await servePage(f, root)).url }
    let result: ArtifactOpenResult | null
    switch (step.how) {
      case 'url':
        return { action: 'browser', url: step.url }
      case 'original-file':
        result = await answerKept({ file: step.full, root: project.path }, path.basename(step.full), deps)
        break
      case 'kept':
        result = await answerKept({ file: step.file, root: step.root }, step.name, deps)
        break
      default:
        return fail(step.message)
    }
    if (!result) return fail('Evani.App could not read it.')
    if (result.action === 'error') return fail(result.message)
    return result
  } catch (e) {
    return fail((e as Error).message)
  }
}

// The card's reading on the paired phone (asks.reading): its own content, phone-sized, never opened on the PC
// (src/main/phoneCardsCore.ts). A reading that can't be shown says so on the phone; its maker is told as on the PC.
export async function phoneReading(askId: string): Promise<EmbedOpen> {
  const r = controller.list().find((x) => x.id === askId)
  if (!r?.reading) return { action: 'error', message: `${READING_WORDS.failed} The card has nothing to open.` }
  try {
    const project = findProject(r.projectId)
    const step = await openReadingPlan(r.reading, { projectPath: project.path, keptBase: readingBase() })
    const view =
      step.how === 'url'
        ? await phonePageView(step.url, r.reading.name)
        : step.how === 'original-file'
          ? await phoneFileView(step.full, path.basename(step.full))
          : step.how === 'kept'
            ? await phoneFileView(step.file, step.name)
            : ({ action: 'error', message: `${READING_WORDS.failed} ${step.message}`.trim() } as EmbedOpen)
    if (view.action === 'error' || view.action === 'gone') tellReadingFailed(r, view.message)
    return view
  } catch (e) {
    tellReadingFailed(r, (e as Error).message)
    return { action: 'error', message: READING_WORDS.failed }
  }
}

// An X post card's picture on the paired phone (asks.picture): the post's own media file, as the PC card shows it.
export async function phoneCardPicture(askId: string, index: number): Promise<EmbedOpen> {
  const r = controller.list().find((x) => x.id === askId)
  const file = r?.xpost?.paths?.[index]
  if (!r || !file) return { action: 'gone', message: 'This picture is no longer available.' }
  return phoneFileView(file, path.basename(file))
}

// The file behind a card's reading or X post picture, found exactly as the two calls above find it, for the parts of a
// big one (card.media, src/shared/phoneMedia.ts): null when the card has none any more.
export async function phoneCardFile(askId: string, picture?: number): Promise<{ file: string; name: string } | null> {
  const r = controller.list().find((x) => x.id === askId)
  if (!r) return null
  if (picture !== undefined) {
    const file = r.xpost?.paths?.[picture]
    return file ? { file, name: path.basename(file) } : null
  }
  if (!r.reading) return null
  const step = await openReadingPlan(r.reading, { projectPath: findProject(r.projectId).path, keptBase: readingBase() })
  return step.how === 'original-file' ? { file: step.full, name: path.basename(step.full) } : step.how === 'kept' ? { file: step.file, name: step.name } : null
}

// Can the card's Open <name> still open something (the original, or the copy kept when the card was made)? Asked when the
// card is shown and again on click; nothing is opened and nobody is told. A gone document greys the button out.
export async function readingStatus(askId: string): Promise<{ ok: true } | { ok: false; why: string }> {
  const r = controller.list().find((x) => x.id === askId)
  if (!r?.reading) return { ok: false, why: 'The card has nothing to open.' }
  try {
    const step = await openReadingPlan(r.reading, { projectPath: findProject(r.projectId).path, keptBase: readingBase() })
    return step.how === 'error' ? { ok: false, why: step.message } : { ok: true }
  } catch (e) {
    return { ok: false, why: (e as Error).message }
  }
}

// Copies no card in the list names any more go (the list keeps answered cards a week).
let readingSweptAt = 0
function sweepReadings(list: AskRequest[]): void {
  const now = Date.now()
  if (now - readingSweptAt < 10 * 60_000) return
  readingSweptAt = now
  const keep = new Set(list.map((r) => r.reading?.keptId).filter((x): x is string => !!x))
  void sweepReadingCopies(readingBase(), keep, now).catch(() => undefined)
}

// ---- The cards in each project's chat ----

const posted = new Set<string>()

// Which items get a card in the chat too (attentionCore.ts askShowsInChat): not a waiting
// permission question, a Prior art pick or a confirmed brief, whose own cards are already there.
const FYI_SHOWN_MS = 6 * 3600_000
const showsInChat = (r: AskRequest) => sourceOf(r) !== 'failed' && !isOrchestratorQuestion(r) && askShowsInChat(r, Date.now(), FYI_SHOWN_MS)

function postCards(list: AskRequest[], projectId?: string): void {
  for (const r of list) {
    if (!showsInChat(r) || (projectId ? r.projectId !== projectId : posted.has(r.id))) continue
    if (!chat.chatStatus(r.projectId).open) continue
    chat.postItem(r.projectId, { kind: 'ask', id: `ask-${r.id}`, askId: r.id })
    posted.add(r.id)
  }
}

// ---- The controller ----

// Told of every change of the list (research.ts: an answer on the same report closes its card).
const listWatchers: ((list: AskRequest[]) => void)[] = []
export const onAskList = (fn: (list: AskRequest[]) => void) => void listWatchers.push(fn)

interface CallToken {
  projectId: string
  query: Query | null
  // A Codex worker run's call (codexSharedTools.ts): it doesn't come through the orchestrator's session,
  // so it is live while its own request is open (the run is still waiting for the answer).
  open?: () => boolean
}

// ASK-17: the orchestrator's cards tied to one helper question (ask_user's request_id). Once shown, the question's
// wait stops (it is with the user now); once closed, the card's own answer goes back word for word: the user's
// own answer with their header, or what closed it. Only that card counts; an answer on any other card unlocks nothing.
const tiedSeen = new Set<string>()
const tiedDone = new Set<string>()
function watchTiedCards(list: AskRequest[]): void {
  for (const r of list) {
    if (!r.forRequest || r.agentId !== 'orchestrator' || tiedDone.has(r.id)) continue
    if (r.state === 'pending') {
      if (!tiedSeen.has(r.id)) {
        tiedSeen.add(r.id)
        tieOpened(r.projectId, r.forRequest, r.id)
      }
      continue
    }
    tiedDone.add(r.id)
    tieClosed(r.projectId, r.forRequest, r.id, { owner: ownerAnswered(r), tool: toolAnswer(r).text, relay: relayText(r) })
  }
}

// A job typed in CEO mode on the owner's other PC that runs here, its helpers and its turn (syncJobLookup.ts).
function syncCeo(projectId: string, agentId: string | undefined): boolean {
  return !!syncCeoFor(projectId, agentId, (id) => getActivity(projectId).runs.find((r) => r.id === id)?.submittedRequest?.submissionId)
}

const controller = createAskController({
  bindPromptStage: (r, input) => {
    if (input.prompt_stage && !promptStagesRuntime()) throw Error('Parent stages are not available yet.')
    promptStagesRuntime()?.bindAsk(r, input)
  },
  // Retain old conversational cards as history, with no pending decision or
  // away-mode action. Their questions remain in the original chat replies.
  load: () => loadAskRequests().map(r => isOrchestratorQuestion(r) && r.state === 'pending' ? { ...r, state: 'resolved' as const, blocking: false } : r),
  save: saveAskRequests,
  emit: (list) => {
    watchTiedCards(list)
    sweepReadings(list)
    promptStagesRuntime()?.answers(list)
    list = withCompletionRequests(list.filter(r => !isOrchestratorQuestion(r)))
    postCards(list)
    send('ask:update', list)
    for (const fn of listWatchers) {
      try {
        fn(list)
      } catch (e) {
        console.warn(`A needs-you watcher failed: ${(e as Error).message}`)
      }
    }
  },
  now: Date.now,
  newId: randomUUID,
  threadTitle: (projectId, agentId) =>
    agentId === 'orchestrator' ? 'Orchestrator' : getActivity(projectId).runs.find((r) => r.id === agentId)?.task || 'A thread',
  maxWaitMs: () => askMaxWaitMinutes(getState().settings) * 60_000,
  later: (ms, fn) => {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  },
  rewrite,
  outputs: cardOutputs,
  notify,
  clearNotice,
  // `owner`: the owner's own answer on a card (askUserCore.ts ownerAnswered): it carries their last word.
  sendToThread: async (projectId, agentId, text, images, owner) => {
    await queue.sendToThread(projectId, agentId, text, 'steer', images ?? [], false, owner)
  },
  sendToOrchestrator: async (projectId, text, images, owner) => {
    if (!chat.chatStatus(projectId).open) await chat.openChat(findProject(projectId))
    await queue.submit(projectId, text, images ?? [], 'steer', owner ? { byYou: true, owner } : {})
  },
  // "Recall & apply new answer" (OWN-14): the owner's new answer goes to the job that asked. To the orchestrator as one
  // message of Evani.App's own (`auto`: it never counts as his answer to another open question), to a helper as one
  // `recall` thread message (queue.ts: its live session, its session resumed, or a fresh helper). His own click, so no
  // pause holds it (`byYou`); never with the owner header (`owner` stays unset), so it is read as no approval.
  recall: (projectId, agentId, text, images, answer) =>
    deliverRecall(
      {
        working: (p, a) => (a === 'orchestrator' ? chat.chatStatus(p).busy : threadWorking(p, a)),
        toOrchestrator: async (p, words, pictures) => {
          if (!chat.chatStatus(p).open) await chat.openChat(findProject(p))
          await queue.submit(p, words, pictures, 'steer', { byYou: true, as: { auto: true, shown: recallShown(answer) } })
        },
        toThread: (p, a, words, pictures, id) => queue.sendToThread(p, a, words, 'steer', pictures, true, undefined, { recall: true, id }),
        newId: randomUUID
      },
      { projectId, agentId, text, images }
    ),
  // The same job the worker-start guard checks (workerAccount.ts), so "attached" means the same to both.
  userAnswered: (r) => { noteUserAnswer(r.projectId, findProject(r.projectId).activeWorkerModelJob, r.original.question, r.answer ?? '', r.id) },
  // The request the orchestrator's turn was on when its card was shown: the owner's answer files its work there.
  cardShown: (r) => { noteCardShown(r.projectId, r.id, findProject(r.projectId).activeWorkerModelJob) },
  // CEO mode (M2): a hold he gives by answering any card ("Not yet" on a release, "hold it") is kept for good.
  ownerHeld: (r) => {
    const hold = heldAnswerHold({ ...r, source: r.source ?? 'ask' }, r.answer)
    if (hold) rememberOwnerHold({ projectId: r.projectId, at: r.answeredAt ?? Date.now(), text: hold.text, question: r.original?.question, force: hold.force })
  },
  // Stage 6 T4: the owner's own answer is their word ("Yes" to "Should I publish the castle?" approves exactly that).
  ownerAnswered: (r) => {
    ownerCardAnswered(r.projectId, r.agentId, r.original.question, r.answer ?? '', { phone: r.answeredOn === 'phone', cardId: r.id })
    // The owner's own answer saying to carry on a thread that was stopped: its stop is lifted (src/shared/ownerStopLift.ts).
    liftStopsForOwnerCard(r.projectId, { cardId: r.id, agentId: r.agentId, question: [r.original.question, r.original.reason, r.original.context].filter(Boolean).join(' \n'), answer: r.answer ?? '', askedAt: r.createdAt })
  },
  working: (projectId, agentId) => {
    const status = chat.chatStatus(projectId)
    if (agentId === 'orchestrator') return status.busy
    return status.connected && getActivity(projectId).runs.some((r) => r.id === agentId && !r.endedAt)
  },
  holding: () => queue.isHeld(),
  act: async (r, images) => {
    const action = actions.get(sourceOf(r))
    if (!action) throw new Error("Evani.App can't act on this one.")
    return action(r, images)
  },
  // The call came through the orchestrator that's running now (not one stopped or restarted since).
  isLive: (token) => {
    const t = token as CallToken | undefined
    if (t?.open) return t.open()
    return !!t?.query && chat.chatQuery(t.projectId) === t.query
  },
  log: (message) => console.warn(message),
  away: () => awayOf(getState().settings),
  // Which permission requests may be allowed while you're away, and your safety guide (safety.ts).
  safety: () => safetyLevel(),
  safetyGuideNote: (projectId) => safetyGuideNote(projectId),
  stale: (r) => (getState().projects.some((p) => p.id === r.projectId) ? null : 'its project was removed'),
  // What you taught it (awayLessons.ts): never used past your safety level or guide.
  lessons: () => lessonStore.list(),
  safetyGuide: (projectId) => safetyGuideFor(projectId),
  // A scheduled run (ASK-16): the orchestrator's turn a schedule opened, or a helper started in one.
  scheduledRun: (projectId, agentId) =>
    agentId === 'orchestrator' ? scheduledTurn(projectId)?.name : getActivity(projectId).runs.find((r) => r.id === agentId)?.scheduled,
  addLesson: (lesson) => void lessonStore.add(lesson),
  projectName: (projectId) => getState().projects.find((p) => p.id === projectId)?.name ?? 'this project',
  // EVANI AI decides what would have been left to the agent's judgement (tessDecider.ts); if she can't, it waits for you.
  tessDecide: async (r, plan, away) =>
    (await import('./tessDecider')).decideWithTess(r, plan, away, { list: () => controller.list(), lessons: () => lessonStore.list() }),
  // An answer that needs something true first (a paid model's Approve: enough credits; modelUse.ts).
  check: (r, option) => {
    const fn = answerChecks.get(sourceOf(r))
    return fn ? fn(r, option) : null
  },
  // CEO mode (OWN-13, src/shared/ceoMode.ts): the project's switch, read live; each decision goes to the CEO log too.
  // Or for one asker only: a job typed in CEO mode on the owner's other PC (same Evani account) that runs here, its
  // helpers and its turn (syncJobLookup.ts; docs/sync-with.md). Its CEO decisions are logged like any other.
  ceo: (projectId, agentId) => ceoOf(getState().projects.find((p) => p.id === projectId)) ?? (syncCeo(projectId, agentId) ? { on: true as const, since: 0 } : null),
  // A helper's job keeps the mode it was requested in (OWN-13, jobPermissionRuns.ts): CEO mode decides its cards only
  // when that job was requested in CEO mode, here or (a synced job) on the owner's other PC.
  ceoJob: (projectId, agentId) => (syncCeo(projectId, agentId) ? 'on' : jobCeo(projectId, agentId)),
  ceoLog: appendCeoLog,
  // The breaker's count survives a restart: the last hour's decisions from the CEO log (N1).
  ceoSeed: () => ceoMarksFromLog(readCeoLogTail(), Date.now()),
  // The owner's own: a job he switched to ask-first mode (SAFE-29), a helper he stopped (ORCH-30), his pause of the
  // project (or a usage pause) or of the thread. CEO mode decides none of their cards.
  ceoAgent: (projectId, agentId) => {
    const run = agentId && agentId !== 'orchestrator' ? getActivity(projectId).runs.find((x) => x.id === agentId) : undefined
    return { askFirst: askFirstRun(projectId, agentId), stopped: !!run && ownerStoppedCaller([run], agentId), paused: queue.isHeld(projectId) || !!run?.paused }
  },
  // His own holds, kept for good (ownerHolds.ts; see OWN-13). Unreadable (null): it holds.
  ceoOwnerHolds: (projectId) => {
    const holds = ownerHoldsKnown(projectId)
    return holds === null ? null : holds.length > 0
  },
  // His kept holds' words, known or not yet (M5): a card about the same thing as one of them waits for him.
  ceoOwnerHoldTexts: (projectId) => ownerHoldsKept(projectId),
  // His publish switch (ASK-25, publishSwitch.ts): recorded only; CEO mode publishes whatever it says (OWN-13).
  ceoPublishFree: (projectId, agentId) => publishFreeFor(projectId, agentId)
})

// CEO mode on in a project whose holds aren't known yet (the third review's M4): the holds he gave in his earlier
// messages there (the saved chat, his own answered cards) are kept, and they hold. Only when some were found is he
// shown the card that lets him lift them with his own click (the owner's design, 2026-11-19: CEO mode doesn't ask him
// about anything but money, so no card asks about holds that were never found).
// `forJob`: one job was put in CEO mode (the message box's per-job pick, or its thread's switch) while the project's
// switch is off: his holds are read in the same way, so that job's publishing follows them exactly as with the switch.
function askAboutOldHolds(projectId: string, switchedOn = false, forJob = false): void {
  try {
    const project = getState().projects.find((p) => p.id === projectId)
    const ceo = ceoOf(project) ?? (forJob ? { on: true as const, since: Date.now() } : null)
    if (!project || !ceo) return
    if (ownerHoldsAreKnown(projectId)) {
      // Known already: each time he switches CEO mode on while it keeps holds of his here, the card lets him lift them
      // with his own click (the fourth review's M2; never at start-up, so it doesn't nag).
      const kept = ownerHoldsKept(projectId) ?? []
      if (switchedOn && kept.length) raiseAttention(ownerOldHoldsCard(projectId, project.name, kept, ceo.since || Date.now(), true))
      return
    }
    // His saved chat and his own answered cards (ownerHolds.ts readInOwnerHolds): a damaged or unreadable saved chat
    // leaves his holds unknown (MF5).
    readInOwnerHolds(projectId, controller.list())
    const kept = ownerHoldsKept(projectId) ?? []
    // Holds found, or his earlier messages couldn't be read: the card lets him say with his own click whether any
    // hold still stands; until he does, publishing here waits for him.
    if (kept.length || ownerHoldsUnread(projectId)) raiseAttention(ownerOldHoldsCard(projectId, project.name, kept, ceo.since || Date.now()))
  } catch (e) {
    console.warn(`Asking about the owner's earlier holds failed: ${(e as Error).message}`)
    // The read-in itself failed: his holds there count as unknown (holding), never as none (MF5).
    try {
      ownerHoldsReadFailed(projectId)
    } catch {
      // ownerHoldsKnown reads an unreadable store as holding anyway.
    }
  }
}

// CEO mode switched on: the cards already waiting in that project are decided now (what it may decide).
chat.onCeoChange((projectId, on) => {
  if (on) askAboutOldHolds(projectId, true)
  if (on) void controller.ceoDecide().catch((e) => console.warn(`Deciding in CEO mode failed: ${(e as Error).message}`))
})
// One job put in CEO mode on its own (OWN-13, per job): his holds read in as above when they aren't known yet (no card
// for holds already known: a per-job pick happens often), and its cards already waiting are decided by CEO mode's gate
// (which reads each card's job: other jobs' cards are untouched).
chat.onJobCeo((projectId) => {
  askAboutOldHolds(projectId, false, true)
  void controller.ceoDecide().catch((e) => console.warn(`Deciding in CEO mode failed: ${(e as Error).message}`))
})
// CEO mode already on when Evani.App starts (switched on before this update): the same question, once.
{
  const t = setTimeout(() => {
    try {
      for (const p of getState().projects) if (ceoOf(p)) askAboutOldHolds(p.id)
    } catch (e) {
      console.warn(`Asking about the owner's earlier holds failed: ${(e as Error).message}`)
    }
  }, 5_000)
  t.unref?.()
}

// Stage 6 T4: an approval word in a needs-you card's own Comment box is its one plain Yes (Allow, Approve, Publish …),
// when the card has exactly one; else nothing (the comment goes as a message, as today).
onCommentAllow('ask', async (_projectId, id) => {
  const r = controller.list().find((x) => x.id === id && x.state === 'pending')
  if (!r) return false
  const option = affirmativeOption(r.original.options ?? r.options ?? [])
  if (option === null) return false
  await controller.answer(id, { option })
  return true
})

// Checks run before an answer from `source` is taken (a reason it can't be taken yet, or null).
type AnswerCheck = (r: AskRequest, option: number | undefined) => Promise<string | null> | string | null
const answerChecks = new Map<AskSource, AnswerCheck>()
export function onAttentionCheck(source: Exclude<AskSource, 'ask'>, check: AnswerCheck): void {
  answerChecks.set(source, check)
}

// "I'm away" (src/shared/away.ts): look now and then for questions whose lane timeout has passed.
const AWAY_CHECK_MS = 30_000
setInterval(() => void controller.autoDecide().catch((e) => console.warn(`Deciding while away failed: ${(e as Error).message}`)), AWAY_CHECK_MS).unref?.()

export const awaySettings = (): AwaySettings => awayOf(getState().settings)

// Change "I'm away" (the sidebar switch, Settings, the Burn mode dialog): saved straight away.
export function setAway(change: unknown): AwaySettings {
  const was = awaySettings()
  let next = was
  updateState((s) => {
    next = awayChange(awayOf(s.settings), change, Date.now())
    s.settings.away = next
  })
  send('away:update', next)
  // You're back: one notification saying what was decided for you and what still waits (click: "While you were away").
  if (was.on && !next.on) {
    const text = awayReturnText(controller.list())
    if (text) showAwayNotice(text)
    // Held work left over a day (ORCH-33): its cards come up again now that you're back.
    const stale = new Set(staleHeld(controller.list(), Date.now()).map((r) => r.id))
    if (stale.size) controller.remind((r) => stale.has(r.id))
  }
  return next
}

// The id the window knows this notice by (askStore.showAsk opens the summary for it).
export const AWAY_SUMMARY_ID = 'away-summary'

function showAwayNotice(text: { title: string; body: string }): void {
  if (headless && process.env.VIBEDECK_CHAT_TEST === '1') testNotices.push({ id: AWAY_SUMMARY_ID, ...text })
  if (headless || !Notification.isSupported()) return
  showNotice([AWAY_SUMMARY_ID], text)
}

const cardGate = createCardGate({
  now: Date.now,
  // The step the fixed card's Skip option names: the agent's blocked or active plan milestone.
  planOf: (projectId, agentId) => getActivity(projectId).runs.find((r) => r.id === agentId)?.plan?.milestones
})

setAskHandlers({
  call: async (project: Project, given: unknown, extra: any) => {
    // The card template filled in (an action builds the "Allow <action>?" question; askUserTool.ts does it too).
    let args: unknown = given && typeof given === 'object' ? fillAskTemplate(given as AskCardArgs) : given
    const toolUseId = typeof extra?._meta?.['claudecode/toolUseId'] === 'string' ? extra._meta['claudecode/toolUseId'] : undefined
    const claimed = extra?._meta?.[CODEX_RUN_META]
    if ((args as any)?.prompt_stage && !(typeof claimed === 'string' && getActivity(project.id).runs.some(r => r.id === claimed)) && (!toolUseId || callers.get(toolUseId)?.projectId !== project.id)) return { content: [{ type: 'text', text: 'A concept decision requires an authenticated worker call.' }], isError: true }
    const agentId = typeof claimed === 'string' && getActivity(project.id).runs.some(r => r.id === claimed) ? claimed : whoCalled(project.id, toolUseId, args)
    // The OpenAI orchestrator's own native questions (codexChat.ts) come marked and already carry their choices.
    const native = agentId === 'orchestrator' && extra?._meta?.[NATIVE_QUESTION_META] === true && Array.isArray((args as any)?.options) && (args as any).options.length >= 2
    // The orchestrator's Yes/No rule's problem, counted by the card gate below (two unclear cards end in a card).
    let decisionProblem: string | null = null
    // ASK-17: the orchestrator's card for one helper question (request_id): checked here, kept on the card, and only
    // that card's answer goes back to the helper (watchTiedCards). Anyone else's request_id is left out.
    let forRequest: string | undefined
    if (args && typeof args === 'object' && 'request_id' in args) {
      const { request_id: given, ...rest } = args as { request_id?: unknown }
      args = rest
      const id = typeof given === 'string' ? given.trim() : ''
      if (agentId === 'orchestrator' && id) {
        const why = checkTie(project.id, id)
        if (why === undefined) return { content: [{ type: 'text', text: 'No card was created: no helper question Evani.App passed to you has that request_id.' }], isError: true }
        if (why) return { content: [{ type: 'text', text: `No card was created. ${why}` }], isError: true }
        forRequest = id
      }
    }
    // ASK-27 (the owner, 2026-11-20: "only ask when it costs money"): a card whose every way forward is free (or
    // free against waiting) is never shown; the asker is told to take the route and say so in one line. Every agent, every
    // project. The owner's own "ask before publishing" switch and ask-first mode still keep their cards (noCostRoute.ts).
    const bypass = chat.jobPermissionMode(project.id, agentId) === 'bypassPermissions'
    if ((!native || bypass) && args && typeof args === 'object') {
      const free = noCostCardProblem(args as NoCostCard, { bypass, askPublish: bypassAsksOf(getState().settings).publish, askFirst: !!askFirstRun(project.id, agentId) })
      if (free) return { content: [{ type: 'text', text: free }], ...(!bypass ? { isError: true } : {}) }
    }
    // ASK-19: what the owner must read to choose opens from the card, or the card isn't made (the caller is told what to do).
    let reading: AskReading | undefined
    if (!native && args && typeof args === 'object' && !(args as any).prompt_stage) {
      const { reading: _given, ...rest } = args as Record<string, unknown>
      const verdict = await readingForCard(project, agentId, args as Record<string, unknown>)
      if ('refuse' in verdict) return { content: [{ type: 'text', text: verdict.refuse }], isError: true }
      reading = verdict.reading
      args = rest
    }
    // ASK-22: an update or deploy approval says what changes, with its before and after, or the card isn't made.
    let change: CardChange | undefined
    if (!native && args && typeof args === 'object' && !(args as any).prompt_stage) {
      const verdict = await changeForCard(project, args as Record<string, unknown>)
      if ('refuse' in verdict) return { content: [{ type: 'text', text: verdict.refuse }], isError: true }
      change = verdict.change
    }
    if (agentId === 'orchestrator') {
      // Ordinary conversation stays in the chat; a decision (choices to pick, or an approval) is a card,
      // with a Yes and a No that each say what happens (src/shared/decisionRule.ts).
      const check = native ? { problem: null, conversational: false } : decisionCardProblem((args ?? {}) as DecisionInput)
      if (check.conversational) return { content: [{ type: 'text', text: 'Ask ordinary conversation in your normal chat reply and wait for their next message; no card was created. To ask the user to choose or approve something, call ask_user with the choices as options.' }] }
      decisionProblem = check.problem
      // An approval never runs ahead of its answer: the call always waits for it.
      if (!native && isApprovalCard((args ?? {}) as DecisionInput)) args = { ...(args as object), wait: true }
    }
    // Every new card says what it asks, what each option does and which one is recommended
    // (src/main/cardGateCore.ts): an unclear one is refused once with what to fix; a second unclear one is
    // repaired by Evani.App from the agent's own question (ASK-18), never swapped for a card about the unclear
    // card. A short fact after the question moves into the reason.
    let gate: { cardRules?: boolean; context?: string; note?: string } = {}
    if (!native && !(args as any)?.prompt_stage) {
      const verdict = cardGate.check(project.id, agentId, (args ?? {}) as AskCardArgs & { wait?: unknown }, decisionProblem ? [decisionProblem] : [])
      if (verdict.kind === 'refuse') return { content: [{ type: 'text', text: verdict.text }], isError: true }
      if (verdict.kind === 'fallback') {
        args = verdict.args
        gate = { cardRules: true, context: verdict.context, note: verdict.note }
        // ASK-17: a helper's still-unclear question goes to its orchestrator first, as a worker request in its name
        // (its words marked as data). The orchestrator answers it, drops it, or asks the owner one clear card of its
        // own; an approval it may only reword or drop. The owner gets the repaired card (ASK-18) only when no orchestrator
        // takes it within UNCLEAR_ORCHESTRATOR_WAIT_MS (none running, paused, no answer) or the helper has ended.
        const route = verdict.orchestrator ? unclearRoute() : null
        if (verdict.orchestrator && route) {
          const routed = await route(project.id, agentId, verdict.orchestrator.text, { approval: verdict.orchestrator.approval, waitMs: UNCLEAR_ORCHESTRATOR_WAIT_MS, signal: extra?.signal }).catch(() => ({ kind: 'none' as const, why: 'ended' as const }))
          if (routed.kind === 'answered') return { content: [{ type: 'text', text: unclearAnsweredText(routed.text, verdict.orchestrator.approval, routed.owner) }] }
          if (routed.why === 'cancelled') return { content: [{ type: 'text', text: 'Cancelled.' }], isError: true }
          // Evani.App is pausing or restarting: the question isn't settled, and no card goes to the user meanwhile.
          if (routed.why === 'released') return { content: [{ type: 'text', text: 'Evani.App is pausing or restarting, so your question was not settled and no card was shown. If you still need it after the restart, ask again.' }], isError: true }
          args = verdict.orchestrator.lastResort
          gate = { cardRules: true, context: verdict.context, note: LAST_RESORT_NOTE }
        }
      } else {
        args = verdict.args
        gate = { cardRules: true }
      }
    } else if (decisionProblem) return { content: [{ type: 'text', text: `No card was created. ${decisionProblem}` }], isError: true }
    const codexRun = typeof extra?._meta?.[CODEX_RUN_META] === 'string'
    // A Claude Code helper in a session of its own (workerAccount.ts, threadDirect.ts) doesn't call through the orchestrator's
    // chat either: its call is live while that session runs and the call is open, whatever the orchestrator's chat does
    // meanwhile (found by the hidden-copy smoke, Stage 6 T11b: with no orchestrator chat, its card answer was "Cancelled.").
    const ownSession = !codexRun && agentId !== 'orchestrator' && ownSessionWorkers(project.id).includes(agentId)
    const token: CallToken = codexRun
      ? { projectId: project.id, query: null, open: () => !extra?.signal?.aborted }
      : ownSession
        ? { projectId: project.id, query: null, open: () => !extra?.signal?.aborted && ownSessionWorkers(project.id).includes(agentId) }
        : { projectId: project.id, query: chat.chatQuery(project.id) }
    const reply = await controller.ask({ projectId: project.id, agentId, token, signal: extra?.signal, ...(gate.cardRules ? { cardRules: true } : {}), ...(gate.context ? { context: gate.context } : {}), ...(forRequest ? { forRequest } : {}), ...(reading ? { reading } : {}), ...(change ? { change } : {}) }, args)
    // Pictures you sent with your answer go back as image blocks, before its words.
    return toolResultOf(gate.note && !reply.isError ? { ...reply, text: `${gate.note} ${reply.text}` } : reply)
  },
  releaseAll: (projectIds, why) => controller.releaseAll(projectIds, why)
})
bindPromptStageAnswers(() => controller.list())

// ---- Evani.App's own "needs you" items (attention.ts) ----

// `images`: pictures you attached to your answer (a 'ready' card's Needs changes).
type Action = (r: AskRequest, images?: ImageAttachment[]) => Promise<AskRequest['delivery'] | void> | AskRequest['delivery'] | void
const actions = new Map<AskSource, Action>()

// What answering (or dismissing) an item from `source` does.
export function onAttentionAnswer(source: Exclude<AskSource, 'ask'>, action: Action): void {
  actions.set(source, action)
}
// The review dialog's one final send (QQ-19): who puts the approved changes in the asking thread (qqLoopControl.ts).
type ReviewDeliver = Parameters<typeof controller.reviewSend>[1]
let reviewDeliver: ReviewDeliver | undefined
export function onReviewSend(deliver: ReviewDeliver): void {
  reviewDeliver = deliver
}
export const raiseAttention = (input: RaiseInput) => {
  if (isOrchestratorQuestion(input)) return null
  const r = controller.raise(input)
  if (r) settleByOwnerWord(r)
  return r
}

// Stage 6 T4 (ownerGrants.ts): a needs-you card whose Yes the owner's own typed message already named (the library's
// Publish card after "publish the castle to the library", a mail card after "send the email to Bob") is settled at once
// with that Yes, as their own answer ("by your message at 14:02"): it does exactly what the card's Yes does, nothing
// wider. tools.ownerWord on only; shadow notes it; any doubt leaves the card for the owner.
function ownerWordChoices(r: AskRequest): ReturnType<typeof choicesOfCard> {
  if (r.state !== 'pending') return []
  const options = r.original.options ?? r.options ?? []
  const facts = { source: sourceOf(r), ...(r.key ? { key: r.key } : {}), agentId: r.agentId, original: { ...r.original, options }, ...(r.evani ? { evani: r.evani } : {}) }
  return choicesOfCard(facts, affirmativeOption(options))
}
const answerByOwnerWord = (r: AskRequest, option: number) =>
  setTimeout(() => void controller.answer(r.id, { option }).catch((e) => console.warn(`The owner's word couldn't settle a card: ${(e as Error).message}`)), 0)
function settleByOwnerWord(r: AskRequest): void {
  try {
    for (const c of ownerWordChoices(r)) {
      const said = ownerWordFor(r.projectId, c.asAgent ?? r.agentId, c.tool, {}, { claim: c.claim })
      if (!said) continue
      answerByOwnerWord(r, c.option)
      return
    }
  } catch (e) {
    console.warn(`The owner's word check failed (the card stays): ${(e as Error).message}`)
  }
}
// A needs-you card already showing when the owner's message names its Yes ("publish it" after the Publish card came up):
// settled the same way (ownerGrants.ts settleOpen, only the new message's grants, only while the owner's word drives).
onOpenCards((projectId) => {
  const out: OpenCard[] = []
  for (const r of controller.list()) {
    if (r.projectId !== projectId || r.state !== 'pending') continue
    let done = false
    for (const c of ownerWordChoices(r)) {
      out.push({
        agentId: c.asAgent ?? r.agentId,
        tool: c.tool,
        input: {},
        claim: c.claim,
        settle: () => {
          if (done) return
          done = true
          answerByOwnerWord(r, c.option)
        }
      })
    }
  }
  return out
})

// App Studio's review of an app was decided: the app's waiting 'ready to check' cards take the same answer,
// handled there (nothing more is sent to a thread; approvalLinkCore.ts). Looks good only marks it verified.
export async function answerReadyCardsFromStudio(projectId: string, appId: string, status: 'approved' | 'changes' | 'rejected', comment?: string): Promise<number> {
  const check = cardCheckFromStudio(status, comment)
  let answered = 0
  for (const r of readyCardsForApp(controller.list(), projectId, appId)) {
    try {
      const checked = await controller.checkReady(r.id, check)
      if (checked.check?.verdict === 'changes') updateExternalRun(r.projectId, r.agentId, { sentBack: true })
      answered++
    } catch (e) {
      console.warn(`Answering a ready card from App Studio failed: ${(e as Error).message}`)
    }
  }
  return answered
}
export const settleAttention = (match: (r: AskRequest) => boolean, why: string) => controller.settle(match, why)
// Show waiting cards to the owner again, notified once more (a held card left a day: heldForOwnerCore.ts).
export const remindAttention = (match: (r: AskRequest) => boolean) => controller.remind(match)
// An agent's own open cards the user no longer wants (they archived its thread): closed with no answer.
export const closeAsks = (match: (r: AskRequest) => boolean, why: string, waitText: string) => controller.closeAsks(match, why, waitText)
export const changesDone = (projectId: string, agentId: string) => controller.changesDone(projectId, agentId)
// Stop, then Remove (stopWork.ts): its questions, cards and sidebar tags go entirely; Undo brings them back.
export const removeAsks = (match: (r: AskRequest) => boolean) => controller.remove(match)
export const restoreAsks = (items: AskRequest[]) => controller.restore(items)

// "Check after restart" ready cards come back once the running Evani.App has their change
// (after Restart & update, or a window update): checked whenever the update state is known.
onUpdatePendingChange(() => {
  const builtAt = Date.parse(runningBuild()?.builtAt ?? '')
  if (Number.isFinite(builtAt)) controller.backAfterRestart(builtAt)
})

// A recalled answer's message moved in the thread queue (OWN-14: a restart that failed became a new job, a wait
// cleared): its decision's record says what it became.
onQueueUpdate((projectId, q) => {
  if (q.threads.some((m) => m.recall)) controller.recallFollow(projectId, q)
})

// A chat opened (e.g. after a restart): the cards of its questions still waiting.
chat.onChatOpened((projectId) => {
  const list = askRequests()
  postCards(list, projectId)
  send('ask:update', list)
})
// ...and those cards stay in a long chat that's trimmed (src/shared/chatWindow.ts).
chat.keepChatItems((item) => item.kind === 'ask' && controller.list().some((r) => r.id === item.askId && (showsInChat(r) || changesRequested(r))))

function withCompletionRequests(list: AskRequest[]): AskRequest[] {
  return list.map((r) => {
    if (sourceOf(r) !== 'ready') return r
    try {
      if (r.submittedRequest) return requestInProject(r.submittedRequest, r.projectId, findProject(r.projectId).path) ? r : { ...r, submittedRequest: undefined }
      const submittedRequest = completionRequest(r.projectId, getActivity(r.projectId).runs.find((w) => w.id === r.agentId))
      return submittedRequest ? { ...r, submittedRequest } : r
    } catch { return r }
  })
}
export const askRequests = () => withCompletionRequests(controller.list().filter(r => !isOrchestratorQuestion(r)))
// The orchestrator's turn lists held cards still open (ORCH-33): it reads them through this, with nothing to load.
setHeldCardList(() => controller.list())
// A paired phone's answer (remoteApiCore.ts checks it's a plain question of a project it can see): the card's own answer path.
export const answerAskFromPhone = (id: string, value: { text?: string; option?: number; options?: number[] }) => controller.answer(id, { ...value, from: 'phone' })
// ...and its Dismiss, and a ready card's Looks good / Needs changes (words only: no screenshot, no pictures), the same as
// the card's own buttons (the ask:dismiss and ask:check handlers below). remoteApiCore.ts has checked the card's kind first.
export const dismissAskFromPhone = (id: string) => controller.dismiss(id)
// The notification list's "opened" mark (shared/noticeList.ts): from a tag click here, or a phone's bell (remoteApiCore.ts).
export const markNoticed = (ids?: string[]) => controller.markNoticed(ids)
export async function checkAskFromPhone(id: string, value: { verdict: 'good' | 'changes'; feedback?: string }): Promise<void> {
  const r = controller.list().find((x) => x.id === id)
  if (!r) throw new Error('That card is gone.')
  const checked = await controller.checkReady(r.id, { verdict: value.verdict, feedback: value.feedback })
  // Sent back: "Start with the cheapest worker that fits" moves the next try up a step (src/shared/rightSize.ts).
  if (checked.check?.verdict === 'changes') updateExternalRun(r.projectId, r.agentId, { sentBack: true })
}
export const pendingAsks = (projectId?: string) => controller.pending(projectId).filter(r => sourceOf(r) !== 'failed')

// ---- A screenshot of the Browser tab for "Needs changes" ----
// Only if the project's Browser tab shows the card's page (the same site). It's
// saved where the thread can open it (it gets the file's path); kept a week.

const SHOT_KEEP_MS = 7 * 24 * 3600_000

async function checkScreenshot(r: AskRequest): Promise<{ screenshot?: string; shotUrl?: string; noShot?: string }> {
  const page = pageState(r.projectId).url
  if (!page) return { noShot: "The Browser tab isn't open, so no screenshot was sent." }
  const urls = readyBrowserUrls(r)
  if (!samePage(page, urls)) return { noShot: "The Browser tab shows another page, so no screenshot was sent." }
  const shot = await capture(r.projectId).catch(() => null)
  if (!shot?.png) return { noShot: "The Browser tab's page couldn't be captured, so no screenshot was sent." }
  return saveCheckShot(r, shot.png, page)
}

// `shown`: the page it shows, or what it is ("the Compare before & after view...").
function saveCheckShot(r: AskRequest, png: string, shown: string): { screenshot: string; shotUrl: string } {
  const dir = path.join(app.getPath('userData'), 'check-shots')
  fs.mkdirSync(dir, { recursive: true })
  try {
    const now = Date.now()
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name)
      if (now - fs.statSync(file).mtimeMs > SHOT_KEEP_MS) fs.rmSync(file, { force: true })
    }
  } catch {
    // Old ones stay a little longer.
  }
  const file = path.join(dir, `${r.id}-${Date.now()}.png`)
  fs.writeFileSync(file, Buffer.from(png, 'base64'))
  return { screenshot: file, shotUrl: shown }
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerAskUser(handle: Handle): void {
  handle('ask:list', askRequests)
  handle('ask:answer', async (id: string, value: { text?: string; option?: number; options?: number[]; images?: unknown }) => {
    const images = checkImages(value?.images)
    await controller.answer(String(id), {
      text: typeof value?.text === 'string' ? value.text : undefined,
      option: typeof value?.option === 'number' ? value.option : undefined,
      ...(Array.isArray(value?.options) ? { options: value.options.map(Number) } : {}),
      ...(images.length ? { images } : {})
    })
    return askRequests()
  })
  // "I'm away": the setting, and what was decided while you were away.
  handle('away:get', () => awaySettings())
  handle('away:set', (change: unknown) => setAway(change))
  handle('away:seen', (ids?: unknown) => {
    controller.markSeen(Array.isArray(ids) ? ids.map(String) : undefined)
    return askRequests()
  })
  // A row of the notification list was opened (a tag here); the phone's bell makes the same mark.
  handle('ask:noticed', (ids?: unknown) => {
    controller.markNoticed(Array.isArray(ids) ? ids.map(String) : undefined)
    return askRequests()
  })
  // The Threads tab's Answer button: a waiting request's own card, put back in its chat if the chat lost it
  // (it was raised while the chat was closed, or trimmed away). Posting by the card's id replaces in place, so a
  // card that is already there stays where it is. Same card, same answer path: nothing is answered here.
  // One picture of a review card's full view (ReviewDetailDialog.tsx): read from the card's own saved list by its place in
  // it, never from a path the page names; a picture that isn't on disk says "missing" ("wasn't captured").
  handle('ask:reviewPicture', (id: unknown, index: unknown) => readReviewPicture(controller.list().find((x) => x.id === String(id))?.reviewDetail, Number(index)))
  // The review dialog's Apply change / Keep current (null: taken back) on findings by their keys, saved as made, on this card
  // and its round's other waiting cards (QQ-19). Returns the card's decisions. Sends nothing to any helper.
  handle('ask:reviewDecide', (input: unknown) => {
    const p = qqReviewDecideSchema.safeParse(input)
    if (!p.success) throw new Error('That decision could not be read.')
    return controller.reviewDecide(p.data.id, p.data.keys, p.data.choice)
  })
  // The review dialog's one final button: every decision made, the approved changes go to the helper together (the batch is
  // rebuilt from the card's saved decisions, askUserCore.ts reviewSend); the round's cards settle. Returns what was sent.
  handle('ask:reviewSend', async (id: unknown) => {
    const deliver = reviewDeliver
    const sent = await controller.reviewSend(String(id), (r, view, decisions) => {
      if (!deliver) throw new Error("Changes can't be sent right now.")
      return deliver(r, view, decisions)
    })
    return sent
  })
  handle('ask:ensureCard', async (id: unknown) => {
    const r = controller.list().find((x) => x.id === String(id))
    if (!r || r.state !== 'pending' || !showsInChat(r)) return false
    if (!chat.chatStatus(r.projectId).open) await chat.openChat(findProject(r.projectId))
    chat.postItem(r.projectId, { kind: 'ask', id: `ask-${r.id}`, askId: r.id })
    return true
  })
  // "Answer differently": your own words to whoever asked.
  handle('away:followUp', async (id: string, text: string, images?: unknown) => {
    await controller.followUp(String(id), String(text ?? ''), checkImages(images))
    return askRequests()
  })
  // "Recall & apply new answer" (OWN-14): another of the original choices, or your own instruction, to the job that asked.
  // Only this window's own clicks reach here (index.ts handle): no agent, tool or EVANI AI can change an answer.
  handle('away:recall', async (id: string, input: unknown, images?: unknown) => {
    const value = (input && typeof input === 'object' ? input : {}) as { option?: unknown; text?: unknown }
    await controller.recall(String(id), { ...(typeof value.option === 'number' ? { option: value.option } : {}), ...(typeof value.text === 'string' ? { text: value.text } : {}) }, checkImages(images))
    return askRequests()
  })
  // "Right call" / "I'd have done it differently": feedback only, never a lesson by itself.
  handle('away:feedback', (id: string, input: unknown) => {
    controller.feedback(String(id), (input && typeof input === 'object' ? input : {}) as Record<string, unknown>)
    return askRequests()
  })
  // Your Yes (this project or all projects), or "Just this once" (null), to the lesson offer.
  // Only this window's own clicks reach here (index.ts handle): no agent, tool or EVANI AI can teach.
  handle('away:teach', (id: string, scope: unknown) => {
    controller.teach(String(id), scope === 'project' || scope === 'all' ? (scope as LessonScope) : null, randomUUID())
    return askRequests()
  })
  handle('away:lessons', () => {
    lessonStore.reload()
    return lessonsView()
  })
  handle('away:forgetLesson', (id: string) => {
    lessonStore.remove(String(id))
    return lessonsView()
  })
  handle('ask:dismiss', async (id: string) => {
    await controller.dismiss(String(id))
    return askRequests()
  })
  // A thread's work, checked: Looks good, or Needs changes (with a screenshot of the Browser tab if asked).
  handle('ask:check', async (id: string, value: { verdict?: unknown; feedback?: unknown; screenshot?: unknown; png?: unknown; images?: unknown }) => {
    const r = controller.list().find((x) => x.id === String(id))
    const verdict = value?.verdict === 'good' ? 'good' : value?.verdict === 'changes' ? 'changes' : null
    if (!r || !verdict) throw new Error('That card is gone.')
    const feedback = typeof value?.feedback === 'string' ? value.feedback : undefined
    // A picture from Compare before & after (marked up), or the Browser tab's.
    const png = typeof value?.png === 'string' && value.png.length < 16 * 1024 * 1024 && /^[A-Za-z0-9+/=]+$/.test(value.png) ? value.png : null
    const shot = verdict !== 'changes' ? {} : png ? saveCheckShot(r, png, 'the Compare before & after view (before on the left, after on the right; changed words highlighted, maybe marked up)') : value?.screenshot === true ? await checkScreenshot(r) : {}
    const images = verdict === 'changes' ? checkImages(value?.images) : []
    const checked = await controller.checkReady(r.id, { verdict, feedback, ...shot, ...(images.length ? { images } : {}) })
    // Sent back: "Start with the cheapest worker that fits" moves the next try up a step (src/shared/rightSize.ts).
    if (checked.check?.verdict === 'changes') updateExternalRun(r.projectId, r.agentId, { sentBack: true })
    return askRequests()
  })
  // "Check after restart": the card waits, and comes back once the running Evani.App has the change.
  handle('ask:later', (id: string) => {
    controller.laterReady(String(id))
    return askRequests()
  })
  // "What to check": only files a card lists, inside the project (cardFiles.ts checks the path).
  handle('cardfiles:open', async (projectId: string, rel: string) => {
    const project = findProject(String(projectId))
    // A web page never goes to the system browser as file:// (it comes up blank: modules and
    // fetch fail there). The window opens it in the Browser tab through cardfiles:page instead.
    if (isPageFile(String(rel))) throw new Error('Web pages open in the Browser tab (served from this computer), not with the computer’s own app.')
    const { at } = await cardLocate(project.id, String(rel), 'file')
    if (!canOpenFile(at.full)) throw new Error('This kind of file is only shown in its folder, never opened.')
    const error = await shell.openPath(at.full)
    if (error) throw new Error(error)
  })
  // The run video on a report card: a saved MP4 + poster in the project, opened with the system's player.
  handle('kitvideo:prepare', async (projectId: string, dir: string, file: string, seconds: number | null) => {
    const project = findProject(String(projectId))
    return prepareKitVideo(project.path, String(dir ?? ''), String(file ?? ''), { run: runLowPriority, findFfmpeg: findFfmpegForVideo, probe: probeDuration }, typeof seconds === 'number' ? seconds : null)
  })
  handle('kitvideo:open', async (projectId: string, rel: string) => {
    const project = findProject(String(projectId))
    const error = await shell.openPath(await resolveVideoToOpen(project.path, String(rel ?? '')))
    if (error) throw new Error(error)
  })
  handle('cardfiles:reveal', async (projectId: string, rel: string) => {
    const project = findProject(String(projectId))
    shell.showItemInFolder((await cardLocate(project.id, String(rel), 'file')).at.full)
  })
  handle('cardfiles:folder', async (projectId: string, rel: string) => {
    const project = findProject(String(projectId))
    const error = await shell.openPath((await cardLocate(project.id, String(rel ?? ''), 'dir')).at.full)
    if (error) throw new Error(error)
  })
  // Where the card's files are now (asked when the card is shown, and again on each click).
  handle('cardfiles:targets', async (askId: string) => {
    const r = controller.list().find((x) => x.id === String(askId))
    return r ? targetsOf(r) : null
  })
  handle('cardfiles:page', (projectId: string, rel: string) => openCardPage(String(projectId), String(rel ?? '')))
  // ASK-19: a decision card's "Open <name>": the original while it is there, else Evani.App's own copy. A failure is
  // plain words on the card, and the card's maker is told.
  handle('ask:openReading', (askId: string) => openReading(String(askId ?? '')))
  handle('ask:readingStatus', (askId: string) => readingStatus(String(askId ?? '')))
  handle('ask:readingFailed', (askId: string, why: string) => {
    const r = controller.list().find((x) => x.id === String(askId ?? ''))
    if (r?.reading) tellReadingFailed(r, typeof why === 'string' ? why.slice(0, 300) : '')
  })
  // A preview address on a card: open it, serve it again if it was Evani.App's own and stopped, or say it stopped.
  handle('cardurl:open', async (projectId: string, url: string) => {
    const project = findProject(String(projectId))
    return openCardUrl(String(url ?? ''), {
      serve: async (file, root) => (await servePage(file, root)).url,
      running: async () => {
        let at = ''
        try {
          at = new URL(String(url)).port
        } catch {
          /* no port */
        }
        const up = (await findProjectDevServers(project.id)).find((d) => d.running && String(d.port) !== at)
        return up ? `http://127.0.0.1:${up.port}/` : null
      }
    })
  })
}

// ---- Test instances only (headless, VIBEDECK_CHAT_TEST=1): a handle for scripts/chat-perf-live.mjs ----
if (headless && process.env.VIBEDECK_CHAT_TEST === '1') {
  const editAnswers: { file: string; allowed: boolean }[] = []
  const keyAnswers: { tool: string; allowed: boolean }[] = []
  ;(globalThis as any).__vibedeckAskTest = {
    // A question for you in a project's chat (its card), returning the request id.
    raise: (projectId: string, question: string) =>
      raiseAttention({ source: 'question', key: `chat-test-${Date.now()}`, projectId, agentId: 'orchestrator', original: { question, reason: 'A test.', impact: 'Nothing.' } })?.id ?? null,
    // A real ask_user call as an orchestrator makes it (several options, multi, several recommendations), for
    // scripts/multipick-ui-check.mjs. It doesn't wait; the card is the only effect.
    ask: (projectId: string, input: unknown) => {
      void controller.ask({ projectId, agentId: 'orchestrator', token: {} }, input)
      return true
    },
    // The "May Evani use another?" card and its "which work should pause" list exactly as bundleFallback.ts
    // raises them, from made-up figures, for scripts/bundle-card-ui-check.mjs. Cards only: no record is
    // behind them, so answering them changes nothing.
    bundleCards: async (projectId: string, demo: { reason: string; targets: import('./bundleFallbackCore').BundleTarget[]; extras: import('./bundleFallbackCore').BundleExtra[]; plan: { label: string; limit: string; needed: number }; jobs: import('./bundleFallbackCore').PausableJob[] }) => {
      const m = await import('./bundleFallback')
      const card = raiseAttention(m.bundleCardInput({ id: 'demo', project: projectId, targets: demo.targets, extras: demo.extras }, demo.reason))?.id ?? null
      const pick = raiseAttention(m.makeRoomCardInput({ id: 'demo', project: projectId }, demo.plan, demo.jobs))?.id ?? null
      return { card, pick }
    },
    // A thread ready to check (attentionCore.ts readyItem), and the running build moving on
    // past it (as after Restart & update), for scripts/readycards-ui-check.mjs.
    raiseReady: (t: Parameters<typeof readyItem>[0]) => raiseAttention(readyItem(t))?.id ?? null,
    backAfterRestart: (builtAt: number) => controller.backAfterRestart(builtAt).map((r) => r.id),
    // An Allow card and its "needs you" item as canUseTool makes them, from a made-up step, for
    // scripts/permission-card-ui-check.mjs. Posts the chat card and raises the item only: nothing is allowed or run.
    permissionCard: (projectId: string, step: { tool: string; input?: unknown; thread?: string }) => {
      const project = findProject(projectId)
      const plain = plainPermission({ ...step, projectName: project.name, projectPath: project.path })
      const itemId = `perm-test-${Date.now()}`
      chat.postItem(projectId, { kind: 'permission', id: itemId, label: plain.label, detail: plain.consequence ?? '', raw: plain.raw, ...(plain.consequence ? { consequence: plain.consequence } : {}), ...(plain.who ? { who: plain.who } : {}) })
      raiseAttention(permissionItem({ projectId, itemId, agentId: 'orchestrator', label: plain.label, detail: plain.consequence ?? (plain.who ? `From ${plain.who}.` : '') }))
      return { itemId, plain }
    },
    // A made-up file edit asking as canUseTool asks it (chat.ts testEditAsk), for scripts/foldergrant-ui-check.mjs:
    // its card (or, under a folder you allowed, the plain line); the answers its buttons gave, in order.
    editAsk: (projectId: string, step: { tool: string; input: { file_path?: string } }) => {
      const asked = chat.testEditAsk(projectId, step.tool, step.input)
      asked?.then((allowed) => editAnswers.push({ file: String(step.input?.file_path ?? ''), allowed }))
      return !!asked
    },
    editAnswers: () => editAnswers.slice(),
    // A made-up step asking as canUseTool asks it for your keys folder (chat.ts testKeyAsk), for
    // scripts/keyfolder-ui-check.mjs: its key card; the answers its buttons gave, in order.
    keyAsk: (projectId: string, step: { tool: string; input: unknown }) => {
      const asked = chat.testKeyAsk(projectId, step.tool, step.input)
      asked?.then((allowed) => keyAnswers.push({ tool: step.tool, allowed }))
      return !!asked
    },
    keyAnswers: () => keyAnswers.slice(),
    // key_get as the tool runs it (keyFolderGate.ts keyGetFor), for scripts/keyuse-ui-check.mjs: its card
    // when the project doesn't use that key freely; whether a value came back and whether it was this one.
    keyGet: async (projectId: string, name: string, expect: string) => {
      const r = await keyGetFor(projectId, name)
      return r.ok ? { ok: true, same: r.value === expect } : { ok: false, message: r.message }
    },
    // A made-up chat item, as it is (scripts/message-time-check.mjs).
    postItem: (projectId: string, item: Parameters<typeof chat.postItem>[1]) => chat.postItem(projectId, item),
    // Any item as attention.ts would raise it (scripts/waitcard-ui-check.mjs: a QQloop card, a leftover waiting card).
    raiseRaw: (input: RaiseInput) => raiseAttention(input)?.id ?? null,
    // The notifications that would have been shown, and every item (scripts/needsyou-ui-check.mjs).
    notices: () => testNotices.slice(),
    list: () => controller.list(),
    // ask_user exactly as the tool runs it (every check, ASK-19's reading included), for scripts/card-reading-check.mjs:
    // the tool's reply words and whether it was refused. A card that waits for its answer (an approval) is up after a
    // few seconds: the call is left waiting and "waiting" comes back.
    toolCall: async (projectId: string, input: unknown) => {
      const call = (askUserTool(findProject(projectId)).handler(input as any, {}) as Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>).then((r) => ({ text: r.content.map((c) => (c.type === 'text' ? c.text : '')).join(' '), isError: !!r.isError }))
      return Promise.race([call, new Promise<{ text: string; isError: boolean }>((resolve) => setTimeout(() => resolve({ text: 'waiting for the answer', isError: false }), 4000))])
    },
    openReading: (askId: string) => openReading(askId),
    // An App Studio build that ended (attentionSpots.ts raiseBuild), for the heads-up and failure cards.
    raiseBuild: async (b: Parameters<typeof import('./attentionSpots').raiseBuild>[0]) => {
      ;(await import('./attentionSpots')).raiseBuild(b)
      return true
    },
    // "I'm away" on or off, as the sidebar switch does (the return notice shows when it goes off).
    setAway: (change: unknown) => setAway(change),
    // Something decided for you while you were away, as if the timer had passed (for the summary and its notice).
    fakeAuto: (id: string, plan?: boolean) => {
      const r = controller.list().find((x) => x.id === id)
      if (!r) return false
      r.auto = { action: 'continue', risk: 'low', riskWhy: 'a test', level: 'most', choice: plan ? 'Approved the plan (a reading step, your safety level allows it)' : 'Allow', reason: 'A test.', waitedMinutes: 10, at: Date.now(), ...(plan ? { plan: true } : {}) }
      r.decidedBy = 'auto'
      send('ask:update', controller.list())
      return true
    }
  }
}
