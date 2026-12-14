import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import type { CloudMediaDesk } from './cloudMediaCore'
import { callerOf, currentCaller, paidGate, withCaller } from './modelUseCaller'
import { MEDIA_START_FIELDS, mediaStartAttachments, mediaStartOptions } from './cloudMediaInputsTool'
import { outputOf, type CloudMediaPreferred } from '../shared/cloudMediaPreference'
export const CLOUD_MEDIA_TOOL_NAMES = { list:'cloud_media_models',start:'cloud_media_start',status:'cloud_media_status',cancel:'cloud_media_cancel',save:'cloud_media_save' } as const
export const CLOUD_MEDIA_TOOL_FULL_NAMES = Object.values(CLOUD_MEDIA_TOOL_NAMES).map(name=>`mcp__vibedeck__${name}`)
let desk:CloudMediaDesk|undefined
export const setCloudMediaDesk=(value:CloudMediaDesk):void=>{desk=value}
// The user's preferred model per image, video and audio (Settings), set by cloudMedia.ts. It only marks a model in the list.
let preferences:()=>CloudMediaPreferred=()=>({})
export const setCloudMediaPreferences=(fn:()=>CloudMediaPreferred):void=>{preferences=fn}
async function listWithPreference(current:CloudMediaDesk,projectId:string){
  const reply=await current.list(projectId),preferred=preferences()
  return {...reply,models:reply.models.map((m:{id:string})=>{const kind=outputOf({id:m.id});return kind&&preferred[kind]===m.id?{...m,preferred:true}:m}),note:'preferred: true marks the model the user prefers for that kind of output. Offer it first when you ask with request_model_use, unless the user named another model or provider.'}
}
const signalOf=(extra:unknown):AbortSignal|undefined=>{const signal=(extra as {signal?:unknown})?.signal;return signal instanceof AbortSignal?signal:undefined}
// One start, as the agent that called it (the paid-model gate uses up that agent’s grant). A grant taken
// for a start that never reached the server (refused or failed first) is ready again.
function paidStart<T>(agentId:string,run:()=>Promise<T>):Promise<T> {
  return withCaller(agentId,async()=>{try{return await run()}finally{const grant=currentCaller()?.grantId;if(grant)paidGate()?.restore(grant)}})
}
async function answer(run:()=>Promise<unknown>) {
  try{return {content:[{type:'text' as const,text:JSON.stringify(await run())}]}}
  catch(e){return {content:[{type:'text' as const,text:e instanceof Error?e.message:'Cloud media is unavailable.'}],isError:true}}
}
export function cloudMediaTools(project:Project):SdkMcpToolDefinition<any>[] {
  if(!desk)return []
  const current=desk
  return [
    tool(CLOUD_MEDIA_TOOL_NAMES.list,'List verified Evani image, video and speech generators, request settings, output expectations and quoted credits. Generators cannot act as chat models or orchestrators.',{},()=>answer(()=>listWithPreference(current,project.id)),{annotations:{readOnlyHint:true,openWorldHint:true}}),
    tool(CLOUD_MEDIA_TOOL_NAMES.start,'Create one image, video or speech job through the signed-in Evani account. First list cloud_media_models. Supply a stable unique request_id (16–128 letters/digits/hyphens/underscores) and reuse it for this exact request. It spends the user’s Evani credits, so it needs the user’s approval first: ask with request_model_use (purpose, at least two options, estimated credits) and wait for their Approve. Each approval covers one start of that model; with none, this call is refused with "approval required" and nothing is spent. An uncertain submission must be checked with cloud_media_status, never restarted with a new ID. Each model’s accepted attachments (project files: first/last frame, reference pictures, videos, audio, a picture to edit), options (length, resolution, size, voice...) and limits are in cloud_media_models capabilities; anything else is refused before the server is called. Longer, larger or reference-video requests cost more: estimate from capabilities.price. Read its outputNote before approval. WAN2.1 makes about 5 seconds with aspect ratio and dimensions following the source image; its 720p-class request is not a fixed 1280 × 720 output guarantee.',{
      request_id:z.string().min(16).max(128),model_id:z.string().min(1).max(80),purpose:z.string().min(1).max(200),prompt:z.string().min(1).max(10000).describe('Each model\'s prompt length is in cloud_media_models capabilities.prompt.'),negative_prompt:z.string().max(1000).optional(),seed:z.number().int().min(-1).max(2147483647).optional(),source_job_id:z.string().min(16).max(128).optional().describe('For image-edit/image-to-video models: an existing completed image job from this account and project, already saved with cloud_media_save. No arbitrary URL or path.'),
      ...MEDIA_START_FIELDS
    },(args,extra)=>answer(()=>paidStart(callerOf(project.id,extra),()=>current.start(project.id,{requestId:args.request_id,modelId:args.model_id,purpose:args.purpose,input:{prompt:args.prompt,...(args.negative_prompt===undefined?{}:{negativePrompt:args.negative_prompt}),...(args.seed===undefined?{}:{seed:args.seed}),...(args.source_job_id===undefined?{}:{sourceJobId:args.source_job_id}),...mediaStartOptions(args)},...mediaStartAttachments(args)},signalOf(extra)))),{annotations:{readOnlyHint:false,idempotentHint:true,openWorldHint:true}}),
    tool(CLOUD_MEDIA_TOOL_NAMES.status,'Check this project’s existing Evani media job without resubmitting it. Poll no faster than every five seconds. Completion must be settled before cloud_media_save can download the artifact. A failed or cancelled job has reason (plain words: why, and what to do); pass it on instead of starting the same request again.',{job_id:z.string().min(16).max(128)},args=>answer(()=>current.status(project.id,args.job_id)),{annotations:{readOnlyHint:false,idempotentHint:true,openWorldHint:true}}),
    tool(CLOUD_MEDIA_TOOL_NAMES.cancel,'Request cancellation of this project’s Evani media job. Credit stays reserved until the provider confirms cancellation/failure; uncertain jobs need reconciliation.',{job_id:z.string().min(16).max(128)},args=>answer(()=>current.cancel(project.id,args.job_id)),{annotations:{readOnlyHint:false,idempotentHint:true,openWorldHint:true}}),
    tool(CLOUD_MEDIA_TOOL_NAMES.save,'Download a completed, settled media artifact into this project’s generated/cloud-media folder. The app validates provider origin, size, binary type and project path; it refuses links/junctions and never overwrites changed files. No arbitrary URL or output path is accepted.',{job_id:z.string().min(16).max(128)},(args,extra)=>answer(()=>current.save(project.id,args.job_id,signalOf(extra))),{annotations:{readOnlyHint:false,idempotentHint:true,openWorldHint:true}})
  ]
}
