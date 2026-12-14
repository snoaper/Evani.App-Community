import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { Project } from '../shared/types'
import { gamePolicyRuntime } from './gameEnginePolicyRuntime'
import { GAME_POLICY_TOOLS } from './gameEnginePolicyRuntimeCore'
export const GAME_POLICY_TOOL_NAMES=GAME_POLICY_TOOLS.map(name=>`mcp__vibedeck__${name}`)
export function gameEnginePolicyTools(project:Project):SdkMcpToolDefinition<any>[] {
  const call=async(extra:any,fn:(runId:string)=>unknown|Promise<unknown>)=>{
    try{const run=gamePolicyRuntime.caller(project.id,extra?._meta?.['claudecode/toolUseId']);return {content:[{type:'text' as const,text:JSON.stringify(await fn(run))}]}}
    catch(e){return {content:[{type:'text' as const,text:(e as Error).message}],isError:true}}
  }
  return [
    tool('game_engine_status','Read this task’s actual human engine choice and app-captured Evani test receipts. Worker claims cannot grant an opt-out. For a technical limitation, run foreground cargo test in the actual Evani project, prepare a compatible local draft in .vibedeck/contributions, then use game_engine_review_fallback.',{},(_args,extra)=>call(extra,run=>gamePolicyRuntime.status(project.id,run)),{annotations:{readOnlyHint:true}}),
    tool('game_engine_review_fallback','Request a separate read-only technical review of actual Evani attempt receipts and an unchanged local/private contribution. A successful review admits only this task and engine. This never publishes or uploads the contribution. No attempt or missing evidence means no fallback.',{
      engine:z.enum(['unity','unreal','godot','phaser','three.js','babylon.js','bevy','other']),
      relativePath:z.string().regex(/^\.vibedeck\/contributions\/[a-zA-Z0-9_-]+\.(?:md|patch|json)$/),
      mode:z.enum(['local-compatible-extension','isolated-alternate']),limitation:z.string().min(1).max(2000)
    },(args,extra)=>call(extra,run=>gamePolicyRuntime.reviewFallback(project.id,run,args,(extra as any)?.signal)),{annotations:{readOnlyHint:true}})
  ]
}
