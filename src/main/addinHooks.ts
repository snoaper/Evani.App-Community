// The usage and quality add-ins' hooks (docs/addins-proposal.md 1-5), as each
// orchestrator gets them (orchestrator.ts). Every decision is in a pure file
// (doneGateCore.ts, leanCore.ts, freshHandsCore.ts, src/shared/rightSize.ts);
// this wires them to the real transcripts, Threads and settings.
//
// The ground rules hold for all of them: a hook only refuses a step (PreToolUse
// "deny"), blocks a stop once (SubagentStop "block") or adds a note
// (additionalContext); it never allows a step and never rewrites one. Add-ins
// never run anything themselves: a worker runs whatever is needed through its
// own permissions, under the safety level. Fresh and replacement workers are
// started by the orchestrator the normal way, so they get the same safety level
// and the sealed safety guide in their prompt; notes reach them as data, with
// secrets masked. Each add-in reads its Settings switch on every call, so turning
// it off takes effect at once and restores the old behaviour exactly.
//
// Light on imports (no chat or queue), so orchestrator.ts can use it without
// import cycles; what needs the chat (telling the orchestrator about a handover)
// listens with onAddinEvent (addinsControl.ts).

import fs from 'node:fs'
import path from 'node:path'
import { gamePolicyStop } from './gameEnginePolicyRuntime'
import { gitMergesIn, handInTarget, handInTree, handInsIn, mergeFacts, mergeGateDecision, mergeMessageOf, mergedWorktree, typeCheckRequired, workRootOf, type GitMerge, type WorktreeBranch } from './mergeGateCore'
import { hasMergeLine } from './mergeLineCore'
import { MAKES_OWN_COMMITS } from './mergeTargetCore'
import { whereStepLands } from './mergeTarget'
import { mergeLineOtherProject, mergeTargetUnsure } from '../shared/bible/merging'
import { busyWords, handedInWords, notReachedWords, notTakenWords, ordinal } from '../shared/mergeLine'
import { mergeCheckFor } from './orchestratorUnstickCore'
import { branchChangesAsync } from './mergeBranchCore'
import { syncJobHere } from './syncJobLookup'
import { asyncGit, currentBranchAsync, headOf } from './mergedCommitCore'
import { workFoldersFor, worktreeBranchesAsync } from './workFolders'
import type { Project } from '../shared/types'
import type { ContextInfo } from '../shared/context'
import { addinsOf, type AddinSettings } from '../shared/addins'
import { RESEARCHER } from '../shared/research'
import { qqMergeGate, qqStopGate } from './qqLoop'
import { stepCategory } from '../shared/safety'
import { rosterFor, workerPolicyOf } from '../shared/workers'
import { downshiftTarget, launchDecision, type Attempt } from '../shared/rightSize'
import { accountModeOf } from '../shared/accountPolicy'
import { getState } from './store'
import { expectAppCarryOn, getActivity, handleHook, updateExternalRun } from './activity'
import { parseCodexTarget } from '../shared/codexWorkerChoices'
import { toolGate } from './toolGate'
import { burnGate } from './burnGate'
import { getThreadContexts } from './contextInfo'
import { workerFileById } from './transcript'
import { redactSecrets } from './secretRedact'
import { codexWorkerDesk } from './codexWorkerDesk'
import { journal } from './workJournal'
import { isVibeDeckPaused } from './pausedWorkers'
import { continuationPrompt, readLastWords, readOriginalBrief } from './pausedWorkersCore'
import { carryOnBriefOf } from './taskBriefs'
import { isTabHelper } from '../shared/tabHelper'
import { checkFacts, createToolLog, doneGateDecision, mergeEvents, resolveBackground, toolEvents, type CheckFacts } from './doneGateCore'
import { backgroundResults } from '../shared/qqAuto'
import { withLiveEnds } from './backgroundEndsCore'
import { withLink } from './workerEndCore'
import { backgroundTaskOf } from './workerInterimCore'
import { interim } from './workerInterim'
import { workerPauses } from './workerPause'
import { READ_BYTES, carryProgress, createHandoverMarks, fileOutline, handoverBrief, handoverDecision, handoverEnd, leanLines, noteRequest, nudgeText, readDecision } from './leanCore'
import { followUpDecision, followUpNote, freshRefusal } from './freshHandsCore'
import { handoverTimingNote } from '../shared/workHabits'
import { flakyNote } from '../shared/flakyTests'
import { runTiming } from './workHabitsHook'
import { FINISHED_FIRST_NOTE, PAUSED_OFF_NOTE, isSwitchNote, switchBrief, switchLabel, switchNoteRequest, switchStep, switchStop, switchWhy } from '../shared/workerSwitch'

// The previous worker's 3 slowest steps, for the fresh worker carrying its run on (workHabitsHook.ts), or ''.
function timingTail(agentId: string): string {
  const note = handoverTimingNote(runTiming(agentId))
  return note ? `\n\n${note}` : ''
}

const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })
const context = (text: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } })

// ---- Events for addinsControl.ts ----

// A worker handed over ("Keep workers lean"): the orchestrator starts a fresh one with `prompt`.
// 'switch': you switched a job's worker (src/shared/workerSwitch.ts): the fresh one is the type you chose.
export type AddinEvent =
  | { kind: 'handover'; project: Project; agentId: string; worker: string; task: string; prompt: string; noted: boolean; next: string | null }
  | { kind: 'switch'; project: Project; agentId: string; from: string; to: string; task: string; prompt: string; noted: boolean }
