// The model provider tools (model_provider_add, model_provider_list, model_provider_remove) for
// each project's in-process `vibedeck` MCP server (orchestrator.ts); its workers inherit them.
// What they do lives in modelProviders.ts, which registers itself here (setModelProviderDesk);
// this file stays light so orchestrator.ts and workerAccount.ts can import it without pulling in
// the chat (import cycles), like mailTool.ts. No tool takes or returns a key: a key is named
// (key_name, from the user's keys folder) and Evani.App asks the user on its key card.
// Docs: docs/model-providers.md.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import type { ModelProviderView } from '../shared/modelProviders'

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

export const MODEL_PROVIDER_TOOL_NAMES = { add: 'model_provider_add', list: 'model_provider_list', remove: 'model_provider_remove' } as const
const full = (n: string) => `mcp__vibedeck__${n}`
// All three need no permission card of their own: add and list change nothing outside Evani.App's
// own list (a key is only read after the user's key card), and remove always asks on its own card.
export const MODEL_PROVIDER_TOOL_FULL_NAMES = Object.values(MODEL_PROVIDER_TOOL_NAMES).map(full)

// The orchestrator's one line on it (orchestrator.ts orchestratorPrompt).
import { MODEL_PROVIDER_PROMPT_NOTE } from '../shared/bible/tools' // words: the Evani Bible
import { OWN_MODEL_SERVER } from '../shared/bible/tools' // words: the Evani Bible
export { MODEL_PROVIDER_PROMPT_NOTE }

const ADD_DESCRIPTION =
  `Add a model of the user’s own to Evani.App (a local model in Ollama or LM Studio 0.4.1+, or ${OWN_MODEL_SERVER}), next to the built-in Claude and OpenAI accounts. ` +
  'It checks the address, looks for the model in the server’s list (/v1/models), sends one tiny test message and one tiny tool call, and answers in plain words what worked (reachable, model found, tool calls OK or not). ' +
  'It is saved only when the test message was answered (or save_anyway is true). A model without tool calls is saved as "chat only": it can’t run Evani.App’s agents. ' +
  'Adding a second model at the same address adds it to that provider. Never pass a key: when the server needs one, pass key_name (a key in the user’s keys folder, see key_list); the user is asked on a card first. ' +
  'A server that answers only OpenAI’s chat format (vLLM, llama.cpp’s server and the like) is added with format "openai": Evani.App reaches it through its format bridge, once that is switched on.'
const LIST_DESCRIPTION = 'List the user’s own model providers (local or custom models added with model_provider_add): name, id, address, models, whether they can make tool calls, the last test, which projects run on them and each one’s usage policy; plus the local tools on this PC (e.g. a video model). Never shows keys.'
const REMOVE_DESCRIPTION =
  'Remove one of the user’s own model providers (by id or name, from model_provider_list). The user confirms on a card first. Projects running on it go back to their Claude account; its saved key is forgotten.'

export interface ProviderSession {
  id: string
  name: string
  model: string
  env: Record<string, string> // ANTHROPIC_BASE_URL and the rest, for one session only
}

export interface ModelProviderDesk {
  add(projectId: string, args: unknown, signal?: AbortSignal): Promise<ToolResult>
  list(): ToolResult | Promise<ToolResult>
  remove(projectId: string, args: unknown, signal?: AbortSignal): Promise<ToolResult>
  // The environment and model for one session on a provider, or why it can't run there.
  session(id: string, model?: string | null): ProviderSession | { error: string }
  // The saved providers, without secrets.
  views(): ModelProviderView[]
}

let desk: ModelProviderDesk | null = null

export function setModelProviderDesk(d: ModelProviderDesk | null): void {
  desk = d
}

// For orchestrator.ts and workerAccount.ts (main process only: the env carries the key).
export function providerSessionFor(id: string, model?: string | null): ProviderSession | { error: string } {
  if (!desk) return { error: 'Your own models aren’t available right now.' }
  try {
    return desk.session(id, model)
  } catch (e) {
    return { error: (e as Error).message }
  }
}

