// Wires "Research first" (researchCore.ts, src/shared/research.ts) to the real
// hooks, chats, queue, files and window:
//
//   hooks                 the orchestrator's Agent call to the research worker, the
//                         worker starting, and its last message when it stops
//   research:choose       "Use this approach" / "Build fresh" on a Prior art card
//   research:ask          a question or challenge on a card (picks nothing)
//   research:sources      the go-to sources (Settings > Chat & agents > Research first)
//   research:setSources   saves the list for every project, or one project's own
//
// The card's answer goes through the queue (queue.ts), never the Vibe prompt
// engineer: it's already a decision.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DEFAULT_SOURCE_TOPICS, RESEARCHER, RESEARCH_DIR, cardIsOpen, cleanSourceTopics, isInfoCard, researchPurposeOf, useChoice, type PriorArtChoice, type ReuseMode, type ResearchSourcesView } from '../shared/research'
import { createResearchController, relayAs, researchNoteStepCaller, RESEARCH_SAVE_TOOL, waitingForPicksText, type StoredPriorArt } from './researchCore'
import { onResearchNoteStep } from './workflowTool'
import { requestById } from './completionRequestBridge'
import { getActivity, handleHook, onHookEvent, updateExternalRun } from './activity'
import { gitLog } from './git'
import { setResearchDesk } from './researchResolveTool'
import * as chat from './chat'
import { queue } from './queueControl'
import { findProject, getState, updateState } from './store'
import { askRequests, awaySettings, onAskList, onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import { researchChoiceOf, researchItem, researchKey } from './attentionCore'
import { checkImages } from '../shared/imageAttach'
import { awayPickedRecommended } from '../shared/away'
import { promptStagesRuntime } from './promptStagesBridge'
import { choiceIndexes } from '../shared/research'
import { researchCallerFor, researchLandedFor } from './taskFlagToggle'

// How often open cards are checked against finished work and commits (tidyResearchCards).
const SWEEP_MS = 5 * 60_000

const cardsFile = () => path.join(app.getPath('userData'), 'research-cards.json')

function load(): StoredPriorArt[] {
  try {
    const saved = JSON.parse(fs.readFileSync(cardsFile(), 'utf8'))
    return Array.isArray(saved?.cards) ? saved.cards : []
  } catch {
    return []
  }
}

function save(cards: StoredPriorArt[]): void {
  fs.mkdirSync(path.dirname(cardsFile()), { recursive: true })
  const temp = `${cardsFile()}.tmp`
  fs.writeFileSync(temp, JSON.stringify({ version: 1, cards }))
  fs.renameSync(temp, cardsFile())
}

// A new file (never overwriting an earlier report): name.md, then name-2.md, …
function writeReport(projectPath: string, relFile: string, content: string): string {
  const full = path.join(projectPath, relFile)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  const ext = path.extname(full)
  const stem = full.slice(0, -ext.length)
  for (let n = 1; n < 100; n++) {
    const target = n === 1 ? full : `${stem}-${n}${ext}`
    try {
      fs.writeFileSync(target, content, { flag: 'wx' })
      return path.relative(projectPath, target).replace(/\\/g, '/')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  throw new Error('Too many reports with that name today.')
}

// Write over a report this app saved itself (a research worker's research_save copy): only a .md file
// directly in the project's research folder, never anywhere else.
function overwriteReport(projectPath: string, relFile: string, content: string): void {
  const folder = path.resolve(projectPath, RESEARCH_DIR)
  const full = path.resolve(projectPath, relFile)
  if (path.dirname(full) !== folder || path.extname(full).toLowerCase() !== '.md') throw new Error('Reports are saved only in the research folder.')
  fs.writeFileSync(full, content)
}

// A card's findings as a request stage's choices (option ids are the card's 0-based places). A report
// with no findings still offers Build fresh, so its card can always be answered.
const stageOptions = (card: StoredPriorArt) => {
  const list = card.report.findings.map((f, i) => ({ id: String(i), text: `${f.title}\n${f.url}\n${f.what}\n${f.borrow}\nLicence: ${f.licence}` }))
  return list.length ? list : [{ id: 'fresh', text: 'Build fresh' }]
}
const stageDecision = (choice: PriorArtChoice) => ({ kind: choice.kind === 'use' ? 'selected' as const : 'fresh' as const, ids: choice.kind === 'use' ? choiceIndexes(choice).map(String) : [] })

const controller = createResearchController({
  parentProposal(card, workerId) {
    const runtime = promptStagesRuntime(), origin = runtime?.origin(card.projectId, workerId)
    if (!runtime || !origin || runtime.stages.get(origin).confirmation.research !== 'requested') return
    card.parentRequest = origin
    if (!card.file) return
    try {
      runtime.proposal(card.projectId, workerId, 'research', card.id, card.file, stageOptions(card))
    } catch {
      // Its researcher isn't counted as one of the request's tasks here (filed on another row): the
      // report is attached as a saved report instead, so the owner's pick on this card still counts.
      runtime.adoptResearch(origin, card.id, card.file, stageOptions(card))
    }
  },
  parentChoice(card, choice) {
    if (!card.parentRequest && !card.linked?.length) return
    const runtime = promptStagesRuntime()
    const { kind, ids } = stageDecision(choice)
    // Further requests the same report was attached to: each takes the pick (one already settled another way is left as it is).
    for (const r of card.linked ?? []) {
      try { runtime?.decide(r, 'research', card.id, kind, ids, []) } catch (e) { console.warn(`Passing the research pick to a linked request failed: ${(e as Error).message}`) }
    }
    if (!card.parentRequest) return
    // Its request's choice was already made on another card: this pick just goes to the orchestrator.
    if (runtime?.researchSettledFor(card.parentRequest, card.id)) return
    if (!runtime || !runtime.decide(card.parentRequest, 'research', card.id, kind, ids, [])) throw Error('The parent research evidence changed or is unavailable. A worker must prepare a current card.')
  },
  parentDismiss(card) {
    if (!card.parentRequest && !card.linked?.length) return
    const runtime = promptStagesRuntime()
    for (const r of card.linked ?? []) {
      try { runtime?.decide(r, 'research', card.id, 'dismissed', [], []) } catch (e) { console.warn(`Passing the dismissal to a linked request failed: ${(e as Error).message}`) }
    }
    if (!card.parentRequest) return
    // Its request's choice was already made on another card: nothing left to settle.
    if (runtime?.researchSettledFor(card.parentRequest, card.id)) return
    if (!runtime || !runtime.decide(card.parentRequest, 'research', card.id, 'dismissed', [], [])) throw Error('The parent research evidence changed or is unavailable. A worker must prepare a current card.')
  },
  parentAttach(card, request) {
    const runtime = promptStagesRuntime()
    if (!runtime || !card.file) return false
    runtime.adoptResearch(request, card.id, card.file, stageOptions(card))
    if (!card.choice) return true
    // Answered already (by the owner): that pick is this request's research choice.
    if (card.chosenBy === 'app') return false
    const { kind, ids } = stageDecision(card.choice)
    return runtime.decide(request, 'research', card.id, kind, ids, [])
  },
  researchWaiting: (projectId) => promptStagesRuntime()?.researchWaiting(projectId) ?? [],
  parentSettled: (card) => !!card.parentRequest && !!promptStagesRuntime()?.researchSettledFor(card.parentRequest, card.id),
  requestOf: (projectId, agentId) => promptStagesRuntime()?.origin(projectId, agentId),
  readReport(projectPath, relFile) {
    const folder = path.resolve(projectPath, RESEARCH_DIR), full = path.resolve(projectPath, relFile)
    if (path.dirname(full) !== folder || path.extname(full).toLowerCase() !== '.md') return undefined
    try { return fs.readFileSync(full, 'utf8').slice(0, 200_000) } catch { return undefined }
  },
  onPickNeeded: (card) => raiseAttention(researchItem({ projectId: card.projectId, cardId: card.id, topic: card.report.topic, findings: card.report.findings.map((f) => f.title), top: !!card.report.ranked })),
  load,
  save,
  projectPath: (projectId) => getState().projects.find((p) => p.id === projectId)?.path,
  writeReport,
  overwriteReport,
  post: (projectId, item, after) => chat.postItem(projectId, item, after),
  anchors: (projectId) => chat.chatAnchors(projectId),
  arrange: (projectId, place) => chat.arrangeItems(projectId, place),
  send: (projectId, text, images, request) => {
    // 'queue': sent now if the orchestrator is free, otherwise after its current turn. A choice for a request's research
    // continues that request (its job token and review task, by its id): researchCore.ts relayAs.
    const as = request ? relayAs(requestById(projectId, request.submissionId)) : undefined
    queue.send(projectId, text, images ?? [], 'queue', as ? { as } : {})
  },
  now: Date.now,
  newId: randomUUID,
  // Closed (the work started or finished, or the orchestrator said so): its "needs you" item goes too.
  onClosed: (card) => settleAttention((r) => r.key === researchKey(card.id), card.closed?.why ?? 'Its research card was closed.'),
  workerTask: (projectId, agentId) => getActivity(projectId).runs.find((r) => r.id === agentId)?.task,
  parentIdle: (card) => !getActivity(card.projectId).runs.some((r) => r.submittedRequest?.submissionId === card.parentRequest?.submissionId && !r.endedAt),
  // "I'm away" on, at a level that decides anything: today's away path (the Recommended pick, marked as not his) stands.
  // Off: an approach card waits for his own picks (ORCH-39).
  awayDecides: () => {
    const a = awaySettings()
    return a.on && a.level !== 'none'
  },
  ownerMessages: (projectId) => chat.userMessages(projectId)
})

// Every string in a tool call's input, joined (a SendMessage's text, whatever its field is called).
const inputText = (v: unknown, depth = 0): string =>
  typeof v === 'string' ? v : depth < 3 && v && typeof v === 'object' ? Object.values(v).map((x) => inputText(x, depth + 1)).join('\n') : ''

onHookEvent((project, event, _activity, input) => {
  // research_save from the research worker itself: its report is claimed for it before the tool runs
  // (the tool can't tell who called it; anyone else is refused by researchTool.ts's guard).
  // A helper on the "Research prior art" workflow's note step may save its note the same way (researchCore.ts researchSaveHook).
  if (event === 'PreToolUse' && input?.tool_name === RESEARCH_SAVE_TOOL && input?.agent_id && typeof input?.tool_input?.report === 'string'
    && (input?.agent_type === RESEARCHER || researchNoteStepCaller(input, (agent) => onResearchNoteStep(project.id, agent)))) {
    controller.claimSave(project.id, input.agent_id, input.tool_input.report)
  }
  // Another worker's task (not the researcher): remembered, so a card its brief names closes once it starts, and when it finishes.
  if (event === 'PreToolUse' && input?.tool_name === 'Agent' && input?.tool_input?.subagent_type !== RESEARCHER) {
    controller.taskCalled(project.id, { type: input.tool_input?.subagent_type, description: input.tool_input?.description, prompt: input.tool_input?.prompt })
  }
  // A message to a worker (SendMessage) that names an open card's report: the work for it is under way.
  if (event === 'PreToolUse' && input?.tool_name === 'SendMessage') {
    const text = inputText(input.tool_input)
    // Its words for the closed line, the report's path said as "the report".
    const said = (typeof input.tool_input?.message === 'string' ? input.tool_input.message : text).replace(/\S*\.vibedeck[\\/]research[\\/]\S+?\.md\b/gi, 'the report')
    controller.mentioned(project.id, text, `Started: ${said.replace(/\s+/g, ' ').trim().slice(0, 100) || 'a message to a worker'}`)
  }
  // The research worker asked for by the orchestrator, or by a worker (agent_id: that worker builds from it itself).
  if (event === 'PreToolUse' && input?.tool_name === 'Agent' && input?.tool_input?.subagent_type === RESEARCHER) {
    // One asked for by a Research switch on a running task (taskFlagToggle.ts): it is for that task's
    // worker, which builds from it, so its card is closed from the start like a worker's own.
    // Its brief's "Research purpose:" line (ORCH-34) goes with the run, so the card shows for reading only or asks for a pick.
    const prompt = String(input.tool_input?.prompt ?? '')
    controller.called(project.id, input.tool_use_id, input.tool_input?.description, input.agent_id || researchCallerFor(project.id, prompt) || undefined, researchPurposeOf(prompt))
  } else if (event === 'SubagentStart' && input?.agent_type === RESEARCHER && input?.agent_id) {
    controller.started(project.id, input.agent_id)
  } else if (event === 'SubagentStop' && input?.agent_type === RESEARCHER && input?.agent_id && !_activity.runs.find((r) => r.id === input.agent_id)?.paused) {
    // (A research job you paused hasn't finished: its report comes after Resume.)
    const card = controller.finished(project.id, input.agent_id, String(input.last_assistant_message ?? ''))
    // Its report is saved: that is its delivery (src/shared/researchDelivered.ts), the thread is finished.
    if (card?.file) updateExternalRun(project.id, input.agent_id, { researchReport: { file: card.file, at: card.at } })
    // Asked for by a Research switch on a running task: the report goes to that task's worker(s).
    researchLandedFor(project.id, input.agent_id, card ? { ...(card.file ? { file: card.file } : {}), topic: card.report.topic, recommendation: card.report.recommendation,
      findings: card.report.findings.map((f) => ({ title: f.title, url: f.url, borrow: f.borrow, licence: f.licence })) } : null, String(input.last_assistant_message ?? ''))
    // Waiting for your pick: its "needs you" tag and a notification (the Prior art card is its card).
    // Not for a card closed from the start (a worker asked for the research and builds from it itself), nor for
    // research that was for information only (ORCH-34): nothing on that card waits for a pick.
    if (card && cardIsOpen(card) && !isInfoCard(card)) raiseAttention(researchItem({ projectId: project.id, cardId: card.id, topic: card.report.topic, findings: card.report.findings.map((f) => f.title), top: !!card.report.ranked }))
  } else if (event === 'SubagentStart' && input?.agent_id && input?.agent_type && input.agent_type !== RESEARCHER) {
    // Other workers after a pick: the card says "being built", then "It's been built".
    controller.workerStarted(project.id, input.agent_id)
    controller.taskStarted(project.id, input.agent_id, input.agent_type)
  } else if (event === 'SubagentStop' && input?.agent_id && input?.agent_type !== RESEARCHER) {
    const run = _activity.runs.find((r) => r.id === input.agent_id)
    controller.workerStopped(project.id, input.agent_id, !!(run?.paused || run?.handedOver))
    controller.taskStopped(project.id, input.agent_id, !!(run?.paused || run?.handedOver))
  }
})

// A chat opened (e.g. after a restart): its cards, back where they first showed among the messages.
chat.onChatOpened((projectId) => controller.reopen(projectId, (itemId) => chat.chatHasItem(projectId, itemId)))

function sourcesView(projectId?: string): ResearchSourcesView {
  const saved = getState().settings.researchSources
  const project = projectId ? getState().projects.find((p) => p.id === projectId) : undefined
  return {
    general: saved === undefined ? DEFAULT_SOURCE_TOPICS : cleanSourceTopics(saved),
    custom: saved !== undefined,
    ...(project ? { project: cleanSourceTopics(project.researchSources) } : {}),
    defaults: DEFAULT_SOURCE_TOPICS
  }
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// "Use selected" or "Build fresh": tells the orchestrator once and settles the card's "needs you" item.
// 'use' carries one approach (index) or several that go together (indexes); anything else is Build fresh.
function chooseCard(cardId: string, choice: PriorArtChoice) {
  const picked = choice?.kind === 'use' ? (Array.isArray(choice.indexes) && choice.indexes.length ? choice.indexes : [choice.index]).map((i) => Math.floor(Number(i))) : []
  if (choice?.kind === 'use' && !picked.length) throw new Error('Tick at least one approach.')
  const clean: PriorArtChoice = choice?.kind === 'use' ? useChoice(picked, choice.modes) : { kind: 'fresh' }
  const chosen = controller.choose(String(cardId), clean)
  settleAttention((r) => r.key === researchKey(String(cardId)), 'You picked on its Prior art card.')
  return chosen
}

// "Dismiss" / "OK, close": the owner's own click closes the card with no pick (researchCore.ts dismiss).
function dismissCard(cardId: string) {
  const card = controller.dismiss(String(cardId))
  settleAttention((r) => r.key === researchKey(String(cardId)), 'You dismissed its Prior art card.')
  return card
}

// The same pick from a paired phone (Evani Remote): the card has to be this project's own.
// `picks`: the places ticked (0-based), or 'fresh' for Build fresh.
// `modes`: how to use a GitHub project the card asked about, by place (the card's "Should we use it?").
export function remoteResearchChoose(projectId: string, cardId: string, picks: readonly number[] | 'fresh' | 'dismiss', modes?: Record<number, ReuseMode>) {
  if (!controller.cards(projectId).some((c) => c.id === cardId)) throw new Error('That Prior art card is gone.')
  if (picks === 'dismiss') return dismissCard(cardId)
  return chooseCard(cardId, picks === 'fresh' ? { kind: 'fresh' } : { kind: 'use', index: picks[0] ?? -1, indexes: [...picks], ...(modes ? { modes } : {}) })
}

// A Prior art or research card's question box on the owner's paired phone (remote.ts card.act): the card's own Ask,
// words only.
export function remoteResearchAsk(projectId: string, cardId: string, question: string) {
  if (!controller.cards(projectId).some((c) => c.id === cardId)) throw new Error('That research card is gone.')
  return controller.ask(cardId, question, undefined, [])
}

export function registerResearch(handle: Handle): void {
  // A few seconds after start-up, once the chats and the activity are loaded; then every few minutes
  // while a card is open (no model calls: the activity and a git log).
  const sweep = () => void tidyResearchCards().catch((e) => console.warn(`Closing finished research cards failed: ${(e as Error).message}`))
  setTimeout(sweep, 15_000).unref()
  setInterval(() => controller.cards().some(cardIsOpen) && sweep(), SWEEP_MS).unref()
  handle('research:choose', (cardId: string, choice: PriorArtChoice) => chooseCard(cardId, choice))
  handle('research:dismiss', (cardId: string) => dismissCard(cardId))
  // A question or challenge about the report: goes to the orchestrator, picks nothing.
  handle('research:ask', (cardId: string, question: string, option?: number, images?: unknown) =>
    controller.ask(String(cardId), String(question ?? ''), option, checkImages(images))
  )
  handle('research:sources', (projectId?: string) => sourcesView(projectId ? String(projectId) : undefined))
  // scope 'general' (null resets to the defaults) or a project id. New chats use it.
  handle('research:setSources', (scope: string, topics: unknown) => {
    if (scope === 'general') {
      updateState((s) => {
        if (topics === null) delete s.settings.researchSources
        else s.settings.researchSources = cleanSourceTopics(topics)
      })
      return sourcesView()
    }
    const id = findProject(String(scope)).id
    const clean = cleanSourceTopics(topics)
    updateState((s) => {
      const p = s.projects.find((x) => x.id === id)
      if (!p) return
      if (clean.length) p.researchSources = clean
      else delete p.researchSources
    })
    return sourcesView(id)
  })
}

// Stop, then Remove (stopWork.ts): Prior art cards of the stopped work go; Undo brings them back.
export const researchCards = (projectId: string) => controller.cards(projectId) as StoredPriorArt[]
export const removeResearchCards = (match: (c: StoredPriorArt) => boolean) => {
  const gone = controller.remove(match)
  const keys = new Set(gone.map((c) => researchKey(c.id)))
  if (keys.size) settleAttention((r) => keys.has(r.key ?? ''), 'Its Prior art card was removed.')
  return gone
}

// Picked from its "needs you" item (e.g. told to EVANI AI): the same as a pick on the card.
onAttentionAnswer('research', (r) => {
  const choice = r.state === 'answered' ? researchChoiceOf(r) : null
  const cardId = (r.key ?? '').slice(researchKey('').length)
  if (!choice || !cardId) return 'app'
  // "I'm away" picking the report's top pick (its Recommended option) counts, marked as not yours;
  // anything else not yours (EVANI AI's judgement) never settles a request's research choice.
  const away = awayPickedRecommended(r)
  if (controller.cards().find(c => c.id === cardId)?.parentRequest && r.decidedBy !== 'user' && !away) return 'app'
  try {
    controller.choose(cardId, choice, r.decidedBy === 'user' ? 'user' : away ? 'away' : 'app')
  } catch (e) {
    console.warn(`Passing on the Prior art pick failed: ${(e as Error).message}`)
  }
  return 'orchestrator'
})
export const restoreResearchCards = (list: StoredPriorArt[]) => controller.restore(list)

// Your answers elsewhere: a question on the same report (its file, topic or topic slug) answered,
// or the research item dismissed, closes the card (researchCore.ts asksSettled).
onAskList((list) => {
  if (controller.cards().some(cardIsOpen)) controller.asksSettled(list)
})

// research_resolve (researchResolveTool.ts): the orchestrator closes a report's card for its own project.
// research_save: the research worker's own report, into .vibedeck/research only (researchCore.ts saveDraft).
setResearchDesk({
  resolve: (projectId, report, reason, forTask, ownerWords) => controller.resolve(projectId, report, reason, forTask, ownerWords),
  save: (projectId, report) => controller.saveDraft(projectId, report),
  // A worker start for a build whose approach card still waits for the owner's picks (ORCH-39).
  waitingPicks: (projectId, text) => {
    const card = controller.waitingPicksFor(projectId, text)
    return card ? waitingForPicksText(card.report.topic) : undefined
  }
})

// Start-up clean-up of old cards still open although the work was done: a worker task after the report
// names it, or a later commit that matches its topic (researchCore.ts, tidy). Closed cards that still have
// a "needs you" item (the app closed in between) are settled too. No model calls.
export async function tidyResearchCards(): Promise<number> {
  for (const c of controller.cards()) {
    if (c.closed && !c.choice) settleAttention((r) => r.key === researchKey(c.id), c.closed.why)
  }
  controller.asksSettled(askRequests())
  // Cards whose request's research choice was made on another card (or that a newer card replaced).
  controller.settleParents()
  return controller.tidy({
    runs: (projectId) => getActivity(projectId).runs.map((r) => ({ worker: r.worker, task: r.task, summary: r.summary, startedAt: r.startedAt })),
    commits: async (projectId) => {
      const dir = getState().projects.find((p) => p.id === projectId)?.path
      if (!dir) return []
      return (await gitLog(dir, 300)).map((c) => ({ hash: c.hash, subject: c.subject, body: c.body, at: Date.parse(c.date) || 0 }))
    }
  })
}

// Test instances only (headless, VIBEDECK_CHAT_TEST=1): close a card the way the app does, for
// scripts/closedcards-ui-check.mjs: research_resolve's own path, and the auto-close when a worker
// whose brief names the report starts.
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckResearchTest = {
    resolve: (projectId: string, report: string, reason: string) => controller.resolve(projectId, report, reason),
    // An App Studio review card in the chat (appStudioReview.ts postCard), for the settled-card check.
    postStudioCard: (projectId: string, card: any) => chat.postItem(projectId, { kind: 'studio-review', id: `studio-review-${card.reviewId}`, card }),
    workStarts: (projectId: string, brief: string) => {
      controller.taskCalled(projectId, { type: 'sonnet-high', description: brief, prompt: brief })
      controller.taskStarted(projectId, 'test-agent', 'sonnet-high')
    },
    // A hook event as Claude sends it (scripts/waiting-ui-check.mjs): the research worker asked for by
    // the orchestrator or by a worker, a message to a worker. No Claude: the events are made up.
    hook: (projectId: string, input: any) => handleHook(findProject(projectId), input),
    cards: (projectId: string) => controller.cards(projectId)
  }
}
