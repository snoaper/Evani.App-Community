// "Concept review" (src/shared/conceptReview.ts): while the project's latest confirmed brief says
// "Concept review: on", every worker the orchestrator starts gets the concept-first directive added to
// its prompt by this PreToolUse hook (Claude and Codex workers both start from an Agent call, so both
// get it). A later confirmed brief without the tick switches it off again. Off: the hook changes nothing.
import { RESEARCHER } from '../shared/research'
import { withConceptDirective } from '../shared/conceptReview'
import { requestBrief, scheduledTurn, submittedRequestForJob } from './completionRequestBridge'
import { tmsLaunchPrompt } from '../shared/tmsSkill'
import { egmLaunchPrompt } from '../shared/egm'
import { SCHEDULED_RUN_NOTE } from '../shared/schedule'
import { promptStagesRuntime } from './promptStagesBridge'
import { rootCauseDesk } from './rootCauseCore'
import { bindingOn, ticketFor } from './startBinding'
import { withTicket } from '../shared/startPacket'
// Stage 6 T7 (tools.startPacket): the start packet after the brief (startPacketMain.ts); off and shadow: the brief as it is.
import { sealAgentPrompt } from './startPacketMain'
// Stage 6 T8 (tools.oneStart on): a worker below a problem request's floor is raised in place, as run_worker does, never refused.
import { oneStartOn } from './oneStartMode'
import { expandHookInput } from './carryOnRef'

// Stage 5 S3's switch, read safely: a problem reading it leaves the brief as it is.
const bindingSafe = (): boolean => { try { return bindingOn() } catch { return false } }
const on = new Set<string>() // project ids whose latest confirmed brief has Concept review on

export function setConceptReview(projectId: string, value: boolean): void {
  if (value) on.add(projectId)
  else on.delete(projectId)
}
export const conceptReviewOn = (projectId: string): boolean => on.has(projectId)

// The hook's answer for one tool call: {} or the Agent call with the directive added to its prompt.
// A problem request's launch rule (src/main/rootCauseCore.ts, src/shared/fiveWhys.ts) shares this hook,
// so a worker launch has one hook that rewrites its prompt: a weak worker is refused with the one to
// start instead, and the 5 Whys directive is added to the prompt with the concept directive.
export function conceptReviewHook(projectId: string, original: any): object {
  // Carry on by reference (ORCH-31, carryOnRef.ts): the orchestrator's one-line start becomes the stored brief here, the
  // one hook that rewrites a start's prompt; with nothing stored the start is refused in plain words, never started bare.
  let input = original
  if (original?.hook_event_name === 'PreToolUse' && !original.agent_id) {
    const r = expandHookInput(projectId, original)
    if ('error' in r) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.error } }
    input = r.input
  }
  const asked = typeof original?.tool_input?.prompt === 'string' ? original.tool_input.prompt : undefined
  try {
    if (input?.hook_event_name !== 'PreToolUse' || input.agent_id) return {} // only the orchestrator's own worker launches
    const tool = String(input.tool_name ?? '')
    if (tool !== 'Agent' && tool !== 'Task') return {}
    const ti = input.tool_input
    if (!ti || typeof ti.prompt !== 'string') return {}
    const rewritten = (prompt: string, extra: object = {}): object =>
      prompt === asked && !Object.keys(extra).length ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...ti, prompt, ...extra } } }
    // Stage 5 S3, jobs.binding on: the start ticket goes at the end of the brief, so Evani.App knows which start
    // this agent is when two of one type come up together (activity.ts confirmTicket). Shadow and off: nothing.
    const ticketed = (p: string): string => (bindingSafe() && input.tool_use_id ? withTicket(p, ticketFor(projectId, String(input.tool_use_id))) : p)
    if (ti.subagent_type === RESEARCHER) {
      return rewritten(sealAgentPrompt(projectId, input, ticketed(ti.prompt)))
    }
    const raise = (() => { try { return oneStartOn() } catch { return false } })()
    const rootCause: { deny: string } | { prompt: string; worker?: string } | null = raise
      ? (ti.resume ? null : rootCauseDesk()?.forWorker(projectId, String(ti.subagent_type ?? ''), ti.prompt) ?? null)
      : rootCauseDesk()?.launch(projectId, input) ?? null
    if (rootCause && 'deny' in rootCause) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: rootCause.deny } }
    const raisedTo = rootCause && 'worker' in rootCause ? rootCause.worker : undefined
    let prompt = rootCause?.prompt ?? ti.prompt
    const origin = submittedRequestForJob(projectId, undefined, true)
    // Parent guidance, including explicit off, wins for the concept directive.
    if (!(origin && promptStagesRuntime()?.ensure(origin)) && on.has(projectId)) prompt = withConceptDirective(prompt)
    // Detailed object building (TOOL-32, src/shared/tmsSkill.ts): a job confirmed with the tick on starts each of its
    // workers with the skill's directive and route, read from the job's own confirmed brief; off: nothing.
    prompt = tmsLaunchPrompt(prompt, requestBrief(origin), String(raisedTo ?? ti.subagent_type ?? ''))
    // EGM — Evani Game Builder (TOOL-36, src/shared/egm.ts): a job confirmed with the tick on starts each of its workers
    // with the EGM directive, read from the job's own confirmed brief; off: nothing.
    prompt = egmLaunchPrompt(prompt, requestBrief(origin), String(raisedTo ?? ti.subagent_type ?? ''))
    // A helper a scheduled run starts is told it is one (ASK-16): nobody is there to answer its cards.
    if (scheduledTurn(projectId) && !prompt.includes(SCHEDULED_RUN_NOTE)) prompt = `${prompt.trimEnd()}

${SCHEDULED_RUN_NOTE}`
    prompt = sealAgentPrompt(projectId, input, ticketed(prompt))
    return rewritten(prompt, raisedTo ? { subagent_type: raisedTo } : {})
  } catch {
    // A reference still starts with its expanded brief, never the bare line.
    return input !== original && typeof input?.tool_input?.prompt === 'string'
      ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...input.tool_input } } }
      : {}
  }
}