export function providerViews(): ModelProviderView[] {
  try {
    return desk?.views() ?? []
  } catch {
    return []
  }
}

const unavailable: ToolResult = { content: [{ type: 'text', text: 'Your own models aren’t available right now.' }], isError: true }
const signalOf = (extra: unknown): AbortSignal | undefined => {
  const s = (extra as { signal?: unknown } | undefined)?.signal
  return s instanceof AbortSignal ? s : undefined
}
const failed = (e: unknown): ToolResult => ({ content: [{ type: 'text', text: `It didn’t work: ${(e as Error).message}` }], isError: true })

export function modelProviderTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      MODEL_PROVIDER_TOOL_NAMES.add,
      ADD_DESCRIPTION,
      {
        base_url: z.string().describe('The server’s web address, e.g. http://localhost:11434 (Ollama) or http://localhost:1234 (LM Studio). Without /v1.'),
        model: z.string().describe('The model’s name exactly as the server lists it, e.g. qwen3-coder:30b'),
        name: z.string().optional().describe('A short name the user sees, e.g. "Ollama on this PC". Default: from the address.'),
        key_name: z.string().optional().describe('Only when the server needs a key: its name in the user’s keys folder, as key_list shows it. Never the key itself.'),
        tools: z.boolean().optional().describe('Whether the model can make tool calls, when the test can’t tell. The test’s answer wins.'),
        images: z.boolean().optional().describe('Request a synthetic image-understanding check before enabling pictures; a declaration alone never enables it.'),
        context_tokens: z.number().optional().describe('Its context window in tokens, when known (agent work needs 64000 or more). Evani.App also asks Ollama or LM Studio for the figure it really runs the model with, and that one is used and checked against the tool set.'),
        save_anyway: z.boolean().optional().describe('Save it even though the test message wasn’t answered (e.g. the server is off right now). Default false.'),
        policy: z
          .object({
            canDo: z.array(z.object({ job: z.string(), note: z.string().optional(), match: z.array(z.string()).optional() })).optional(),
            cannotDo: z.array(z.object({ reason: z.string(), useInstead: z.string(), match: z.array(z.string()).optional() })).optional(),
            limits: z.object({ concurrency: z.number().optional(), gpuHeavy: z.boolean().optional(), typicalRun: z.string().optional(), sizeRules: z.string().optional() }).optional(),
            license_name: z.string().optional(),
            licenseNote: z.string().optional()
          })
          .passthrough()
          .optional()
          .describe('Its usage policy, when the user says what it is for: canDo (jobs it is good at), cannotDo (what it is not for, each with useInstead), limits, licence. Workers asked for something under cannotDo are refused; unclear jobs wait for the user’s OK. Optional.'),
        policy_file: z.string().optional().describe('Or the full path of a file that says what it can and can’t do ("Can do" / "Cannot do" sections), read once into its policy. Optional.'),
        format: z.enum(['anthropic', 'openai']).optional().describe('Which format the server answers: "anthropic" (the default: Anthropic’s messages format, as Ollama and LM Studio do) or "openai" for a server that answers only OpenAI’s chat format (POST /v1/chat/completions), which Evani.App reaches through its format bridge.')
      },
      async (args, extra) => {
        if (!desk) return unavailable
        try {
          return await desk.add(project.id, args, signalOf(extra))
        } catch (e) {
          return failed(e)
        }
      }
    ),
    tool(MODEL_PROVIDER_TOOL_NAMES.list, LIST_DESCRIPTION, {}, async () => {
      if (!desk) return unavailable
      try {
        return desk.list()
      } catch (e) {
        return failed(e)
      }
    }),
    tool(
      MODEL_PROVIDER_TOOL_NAMES.remove,
      REMOVE_DESCRIPTION,
      { provider: z.string().describe('The provider’s id (mp-…) or name, as model_provider_list shows it') },
      async (args, extra) => {
        if (!desk) return unavailable
        try {
          return await desk.remove(project.id, args, signalOf(extra))
        } catch (e) {
          return failed(e)
        }
      }
    )
  ]
}
