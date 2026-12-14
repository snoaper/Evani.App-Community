// The Motion tab's agent tools for each project's in-process `vibedeck` MCP server (orchestrator.ts);
// workers inherit them, Codex workers get them through the shared tools. What they do lives in
// motion.ts, which sets the desk here; this file stays light so orchestrator.ts can import it
// without an import cycle (like evaniDevStatusTool.ts).
//
//   motion_open           open (or make) a motion in the tab; the calling thread drives it
//   motion_create_job     a NEW motion with its own Motion AI, started with a brief and a length
//                         (the New button + first message; motionJobCore.ts)
//   motion_write          write or replace files of the motion on screen: one checkpoint per call,
//                         then the stage's verdict (it loaded, or what broke)
//   motion_frame          the picture at a moment (PNG)
//   motion_status         the stage, its console, the history and the exports
//   motion_export         start an MP4 / WebM / GIF export (with the sound)
//   motion_export_status  how an export is going
//
// The agent keeps full freedom: it writes its own animation code; the tools only put it on screen.
// Who calls: the PreToolUse hook notes tool_use id -> agent (motion.ts feeds noteMotionCaller), and a
// Codex run passes its id in _meta[CODEX_RUN_META] (as modelUseCaller.ts does).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { MOTION_PRODUCER_NOTE } from '../shared/motionProducer'
import { createCallerMap, type HookInput } from './planCore'
import { CODEX_RUN_META } from './deviceMcpHttpCore'

export const MOTION_TOOL_NAMES = ['motion_open', 'motion_create_job', 'motion_write', 'motion_frame', 'motion_status', 'motion_export', 'motion_export_status'] as const
export const MOTION_TOOL_FULL_NAMES = MOTION_TOOL_NAMES.map((n) => `mcp__vibedeck__${n}`)

export type MotionToolResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean }

export interface MotionToolDesk {
  open(projectId: string, agentId: string, args: { slug?: string; title?: string }): Promise<MotionToolResult> | MotionToolResult
  createJob(projectId: string, agentId: string, args: import('./motionJobCore').MotionJobArgs): Promise<MotionToolResult> | MotionToolResult
  write(projectId: string, agentId: string, args: { files: unknown; why?: string }): Promise<MotionToolResult> | MotionToolResult
  frame(projectId: string, args: { t: number; width?: number }): Promise<MotionToolResult> | MotionToolResult
  status(projectId: string): Promise<MotionToolResult> | MotionToolResult
  exportStart(projectId: string, agentId: string, format: 'mp4' | 'webm' | 'gif'): Promise<MotionToolResult> | MotionToolResult
  exportStatus(projectId: string, jobId?: string): Promise<MotionToolResult> | MotionToolResult
}

let desk: MotionToolDesk | null = null
export function setMotionToolDesk(d: MotionToolDesk | null): void {
  desk = d
}

const callers = createCallerMap(200, MOTION_TOOL_FULL_NAMES, true)
export function noteMotionCaller(projectId: string, input: HookInput): void {
  callers.note(projectId, input)
}

let liveRun: (projectId: string, runId: string) => boolean = () => false
export function setMotionLiveRunCheck(fn: (projectId: string, runId: string) => boolean): void {
  liveRun = fn
}

// The agent behind a call (`extra`: the MCP handler's second argument); unknown: the orchestrator.
export function motionCallerOf(projectId: string, extra: unknown): string {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  const run = meta?.[CODEX_RUN_META]
  if (typeof run === 'string' && run && liveRun(projectId, run)) return run
  const toolUseId = typeof meta?.['claudecode/toolUseId'] === 'string' ? (meta['claudecode/toolUseId'] as string) : undefined
  return callers.who(projectId, toolUseId, undefined)
}

const off: MotionToolResult = { content: [{ type: 'text', text: 'The Motion tab isn’t available right now.' }], isError: true }
const safe = async (fn: () => Promise<MotionToolResult> | MotionToolResult): Promise<MotionToolResult> => {
  if (!desk) return off
  try {
    return await fn()
  } catch (e) {
    return { content: [{ type: 'text', text: `The Motion tab couldn’t do that: ${String((e as Error)?.message ?? e).slice(0, 300)}` }], isError: true }
  }
}

const CONTRACT =
  'A motion is a folder motion/<slug>/ in the project: motion.json (title, width, height, fps, duration, entry, background, audio clips (a clip’s "ducking": true lowers it while a voice plays; an object of sidechain settings tunes it), markers) and your own code. The entry (scene.js, an ES module, or an .html page) must define window.seek(t) that draws the exact moment t in seconds, and a #stage element or <canvas id="stage">. Everything must follow t (no wall clock); the preview and every export call the same seek(t). The kit is at /kit/engine.js (makeStage, headline, pop, spring, ease...); you may write everything yourself instead.'