const listeners: ((e: AddinEvent) => void)[] = []
export function onAddinEvent(listener: (e: AddinEvent) => void): void {
  listeners.push(listener)
}
function emit(e: AddinEvent): void {
  for (const l of listeners) {
    try {
      l(e)
    } catch {
      // A listener's problem mustn't break the hook.
    }
  }
}

// Whether a worker has a question or permission request open with the user
// (addinsControl.ts sets it from "needs you" requests and Threads' waiting items).
let waitingOnUser: (projectId: string, agentId: string) => boolean = (projectId, agentId) =>
  getActivity(projectId).waiting.some((w) => w.agentId === agentId && w.kind === 'notice')
export function setWaitingCheck(fn: (projectId: string, agentId: string) => boolean): void {
  waitingOnUser = fn
}
// The same check for a screen that shows it (the Workflows tab's "Waiting for you": src/main/workflow.ts).
export const isWaitingOnUser = (projectId: string, agentId: string): boolean => waitingOnUser(projectId, agentId)

// Whether Evani.App itself is stopping this worker (a pause, a paused job): those have their own refusals.
const beingPaused = (projectId: string, agentId: string): boolean => toolGate.isClosedFor(projectId) || toolGate.jobPaused(agentId)

// A worker whose transcript wasn't found isn't looked for again for a while
// (finding it can mean scanning every session folder of the project).
const missedAt = new Map<string, number>()
const MISS_MS = 30_000

async function contextOf(project: Project, agentId: string): Promise<ContextInfo | null> {
  const missed = missedAt.get(agentId)
  if (missed !== undefined && Date.now() - missed < MISS_MS) return null
  try {
    if (!workerFileById(project, agentId)) {
      missedAt.set(agentId, Date.now())
      return null
    }
    missedAt.delete(agentId)
    return (await getThreadContexts(project, [agentId]))[agentId] ?? null
  } catch {
    return null
  }
}
const tokensOf = (info: ContextInfo | null): number | null => (info ? (info.compacted?.post ?? info.used) : null)

// ---- PreToolUse: Keep workers lean (workers), fresh follow-ups and right-sizing (the orchestrator) ----

const marks = createHandoverMarks() // workers told their memory is getting long, or asked for a handoff note
// The point a worker reaches when its memory is full: Keep workers lean (leanStep) asks it for its handoff note. Exported so
// tests/adminJobs.test.mjs (R3-S1) can drive the real hand-over (handover below) without a transcript.
export const askedForHandoffNote = (agentId: string): void => marks.ask(agentId)
const readRefused = new Set<string>() // `${agent}\n${file}`: pointed to a part of that file once
const followUpRefused = new Map<string, number>() // finished workers whose follow-up was refused, and when
const launchRefused = new Set<string>() // tasks whose same-level retry was refused once

export async function addinPreToolHook(project: Project, input: any): Promise<object> {
  if (input?.hook_event_name !== 'PreToolUse') return {}
  const on = addinsOf(getState().settings)
  // Every helper's steps are kept (bounded): the merge gate below reads them whatever the add-ins' switches say.
  if (input.agent_id) toolLog.hook(input)
  const agentId: string | undefined = input.agent_id || undefined
  const tool = String(input.tool_name ?? '')
  try {
    // Helpers merge on green (mergeGateCore.ts): no approval, but never into the main branch on checks that aren't green.
    const merge = agentId ? await mergeStep(project, agentId, tool, input) : null
    if (merge) return merge
    // You switched this job's worker: its next safe step asks for the handover note (whatever the add-ins' switches say).
    const switching = agentId ? switchStepReply(project, agentId, tool, input) : null
    if (switching) return switching
    if (agentId) return on.keepLean ? await leanStep(project, agentId, tool, input, on) : {}
    if (tool === 'SendMessage' && on.freshFollowups) return await followUp(project, input)
    if ((tool === 'Agent' || tool === 'Task') && on.rightSize) return launch(project, input)
  } catch {
    // An add-in's problem never gets in the way of the work.
  }
  return {}
}

async function leanStep(project: Project, agentId: string, tool: string, input: any, on: AddinSettings): Promise<object> {
  if (input.agent_type === RESEARCHER || beingPaused(project.id, agentId)) return {}
  const info = await contextOf(project, agentId)
  const tokens = tokensOf(info)
  // Its lines follow its model's window (leanLines); a worker that has only just started gets a fair chance first.
  const lines = leanLines(info?.model)
  const decision = handoverDecision({
    tokens,
    nudgeAt: lines.nudge,
    handoverAt: lines.handover,
    steps: info ? info.sessionRequests : null,
    nudged: marks.nudged(agentId),
    asked: marks.asked(agentId),
    tool,
    waitingOnUser: waitingOnUser(project.id, agentId),
    irreversible: stepCategory(tool, input.tool_input, project.path).category === 'irreversible'
  })
  if (decision === 'handover') {
    askedForHandoffNote(agentId)
    return deny(noteRequest(tokens, on.rightSize))
  }
  const note = decision === 'nudge' && tokens !== null ? nudgeText(tokens, lines.handover) : ''
  if (note) marks.nudge(agentId)
  if (tool === 'Read') {
    const refused = readStep(agentId, input.tool_input ?? {})
    if (refused) return deny(note ? `${refused}\n\n${note}` : refused)
  }
  return note ? context(note) : {}
}

