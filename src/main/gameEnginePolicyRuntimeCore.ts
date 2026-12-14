import { createHash, randomUUID } from 'node:crypto'
import type { SubmittedRequest } from '../shared/submittedRequest'
import { isTabParentRequest } from '../shared/tabParent'
import { gameEngineTransition, GAME_ENGINE_POLICY_NOTE, type GameEngine } from '../shared/gameEnginePolicy'
import { createStopOnce } from './gameEngineEvidence'
import { createGameEnginePolicyCore, type GamePolicyDeps, type GamePolicyLease, type GameAttempt } from './gameEnginePolicyCore'

export const GAME_POLICY_TOOLS = ['game_engine_status','game_engine_review_fallback'] as const
export interface GamePolicyRuntimeDeps extends GamePolicyDeps {
  request(projectId:string,runId:string):SubmittedRequest|undefined
  engine(projectId:string):GameEngine|undefined
  snapshot(projectId:string,command?:string):{revision:string;sourceDigest:string}|null
  review(projectId:string,runId:string,prompt:string,signal?:AbortSignal):Promise<string>
}
const hash=(value:string)=>createHash('sha256').update(value).digest('hex')
const deny=(reason:string)=>({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason}})
export function gameImplementationFile(value:unknown):boolean {
  if(typeof value!=='string')return false
  const file=value.replace(/\\/g,'/').toLowerCase()
  if(/(?:^|\/)(?:\.vibedeck|docs|generated|tests?|__tests__)(?:\/|$)/.test(file)||/\.(?:test|spec)\./.test(file))return false
  return /\.(?:tsx?|jsx?|rs|cs|gd|tscn|unity|uproject|wgsl|glsl|toml)$/.test(file)||/(?:^|\/)(?:package\.json|project\.godot)$/.test(file)
}
// Only completed, foreground engine tests count. Shell composition, scripts and
// echoed claims are not test receipts. A reviewer still checks actual relevance.
export function evaniAttemptCommand(tool:string,input:any):string|null {
  if(!['Bash','PowerShell','exec_command','shell_command','shell'].includes(tool))return null
  const command=String(input?.command??input?.cmd??'').trim()
  if(input?.run_in_background||/[;&|`$\r\n<>]/.test(command))return null
  return /^cargo\s+test(?:\s+[A-Za-z0-9_./:= -]+)?$/.test(command)?command:null
}
export function createGameEnginePolicyRuntime(deps:GamePolicyRuntimeDeps) {
  const core=createGameEnginePolicyCore(deps)
  const tasks=new Map<string,string>(),leases=new Map<string,GamePolicyLease>(),changed=new Set<string>(),changedTasks=new Set<string>()
  const pending=new Map<string,{taskId:string;runId:string;command:string;startedAt:number;revision:string;sourceDigest:string}>()
  const evidence=new Map<string,{receipt:GameAttempt;command:string;output:string}[]>()
  const callers=new Map<string,{projectId:string;runId:string}>(),reviews=new Set<string>()
  const stopOnce=createStopOnce(),changeCount=new Map<string,number>()
  const now=deps.now??Date.now
  // The app-owned request a run serves, and the human task it is held under (the task is not begun here).
  function requestOf(projectId:string,runId:string) {
    const request=deps.request(projectId,runId)
    if(!request||request.projectId!==projectId)return null
    const identity=hash(JSON.stringify(request))
    return {request,identity,taskId:tasks.get(identity)??identity}
  }
  // What beginHumanTask is given for a request. The submission id is the user message's id when it is a plain key; a
  // tab-owned request's "tab-parent:<tab>:<key>" (tabParent.ts) is not, so it is held by its digest (report 3fd98302).
  // A tab-owned request has no human words behind it (its text is the tab's own title), so it carries no human engine
  // choice: Evani.dev stays the default and only an app-admitted fallback can change it.
  function humanTaskInput(projectId:string,request:SubmittedRequest,taskId:string) {
    const userMessageId=/^[A-Za-z0-9_-]{1,200}$/.test(request.submissionId)?request.submissionId:hash(request.submissionId)
    return {taskId,projectId,userMessageId,originalHumanText:isTabParentRequest(request)?'':request.text,verifiedGameContext:['evani.dev','unity','unreal','godot','phaser','bevy'].includes(deps.engine(projectId)??'')}
  }
  // Null when no trusted request is bound to the run, or the policy cannot hold its identity: the same as no request,
  // so nothing is granted (no task, no lease, no opt-out) and no hook, Stop or run end throws.
  function binding(projectId:string,runId:string) {
    try {
      const found=requestOf(projectId,runId);if(!found)return null
      const {request,identity,taskId}=found
      if(!tasks.has(identity)){core.app.beginHumanTask(humanTaskInput(projectId,request,taskId));tasks.set(identity,taskId)}
      const key=hash(`${taskId}:${runId}`)
      let lease=leases.get(key);if(!lease){lease=core.app.bindRun(taskId,key);leases.set(key,lease)}
      return {taskId,lease,runId:key,request}
    } catch { return null }
  }
  const unbound=()=>({active:false as const,error:'No trusted original human request is bound to this run.'})
  // A read (the start note, game_engine_status): never begins a human task and never throws. A run already bound
  // reads its task; otherwise the task's own choice is previewed with beginHumanTask's checks, and anything the
  // policy cannot hold reads as unbound (no opt-out).
  function status(projectId:string,runId:string) {
    try {
      const found=requestOf(projectId,runId);if(!found)return unbound()
      const lease=tasks.has(found.identity)?leases.get(hash(`${found.taskId}:${runId}`)):undefined
      if(lease)return core.agent.status(lease)
      const task=core.app.previewHumanTask(humanTaskInput(projectId,found.request,found.taskId));if(!task)return unbound()
      const active=task.choice.scope==='game'
      return {active,taskId:task.taskId,choice:task.choice,attempts:[],contributions:[],reviews:[],note:active?GAME_ENGINE_POLICY_NOTE:''}
    } catch { return unbound() }
  }
  function hook(projectId:string,input:any):object {
    const runId=String(input?.agent_id||'orchestrator')
    const event=input?.hook_event_name??'PreToolUse',tool=String(input?.tool_name??'')
    const useId=typeof input?.tool_use_id==='string'?input.tool_use_id:''
    // Who calls game_engine_status / game_engine_review_fallback: the run Evani.App's own step check names (a Claude
    // session's hook, or codexSharedTools.ts for a Codex run: its own agent_id and tool_use_id), noted before anything
    // else. It used to be noted only for a run already bound to a human request, so a Codex worker's first status read
    // was refused as "not an authenticated app-bound caller" (Ivy & Soot, 5 Dec 2026); an unbound run now reads its
    // status as unbound (nothing granted), and the fallback still needs a bound request (reviewFallback).
    if(event==='PreToolUse'&&useId&&GAME_POLICY_TOOLS.some(name=>tool===`mcp__vibedeck__${name}`)){callers.set(useId,{projectId,runId});while(callers.size>200)callers.delete(callers.keys().next().value!)}
    const bound=binding(projectId,runId)
    if(!bound)return {}
    const status=core.agent.status(bound.lease)
    if(event==='PreToolUse'){
      if(!status.active)return {}
      const transition=gameEngineTransition(tool,input?.tool_input)
      if(transition){const decision=core.app.admit(bound.lease,transition);if(!decision.allowed)return deny(decision.reason)}
      const command=evaniAttemptCommand(tool,input?.tool_input),snapshot=command?deps.snapshot(projectId,command):null
      if(useId&&command&&snapshot){pending.set(`${projectId}:${useId}`,{taskId:bound.taskId,runId:bound.runId,command,startedAt:now(),...snapshot});while(pending.size>200)pending.delete(pending.keys().next().value!)}
      return {hookSpecificOutput:{hookEventName:'PreToolUse',additionalContext:status.note}}
    }
    if(event==='PostToolUse'||event==='PostToolUseFailure'){
      if(status.active&&((['Write','Edit','MultiEdit','apply_patch'].includes(tool)&&gameImplementationFile(input?.tool_input?.file_path??input?.tool_input?.path))||gameEngineTransition(tool,input?.tool_input))){changed.add(bound.runId);changedTasks.add(bound.taskId);changeCount.set(bound.taskId,(changeCount.get(bound.taskId)??0)+1)}
      const key=`${projectId}:${useId}`,attempt=pending.get(key);pending.delete(key)
      if(!attempt||attempt.taskId!==bound.taskId||attempt.runId!==bound.runId)return {}
      const response=input?.tool_response
      // Claude's BashOutput has no exit status. Preserve that as unknown, never
      // success. Foreground stdout/stderr is still a real execution receipt.
      const exitCode=response?.exitCode??response?.exit_code??input?.exit_code??null
      if((exitCode!==null&&!Number.isInteger(exitCode))||!response||response.interrupted||response.backgroundTaskId||response.backgroundedByUser||response.timedOutAfterMs)return {}
      const output=JSON.stringify(response).slice(0,64000)
      const receipt=core.app.recordExecutedAttempt(bound.taskId,{runId:bound.runId,toolUseId:hash(key),kind:'capability',capability:attempt.command,engineRevision:attempt.revision,sourceDigest:attempt.sourceDigest,outputDigest:hash(output),exitCode,startedAt:attempt.startedAt,endedAt:now()})
      evidence.set(bound.taskId,[...(evidence.get(bound.taskId)??[]).slice(-19),{receipt,command:attempt.command,output}])
    }
    return {}
  }
  function completion(projectId:string,runId:string,filesChanged=false):string|null {
    const bound=binding(projectId,runId)
    if(!bound)return null
    if(filesChanged)changedTasks.add(bound.taskId)
    if(!filesChanged&&!changed.has(bound.runId)&&!(runId==='orchestrator'&&changedTasks.has(bound.taskId)))return null
    // No alternate engine is identified in this project (harness or app work that merely mentions games or
    // Evani.dev): nothing to enforce. Only an identified engine that is not Evani.dev can fail the check.
    const engine=deps.engine(projectId)
    if(!engine)return null
    const decision=core.app.admit(bound.lease,{kind:'completion',engine})
    return decision.allowed?null:decision.reason
  }
  // The Stop hook's view of completion(): the same verdict, said once per unchanged state. No reply can satisfy
  // this check (only a human choice, receipts or a review can), so repeating it on every Stop only loops the turn.
  // New game work, a new human request or a pass makes it speak again. Run-end failure marking uses completion().
  function stopCompletion(projectId:string,runId:string,filesChanged=false):string|null {
    const bound=binding(projectId,runId);if(!bound)return null
    return stopOnce.filter(bound.runId,`${bound.taskId}:${changeCount.get(bound.taskId)??0}:${filesChanged}`,completion(projectId,runId,filesChanged))
  }
  function caller(projectId:string,useId:string|undefined):string {
    const value=useId?callers.get(useId):undefined;if(useId)callers.delete(useId)
    if(!value||value.projectId!==projectId)throw Error('The game policy tool needs an authenticated app-bound caller.')
    return value.runId
  }
  async function reviewFallback(projectId:string,runId:string,input:{engine:GameEngine;relativePath:string;mode:'local-compatible-extension'|'isolated-alternate';limitation:string},signal?:AbortSignal) {
    const bound=binding(projectId,runId);if(!bound)throw Error('No trusted original human request is bound to this run.')
    const status=core.agent.status(bound.lease)
    if(!status.active)return {allowed:true,reason:'This is not a game-development task.'}
    if(reviews.has(bound.taskId))throw Error('A fallback review is already running for this task.')
    const attempts=evidence.get(bound.taskId)??[]
    if(!attempts.length)throw Error('Run a foreground cargo test in the actual Evani project first; app-captured execution output is required.')
    const latest=attempts.at(-1)!,source=deps.snapshot(projectId,latest.command)
    if(!source||source.sourceDigest!==latest.receipt.sourceDigest)throw Error('Evani source changed since the last attempt. Run the relevant engine test again before review.')
    const contribution=core.app.recordContribution(bound.taskId,{relativePath:input.relativePath,kind:'compatible-extension'})
    const reviewerRunId=(deps.newId??randomUUID)();core.app.bindRun(bound.taskId,reviewerRunId,'independent-reviewer')
    reviews.add(bound.taskId)
    try {
      const prompt=JSON.stringify({originalHumanRequest:bound.request.text,requestedEngine:input.engine,mode:input.mode,claimedLimitation:input.limitation,contribution,attempts})
      const raw=await deps.review(projectId,runId,prompt,signal)
      if(binding(projectId,runId)?.taskId!==bound.taskId)throw Error('The human task changed during review; no fallback was admitted.')
      if(deps.snapshot(projectId,latest.command)?.sourceDigest!==source.sourceDigest)throw Error('Evani source changed during review; no fallback was admitted.')
      let reply:any;try{reply=JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g,''))}catch{throw Error('The independent review did not return valid JSON; no fallback was admitted.')}
      if(reply?.passed!==true||typeof reply.limitation!=='string'||typeof reply.compatibilityPlan!=='string')throw Error(`The independent review did not approve this fallback: ${String(reply?.limitation??'insufficient evidence').slice(0,2000)}`)
      // The independent session identifies which observed executions actually
      // attempted a compatible extension. The builder cannot label its own receipt.
      if(input.mode==='isolated-alternate'){
        const ids=Array.isArray(reply.failedExtensionAttemptIds)?reply.failedExtensionAttemptIds:[]
        for(const item of attempts.filter(item=>ids.includes(item.receipt.id)&&item.receipt.exitCode!==null&&item.receipt.exitCode!==0)){
          const copy=core.app.recordExecutedAttempt(bound.taskId,{...item.receipt,toolUseId:`extension-${item.receipt.toolUseId}`,kind:'compatible-extension'})
          attempts.push({...item,receipt:copy})
        }
      }
      const review=core.app.recordIndependentReview(bound.taskId,{reviewerRunId,attemptIds:attempts.map(a=>a.receipt.id),contributionId:contribution.id,engine:input.engine,mode:input.mode,limitation:reply.limitation,compatibilityPlan:reply.compatibilityPlan,passed:true})
      return core.agent.requestFallback(bound.lease,{reviewId:review.id,engine:input.engine})
    } finally {reviews.delete(bound.taskId)}
  }
  return {hook,completion,stopCompletion,caller,reviewFallback,status}
}
