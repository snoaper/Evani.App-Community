// Wires the 5 Whys desk (rootCauseCore.ts; src/shared/fiveWhys.ts) to the real app: who calls
// share_root_cause (the PreToolUse hook's caller; a Codex run's authenticated id must agree), the job's
// and each worker's originating request, the project's roster with Settings › Models applied, and the
// orchestrator chat the card goes into. Loaded once from index.ts. No model calls, nothing waits.
// The 5 Whys switch is read from each request's full confirmed message (requestBrief), not its saved
// text, which is only the owner's words. Posted cards are kept in root-cause-cards.json and go back into
// their chat when it reopens (a restart rebuilds the chat from the saved conversation, which never had
// them). Reports that never reached the chat (rootCauseMissed.ts) are delivered once, the same way.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import { getActivity, onHookEvent } from './activity'
import { getState } from './store'
import * as chat from './chat'
import { CODEX_RUN_META } from './deviceMcpHttpCore'
import { requestBrief, submittedRequestForJob } from './completionRequestBridge'
import { writeFileAtomicSync } from './atomicWriteCore'
import { MISSED_ROOT_CAUSES, MISSED_ROOT_CAUSES_MARKER } from './rootCauseMissed'
import { setRootCauseHandler } from './rootCauseTool'
import { bindRootCauseDesk, createRootCauseDesk, requestRefOf, taskRootOf, type RequestRef, type RootCauseStore, type StoredRootCause } from './rootCauseCore'
import { promptKey } from '../shared/promptGroups'
import { rosterFor, workerPolicyOf } from '../shared/workers'
import type { SubmittedRequest } from '../shared/submittedRequest'
import { FIVE_WHYS_TITLE, type RootCauseInput } from '../shared/fiveWhys'

const ref = (r: SubmittedRequest | null | undefined): RequestRef | undefined => requestRefOf(r, requestBrief(r))
const cardsFile = () => path.join(app.getPath('userData'), 'root-cause-cards.json')
const projectOf = (projectId: string) => getState().projects.find((p) => p.id === projectId)

const desk = createRootCauseDesk({
  jobRequest: (projectId) => ref(submittedRequestForJob(projectId, projectOf(projectId)?.activeWorkerModelJob, true)),
  agentRequest: (projectId, agentId) => ref(getActivity(projectId).runs.find((r) => r.id === agentId)?.submittedRequest),
  roster: (projectId) => {
    const p = projectOf(projectId)
    return p ? rosterFor(workerPolicyOf(p)) : []
  },
  runTitle: (projectId, agentId) => getActivity(projectId).runs.find((r) => r.id === agentId)?.task,
  taskOf: (projectId, agentId) => taskRootOf(getActivity(projectId).runs, agentId),
  fileExists: (projectId, ref) => {
    const root = projectOf(projectId)?.path
    if (!root) return false
    try {
      return fs.statSync(path.resolve(root, ref)).isFile()
    } catch {
      return false
    }
  },
  postItem: (projectId, item) => chat.postItem(projectId, item),
  store: {
    load: () => (fs.existsSync(cardsFile()) ? (JSON.parse(fs.readFileSync(cardsFile(), 'utf8')) as RootCauseStore) : undefined),
    save: (value) => writeFileAtomicSync(cardsFile(), JSON.stringify(value))
  },
  anchors: (projectId) => chat.chatAnchors(projectId),
  now: Date.now,
  newId: () => randomUUID().slice(0, 12)
})
bindRootCauseDesk(desk)

const toolUseIdOf = (extra: any): unknown => extra?._meta?.['claudecode/toolUseId']
const codexRunOf = (extra: any): string | null => (typeof extra?._meta?.[CODEX_RUN_META] === 'string' ? extra._meta[CODEX_RUN_META] : null)

setRootCauseHandler((project, args, extra) => {
  const who = desk.who(project.id, toolUseIdOf(extra))
  const codex = codexRunOf(extra)
  return desk.share(project.id, codex && who !== codex ? null : who, (args ?? {}) as RootCauseInput)
})

// The missed reports (rootCauseMissed.ts), once: each filed under its own request (found from the
// worker that did the work) and placed right under the owner's request message.
let missedDone = false
function deliverMissed(): void {
  if (missedDone) return
  missedDone = true
  const list: StoredRootCause[] = MISSED_ROOT_CAUSES.flatMap((m) => {
    if (!projectOf(m.projectId)) return []
    const run = getActivity(m.projectId).runs.find((r) => r.id === m.agentId)
    const request = run?.submittedRequest
    return [{
      card: {
        id: `root-cause-missed-${m.submissionId.slice(0, 8)}`,
        projectId: m.projectId,
        agentId: m.agentId,
        worker: run?.task ?? m.worker,
        title: FIVE_WHYS_TITLE,
        problem: m.problem,
        branches: m.branches,
        fix: m.fix,
        details: m.details,
        requestKey: request ? promptKey(request) : `submission:${m.submissionId}`,
        at: m.at
      },
      after: [m.submissionId]
    }]
  })
  try { desk.redeliver(MISSED_ROOT_CAUSES_MARKER, list) } catch { /* tried again next start */ }
}

// A chat opened (at start, or after its conversation restarted): its kept cards go back where they showed.
chat.onChatOpened((projectId) => {
  deliverMissed()
  desk.restore(projectId, (itemId) => chat.chatHasItem(projectId, itemId), (fn) => chat.arrangeItems(projectId, fn))
})

onHookEvent((project, event, _activity, input) => {
  if (event === 'PreToolUse') desk.note(project.id, input)
})