// A worker switch you asked for (src/shared/workerSwitch.ts): this step is refused with
// the note request, at the first step where it can hand over. Null: nothing to do.
function switchStepReply(project: Project, agentId: string, tool: string, input: any): object | null {
  const run = getActivity(project.id).runs.find((r) => r.id === agentId)
  const s = run?.switchTo
  if (!run || !s || run.endedAt) return null
  const decision = switchStep({
    switchTo: s,
    tool,
    waitingOnUser: waitingOnUser(project.id, agentId),
    irreversible: stepCategory(tool, input.tool_input, project.path).category === 'irreversible',
    pausing: beingPaused(project.id, agentId)
  })
  if (decision !== 'ask') return null
  if (s.phase === 'requested') updateExternalRun(project.id, agentId, { switchTo: { ...s, phase: 'asked' } })
  return deny(switchNoteRequest(s.to))
}

// The same for a Codex worker's steps (codexGuard.ts runs it with its other checks): {} when nothing to do.
export function codexSwitchStep(project: Project, agentId: string, input: any): object {
  try {
    return switchStepReply(project, agentId, String(input?.tool_name ?? ''), input) ?? {}
  } catch {
    return {}
  }
}

// A whole-file read of a very big file: refused once, with its outline (the reason, or null).
function readStep(agentId: string, args: Record<string, unknown>): string | null {
  const file = String(args.file_path ?? '')
  const key = `${agentId}\n${file.toLowerCase()}`
  const ranged = [args.offset, args.limit, args.pages].some((v) => v !== undefined && v !== null && v !== '')
  if (!file || ranged || readRefused.has(key)) return null
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size <= READ_BYTES || stat.size > 8 * 1024 * 1024) return null
  const text = fs.readFileSync(file, 'utf8')
  const lines = text.split('\n').length
  const d = readDecision({ path: file, offset: args.offset, limit: args.limit, pages: args.pages, lines, bytes: stat.size, refusedBefore: readRefused.has(key) }, fileOutline(text))
  if (!d.deny) return null
  readRefused.add(key)
  return d.reason
}

// The orchestrator's SendMessage to a finished worker whose memory is long and cold.
async function followUp(project: Project, input: any): Promise<object> {
  const to = String(input.tool_input?.to ?? input.tool_input?.recipient ?? '')
  if (!to) return {}
  const run = getActivity(project.id).runs.find((r) => r.id === to)
  if (!run || toolGate.jobPaused(to)) return {}
  const info = await contextOf(project, to)
  const decision = followUpDecision({
    enabled: true,
    finished: !!run.endedAt && !run.paused,
    vibedeckPaused: isVibeDeckPaused(to),
    tokens: tokensOf(info),
    lastAt: info?.lastAt ?? 0,
    ttl: info?.ttl ?? 5 * 60_000,
    now: Date.now(),
    refusedAt: followUpRefused.get(to)
  })
  if (decision === 'resume') {
    followUpRefused.delete(to)
    return {}
  }
  const found = workerFileById(project, to)
  const files = [...new Set([...journal.entries(project.id).filter((e) => e.agentId === to).map((e) => e.file), ...(run.files ?? [])])]
  const note = followUpNote({
    task: run.task,
    brief: found ? readOriginalBrief(found.file) : null,
    report: run.summary ?? '',
    files,
    projectPath: project.path,
    redact: redactSecrets
  })
  followUpRefused.set(to, Date.now())
  return deny(freshRefusal({ agentId: to, worker: run.worker, task: run.task, tokens: tokensOf(info) ?? 0, note }))
}

// The orchestrator starting a worker: a retry of a task that fell short moves up a step.
function launch(project: Project, input: any): object {
  const args = input.tool_input ?? {}
  const description = String(args.description ?? '')
  const attempts: Attempt[] = getActivity(project.id)
    .runs.filter((r) => r.endedAt && !r.sessionId)
    .map((r) => ({
      task: r.task,
      worker: r.worker,
      endedAt: r.endedAt!,
      failedChecks: r.check?.failed ?? 0,
      lastFailed: r.check?.state === 'failing',
      sentBack: !!r.sentBack,
      id: r.id
    }))
  const d = launchDecision({
    enabled: true,
    requested: String(args.subagent_type ?? ''),
    description,
    prompt: String(args.prompt ?? ''),
    attempts,
    roster: rosterFor(workerPolicyOf(project)),
    burn: burnGate.isOn(project.id),
    now: Date.now(),
    refusedBefore: false
  })
  if (!d.deny) return {}
  const key = `${project.id}\n${(d.previous as Attempt & { id?: string }).id ?? d.previous.task}`
  if (launchRefused.has(key)) return {} // sent again: the orchestrator (or the user) chose it
  launchRefused.add(key)
  return deny(d.reason)
}

// ---- PostToolUse, PostToolUseFailure, PermissionDenied: each worker's steps, as they happen ----

// What each worker changed and ran (doneGateCore.ts createToolLog): Claude Code
// writes transcripts in batches, so the gate can't rely on the file alone.
const toolLog = createToolLog()

