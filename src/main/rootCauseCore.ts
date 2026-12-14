// The 5 Whys desk for problem requests (src/shared/fiveWhys.ts): the share_root_cause tool's work, the
// worker-launch rule (directive and model floor) and the one-time nudge before a flagged worker's first
// code edit. Electron-free: the wiring is src/main/rootCause.ts, the tool's definition rootCauseTool.ts,
// tests tests/fiveWhys.test.mjs.
//
// Nothing here waits. share_root_cause posts the card and returns at once with "carry on with the fix";
// the comment box sends the owner's words to the worker's thread (the queue's direct delivery), so a
// reply is never awaited, polled for or needed.

import type { ChatItem } from '../shared/types'
import {
  FIVE_WHYS_DIRECTIVE,
  FIVE_WHYS_TITLE,
  SHARE_ROOT_CAUSE_FULL_NAME,
  SHARE_ROOT_CAUSE_TOOL,
  checkFiveWhys,
  fiveWhysCodex,
  fiveWhysWorker,
  hasFiveWhysDirective,
  meetsFiveWhysFloor,
  rootCauseFlagged,
  withFiveWhysDirective,
  type RootCauseCard,
  type RootCauseInput
} from '../shared/fiveWhys'
import type { Worker } from '../shared/workers'
import type { CodexModel } from '../shared/providers'
import { availableModels, modelAllowed } from '../shared/modelToggles'
import { placeCards } from '../shared/cardPlace'
import { promptKey } from '../shared/promptGroups'
import type { SubmittedRequest } from '../shared/submittedRequest'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

// The request a launch or a worker belongs to: its saved text, its prompt key, its submission id (the
// owner's message in the chat has it as its id, so a card can sit under it) and `brief`: the full
// confirmed message it was sent with. A confirmed request's saved text is only the owner's own words
// (promptEngineer.ts deliver), so the 5 Whys switch ("Root cause first (5 Whys): on.") is read from the
// brief whenever it is known; reading the owner's words left every worker without the directive.
export interface RequestRef {
  text: string
  key: string
  submissionId?: string
  brief?: string
}

// A submitted request as the desk reads it; `brief`: its full confirmed message (completionRequestBridge requestBrief).
export const requestRefOf = (r: SubmittedRequest | null | undefined, brief?: string): RequestRef | undefined => {
  if (!r || typeof r.text !== 'string') return undefined
  return { text: r.text, key: promptKey(r), submissionId: r.submissionId, ...(typeof brief === 'string' ? { brief } : {}) }
}

// Whether a request asked for the 5 Whys: its confirmed message when known, else its saved text.
export const requestFlagged = (r: RequestRef | undefined): r is RequestRef => !!r && rootCauseFlagged(r.brief !== undefined ? r.brief : r.text)

// A posted card as it is kept (root-cause-cards.json): the card and the chat items it goes after when
// the chat reopens from its history (cardPlace.ts), best first: the chat's latest items when it was
// posted, then the owner's request message.
export interface StoredRootCause {
  card: RootCauseCard
  after: string[]
}
export interface RootCauseStore {
  cards: StoredRootCause[]
  imported: string[] // one-time deliveries already made (redeliver's marker)
}
export const MAX_KEPT_CARDS = 300

// The task a run belongs to: the first helper of its thread (its start record names it; else the end of its
// `continues` chain), so a worker that carries a task on (a hand-over, a restart) is the same task as the one
// before it. A run Evani.App doesn't know is its own task.
export function taskRootOf(runs: readonly { id: string; continues?: string; start?: { root?: string } }[], agentId: string): string {
  const byId = new Map(runs.map((r) => [r.id, r]))
  let cur = byId.get(agentId)
  if (!cur) return agentId
  if (cur.start?.root) return cur.start.root
  const seen = new Set<string>([cur.id])
  while (cur.continues && byId.has(cur.continues) && !seen.has(cur.continues)) {
    cur = byId.get(cur.continues)!
    seen.add(cur.id)
    if (cur.start?.root) return cur.start.root
  }
  return cur.id
}

