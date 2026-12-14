// The paid-model tools on each project's in-process `vibedeck` MCP server (orchestrator.ts), for the
// orchestrator and workers on both engines (Codex runs reach them through codexSharedTools.ts):
//   model_use_catalog  read only: the Evani models, their list prices, the user's setting for each,
//                      the credit balance, and this agent's open requests and ready approvals
//   request_model_use  ask the user before spending credits: a purpose and 2 to 4 options
// Light on purpose (modelUse.ts registers the handlers), so orchestrator.ts imports it without a cycle.

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import type { ModelUseCard } from '../shared/modelUse'
import { creditText } from '../shared/modelUse'
import { MAX_MODEL_USE_OPTIONS, MODEL_USE_CATALOG_TOOL_NAME, REQUEST_MODEL_USE_TOOL_NAME, type CatalogModel, type ToolResult } from './modelUseCore'
import { callerOf } from './modelUseCaller'
import { MEDIA_OUTPUTS, resolvePreferred, type CloudMediaPreferred } from '../shared/cloudMediaPreference'

export interface ModelUseHandlers {
  request(projectId: string, agentId: string, args: unknown, signal?: AbortSignal): Promise<ToolResult>
  mine(projectId: string, agentId: string): { open: ModelUseCard[]; ready: { modelId: string; label: string; estimate: number }[] }
  catalog(): Promise<CatalogModel[]>
  balance(): Promise<number | null>
  // The user's preferred Evani Cloud model per output type, and whether Evani Cloud first is on (credits added).
  preferences(): { preferred: CloudMediaPreferred; cloudFirst: boolean }
}
let handlers: ModelUseHandlers | null = null
export function setModelUseHandlers(h: ModelUseHandlers): void {
  handlers = h
}

export const MODEL_USE_CATALOG_DESCRIPTION =
  'List the paid Evani models (Evani Cloud image, video and speech generators, and language models you can run a worker on) with their list prices, ' +
  "the user's setting for each (Auto, Manual or Off), the user's credit balance, and your own open requests and ready approvals. Read only: it spends nothing. " +
  `Using any of these models spends the user's Evani credits, so ask first with ${REQUEST_MODEL_USE_TOOL_NAME}.`

export const REQUEST_MODEL_USE_DESCRIPTION =
  "Ask the user before you use a paid Evani model (it spends their Evani credits). Without their approval the paid call is refused. " +
  `Give the purpose and 2 to ${MAX_MODEL_USE_OPTIONS} options (e.g. the model you'd prefer and a cheaper or quicker one), each with the model_id from ${MODEL_USE_CATALOG_TOOL_NAME}, ` +
  'your estimated credits, its quality impact and an attempts note. The user sees each option with your estimate next to their balance, and approves one or says no. ' +
  'Write plainly and realistically, like a colleague, not a warning: generation often takes more than one attempt, results vary, and an estimate is not a guarantee. ' +
  'Example attempts note: "Usually 1 to 2 tries; a second try costs the same again." ' +
  'Each approval covers one use of that model by you and ends with your thread; another call needs a new request. ' +
  `For image, video or audio, include the user's preferred model (preferred_models in ${MODEL_USE_CATALOG_TOOL_NAME}) as an option; it is shown first and marked recommended. If the user asked for another model or provider by name, put their words in user_named_model. A preference never approves anything. ` +
  'wait=false (default): the card stays open and you carry on with other work; when you can do no more without the model, call again with the same options and wait=true. ' +
  'If the user says no, carry on without it and say what you could not do.'

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

export function modelUseTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(
      MODEL_USE_CATALOG_TOOL_NAME,
      MODEL_USE_CATALOG_DESCRIPTION,
      {},
      async (_args, extra: any) => {
        if (!handlers) return text('The Evani model list is not available right now.', true)
        const agentId = callerOf(project.id, extra)
        let models: CatalogModel[]
        try {
          models = (await handlers.catalog()).filter((m) => m.role !== 'processor')
        } catch (e) {
          return text(`The Evani model list can't be read right now (${(e as Error).message}).`, true)
        }
        const balance = await handlers.balance()
        const mine = handlers.mine(project.id, agentId)
        const prefs = handlers.preferences()
        // A preference that can't be used any more (off, gone from the list) reads as no preference.
        const preferred_models: Record<string, { model_id: string; name: string } | null> = {}
        for (const o of MEDIA_OUTPUTS) {
          const usable = resolvePreferred(o, prefs.preferred, models)
          preferred_models[o] = usable ? { model_id: usable.id, name: usable.label } : null
        }
        return text(
          JSON.stringify({
            balance_credits: balance,
            models: models.map((m) => ({ model_id: m.id, name: m.label, kind: m.role === 'worker' ? 'language' : 'media', list_price: m.price ?? null, setting: m.mode, available: m.state === 'ready' && m.active && m.mode !== 'off' })),
            your_open_requests: mine.open.map((c) => ({ purpose: c.purpose, options: c.options.map((o) => `${o.label}, about ${creditText(o.estimateCredits)} credits`) })),
            preferred_models,
            evani_cloud_first: prefs.cloudFirst,
            your_ready_approvals: mine.ready.map((g) => ({ model_id: g.modelId, name: g.label, estimate_credits: g.estimate })),
            note: `Using a model spends credits: ask first with ${REQUEST_MODEL_USE_TOOL_NAME}. Models set to Off can't be used. preferred_models is the user's choice per image, video and audio (null: no preference, pick the best fit): offer that model first unless the user named another model or provider. A preference never approves anything.`
          })
        )
      },
      { annotations: { title: 'List paid Evani models', readOnlyHint: true } }
    ),
    tool(
      REQUEST_MODEL_USE_TOOL_NAME,
      REQUEST_MODEL_USE_DESCRIPTION,
      {
        purpose: z.string().describe('What the paid model is for, in one plain sentence the user reads on the card'),
        options: z
          .array(
            z.object({
              model_id: z.string().describe(`A model id from ${MODEL_USE_CATALOG_TOOL_NAME}`),
              estimated_credits: z.number().describe('Your estimate of the credits this use will cost'),
              quality_impact: z.string().describe('What this choice means for the result, in plain words'),
              attempts_note: z.string().describe('How many tries it may take, realistically (generation often needs more than one)'),
              settings: z
                .object({ seconds: z.number().optional(), resolution: z.string().optional(), width: z.number().optional(), height: z.number().optional(), reference_video_seconds: z.number().optional() })
                .optional()
                .describe('For a media model: the settings you plan to use (length, resolution or size, reference video length). Evani.App quotes from them too.')
            })
          )
          .describe(`2 to ${MAX_MODEL_USE_OPTIONS} options`),
        recommended: z.number().int().optional().describe('The option you recommend, counting from 1'),
        user_named_model: z.string().optional().describe('Only if the user asked for a particular model or provider by name: their words. Then the user’s preferred model is not pushed.'),
        inputs: z.array(z.enum(['image', 'video', 'audio'])).optional().describe('For media: the kinds of files the request attaches (a picture, a video or audio). A preferred model that can’t take them is skipped.'),
        wait: z.boolean().optional().describe('true: wait for the answer now (when you can do nothing more without it)')
      },
      async (args, extra: any) => {
        if (!handlers) return text('Paid Evani models are not available right now. Carry on without one and say so in your report.', true)
        return handlers.request(project.id, callerOf(project.id, extra), args, extra?.signal)
      },
      { annotations: { title: 'Ask to use a paid Evani model' } }
    )
  ]
}