// Others that want every step's result (procManager.ts: a background step's task id).
const resultListeners: ((project: Project, input: any) => void)[] = []
export function onToolResult(listener: (project: Project, input: any) => void): void {
  resultListeners.push(listener)
}

export function addinToolResultHook(_project: Project, input: any): object {
  for (const l of resultListeners) {
    try {
      l(_project, input)
    } catch {
      // A listener's problem mustn't break the step.
    }
  }
  if (input?.agent_id) toolLog.hook(input) // every helper's (the merge gate reads them too)
  // A check the worker sent to the background: it may stop to wait for it (workerInterim.ts).
  if (input?.agent_id && input.hook_event_name === 'PostToolUse') {
    const started = backgroundTaskOf(input)
    if (started) interim.noted(input.agent_id, started.taskId, started.command, Date.now())
    // Any background command of its own: a stop while it runs is a pause, not its end (workerPause.ts).
    if (started) workerPauses.started(input.agent_id, started.taskId, Date.now())
  }
  return {}
}

// ---- PreToolUse: helpers merge on green (src/shared/mergeOnGreen.ts, mergeGateCore.ts) ----

// The project's own check in its work folder, as a refusal names it (orchestratorUnstickCore.ts mergeCheckFor): a few
// small files read without blocking (package.json, its instructions, Cargo and xtask markers).
async function mergeCheckNameOf(root: string): Promise<{ command: string; source: string } | null> {
  const rels = ['package.json', 'AGENTS.md', 'CLAUDE.md', '.vibedeck/PROJECT_MAP.md', '.cargo/config.toml', '.cargo/config', 'Cargo.toml', 'xtask', 'go.mod', 'pyproject.toml', 'pytest.ini', 'setup.cfg']
  const seen = new Map<string, { exists: boolean; text?: string }>()
  await Promise.all(rels.map(async (rel) => {
    const file = path.join(root, rel)
    try {
      const st = await fs.promises.stat(file)
      seen.set(rel, { exists: true, ...(st.isFile() && st.size <= 1_000_000 ? { text: await fs.promises.readFile(file, 'utf8') } : {}) })
    } catch {
      seen.set(rel, { exists: false })
    }
  }))
  const check = mergeCheckFor({ exists: (rel) => !!seen.get(rel)?.exists, read: (rel) => seen.get(rel)?.text })
  return check ? { command: check.command, source: check.why } : null
}

// ---- The merge line (MERGE-04). src/main/mergeLine.ts registers itself here: nothing of it is imported, so no cycle. ----

// helperProject: the project whose helper hands the branch in, when it is not the line's own (its thread is told).
export interface MergeLineAsk { branch: string; head: string; into: string; worktree?: string; summary?: string; helperProject?: string }
export type MergeLineAnswer = { ok: true; place: number } | { ok: false; kind: string; why: string } | null
let mergeLineHandIn: ((project: Project, agentId: string, ask: MergeLineAsk) => Promise<MergeLineAnswer>) | null = null
export function setMergeLineHandIn(fn: ((project: Project, agentId: string, ask: MergeLineAsk) => Promise<MergeLineAnswer>) | null): void {
  mergeLineHandIn = fn
}

// A green merge of one branch that has a worktree of its own: into the merge line of the project it lands in (`project`),
// with the commit checked out there; `helper`: the helper's own project, whose thread the line tells. Null: that project
// has no line, or the step is not one branch's merge (a merge being concluded, several names, a branch with no worktree):
// it goes on as before.
async function takeIntoLine(project: Project, helper: Project, agentId: string, o: { merges: readonly GitMerge[]; trees: readonly WorktreeBranch[]; explicit: WorktreeBranch | null; main: string | null }): Promise<(Exclude<MergeLineAnswer, null> & { branch: string }) | null> {
  if (!mergeLineHandIn || !o.main || !hasMergeLine(project.path)) return null
  const tree = handInTree(o.merges, o.trees, { project: project.path, main: o.main, explicit: o.explicit })
  if (!tree?.branch) return null
  // The commit handed in: what that worktree has checked out now, asked of git (the worktree list names only the branch).
  const at = await headOf(asyncGit(tree.folder))
  if (!at || at.branch !== tree.branch) return null
  const summary = mergeMessageOf(o.merges[0].command)
  try {
    const r = await mergeLineHandIn(project, agentId, { branch: tree.branch, head: at.sha, into: o.main, worktree: tree.folder, ...(summary ? { summary } : {}), ...(helper.id !== project.id ? { helperProject: helper.id } : {}) })
    return r ? { ...r, branch: tree.branch } : null
  } catch {
    return null // the line's trouble never stops a helper: its merge goes on as before
  }
}

