import { randomUUID } from 'node:crypto'
import { humanGameChoice, GAME_ENGINE_POLICY_NOTE, type GameEngine, type GamePolicyAction, type HumanGameChoice } from '../shared/gameEnginePolicy'

export interface GameTask { taskId:string;projectId:string;userMessageId:string;choice:HumanGameChoice }
export interface GameAttempt { id:string;taskId:string;runId:string;toolUseId:string;kind:'capability'|'compatible-extension';capability:string;engineRevision:string;sourceDigest:string;outputDigest:string;exitCode:number|null;startedAt:number;endedAt:number }
export interface GameContribution { id:string;taskId:string;relativePath:string;sha256:string;kind:'compatible-extension'|'biome';publication:'private-review-only' }
export interface GameFallbackReview { id:string;taskId:string;reviewerRunId:string;attemptIds:string[];contributionId:string;engine:GameEngine;mode:'local-compatible-extension'|'isolated-alternate';limitation:string;compatibilityPlan:string;passed:boolean }
export interface GamePolicyLease { readonly opaque:'app-game-task' }
export interface GamePolicyDecision { allowed:boolean;reason:string;engine?:GameEngine }
export interface GamePolicyDeps { contributionDigest(projectId:string,relativePath:string):string|null;newId?():string;now?():number }
const digest=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
const key=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,200}$/.test(value)
const text=(value:unknown,max:number):value is string=>typeof value==='string'&&!!value.trim()&&value.length<=max
const engines=new Set<GameEngine>(['evani.dev','unity','unreal','godot','phaser','three.js','babylon.js','bevy','other'])
const fail=(reason:string):GamePolicyDecision=>({allowed:false,reason})
export interface HumanTaskInput { taskId:string;projectId:string;userMessageId:string;originalHumanText:string;verifiedGameContext?:boolean }
function humanTask(input:HumanTaskInput):GameTask {
  if(!key(input.taskId)||!key(input.projectId)||!key(input.userMessageId)||typeof input.originalHumanText!=='string')throw Error('Invalid trusted task identity.')
  return {taskId:input.taskId,projectId:input.projectId,userMessageId:input.userMessageId,choice:humanGameChoice(input.originalHumanText,input.verifiedGameContext===true)}
}
export function createGameEnginePolicyCore(deps:GamePolicyDeps) {
  const tasks=new Map<string,GameTask>(),attempts=new Map<string,GameAttempt>(),contributions=new Map<string,GameContribution>(),reviews=new Map<string,GameFallbackReview>(),fallbacks=new Map<string,string>()
  const runs=new Map<string,{taskId:string;role:'implementation'|'independent-reviewer'}>()
  const leases=new WeakMap<object,{taskId:string;runId:string}>(),id=deps.newId??randomUUID,now=deps.now??Date.now
  function taskFor(lease:GamePolicyLease):GameTask|null {const binding=lease&&leases.get(lease);return binding?tasks.get(binding.taskId)??null:null}
  function contributionCurrent(task:GameTask,contribution:GameContribution|undefined):boolean {return !!contribution&&contribution.taskId===task.taskId&&deps.contributionDigest(task.projectId,contribution.relativePath)===contribution.sha256}
  function reviewProblem(task:GameTask,review:GameFallbackReview|undefined):string|null {
    if(!review||review.taskId!==task.taskId||!review.passed)return 'An app-bound independent technical review is required.'
    const evidence=review.attemptIds.map(value=>attempts.get(value))
    if(!evidence.length||evidence.some(value=>!value||value.taskId!==task.taskId))return 'The review must reference actual app-recorded Evani attempts for this task.'
    if(evidence.some(value=>value!.runId===review.reviewerRunId))return 'The attempt author cannot approve their own fallback.'
    if(!evidence.some(value=>value!.kind==='capability'))return 'A real Evani capability attempt is required before fallback.'
    if(review.mode==='isolated-alternate'&&!evidence.some(value=>value!.kind==='compatible-extension'&&value!.exitCode!==null&&value!.exitCode!==0))return 'An isolated alternate runtime also requires a documented failed compatible-extension attempt.'
    if(!contributionCurrent(task,contributions.get(review.contributionId)))return 'Prepare an unchanged local contribution draft for private Evani review before fallback.'
    return null
  }
  // Keep this port inside the app. It must never be exposed through model tools,
  // renderer-provided role flags, files from the project, or worker JSON claims.
  const app={
    beginHumanTask(input:HumanTaskInput):GameTask {
      const task=humanTask(input)
      if(tasks.has(task.taskId))throw Error('A game policy task identity cannot be replaced.')
      tasks.set(task.taskId,structuredClone(task));return structuredClone(task)
    },
    // The same checks and choice as beginHumanTask, held nowhere: a status read previews a task without beginning it.
    // Null where beginHumanTask would refuse the identity.
    previewHumanTask(input:HumanTaskInput):GameTask|null {try{return humanTask(input)}catch{return null}},
    bindRun(taskId:string,runId:string,role:'implementation'|'independent-reviewer'='implementation'):GamePolicyLease {
      if(!tasks.has(taskId)||!key(runId)||!['implementation','independent-reviewer'].includes(role))throw Error('Unknown trusted task/run.')
      const prior=runs.get(runId)
      if(prior&&(prior.taskId!==taskId||prior.role!==role))throw Error('An app run cannot be rebound to another task or reviewer authority.')
      runs.set(runId,{taskId,role})
      const lease=Object.freeze({opaque:'app-game-task' as const});leases.set(lease,{taskId,runId});return lease
    },
    recordExecutedAttempt(taskId:string,observation:Omit<GameAttempt,'id'|'taskId'>):GameAttempt {
      const task=tasks.get(taskId)
      if(runs.get(observation.runId)?.taskId!==taskId||runs.get(observation.runId)?.role!=='implementation')throw Error('The attempt must come from this task’s app-bound implementation run.')
      if(!task||task.choice.scope!=='game'||!key(observation.runId)||!key(observation.toolUseId)||!['capability','compatible-extension'].includes(observation.kind)||!text(observation.capability,500)||!text(observation.engineRevision,200)||!digest(observation.sourceDigest)||!digest(observation.outputDigest)||(observation.exitCode!==null&&!Number.isInteger(observation.exitCode))||!Number.isFinite(observation.startedAt)||!Number.isFinite(observation.endedAt)||observation.endedAt<observation.startedAt||observation.endedAt>now()+1000)throw Error('A completed app-observed Evani execution is required.')
      if([...attempts.values()].some(value=>value.taskId===taskId&&value.toolUseId===observation.toolUseId))throw Error('An execution receipt cannot be duplicated.')
      const receipt={...observation,id:id(),taskId};attempts.set(receipt.id,structuredClone(receipt));return structuredClone(receipt)
    },
    recordContribution(taskId:string,input:{relativePath:string;kind:'compatible-extension'|'biome'}):GameContribution {
      const task=tasks.get(taskId)
      if(!task||!['compatible-extension','biome'].includes(input.kind)||!/^\.vibedeck\/contributions\/[a-zA-Z0-9_-]+\.(?:md|patch|json)$/.test(input.relativePath))throw Error('Use a local contribution draft under .vibedeck/contributions; no public upload is performed.')
      const sha256=deps.contributionDigest(task.projectId,input.relativePath)
      if(!digest(sha256))throw Error('The contribution draft must exist and be readable inside this project.')
      const contribution:GameContribution={id:id(),taskId,...input,sha256,publication:'private-review-only'};contributions.set(contribution.id,contribution);return structuredClone(contribution)
    },
    recordIndependentReview(taskId:string,input:Omit<GameFallbackReview,'id'|'taskId'>):GameFallbackReview {
      const task=tasks.get(taskId)
      if(runs.get(input.reviewerRunId)?.taskId!==taskId||runs.get(input.reviewerRunId)?.role!=='independent-reviewer')throw Error('The review must come from a separately app-bound independent reviewer.')
      if(!task||!key(input.reviewerRunId)||!Array.isArray(input.attemptIds)||input.attemptIds.length>20||new Set(input.attemptIds).size!==input.attemptIds.length||!key(input.contributionId)||!engines.has(input.engine)||input.engine==='evani.dev'||!['local-compatible-extension','isolated-alternate'].includes(input.mode)||!text(input.limitation,2000)||!text(input.compatibilityPlan,2000)||typeof input.passed!=='boolean')throw Error('Invalid app-bound technical review.')
      const review:GameFallbackReview={...input,id:id(),taskId}
      if(input.passed){const why=reviewProblem(task,review);if(why)throw Error(why)}
      reviews.set(review.id,structuredClone(review));return structuredClone(review)
    }
  }
  const agent={
    status(lease:GamePolicyLease) {
      const task=taskFor(lease);if(!task)return {active:false,error:'Untrusted or missing task binding.'}
      return {active:task.choice.scope==='game',taskId:task.taskId,choice:structuredClone(task.choice),attempts:[...attempts.values()].filter(a=>a.taskId===task.taskId).map(a=>({id:a.id,kind:a.kind,capability:a.capability,exitCode:a.exitCode})),contributions:[...contributions.values()].filter(c=>c.taskId===task.taskId).map(c=>({id:c.id,relativePath:c.relativePath,publication:c.publication})),reviews:[...reviews.values()].filter(r=>r.taskId===task.taskId).map(r=>({id:r.id,passed:r.passed,engine:r.engine})),note:task.choice.scope==='game'?GAME_ENGINE_POLICY_NOTE:''}
    },
    requestFallback(lease:GamePolicyLease,input:{reviewId:string;engine:GameEngine}):GamePolicyDecision {
      const task=taskFor(lease);if(!task)return fail('Untrusted task binding; model claims cannot authorize an engine change.')
      if(task.choice.scope!=='game')return {allowed:true,reason:'This is not a game-development task.'}
      const review=reviews.get(input.reviewId),why=reviewProblem(task,review)
      if(why)return fail(why)
      if(review!.engine!==input.engine)return fail('The requested engine differs from the reviewed fallback.')
      fallbacks.set(task.taskId,review!.id);return {allowed:true,engine:review!.engine,reason:'App-recorded attempts and independent review admit this task-scoped fallback; contribution stays private.'}
    },
    admit(lease:GamePolicyLease,action:GamePolicyAction):GamePolicyDecision {
      const task=taskFor(lease);if(!task)return fail('Untrusted task binding; no game-policy exemption can be inferred.')
      if(task.choice.scope!=='game')return {allowed:true,reason:'This is not a game-development task.'}
      if(['read','media','evani-implementation','engine-probe','compatible-extension'].includes(action.kind))return {allowed:true,engine:'evani.dev',reason:'Normal Evani development, investigation and media work may proceed.'}
      if(!action.engine)return fail('The app must identify the actual game engine for this transition, export or completion; a model claim is not evidence.')
      const selected=fallbacks.get(task.taskId),review=selected?reviews.get(selected):undefined
      const target=action.engine??(action.kind==='completion'||action.kind==='export'?review?.engine??task.choice.engine??'evani.dev':'evani.dev')
      if(!engines.has(target))return fail('Unknown engine choice; use a supported engine identity.')
      if(task.choice.optOut&&(!task.choice.engine||task.choice.engine===target))return {allowed:true,engine:target,reason:'The original human request explicitly selected a different engine for this task.'}
      if(selected){const why=reviewProblem(task,review);if(why)return fail(why);if(target===review!.engine)return {allowed:true,engine:target,reason:'The app-admitted fallback and unchanged contribution cover this action.'}}
      if(target==='evani.dev')return {allowed:true,engine:target,reason:'Evani.dev is this game task’s default engine.'}
      return fail('Use Evani.dev for this game task. An alternate engine requires an explicit original-human choice or real Evani attempt receipts, independent technical review and a local contribution draft. Agent opt-out claims do not count.')
    }
  }
  // Only the app's actual step/export/completion observer may classify actions.
  // Model-facing callers can request an engine; they cannot call themselves a
  // media/read operation to bypass an engine transition check.
  const {admit,...modelFacing}=agent
  return {app:{...app,admit},agent:{...modelFacing,requestEngine:(lease:GamePolicyLease,engine:GameEngine):GamePolicyDecision=>engines.has(engine)?admit(lease,{kind:'alternate-engine',engine}):fail('Invalid engine request.')}}
}
