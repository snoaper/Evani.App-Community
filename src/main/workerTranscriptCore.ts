// Where a worker's own transcript is. A worker run in a session of its own (run_worker_on_account,
// src/main/workerAccount.ts) keeps it as <workerSessionId>.jsonl in its account's project folder,
// never as <session>/subagents/agent-<id>.jsonl. Looking only for the agent file made every such
// worker that edited nothing read as "Couldn't find its transcript", and the tidy-up archived it as
// "Its worker's record is gone" two minutes after it ended (2026-10-24, ac8fcd9b046453254).
// Electron-free: transcript.ts passes in the file system and the folders.

export interface WorkerTranscriptRun {
  id: string
  sessionId?: string // the orchestrator conversation a reply resumed it in
  workerSessionId?: string // its own session (an own-session worker)
  codexThreadId?: string
  codexModel?: string
  account?: string // the Claude account it ran on
}

export interface WorkerTranscriptDeps {
  projectAccount: string // the project's own account, when the run names none
  // <account's projects folder>/<project slug>/<session id>.jsonl
  sessionPath(account: string, sessionId: string): string
  exists(file: string): boolean
  // The session anywhere this project's transcripts may be (every known account, any project folder).
  sessionAnywhere(sessionId: string): string | null
  // A sub-agent worker's agent-<id>.jsonl (transcript.ts agentFile).
  agentFile(agentId: string, sessionId?: string): { file: string; sessionId: string } | null
}

const ID = /^[A-Za-z0-9_-]+$/

// A transient I/O failure is insufficient evidence to archive a thread.
// Directory probes can encounter ordinary files, hence ENOTDIR as well.
export function requireMissingTranscriptPath(error: unknown): void {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
}

// Codex keeps a rollout, never a Claude subagent file. A mixed history can still
// name an explicit Claude session, which must remain readable after a handover.
const codexOnly = (run: WorkerTranscriptRun) => !run.workerSessionId && !!(run.codexThreadId || run.codexModel)

export function workerTranscriptFile(run: WorkerTranscriptRun, d: WorkerTranscriptDeps): { file: string; sessionId: string } | null {
  if (codexOnly(run)) return null
  const own = run.workerSessionId
  if (own && ID.test(own)) {
    // Its own account's folder first (as threadRepair.ts transcriptOf), then wherever the session
    // went (a worker moved to another account at a safe point takes its session with it).
    const direct = d.sessionPath(run.account || d.projectAccount, own)
    if (d.exists(direct)) return { file: direct, sessionId: own }
    const moved = d.sessionAnywhere(own)
    if (moved) return { file: moved, sessionId: own }
  }
  return d.agentFile(run.id, run.sessionId)
}

// The same look without blocking the main thread (the delivery check, queueControl.ts): every file call is async.
export interface WorkerTranscriptDepsAsync {
  projectAccount: string
  sessionPath(account: string, sessionId: string): string
  exists(file: string): Promise<boolean>
  sessionAnywhere(sessionId: string): Promise<string | null>
  agentFile(agentId: string, sessionId?: string): Promise<{ file: string; sessionId: string } | null>
}

export async function workerTranscriptFileAsync(run: WorkerTranscriptRun, d: WorkerTranscriptDepsAsync): Promise<{ file: string; sessionId: string } | null> {
  if (codexOnly(run)) return null
  const own = run.workerSessionId
  if (own && ID.test(own)) {
    const direct = d.sessionPath(run.account || d.projectAccount, own)
    if (await d.exists(direct)) return { file: direct, sessionId: own }
    const moved = await d.sessionAnywhere(own)
    if (moved) return { file: moved, sessionId: own }
  }
  return d.agentFile(run.id, run.sessionId)
}

// What a worker's transcript lookup depends on, as one key (queueControl.ts): a kept answer is reused only while the
// run still names the same sessions and account (and the project its conversation and account: `project`), so a worker
// resumed elsewhere is looked for again at once. The first two lines are the project and the worker.
export function transcriptLookupKey(projectId: string, agentId: string, run: WorkerTranscriptRun | undefined, project: { sessionId?: string; account?: string } = {}): string {
  return [projectId, agentId, run ? 'run' : 'none', run?.sessionId ?? '', run?.workerSessionId ?? '', run?.account ?? '', project.sessionId ?? '', project.account ?? '', run?.codexThreadId ?? '', run?.codexModel ?? ''].join('\n')
}

// The helper a conversation of its own belongs to, when the thread view (or the Transcript viewer) opens it by its
// session id (ThreadView.tsx refOf): the run whose own session it is. Without it the transcript was read as a plain
// chat, so the pictures the helper read or made, its kept copies and its Visual review steps never showed in its
// thread (the Evani.Dev reviewer "Score procedural realism pairs 1-4", 2026-11-04: 9 pictures read, none shown).
// Never the project's orchestrator conversation. Undefined: not a helper's own session.
export function ownSessionRunOf<R extends { id: string; workerSessionId?: string; startedAt?: number }>(runs: readonly R[], sessionId: string | undefined, orchestratorSessionId?: string): R | undefined {
  if (!sessionId || !ID.test(sessionId) || sessionId === orchestratorSessionId) return undefined
  let found: R | undefined
  for (const r of runs) if (r.workerSessionId === sessionId && ID.test(r.id) && (!found || (r.startedAt ?? 0) > (found.startedAt ?? 0))) found = r
  return found
}