// A `git merge` into the main working branch (MERGE-01) goes ahead with
// no card and no approval when the helper's checks are green; otherwise it is refused with what to do. Any other step: null.
async function mergeStep(project: Project, agentId: string, tool: string, input: any): Promise<object | null> {
  if (tool !== 'Bash' && tool !== 'PowerShell') return null
  const command = String(input.tool_input?.command ?? '')
  const cwd = String(input.cwd || project.path)
  // Where the step lands decides whose rules judge it (mergeTargetCore.ts): a step that moves another project's main branch
  // is judged by that project (its main branch, its worktrees, its check, its merge line), exactly as its own helpers' are;
  // the helper's own steps, checks, review and thread stay its own. 9 Dec 2026: a helper of EVANI AI merged straight into
  // Evani.App's main branch, read as "not the main branch" because EVANI AI's main branch has another name.
  const where = await whereStepLands(project, command, cwd)
  if (where?.kind === 'unsure') return deny(mergeTargetUnsure(where.why))
  const other = where?.kind === 'other' ? getState().projects.find((p) => p.id === where.project.id) ?? null : null
  const home: Project = other ?? project
  let merges = gitMergesIn(command, cwd)
  if (other && where?.kind === 'other') {
    const steps = where.onMain.map((p) => p.landing)
    // Only its merge line moves the main branch of a project that has one: anything but a plain merge of one branch (which
    // the line takes, below) is refused. Where it has none, its own helpers' rules: their commits go as theirs do, and
    // anything else that brings work in needs the checks a merge needs.
    const moves = steps.filter((l) => !l.merge && !MAKES_OWN_COMMITS.has(l.sub))
    const commits = steps.filter((l) => MAKES_OWN_COMMITS.has(l.sub))
    if (hasMergeLine(other.path) && (moves.length || commits.length)) {
      updateExternalRun(project.id, agentId, { now: `Kept out of ${other.name}’s main branch` })
      return deny(mergeLineOtherProject(other.name, other.path, (moves[0] ?? commits[0]).command))
    }
    // Every merge onto that main branch, judged where it lands (a GIT_DIR or a push names its folder only through git).
    merges = [
      ...steps.filter((l) => l.merge).map((l) => ({ ...l.merge!, dir: other.path })),
      ...moves.map((l) => ({ dir: other.path, command: l.command, names: l.from ?? [] }))
    ]
  }
  // The merge line's own hand-in command (MERGE-04), run in the helper's worktree: judged as a merge of that worktree's
  // branch into the main branch, then taken into the line; the command itself only says the branch's place.
  let explicit: WorktreeBranch | null = null
  let trees: WorktreeBranch[] | null = null
  if (!merges.length) {
    // The one hand-in (MERGE-04): the command is judged here, before it runs, and is refused when it names no worktree of
    // the project, never let through to say afterwards that nothing was taken.
    if (!mergeLineHandIn || !hasMergeLine(home.path) || !handInsIn(command, cwd).length) return null
    trees = await worktreeBranchesAsync(home.path)
    const target = handInTarget(command, cwd, trees, home.path)
    if (!target) return null
    if ('refuse' in target) return deny(target.refuse)
    explicit = target.tree
    merges = target.merges
  }
  // The branches, looked up off the main thread before the decision (freeze fix 2026-11-08: a synchronous lookup here held
  // the main process for 23.7 s inside a tool hook). Each folder once, under the shared git limit (mergedCommitCore.ts).
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  const dirs = [...new Map(merges.map((m) => [path.resolve(m.dir).toLowerCase(), m.dir])).values()]
  const [main, ...branches] = await Promise.all([home.path, ...dirs].map((d) => currentBranchAsync(asyncGit(d))))
  const branchOf = new Map(dirs.map((d, i) => [path.resolve(d).toLowerCase(), branches[i]]))
  const intoMain = (dir: string) => (main ? branchOf.get(path.resolve(dir).toLowerCase()) === main : same(dir, home.path))
  let earlier: ReturnType<typeof toolEvents> = []
  let background: ReturnType<typeof backgroundResults> = new Map()
  const file = workerFileById(project, agentId)?.file
  if (file) {
    try {
      const text = await fs.promises.readFile(file, 'utf8')
      earlier = toolEvents(text)
      background = backgroundResults(text)
    } catch {
      // Only the steps the hooks saw.
    }
  }
  // The transcript lags: a background check that already ended is also known from the live stream (backgroundEndsCore.ts).
  // The step being judged is not among its steps: the hooks log it before this decision, with no result yet, and it read
  // as a refused check whenever its words named one (a merge message "…; cargo xtask check --quick clean": Evani.Dev
  // worker a1dbd8a3c947a5030, 2026-11-23, "your check couldn't run (it was refused)"). What it runs hasn't run yet.
  const current = String(input.tool_use_id ?? '')
  const events = resolveBackground(mergeEvents(earlier, toolLog.events(agentId)), withLiveEnds(background)).filter((e) => !current || e.id !== current)
  const candidates = [home.path, ...workFoldersFor(home.path)]
  // The worktree that has the merged branch checked out, wherever it lives: its work is what the merge brings in.
  trees ??= await worktreeBranchesAsync(home.path)
  const merged = mergedWorktree(merges, trees)
  // What the merge into the main branch really changes, by git, and when it last changed there: shell-only edits count
  // as changes too, so a check must pass after them (mergeBranchCore.ts). Null when git couldn't say: the steps alone.
  const intoMainMerges = merges.filter((m) => intoMain(m.dir))
  const branch = intoMainMerges.length ? await branchChangesAsync((d) => asyncGit(d), intoMainMerges, merged) : null
  const facts = events.length ? mergeFacts(events, candidates, merged, branch) : null
  const root = workRootOf(events, candidates, merged)
  // A project whose merge check includes the type-check (Evani.App's own repo): a passing one must have run.
  let typeCheck = false
  try {
    const pkg = JSON.parse(await fs.promises.readFile(path.join(root, 'package.json'), 'utf8'))
    typeCheck = typeCheckRequired(pkg?.scripts)
  } catch {
    // No package.json: no such rule.
  }
  // A helper of a job typed on the owner's other PC (project sync): nothing of that job is merged into this project.
  const syncWork = syncJobHere(getActivity(project.id).runs.find((r) => r.id === agentId)?.submittedRequest?.submissionId)?.work || null
  const decision = mergeGateDecision({ merges, intoMain, facts, review: qqMergeGate(project, agentId), typeCheck, syncWork, check: await mergeCheckNameOf(root) })
  if (decision.allow) {
    if (!decision.intoMain) return null
    // Green, into the main branch: where the project has a merge line the branch goes into the line (MERGE-04) and the
    // helper's own merge is refused with where it stands. The line out of order, or no one branch to name: as before.
    const taken = await takeIntoLine(home, project, agentId, { merges: intoMainMerges, trees, explicit, main })
    if (taken?.ok) {
      updateExternalRun(project.id, agentId, { now: `In the merge line (${ordinal(taken.place)})` })
      return explicit ? null : deny(handedInWords(taken.branch, taken.place))
    }
    if (taken && taken.kind === 'busy') return deny(busyWords(taken.branch))
    // The hand-in command itself: a line that could not take the branch says so now, and what to do (MERGE-01), instead
    // of letting the command run to report a branch that is not in the line.
    if (explicit && taken && !taken.ok) return deny(notTakenWords(taken.branch, taken.why))
    // The hand-in command, in a project with a line, that the line never saw (git could not read the main branch or the
    // worktree just now, on a busy PC): never let it run on to say "not in the line, merge it yourself"; ask for it again.
    if (explicit && !taken && hasMergeLine(home.path)) return deny(notReachedWords(explicit.branch ?? 'your branch'))
    if (!explicit) updateExternalRun(project.id, agentId, { now: `Merging into the main branch${decision.flaky?.length ? ` (${flakyNote(decision.flaky)})` : ''}` })
    return null
  }
  updateExternalRun(project.id, agentId, { now: decision.why === 'sync-job' ? 'Keeping the other PC’s job out of this project' : 'Fixing its checks before it merges' })
  // A refused hand-in: the way forward is the same command again, not a separate merge (MERGE-04).
  return deny(explicit ? `${decision.reason} This was your hand-in: once it is fixed and checked, run \`npm run merge:hand-in\` again in your worktree (that is the whole hand-in; no separate merge).` : decision.reason)
}