export function motionTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      'motion_open',
      `Open a motion in the project's Motion tab, where the user watches it play live while you build it. Give slug to open one, title to make a new one from a small template (a short working title, never the request's words), or neither for the newest. You become the thread the tab's prompts and Stop go to. ${MOTION_PRODUCER_NOTE} ${CONTRACT}`,
      { slug: z.string().max(60).optional(), title: z.string().max(120).optional() },
      async (args, extra) => safe(() => desk!.open(project.id, motionCallerOf(project.id, extra), args)),
      { annotations: { readOnlyHint: false, title: 'Open a motion' } }
    ),
    tool(
      'motion_create_job',
      `Make a NEW Motion job and start it: the same as the user pressing New in the Evani.Motion tab and sending the brief. It appears in the tab's Jobs list at once and the motion's own Motion AI (one per motion, so several jobs run side by side, at most 3 working at once) starts on it with no one typing. Give brief (what the film is about: the subject, audience, tone, key points; the Motion AI plans the film from it and may ask the user questions in the tab) and duration_minutes (REQUIRED: the target length, a number of minutes such as 3 or 1.5, or "m:ss"). title is optional (a short working title; left out, it is made from the brief). Omit openai_model and effort to keep the project’s choice. For a project on OpenAI, you may request an automatic Codex model id and an exact supported effort on that same account. Without a usable duration nothing is made and you get an error: ask the user for the length, never guess it. Returns the motion id (its slug) and status. No approval card: use it when the user asks for a motion graphic or video in Evani.Motion. To build a motion yourself or with a worker instead, use motion_open.`,
      {
        brief: z.string().max(8000).optional(),
        duration_minutes: z.union([z.number(), z.string().max(20)]).optional(),
        title: z.string().max(120).optional(),
        openai_model: z.string().trim().min(1).max(160).optional(),
        effort: z.string().trim().min(1).max(32).optional()
      },
      async (args) => safe(() => desk!.createJob(project.id, 'orchestrator', args)),
      { annotations: { readOnlyHint: false, title: 'Create a motion job' } }
    ),
    tool(
      'motion_write',
      'Write or replace text files of the motion on screen (paths relative to its folder, e.g. scene.js or motion.json; put binary files such as sounds or pictures there with your own tools). One call is one checkpoint the user can undo; the reply says whether the page loaded or what broke. You may also edit the folder with your normal file tools: each settled change is a checkpoint too.',
      { files: z.array(z.object({ path: z.string().max(200), content: z.string() })).min(1).max(20), why: z.string().max(300).optional() },
      async (args, extra) => safe(() => desk!.write(project.id, motionCallerOf(project.id, extra), args)),
      { annotations: { readOnlyHint: false, title: 'Write motion files' } }
    ),
    tool(
      'motion_frame',
      'The picture of the motion on screen at moment t (seconds), as the export will draw it. width: the picture width (default 960).',
      { t: z.number().min(0), width: z.number().int().min(64).max(1920).optional() },
      async (args) => safe(() => desk!.frame(project.id, args)),
      { annotations: { readOnlyHint: true, title: 'Motion frame' } }
    ),
    tool(
      'motion_status',
      'The Motion tab now: the motion on screen, whether its page plays or what broke (with the console), its checkpoints (newest first), who drives it, and the exports.',
      {},
      async () => safe(() => desk!.status(project.id)),
      { annotations: { readOnlyHint: true, title: 'Motion status' } }
    ),
    tool(
      'motion_export',
      'Export the motion on screen as an MP4, WebM or GIF, frame by frame from the same renderer as the preview, with the mixed sound (GIFs have no sound). It runs in the background; check it with motion_export_status.',
      { format: z.enum(['mp4', 'webm', 'gif']) },
      async (args, extra) => safe(() => desk!.exportStart(project.id, motionCallerOf(project.id, extra), args.format)),
      { annotations: { readOnlyHint: false, title: 'Export a motion' } }
    ),
    tool(
      'motion_export_status',
      'How an export is going (job_id from motion_export; left out: the latest), and the finished files.',
      { job_id: z.string().max(80).optional() },
      async (args) => safe(() => desk!.exportStatus(project.id, args.job_id)),
      { annotations: { readOnlyHint: true, title: 'Motion export status' } }
    )
  ]
}
