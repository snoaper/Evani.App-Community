// Phone approvals, wired to the real app (docs/remote.md "Phone approvals"; the rules: phoneApprovalCore.ts).
// Always on (Bible TOOL-21): no switch, no per-request setting; the old phone-approvals.json is no longer read.
// - who called (the PreToolUse hook's agent id for the call's tool_use id; a Codex run's own id);
// - the paired phones (remote.ts): the list goes out as the event approval:update, the bytes in pieces
//   when a phone asks (approvals.chunk), and its Approve / Reject comes back (approvals.decide);
// - the thread's line in the project chat ("Phone approval · <thread>: Approved on your phone"), and the
//   agent's message when no call waits any more (a Restart & update pause, the wait ran out).

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Project } from '../shared/types'
import { askMaxWaitMinutes } from '../shared/askUser'
import { ownerHeader } from '../shared/ownerWord'
import { PHONE_APPROVAL_CANCEL_TOOL_FULL_NAME, PHONE_APPROVAL_TOOL_FULL_NAME, type PhoneApprovalView } from '../shared/phoneApproval'
import { createPhoneApprovals, type ApprovalOutcome, type ApprovalResult } from './phoneApprovalCore'
import { setPhoneApprovalHandlers } from './phoneApprovalTool'
import { onReleaseAskWaits } from './askUserTool'
import { getActivity, onHookEvent } from './activity'
import { getState } from './store'
import { queue } from './queueControl'
import * as chat from './chat'
import { remoteForward, remotePhonesPaired, setApprovalPort } from './remote'
import { CODEX_RUN_META } from './deviceMcpHttpCore'
import { keysFolder } from './keyFolderGate'

const log = (line: string) => console.log(`[phone approval] ${line}`)

// ---- Who called: tool_use id -> agent, from the PreToolUse hook ----

const callers = new Map<string, { projectId: string; agentId: string }>()
onHookEvent((project, event, _activity, input) => {
  if (event !== 'PreToolUse' || !input?.tool_use_id || (input.tool_name !== PHONE_APPROVAL_TOOL_FULL_NAME && input.tool_name !== PHONE_APPROVAL_CANCEL_TOOL_FULL_NAME)) return
  callers.set(String(input.tool_use_id), { projectId: project.id, agentId: input.agent_id || 'orchestrator' })
  while (callers.size > 200) callers.delete(callers.keys().next().value!)
})

function whoCalled(projectId: string, extra: any): string {
  const run = extra?._meta?.[CODEX_RUN_META]
  if (typeof run === 'string' && getActivity(projectId).runs.some((r) => r.id === run)) return run
  const id = typeof extra?._meta?.['claudecode/toolUseId'] === 'string' ? extra._meta['claudecode/toolUseId'] : ''
  const c = id ? callers.get(id) : undefined
  if (c && c.projectId === projectId) {
    callers.delete(id)
    return c.agentId
  }
  return 'orchestrator'
}

// ---- The requests ----

const inside = (file: string, dir: string): boolean => {
  const rel = path.relative(path.resolve(dir), path.resolve(file))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}

const approvals = createPhoneApprovals({
  now: Date.now,
  newId: () => `pa-${randomUUID()}`,
  phonePaired: () => remotePhonesPaired(),
  fileSize: (file) => {
    try {
      const st = fs.statSync(file)
      return st.isFile() ? st.size : null
    } catch {
      return null
    }
  },
  readFile: (file) => {
    try {
      return new Uint8Array(fs.readFileSync(file))
    } catch {
      return null
    }
  },
  broadcast: (list) => remoteForward('approval:update', [list]),
  sent: (view) => chat.postNotice(view.projectId, `Sent to your phone for approval · ${view.thread || 'Orchestrator'}: ${view.caption}`, 'info'),
  ended: (view, agentId, line, outcome, late) => {
    chat.postNotice(view.projectId, `Phone approval · ${view.thread || 'Orchestrator'}: ${line}`, outcome.kind === 'decided' && outcome.decision.verdict === 'reject' ? 'error' : 'info')
    if (late) void lateAnswer(view, agentId, line, outcome)
  }
})

// No call waits any more: the answer goes to the agent as a message (the owner's decision carries their mark).
async function lateAnswer(view: PhoneApprovalView, agentId: string, line: string, outcome: ApprovalOutcome): Promise<void> {
  const owner = outcome.kind === 'decided' ? ('phone' as const) : undefined
  const text = `Phone approval ${view.id} (“${view.caption}”): ${line}`
  try {
    if (agentId === 'orchestrator') {
      if (!chat.chatStatus(view.projectId).open) {
        const project = getState().projects.find((p) => p.id === view.projectId)
        if (project) await chat.openChat(project)
      }
      queue.send(view.projectId, text, [], 'steer', owner ? { byYou: true, owner } : {})
    } else await queue.sendToThread(view.projectId, agentId, text, 'steer', [], !!owner, owner)
  } catch (e) {
    log(`answer for ${view.id} not delivered: ${(e as Error).message}`)
  }
}

const toolResult = (r: ApprovalResult) => ({
  content: [{ type: 'text' as const, text: r.owner ? `${ownerHeader('phone')}\n${r.text}` : r.text }],
  ...(r.isError ? { isError: true } : {})
})

function threadTitle(projectId: string, agentId: string): string {
  if (agentId === 'orchestrator') return 'Orchestrator'
  return getActivity(projectId).runs.find((r) => r.id === agentId)?.task ?? 'Thread'
}

setPhoneApprovalHandlers({
  request: async (project: Project, args, extra: any) => {
    const agentId = whoCalled(project.id, extra)
    const raw = String(args.path ?? '').trim()
    const file = raw ? (path.isAbsolute(raw) ? raw : path.resolve(project.path, raw)) : ''
    // Evani.App's own data and the keys folder never go to a phone, whatever their type.
    if (file && (inside(file, app.getPath('userData')) || inside(file, keysFolder()))) return toolResult({ text: 'Not sent: that file is in Evani.App’s own data or keys folder.', isError: true })
    const waitMs = askMaxWaitMinutes(getState().settings) * 60_000
    const r = await approvals.request({ projectId: project.id, agentId, thread: threadTitle(project.id, agentId), path: file, caption: args.caption, question: args.question }, { waitMs, signal: extra?.signal })
    if (r.id && !r.isError) log(`${r.id}: ${r.outcome}`)
    return toolResult(r)
  },
  cancel: (project: Project, args, extra: any) => toolResult(approvals.cancel(project.id, whoCalled(project.id, extra), String(args.id ?? '')))
})

// Restart & update or a usage pause: waiting calls return now ("still waiting"); the phone keeps the request.
onReleaseAskWaits((projectIds) => approvals.releaseWaits(projectIds))

setApprovalPort({
  list: () => approvals.list(),
  chunk: (projectId, id, offset) => approvals.chunk(projectId, id, offset),
  decide: (projectId, id, decision) => approvals.decide(projectId, id, decision)
})