// ---- SubagentStop: Done means checked, and the end of a handover ----

// The last change each worker was blocked at, so it's never blocked twice for it.
const blockedAt = new Map<string, string>()

// Its steps as the hooks saw them, plus any earlier ones only its transcript has.
async function readFacts(agentId: string, file: unknown, projectPath: string): Promise<CheckFacts | null> {
  const seen = toolLog.events(agentId)
  let earlier: ReturnType<typeof toolEvents> = []
  let background: ReturnType<typeof backgroundResults> = new Map()
  if (typeof file === 'string' && file) {
    try {
      const text = await fs.promises.readFile(file, 'utf8')
      earlier = toolEvents(text)
      // Checks it sent to the background report back only here (doneGateCore.ts resolveBackground).
      background = backgroundResults(text)
    } catch {
      if (!seen.length) return null // never block on a guess
    }
  } else if (!seen.length) return null
  return checkFacts(resolveBackground(mergeEvents(earlier, seen), withLiveEnds(background)), projectPath)
}

// SubagentStop for every worker. Replaces activity.ts's handler for that event:
// a stop the gate blocks isn't an end (the worker carries on with its check),
// so Threads only hears about the stop that goes through.
export async function subagentStopHook(project: Project, input: any): Promise<object> {
  const on = addinsOf(getState().settings)
  const agentId: string = input?.agent_id ?? ''
  // Is it stopping only to wait for its own background checks? (Decided first, before any early return.)
  const verdict = agentId ? interim.stop(agentId, Array.isArray(input.background_tasks) ? input.background_tasks : undefined, Date.now()) : { holding: false, on: [] as string[] }
  // The marks go even when Evani.App is pausing it, so it isn't handed over the moment it's resumed.
  const ended = agentId ? marks.stopped(agentId, beingPaused(project.id, agentId)) : null
  // It already handed over and was woken by its own background work since: its job is a fresh
  // worker's, so this stop is only recorded. Never a second handover (a second fresh worker on
  // the same job), and no gate sends it back to work.
  if (agentId && getActivity(project.id).runs.find((r) => r.id === agentId)?.handedOver) return handleHook(project, input)
  // A worker switch you asked for comes first (it may also have been nudged about its memory).
  const switched = agentId ? switchEnd(project, input) : null
  if (switched) return switched
  if (ended?.check) {
    const handedOver = await handover(project, input, ended.asked)
    if (handedOver) return handedOver
  }
  // A helper a custom tab started (tabHelper.ts): its turn ends by design and the tab drives the rest, so no review, game
  // policy or done gate sends it back to work: the stop is only recorded.
  if (agentId && isTabHelper(getActivity(project.id).runs.find((r) => r.id === agentId))) return handleHook(project, input)
  // QQloop (qqLoop.ts): a builder that changed files ends only through its review; sent back once to ask for it.
  if (agentId && input?.agent_type !== RESEARCHER && !beingPaused(project.id, agentId)) {
    const reason = qqStopGate(project, agentId)
    if (reason) {
      updateExternalRun(project.id, agentId, { now: 'Asking for its QQloop review' })
      return { decision: 'block', reason }
    }
  }
  // Engine completion is a task policy, independent of optional add-ins.
  if (agentId && !beingPaused(project.id, agentId)) {
    const reason = gamePolicyStop(project.id, agentId)
    if (reason) return { decision: 'block', reason }
  }
  // Off (and nothing else needs the facts): exactly as before.
  if (!agentId || (!on.doneGate && !on.rightSize)) return handleHook(project, input)
  const facts = await readFacts(agentId, input.agent_transcript_path, project.path)
  const decision = doneGateDecision({
    enabled: on.doneGate,
    facts,
    stopHookActive: input.stop_hook_active === true,
    blockedAtEdit: blockedAt.get(agentId) ?? null,
    readOnly: input.agent_type === RESEARCHER,
    skip: beingPaused(project.id, agentId),
    holding: verdict.holding
  })
  if (decision.block) {
    if (facts?.lastEdit) blockedAt.set(agentId, facts.lastEdit)
    updateExternalRun(project.id, agentId, { now: 'Running a check before it reports' })
    return { decision: 'block', reason: decision.reason }
  }
  blockedAt.delete(agentId)
  const reply = handleHook(project, input)
  // Always written: an earlier interim stop's note ("its checks were still running") mustn't reach the final card.
  updateExternalRun(project.id, agentId, { check: decision.check ?? undefined })
  return reply
}