export interface RootCauseDeps {
  jobRequest(projectId: string): RequestRef | undefined // the orchestrator's current job (for its launches)
  agentRequest(projectId: string, agentId: string): RequestRef | undefined // a worker's own request
  roster(projectId: string): Pick<Worker, 'name'>[] // the project's workers with Settings › Models applied
  runTitle(projectId: string, agentId: string): string | undefined
  // The task a worker belongs to: the same for a worker and every worker that carries its task on (a hand-over, a restart).
  // Absent: each worker is its own task.
  taskOf?(projectId: string, agentId: string): string | undefined
  fileExists(projectId: string, ref: string): boolean // a cited file path exists in the project (a cheap stat, never a read)
  postItem(projectId: string, item: ChatItem): void
  now(): number
  newId(): string
  // Kept cards (a restart rebuilds the chat from its saved conversation, which never had them). Absent: memory only.
  store?: { load(): RootCauseStore | undefined; save(value: RootCauseStore): void }
  anchors?(projectId: string): string[] // the chat's latest stable item keys, newest first (chat.ts chatAnchors)
}

export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
export const LAUNCH_TOOLS = new Set(['Agent', 'Task'])

export const SHARED_TEXT =
  'Posted to the orchestrator chat as an information-only card. Do not wait for a reply and do not ask for approval: carry on with the fix now. ' +
  'A comment the user adds to the card arrives as a message (rule WORK-19 says what to do with it).'
export const UPDATED_TEXT = "The 5 Whys card was updated in the chat. Carry on: if the fix is made and checked, the card now says so; there is nothing to wait for."
// A second first post for a task that already has its card: plainly a refusal, with how to update instead.
export const DUPLICATE_TEXT =
  `This task's 5 Whys card is already in the chat, and what you sent changes nothing on it, so nothing was posted. To change it, call ${SHARE_ROOT_CAUSE_TOOL} again with only what changed: ` +
  'fix_applied true, planned_fix as what changed (past tense) and a verification with its result, a short summary and the output of your check. See WORK-19. That updates the same card; there is never a second one.'
export const NOT_ORCHESTRATOR = `${SHARE_ROOT_CAUSE_TOOL} is for the worker doing the fix; the orchestrator doesn't post one.`
export const editNudge = (): string =>
  `Root cause first: this task reports a problem and no 5 Whys card has been posted for it yet. Call ${SHARE_ROOT_CAUSE_TOOL} now, then make this edit again. ${FIVE_WHYS_DIRECTIVE}`

export function launchRaise(worker: string, to: string): string {
  return (
    `This is a problem request, so the worker that runs its 5 Whys needs at least Opus 5.5 high (the owner's rule). ` +
    `Start it again now with subagent_type "${to}" and exactly the same description and prompt, instead of "${worker}". Don't pick another worker.`
  )
}

// The start reply's reason when run_worker raised a weaker worker to the floor (the orchestrator is told, never a silent swap).
export const raisedReason = (from: string, to: string): string =>
  `Started as ${to} instead of ${from}: this is a problem request, and the worker that runs its 5 Whys needs at least Opus 5.5 high (the owner's rule; a chosen worker at or above that, such as Fable, is kept).`

// The chat's notice when the owner had chosen that weaker worker himself (OWN-08: he is told why his choice moved).
export const raisedNotice = (task: string, from: string, to: string): string =>
  `"${task.replace(/\s+/g, ' ').trim().slice(0, 80)}" starts on ${to}, not ${from} as you chose: it reports a problem, and its 5 Whys needs at least Opus 5.5 high (your rule).`

export const FLOOR_UNAVAILABLE_NOTE =
  'Note: Opus 5.5 high is switched off or not allowed for this project, so this worker runs as asked; say so in your report.'

const keyOf = (projectId: string, key: string) => `${projectId}\n${key}`
const sameCard = (a: RootCauseCard, b: RootCauseCard): boolean =>
  a.faultTitle === b.faultTitle && a.impact === b.impact && a.problem === b.problem && a.fix === b.fix && (a.fixApplied === true) === (b.fixApplied === true) &&
  (a.replyNeeded === true) === (b.replyNeeded === true) && (a.details ?? '') === (b.details ?? '') &&
  JSON.stringify(a.branches) === JSON.stringify(b.branches) && JSON.stringify(a.verification ?? null) === JSON.stringify(b.verification ?? null)

