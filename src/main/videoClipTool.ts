// The "make a video clip" tools (video_clip_start, video_clip_status, video_clip_cancel) for each
// project's in-process `vibedeck` MCP server (orchestrator.ts); its workers inherit them. They run a
// local video generator on this PC (LTX-2.3 first; src/shared/localGenerators.ts) through the
// one-at-a-time queue in localGeneratorCore.ts. What they do lives in localGenerators.ts, which
// registers itself here (setLocalToolsDesk); this file stays light so orchestrator.ts can import it
// without pulling in the chat (import cycles), like modelProviderTool.ts. Docs: docs/local-tools.md.
//
// Each tool carries the generator's usage policy: in plain words in its description, as the whole
// object in `_meta` under app.evani/usagePolicy, and its MCP hints as annotations. Evani.App
// enforces it itself before each start (decideUse: allow, deny with what to use instead, or ask the
// user on Evani.App's own card), so a helper can't talk its way past it.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { POLICY_META_KEY, policyBriefLine, renderPolicy, type UsagePolicy } from '../shared/usagePolicy'
import type { LocalGeneratorView } from '../shared/localGenerators'
import { localToolsNoteText } from '../shared/bible/tools' // words: the Evani Bible

export type ToolResult = {
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

export const VIDEO_CLIP_TOOL_NAMES = {
  start: 'video_clip_start',
  status: 'video_clip_status',
  cancel: 'video_clip_cancel'
} as const
const full = (n: string) => `mcp__vibedeck__${n}`
// None needs a permission card of its own: start is checked against the usage policy (and asks the
// user on its own card when a job isn't clearly covered), writes only into the calling project's
// generated/video folder, and status and cancel only touch Evani.App's own queue.
export const VIDEO_CLIP_TOOL_FULL_NAMES = Object.values(VIDEO_CLIP_TOOL_NAMES).map(full)
export const VIDEO_CLIP_START_FULL_NAME = full(VIDEO_CLIP_TOOL_NAMES.start)

export interface LocalToolsDesk {
  start(projectId: string, args: unknown, signal?: AbortSignal): Promise<ToolResult>
  status(projectId: string, args: unknown): ToolResult
  cancel(projectId: string, args: unknown): ToolResult
  // The video generator offered to helpers right now (installed and switched on), or null.
  offeredVideo(): LocalGeneratorView | null
}

let desk: LocalToolsDesk | null = null

export function setLocalToolsDesk(d: LocalToolsDesk | null): void {
  desk = d
}

const offered = (): LocalGeneratorView | null => {
  try {
    return desk?.offeredVideo() ?? null
  } catch {
    return null
  }
}

// The start tool's description: what it does, then the policy in plain words.
export function videoStartDescription(name: string, policy: UsagePolicy | null | undefined): string {
  return (
    `Make a short video clip with ${name}, a video model on this PC. It queues the job (one at a time on this PC, checking the computer has room first, at low priority) and answers at once with a job id; ` +
    'poll video_clip_status every minute or two until it is done (a clip takes minutes, a big one much longer), then use the saved file. The clip is saved in this project under generated/video/ (an .mp4, with a .json note of what was asked). ' +
    'Give purpose (what the clip is for, in a few words) and prompt (what the clip shows: subject, action, camera, light, sound). Evani.App checks both against the usage policy below: a job it is not for is refused with what to use instead; one it doesn’t clearly cover waits for the user’s OK on a card. ' +
    `Sizes: width and height divisible by 64, frames = 8 x K + 1 at 24 fps (default 768 x 512, 49 frames, about 2 s; start small).\n\nUsage policy of ${name}:\n${renderPolicy(policy)}`
  )
}

// The orchestrator's and workers' one line on local tools (orchestrator.ts), or '' when none is offered.
export function LOCAL_TOOLS_PROMPT_NOTE(role: 'orchestrator' | 'worker'): string {
  const g = offered()
  if (!g) return ''
  const who = role === 'orchestrator' ? 'you and your workers' : 'you'
  return localToolsNoteText(who, g.name, policyBriefLine(g.policy))
}

const unavailable: ToolResult = {
  content: [{ type: 'text', text: 'Local tools aren’t available right now.' }],
  isError: true
}
const signalOf = (extra: unknown): AbortSignal | undefined => {
  const s = (extra as { signal?: unknown } | undefined)?.signal
  return s instanceof AbortSignal ? s : undefined
}
const failed = (e: unknown): ToolResult => ({
  content: [{ type: 'text', text: `It didn’t work: ${(e as Error).message}` }],
  isError: true
})

// The tools, only when a video generator is offered (Settings › Accounts › Local models and tools).
export function videoClipTools(project: Project): SdkMcpToolDefinition<any>[] {
  const g = offered()
  if (!g) return []
  const policy = g.policy ?? null
  const meta = {
    [POLICY_META_KEY]: policy ?? {
      title: g.name,
      canDo: [],
      cannotDo: [],
      limits: {},
      note: 'No usage policy yet: every use needs the user’s OK.'
    }
  }
  const hints = {
    title: `Make a video clip (${g.name})`,
    readOnlyHint: policy?.readOnlyHint ?? false,
    destructiveHint: policy?.destructiveHint ?? false,
    idempotentHint: policy?.idempotentHint ?? false,
    openWorldHint: policy?.openWorldHint ?? false
  }
  const start = tool(
    VIDEO_CLIP_TOOL_NAMES.start,
    videoStartDescription(g.name, policy),
    {
      purpose: z.string().describe('What the clip is for, in a few words, e.g. "trailer shot of the castle level" or "animate the title screenshot". Checked against the usage policy.'),
      prompt: z.string().describe('What the clip shows: subject, action, camera move, light, style and sound. One paragraph, no on-screen text.'),
      image_path: z.string().optional().describe('Image to video: the full path of a start image (PNG or JPG).'),
      width: z.number().optional().describe('Width in pixels, divisible by 64 (default 768).'),
      height: z.number().optional().describe('Height in pixels, divisible by 64 (default 512).'),
      frames: z.number().optional().describe('Frames at 24 fps, 8 x K + 1 (default 49, about 2 s; 121 is 5 s).'),
      seed: z.number().optional().describe('A seed, to make the same clip again (default random).')
    },
    async (args, extra) => {
      if (!desk) return unavailable
      try {
        return await desk.start(project.id, args, signalOf(extra))
      } catch (e) {
        return failed(e)
      }
    },
    { annotations: hints }
  )
  start._meta = { ...(start._meta ?? {}), ...meta }
  return [
    start,
    tool(
      VIDEO_CLIP_TOOL_NAMES.status,
      'How the video clips from video_clip_start are doing: queued, waiting for room on this PC, running (with progress), done (with the saved file), failed (with why, in plain words) or cancelled. Give job_id for one job; leave it out for this project’s recent jobs.',
      {
        job_id: z.string().optional().describe('The job id video_clip_start gave (vj-…)')
      },
      async (args) => {
        if (!desk) return unavailable
        try {
          return desk.status(project.id, args)
        } catch (e) {
          return failed(e)
        }
      },
      {
        annotations: {
          title: 'Video clip status',
          readOnlyHint: true,
          openWorldHint: false
        }
      }
    ),
    tool(
      VIDEO_CLIP_TOOL_NAMES.cancel,
      'Cancel a video clip job from video_clip_start (queued or running). A running one is stopped at once and its unfinished file removed.',
      {
        job_id: z.string().describe('The job id video_clip_start gave (vj-…)')
      },
      async (args) => {
        if (!desk) return unavailable
        try {
          return desk.cancel(project.id, args)
        } catch (e) {
          return failed(e)
        }
      },
      {
        annotations: {
          title: 'Cancel a video clip',
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      }
    )
  ]
}