// A worker whose switch you asked for ended its turn. Asked for its note: the
// orchestrator is told to carry the job on with the worker you chose (the thread
// ends "handed over", no ready card). Not asked yet (it finished first) or paused
// by Evani.App: the switch is called off, the row says so, and the stop goes on as
// usual (null).
function switchEnd(project: Project, input: any): object | null {
  const agentId: string = input.agent_id
  const run = getActivity(project.id).runs.find((r) => r.id === agentId)
  const s = run?.switchTo
  const decision = switchStop({ switchTo: s, pausing: beingPaused(project.id, agentId) })
  if (!run || !s || decision === 'none') return null
  if (decision !== 'handover') {
    updateExternalRun(project.id, agentId, { switchTo: undefined, switchNote: { text: decision === 'pausedOff' ? PAUSED_OFF_NOTE : FINISHED_FIRST_NOTE, at: Date.now() } })
    return null
  }
  const text = String(input.last_assistant_message ?? '')
  const noted = isSwitchNote(text)
  const transcript = typeof input.agent_transcript_path === 'string' ? input.agent_transcript_path : (workerFileById(project, agentId)?.file ?? null)
  // Its task's root brief as kept on its record (rootBrief.ts); its transcript's first message only for older workers.
  const brief = carryOnBriefOf(project.id, run) ?? (transcript ? readOriginalBrief(transcript) : null)
  const prompt =
    switchBrief({
      task: run.task,
      from: s.from,
      to: s.to,
      previousId: agentId,
      note: noted ? redactSecrets(text) : null,
      brief,
      worker: run.worker,
      continuation: noted
        ? undefined
        : continuationPrompt({ task: run.task, brief, last: transcript ? readLastWords(transcript) : null, transcript, source: 'usage' }).replace(
            /when it paused work for the plan usage limit/,
            'when the user switched its worker'
          )
    }) + timingTail(agentId)
  // Handed over before its end is recorded, so it never shows as finished (Ready for review) in between.
  updateExternalRun(project.id, agentId, { handedOver: true })
  const reply = handleHook(project, input)
  updateExternalRun(project.id, agentId, {
    handedOver: true,
    handedOverWhy: switchWhy(s.to),
    switchTo: { ...s, phase: 'handedOver' },
    summary: `Handed over to ${switchLabel(s.to)}: you switched its worker.\n\n${redactSecrets(text).slice(0, 1800)}`
  })
  // Evani.App's own hand-over of this very worker: the one carry-on that may take its job's admin yes (SAFE-33, R2-M1).
  const shared = redactSecrets(prompt)
  expectAppCarryOn(project.id, agentId, { how: 'switch', brief: shared, workers: [parseCodexTarget(s.to) ? run.worker : s.to], by: 'orchestrator' })
  emit({ kind: 'switch', project, agentId, from: s.from, to: s.to, task: run.task, prompt: shared, noted })
  return reply
}