export function createRootCauseDesk(d: RootCauseDeps) {
  const shared = new Map<string, RootCauseCard>() // project + request key -> its card
  const nudged = new Set<string>() // project + agent: the edit nudge was given (once only)
  const callers = new Map<string, { projectId: string; agentId: string }>()
  const loaded = (() => { try { return d.store?.load() } catch { return undefined } })()
  const kept: RootCauseStore = {
    cards: Array.isArray(loaded?.cards) ? loaded!.cards.filter((c) => c?.card?.id && c.card.projectId) : [],
    imported: Array.isArray(loaded?.imported) ? loaded!.imported.filter((x) => typeof x === 'string') : []
  }
  for (const c of kept.cards) shared.set(keyOf(c.card.projectId, c.card.requestKey ?? `agent:${c.card.agentId}`), c.card)
  const persist = () => {
    if (kept.cards.length > MAX_KEPT_CARDS) kept.cards.splice(0, kept.cards.length - MAX_KEPT_CARDS)
    try { d.store?.save({ cards: kept.cards, imported: kept.imported }) } catch { /* kept in memory; the card is already in the chat */ }
  }

  // The task a worker belongs to (its own id when the desk is not told better).
  const taskOf = (projectId: string, agentId: string): string => { try { return d.taskOf?.(projectId, agentId) || agentId } catch { return agentId } }
  // The card a task already has: kept cards are looked up by the task that posted them (an older card, saved
  // before cards had a task, by the task its worker belongs to now). Another task's card is never matched.
  const cardOfTask = (projectId: string, agentId: string): RootCauseCard | undefined => {
    const mine = taskOf(projectId, agentId)
    const hits = kept.cards.filter((c) => c.card.projectId === projectId && (c.card.agentId === agentId || (c.card.taskKey ?? taskOf(projectId, c.card.agentId)) === mine))
    return hits.length ? hits[hits.length - 1].card : undefined
  }

  // A request's card for the launch and edit rules (the directive stops once the request has one); kept across restarts (a card goes back into its chat when it reopens).
  const done = (projectId: string, key: string) => shared.has(keyOf(projectId, key))
  const flagged = requestFlagged

  // The launch rule for one worker of a flagged request with no card yet. `deny`: a worker below the
  // floor is refused with the one to start instead (an Agent call: its own guards then check the real
  // worker); else it is raised in place. null: nothing changes.
  function rule(projectId: string, worker: string, prompt: string, opts: { deny?: boolean; request?: RequestRef } = {}): { deny: string } | { prompt: string; worker?: string; note?: string } | null {
    const r = opts.request ?? d.jobRequest(projectId)
    if (!flagged(r) || done(projectId, r.key) || /^research/i.test(worker)) return null
    const pick = fiveWhysWorker(worker, d.roster(projectId))
    if (pick.raised && opts.deny) return { deny: launchRaise(worker, pick.worker) }
    const directed = withFiveWhysDirective(prompt)
    const withNote = pick.unavailable && !directed.includes(FLOOR_UNAVAILABLE_NOTE) ? `${directed}\n\n${FLOOR_UNAVAILABLE_NOTE}` : directed
    if (withNote === prompt && !pick.raised) return null
    return { prompt: withNote, ...(pick.raised ? { worker: pick.worker } : {}), ...(pick.unavailable ? { note: FLOOR_UNAVAILABLE_NOTE } : {}) }
  }

  return {
    // PreToolUse: who calls share_root_cause (the hook's caller, never the arguments).
    note(projectId: string, input: any): void {
      if (!input?.tool_use_id || String(input.tool_name) !== SHARE_ROOT_CAUSE_FULL_NAME) return
      callers.set(String(input.tool_use_id), { projectId, agentId: input.agent_id ? String(input.agent_id) : 'orchestrator' })
      while (callers.size > 200) callers.delete(callers.keys().next().value!)
    },
    who(projectId: string, toolUseId: unknown): string | null {
      if (typeof toolUseId !== 'string') return null
      const c = callers.get(toolUseId)
      if (!c || c.projectId !== projectId) return null
      callers.delete(toolUseId)
      return c.agentId
    },

    // share_root_cause: checks the card, posts it once per request, returns at once.
    share(projectId: string, agentId: string | null, args: RootCauseInput): ToolResult {
      if (!agentId) return text(`Evani.App could not tell which worker called ${SHARE_ROOT_CAUSE_TOOL}; go on with the fix and give the analysis in your report (WORK-19).`, true)
      if (agentId === 'orchestrator') return text(NOT_ORCHESTRATOR, true)
      const request = d.agentRequest(projectId, agentId)
      const key = request?.key ?? `agent:${agentId}`
      // Each task has its own card (a request can have several tasks): a worker of this task, or one that carries
      // its task on, updates it in place; another task's card is never touched and never blocks a first post.
      const posted = cardOfTask(projectId, agentId)
      const check = checkFiveWhys(args ?? {}, { fileExists: (ref) => d.fileExists(projectId, ref) }, posted)
      if (!check.ok) {
        const list = check.problems.map((p, i) => `${i + 1}. ${p}`).join('\n')
        return text(`The card wasn't ${posted ? 'updated' : 'posted'}. Change all of this, then call ${SHARE_ROOT_CAUSE_TOOL} again (don't wait for anyone):\n${list}`, true)
      }
      const at = d.now()
      const card: RootCauseCard = {
        id: posted?.id ?? `root-cause-${d.newId()}`,
        projectId,
        agentId,
        worker: d.runTitle(projectId, agentId) ?? posted?.worker ?? 'Worker',
        title: FIVE_WHYS_TITLE,
        faultTitle: check.faultTitle,
        impact: check.impact,
        problem: check.problem,
        branches: check.branches,
        fix: check.fix,
        ...(check.fixApplied ? { fixApplied: true } : {}),
        ...(check.verification ? { verification: check.verification } : {}),
        ...(check.replyNeeded ? { replyNeeded: true } : {}),
        ...(check.details ? { details: check.details } : {}),
        requestKey: posted?.requestKey ?? key,
        taskKey: posted?.taskKey ?? taskOf(projectId, agentId),
        at: posted?.at ?? at,
        ...(posted ? { updatedAt: at } : {})
      }
      if (posted) {
        if (sameCard(posted, card)) return text(DUPLICATE_TEXT, true)
        // The same card, updated where it is (the chat item has its id) and in what is kept for a restart.
        shared.set(keyOf(projectId, card.requestKey ?? key), card)
        const kept1 = kept.cards.find((c) => c.card.id === card.id)
        if (kept1) kept1.card = card
        else kept.cards.push({ card, after: [] })
        persist()
        d.postItem(projectId, { kind: 'root-cause', id: card.id, card })
        return text(UPDATED_TEXT)
      }
      shared.set(keyOf(projectId, key), card)
      const after = [...(d.anchors?.(projectId) ?? []), ...(request?.submissionId ? [request.submissionId] : [])]
      kept.cards.push({ card, after: [...new Set(after)] })
      persist()
      d.postItem(projectId, { kind: 'root-cause', id: card.id, card })
      return text(SHARED_TEXT)
    },

    // The orchestrator's Agent/Task launch for a flagged request with no card yet: a worker below the
    // floor is refused with the one to start instead; one at the floor gets the directive in its prompt.
    launch(projectId: string, input: any): { deny: string } | { prompt: string } | null {
      if (input?.hook_event_name !== 'PreToolUse' || input.agent_id || !LAUNCH_TOOLS.has(String(input.tool_name ?? ''))) return null
      const ti = input.tool_input
      if (!ti || typeof ti.prompt !== 'string' || ti.resume) return null
      const r = d.jobRequest(projectId)
      if (!flagged(r) || done(projectId, r.key)) return null
      return rule(projectId, String(ti.subagent_type ?? ''), ti.prompt, { deny: true, request: r })
    },

    // The same rule for run_worker_on_account (Claude's own sessions and Codex agents): the worker is
    // raised in place, never refused, and the directive added. null: nothing changes. `request`: the
    // request of the job the start named (startBinding.ts), so a helper for another job started in a
    // problem request's turn isn't treated as that problem's worker (2026-11-10, the promo film).
    forWorker(projectId: string, worker: string, prompt: string, request?: RequestRef): { prompt: string; worker?: string; note?: string } | null {
      const out = rule(projectId, worker, prompt, request ? { request } : {})
      return out && 'prompt' in out ? out : null
    },

    // Automatic routing keeps this worker's model (no step down for usage) while it runs a 5 Whys:
    // otherwise a downshift to below the floor and this rule would send the launch back and forth.
    keepsTier(projectId: string, worker: string, prompt: string): boolean {
      if (!meetsFiveWhysFloor(worker)) return false
      if (hasFiveWhysDirective(prompt)) return true
      const r = d.jobRequest(projectId)
      return flagged(r) && !done(projectId, r.key)
    },

    // A flagged worker's first code edit before its card: refused once, with the directive. Never twice,
    // so the fix is never held up (a worker that can't post carries on and reports the analysis).
    editGate(projectId: string, input: any): object {
      if (input?.hook_event_name !== 'PreToolUse' || !input.agent_id || !EDIT_TOOLS.has(String(input.tool_name ?? ''))) return {}
      const agentId = String(input.agent_id)
      const r = d.agentRequest(projectId, agentId)
      if (!flagged(r) || done(projectId, r.key)) return {}
      const k = keyOf(projectId, agentId)
      if (nudged.has(k)) return {}
      nudged.add(k)
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: editNudge() } }
    },

    // A Codex worker with the directive: the Sol model at high effort or more, never Astra, among the
    // account's models with Settings › Models applied. null: unchanged (no directive, or no Sol model on).
    codexFloor(prompt: string, models: readonly CodexModel[], model?: string, effort?: string): { model: string; effort?: string } | null {
      if (!hasFiveWhysDirective(prompt)) return null
      const floor = fiveWhysCodex(availableModels(models), model, effort, (id) => modelAllowed(id, false))
      return floor.model && !floor.unavailable ? { model: floor.model, ...(floor.effort ? { effort: floor.effort } : {}) } : null
    },

    cardFor(projectId: string, key: string): RootCauseCard | undefined {
      return shared.get(keyOf(projectId, key))
    },

    // A chat (re)opened from its saved conversation: its kept cards go back where they first showed
    // (`arrange`, chat.ts arrangeItems), or at its end when it is already open. `has`: already there.
    restore(projectId: string, has: (itemId: string) => boolean, arrange?: (fn: (items: ChatItem[]) => ChatItem[]) => void): void {
      const mine = kept.cards.filter((c) => c.card.projectId === projectId && !has(c.card.id))
      if (!mine.length) return
      const item = (c: StoredRootCause): ChatItem => ({ kind: 'root-cause', id: c.card.id, card: c.card })
      if (!arrange) {
        for (const c of mine) d.postItem(projectId, item(c))
        return
      }
      arrange((items) => placeCards(items, mine.map((c) => ({ item: item(c), after: c.after }))))
    },

    // A one-time delivery of cards made elsewhere (reports that never reached the chat), under
    // `marker`: kept like a posted card, never twice, never a second card for a request that has one.
    // Returns the projects that got one (their chats show it when they open, or restore() now).
    redeliver(marker: string, list: readonly StoredRootCause[]): string[] {
      if (!marker || kept.imported.includes(marker)) return []
      const projects = new Set<string>()
      for (const c of list) {
        const card = c?.card
        if (!card?.id || !card.projectId || kept.cards.some((k) => k.card.id === card.id)) continue
        const key = card.requestKey ?? `agent:${card.agentId}`
        if (done(card.projectId, key)) continue
        shared.set(keyOf(card.projectId, key), card)
        kept.cards.push({ card, after: [...(c.after ?? [])] })
        projects.add(card.projectId)
      }
      kept.imported.push(marker)
      persist()
      return [...projects]
    }
  }
}

export type RootCauseDesk = ReturnType<typeof createRootCauseDesk>

// The desk in use (src/main/rootCause.ts binds it), for hooks in files that must stay light.
let desk: RootCauseDesk | null = null
export const bindRootCauseDesk = (value: RootCauseDesk | null): void => { desk = value }
export const rootCauseDesk = (): RootCauseDesk | null => desk

// A worker prompt that already has the directive (src/main/workerAccount.ts: the Codex model floor).
export { hasFiveWhysDirective }
