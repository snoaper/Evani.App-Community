// The run_worker_on_account tool and the Agent-call guard, for each orchestrator's session
// (orchestrator.ts). What they do lives in workerAccount.ts, which registers itself here;
// this file stays light so orchestrator.ts can import it without pulling in the chat
// (import cycles), like handoffTool.ts.
//
// The guard: a worker you put on another usage account than its orchestrator's can't run
// inside the orchestrator's session (one Claude Code process, one sign-in), so its Agent
// call is refused with a note to start it with run_worker_on_account instead, which runs
// it in a session of its own on that account (src/shared/workerAccount.ts).

import { tool, type CanUseTool, type HookCallbackMatcher, type Options, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { ONE_START_TOOL_FULL_NAME, RUN_WORKER_TOOL_DESCRIPTION, RUN_WORKER_TOOL_FULL_NAME, RUN_WORKER_TOOL_NAME } from './workerAccountCore'
import { ONE_START_DESCRIPTION, ONE_START_TOOL } from './oneStartCore'
import type { QQRecommendation } from '../shared/qqReviewerRoute'

import { callerOf, withCaller } from './modelUseCaller'
import { workerByName, workerRunOf } from '../shared/workers'
import { TOPIC_EXAMPLES } from '../shared/bible/orchestration' // words: the Evani Bible

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

// The options for a worker's own session: the orchestrator's own, built for that account,
// with permission cards that say which worker asks (runId).
export type OwnSessionOptionsFor = (account: string, runId: string, providerModel?: string) => Options

export interface RunWorkerArgs {
  cloud_model?: string // exact model from the signed-in Evani account: Auto, or Manual with a paid-model grant
  reviewer?: QQRecommendation
  subagent_type: string
  description: string
  prompt: string
  model?: string // a worker on an OpenAI account: the Codex model id (default: the project's worker model, else the account's default)
  effort?: string // a worker on an OpenAI account: its reasoning effort (one the model lists; default: from the worker name)
  topic?: string // the Threads tab topic it belongs to (src/shared/threadTopics.ts): a "Topic:" line in its brief
  // Stage 5 S3 (src/shared/startPacket.ts): the job to file it under, or the task it carries on. Left out, Evani.App
  // files it under the request this turn works on; an id that names nothing here is noted, never refused.
  job?: string
  task?: string
  owner_card?: string // with task: the owner's answered card that chose this worker's model for that waiting task (ownerModelSwitch.ts)
}

interface Handlers {
  run: (project: Project, args: RunWorkerArgs, optionsFor: OwnSessionOptionsFor) => Promise<ToolResult> | ToolResult
  guard: (project: Project, input: any) => object | Promise<object>
}

let handlers: Handlers | null = null

export function setWorkerAccountHandlers(h: Handlers): void {
  handlers = h
}

// The latest orchestrator session's way to make a worker's own session, per project (Stage 6 T2: an Agent call the
// guard redirects is started from it by Evani.App itself while the one chain of checks drives; workerAccount.ts).
const latestOptionsFor = new Map<string, OwnSessionOptionsFor>()
export const ownSessionOptionsFor = (projectId: string): OwnSessionOptionsFor | undefined => latestOptionsFor.get(projectId)

// The one input shape: run_worker and its alias run_worker_on_account are one definition by two names (Stage 6 T8). With
// `oneStart` its first three fields are described as a start of their own, not as a refused Agent call repeated.
function runWorkerShape(oneStart: boolean) {
  return {
      subagent_type: z.string().describe(oneStart ? 'The worker’s name, exactly as in the roster (e.g. opus-high)' : 'The worker’s name, exactly as in the refused Agent call'),
      description: z.string().describe(oneStart ? 'The task’s short title: it becomes its title in Threads' : 'The task’s short title, exactly as in the refused Agent call'),
      prompt: z.string().describe(oneStart ? 'The worker’s full brief' : 'The worker’s full brief, exactly as in the refused Agent call'),
      cloud_model: z.string().optional().describe('Run this worker on an Evani Cloud language model from model_provider_list (its exact model id). Auto models run straight away. A Manual model spends the user’s Evani credits on a model they keep for their own choice, so ask first with request_model_use and wait for their Approve (one start per approval). Off models never run. The app rechecks policy. This works from Claude or OpenAI orchestrators.'),
      reviewer: z.object({ engine: z.enum(['claude', 'codex']), model: z.string().min(1), account: z.string().optional(), effort: z.string().optional() }).optional().describe('Your QQloop reviewer recommendation: exact model, optional usage account and effort. This is a preference; availability, usage and Auto/Manual policy still apply. It never grants permission for Manual.'),
      topic: z.string().optional().describe('The topic this job belongs to in the Threads tab: one feature area or workstream, named in about four to six plain words so the heading says what is in it (e.g. ' + TOPIC_EXAMPLES + '; not one word like "Update"; a shorter name is still accepted). Reuse an open topic for a follow-up (review, QQ check, check, "part N", carry-on). Same as a "Topic: <name>" line in the brief.'),
      model: z.string().optional().describe("Only for a worker on an OpenAI account: any Codex model id that account offers and that is switched on (your instructions list them, e.g. gpt-6.1-sol, gpt-6.1-terra; the reply lists them if yours isn't offered). Leave it out for the project's default worker model."),
      effort: z.string().optional().describe('Only for a worker on an OpenAI account: its reasoning effort, one the model lists (e.g. low, medium, high, xhigh). Leave it out to take it from the worker name (opus-high: high).'),
      job: z.string().optional().describe('Usually leave it out: Evani.App files the worker under the request this turn works on. Name another job only when this work is for it: its job number (J12), or the thread id of a helper already in that job.'),
      task: z.string().optional().describe('Only to carry on an earlier helper\'s task with a fresh worker: its task number (J12·T2) or that helper\'s thread id. It joins that task, whatever its description says; a task whose helper is still running is not started twice.'),
      owner_card: z.string().optional().describe("With task (a thread id) of a task Evani.App is picking back up (e.g. waiting for usage): the id of the owner's own answered card in this project that chose this worker's model for it (\"Switch to Opus\"). Evani.App checks the card; then nothing new starts: that task's own pick-up carries on in the same thread on this worker's model, now when it has room. Your own words never count")
  }
}

// `oneStart` (Stage 6 T8, tools.oneStart on): the one start tool, run_worker, with the one description; else today's
// run_worker_on_account. The same handler and input shape either way.
export function runWorkerTool(project: Project, optionsFor: OwnSessionOptionsFor, oneStart = false): SdkMcpToolDefinition<any> {
  latestOptionsFor.set(project.id, optionsFor)
  return tool(
    oneStart ? ONE_START_TOOL : RUN_WORKER_TOOL_NAME,
    oneStart ? ONE_START_DESCRIPTION : RUN_WORKER_TOOL_DESCRIPTION,
    runWorkerShape(oneStart),
    async (args, extra) => {
      if (!handlers) return { content: [{ type: 'text', text: `${RUN_WORKER_TOOL_NAME} is not available right now.` }], isError: true }
      const a = args as RunWorkerArgs
      // The owner's own card choice of model for a task being picked back up: never a new start (one copy), its pick-up
      // carries on in the same thread on this worker's model once Evani.App has checked the card (ownerModelSwitch.ts).
      if (a.owner_card) {
        if (!a.task) return { content: [{ type: 'text', text: 'Nothing was started: owner_card needs task, the thread id of the waiting task it is for.' }], isError: true }
        const w = workerByName(a.subagent_type)
        const run = w ? workerRunOf(w) : undefined
        if (!run) return { content: [{ type: 'text', text: `Nothing was started: there is no worker called ${a.subagent_type}.` }], isError: true }
        const r = await (await import('./ownerModelSwitch')).ownerModelSwitch(project.id, String(a.task), String(a.owner_card), run.model, run.effort)
        return { content: [{ type: 'text', text: r.text }], isError: r.isError }
      }
      const run = handlers.run
      // As the agent that called it: a Manual Evani Cloud model uses up that agent’s paid-model grant.
      return withCaller(callerOf(project.id, extra), () => run(project, args as RunWorkerArgs, optionsFor))
    }
  )
}

// Every Agent call (and every call of the tool above) goes through the guard first.
export function workerAccountGuard(project: Project): HookCallbackMatcher {
  return {
    matcher: `Agent|Task|SendMessage|${RUN_WORKER_TOOL_FULL_NAME}|${ONE_START_TOOL_FULL_NAME}`,
    hooks: [async (input) => (handlers ? ((await handlers.guard(project, input)) as any) : {})]
  }
}

// Permission cards from a worker's own session say which worker asks (its thread in Threads).
export function asWorkerAsking(canUseTool: CanUseTool, runId: string): CanUseTool {
  return (name, input, opts) => canUseTool(name, input, { ...opts, agentID: opts.agentID ?? runId })
}