// A Codex worker (workerAccount.ts runCodexWorker) whose switch you asked for ended its turn: as
// switchEnd above, with its last reply and its original brief from the run (it has no Claude
// transcript). `end` ends its run. true: it handed over, and the orchestrator is told to carry the
// job on with the model you chose (so its reply is not sent as a final report); false: as usual.
export function codexSwitchEnd(project: Project, agentId: string, last: string, brief: string | null, end: () => void): boolean {
  const run = getActivity(project.id).runs.find((r) => r.id === agentId)
  const s = run?.switchTo
  const decision = switchStop({ switchTo: s, pausing: beingPaused(project.id, agentId) })
  if (!run || !s || decision === 'none') return false
  if (decision !== 'handover') {
    updateExternalRun(project.id, agentId, { switchTo: undefined, switchNote: { text: decision === 'pausedOff' ? PAUSED_OFF_NOTE : FINISHED_FIRST_NOTE, at: Date.now() } })
    return false
  }
  const noted = isSwitchNote(last)
  brief = carryOnBriefOf(project.id, run) ?? brief
  const prompt =
    switchBrief({
      task: run.task,
      from: s.from,
      to: s.to,
      previousId: agentId,
      note: noted ? redactSecrets(last) : null,
      brief,
      worker: run.worker,
      continuation: noted
        ? undefined
        : continuationPrompt({ task: run.task, brief, last: last || null, transcript: null, source: 'usage' }).replace(/when it paused work for the plan usage limit/, 'when the user switched its worker')
    }) + timingTail(agentId)
  updateExternalRun(project.id, agentId, { handedOver: true })
  end()
  updateExternalRun(project.id, agentId, {
    handedOver: true,
    handedOverWhy: switchWhy(s.to),
    switchTo: { ...s, phase: 'handedOver' },
    summary: `Handed over to ${switchLabel(s.to)}: you switched its model.

${redactSecrets(last).slice(0, 1800)}`
  })
  // Evani.App's own hand-over of this very worker (SAFE-33, R2-M1): the same worker type carries it on.
  const shared = redactSecrets(prompt)
  expectAppCarryOn(project.id, agentId, { how: 'switch', brief: shared, workers: [run.worker], by: 'orchestrator' })
  emit({ kind: 'switch', project, agentId, from: s.from, to: s.to, task: run.task, prompt: shared, noted })
  return true
}
codexWorkerDesk.switchStep = codexSwitchStep
codexWorkerDesk.switchEnd = codexSwitchEnd

// A worker asked for a handoff note (or that chose to hand over after the nudge)
// ended its turn: the orchestrator is asked to start a fresh worker from the
// note, or, without a usable note, from where it got to. Its thread ends
// "handed over" (no ready card: its work isn't finished). Null: it simply
// finished (nudged, but it wrote its report rather than a note).
async function handover(project: Project, input: any, asked: boolean): Promise<object | null> {
  const agentId: string = input.agent_id
  const text = String(input.last_assistant_message ?? '')
  // A final report ends it as finished even when its note was asked for (leanCore.ts handoverEnd).
  const end = handoverEnd(text, asked)
  if (!end) return null
  const noted = end === 'note'
  // This path precedes the normal stop check. Read the same post-edit evidence now,
  // without writing a completion result or treating a previous turn's green check as current.
  const facts = await readFacts(agentId, input.agent_transcript_path, project.path)
  const { check } = doneGateDecision({ enabled: false, facts, stopHookActive: false, blockedAtEdit: null, readOnly: false, skip: false, holding: false })
  const previous = getActivity(project.id).runs.find((r) => r.id === agentId)
  const run = previous && { ...previous, check: check ?? undefined }
  const worker = run?.worker || String(input.agent_type || 'opus-high')
  const task = run?.task || 'the task'
  const transcript = typeof input.agent_transcript_path === 'string' ? input.agent_transcript_path : (workerFileById(project, agentId)?.file ?? null)
  // Its task's root brief as kept on its record (and, for a tab's helper, the tab's newest message to it: rootBrief.ts);
  // its transcript's first message only for a worker started before briefs were kept.
  const brief = carryOnBriefOf(project.id, run) ?? (transcript ? readOriginalBrief(transcript) : null)
  const prompt =
    (noted
      ? handoverBrief({ task, worker, note: redactSecrets(text), brief, previousId: agentId, run })
      : withLink(
          continuationPrompt({ task, brief, last: transcript ? redactSecrets(readLastWords(transcript) ?? '') : null, transcript, source: 'usage', progress: carryProgress(run) }).replace(
            /when it paused work for the plan usage limit/,
            'when its memory got too long'
          ),
          agentId
        )) + timingTail(agentId)
  // Handed over before its end is recorded, so it never shows as finished (Ready for review) in between.
  updateExternalRun(project.id, agentId, { handedOver: true })
  const reply = handleHook(project, input)
  updateExternalRun(project.id, agentId, { handedOver: true, summary: `Handed over to a fresh worker: its memory was very long.\n\n${redactSecrets(text).slice(0, 1800)}` })
  // "Remaining work: routine" with a cheaper listed worker: the carry-on goes to that worker (downshiftTarget, rightSize.ts).
  const next = noted && addinsOf(getState().settings).rightSize
    ? downshiftTarget({
        prompt,
        current: worker,
        handover: { run, project, automatic: accountModeOf(getState().settings) === 'automatic' },
        roster: rosterFor(workerPolicyOf(project)),
        burn: burnGate.isOn(project.id),
        checksFailing: run?.check?.state === 'failing'
      })
    : null
  // Evani.App's own hand-over of this very worker (SAFE-33, R2-M1): the worker its notice names carries it on.
  const shared = redactSecrets(prompt)
  expectAppCarryOn(project.id, agentId, { how: 'memory', brief: shared, workers: [next?.name ?? worker], by: 'orchestrator' })
  emit({ kind: 'handover', project, agentId, worker, task, prompt: shared, noted, next: next?.name ?? null })
  return reply
}
