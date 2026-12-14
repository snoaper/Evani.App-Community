import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { CLOUD_MEDIA_PROFILES, mediaArtifact, mediaInput, mediaVariant, mediaNeedsImage, mediaOutputNote, mediaSourceIdentity, type CloudMediaModelView, type CloudMediaJob, type CloudMediaProfile, type CloudMediaVariant, type CloudMediaInput } from '../shared/cloudMedia'
import { validateCloudImage, MAX_CLOUD_IMAGE_BYTES } from '../shared/cloudImages'
import { mediaCapability, mediaCapabilityView, mediaQuote, type MediaQuote } from '../shared/cloudMediaCapabilities'
import { attachmentSummary, checkMediaLocally, resolveMediaFiles, uploadMediaFiles } from './cloudMediaInputsCore'

interface LocalJob { id:string;ownerId:string;projectId:string;projectPath:string;modelId:string;profile:CloudMediaProfile;variant:CloudMediaVariant;fingerprint:string;savedSha256?:string;durationBilling?:true }
// quote: the request's estimate and maximum (Together models); attachments: the
// checked project files this request will send (path, type, size, SHA-256).
export interface CloudMediaApprovalInput extends CloudMediaInput { sourceImage?:Readonly<{jobId:string;modelId:string;path:string;sha256:string;mimeType:string}>;quote?:Readonly<MediaQuote>;attachments?:readonly Readonly<{slot:string;path:string;sha256:string;mimeType:string;bytes:number;width?:number;height?:number;durationMs?:number}>[] }
export interface CloudMediaDeps {
  dataDir:string
  ready?():Promise<void>
  owner():string|undefined
  project(id:string):{path:string}
  api(action:'list'|'preflight'|'submit'|'status'|'cancel'|'upload',body:Record<string,unknown>|string|undefined,owner:string):Promise<any>
  approve(projectId:string,model:CloudMediaModelView,purpose:string,input:Readonly<CloudMediaApprovalInput>,signal?:AbortSignal):Promise<boolean>
  writeAllowed(projectId:string,file:string):boolean
  fetch:typeof fetch
}
const object=(v:unknown):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v)
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_-]{16,128}$/.test(v)
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fold=(value:string)=>process.platform==='win32'?value.toLowerCase():value
function modelView(raw:unknown):CloudMediaModelView {
  if(!object(raw)||typeof raw.id!=='string'||!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(raw.id)||typeof raw.label!=='string'||raw.label.length>120||!Object.hasOwn(CLOUD_MEDIA_PROFILES,raw.profile)||raw.kind!==CLOUD_MEDIA_PROFILES[raw.profile as CloudMediaProfile].kind||!Number.isSafeInteger(raw.priceMicrocredits)||raw.priceMicrocredits<1||typeof raw.executionVersion!=='string'||!/^[a-f0-9]{64}$/.test(raw.executionVersion))throw Error('Invalid media catalogue response.')
  const audio=raw.audioPricing
  if(audio!==undefined&&(!object(audio)||raw.profile!=='chatterbox-audio'||audio.kind!=='audio-duration'||!Number.isFinite(audio.microcreditsPerSecond)||audio.microcreditsPerSecond<=0||!Number.isSafeInteger(audio.maxDurationMs)||audio.maxDurationMs<1000||audio.maxDurationMs>300000||audio.reservationMicrocredits!==raw.priceMicrocredits))throw Error('Invalid audio price response.')
  if(raw.profile==='chatterbox-audio'&&!audio)throw Error('Speech duration pricing is not configured.')
  return {id:raw.id,label:raw.label,profile:raw.profile,kind:raw.kind,variant:mediaVariant(raw.profile,raw.variant),priceMicrocredits:raw.priceMicrocredits,...(raw.costCeiling===true?{costCeiling:true}:{}),...(audio?{audioPricing:{kind:'audio-duration' as const,microcreditsPerSecond:audio.microcreditsPerSecond,maxDurationMs:audio.maxDurationMs,reservationMicrocredits:audio.reservationMicrocredits}}:{}),executionVersion:raw.executionVersion,requiresSourceImage:mediaNeedsImage(raw.profile),outputNote:mediaOutputNote(raw.profile)}
}
export function mediaBytesMatch(mime:string,bytes:Buffer):boolean {
  if(mime==='image/png')return bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
  if(mime==='image/jpeg')return bytes.length>=3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255
  if(mime==='image/webp')return bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'
  if(mime==='audio/wav')return bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WAVE'
  if(mime==='video/mp4')return bytes.length>=12&&bytes.subarray(4,8).toString()==='ftyp'
  return false
}
function outputPath(projectPath:string,kind:string,filename:string):string {
  const root=fs.realpathSync.native(projectPath)
  let current=root
  for(const part of ['generated','cloud-media',kind]) {
    current=path.join(current,part)
    let stat:fs.Stats|undefined
    try{stat=fs.lstatSync(current)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
    if(stat&&(stat.isSymbolicLink()||!stat.isDirectory()))throw Error('The generated media folder is a link or is not a directory.')
    if(!stat)fs.mkdirSync(current)
    if(fold(fs.realpathSync.native(current))!==fold(current))throw Error('The generated media folder leaves the project.')
  }
  return path.join(current,filename)
}
// A failed or cancelled job always says why, in plain words: the server's reason
// (the provider's refusal or error), or, from a server that sends none, an honest
// "no reason given" with what to do instead of starting the same request again.
const oneLine=(v:unknown,max:number)=>typeof v==='string'?v.replace(/[\u0000-\u001f\u007f]+/g,' ').trim().slice(0,max):''
export function failureView(job:Pick<CloudMediaJob,'state'|'billingState'|'failure'>):{reason?:string;reasonCode?:string} {
  if(job.state!=='failed'&&job.state!=='cancelled')return {}
  const message=oneLine(job.failure?.message,600),code=oneLine(job.failure?.code,80)
  if(message)return {reason:message,...(/^[A-Za-z0-9_.:-]{1,80}$/.test(code)?{reasonCode:code}:{})}
  const money=job.billingState==='settled'?'Nothing was charged; the reserved credits were returned.':'Nothing is charged for it; the reserved credits return once billing settles.'
  return {reasonCode:'no-reason-given',reason:job.state==='cancelled'
    ?`This job was cancelled. ${money}`
    :`Evani Cloud did not say why this job failed (its server does not send failure reasons yet). ${money} Starting the same request again will probably fail the same way: tell the user, or ask before trying another model.`}
}
export function createCloudMediaDesk(deps:CloudMediaDeps) {
  const file=path.join(deps.dataDir,'evani-platform','cloud-media-jobs.json')
  let loaded=false,damaged=false,records:LocalJob[]=[],downloadQueue:Promise<unknown>=Promise.resolve()
  const saving=new Map<string,Promise<unknown>>()
  const starting=new Map<string,{fingerprint:string;work:Promise<any>}>()
  function load() {
    if(damaged)throw Error('Saved media jobs are unreadable; the original file was preserved.')
    if(loaded)return
    loaded=true
    try {
      if(!fs.existsSync(file))return
      const raw=JSON.parse(fs.readFileSync(file,'utf8'))
      if(raw?.version!==1||!Array.isArray(raw.jobs)||raw.jobs.length>500||raw.jobs.some((r:any)=>!object(r)||!id(r.id)||typeof r.ownerId!=='string'||!r.ownerId||typeof r.projectId!=='string'||!r.projectId||typeof r.projectPath!=='string'||!path.isAbsolute(r.projectPath)||typeof r.modelId!=='string'||!Object.hasOwn(CLOUD_MEDIA_PROFILES,r.profile)||!/^[a-f0-9]{64}$/.test(r.fingerprint)||r.savedSha256!==undefined&&!/^[a-f0-9]{64}$/.test(r.savedSha256)))throw Error()
      for(const record of raw.jobs)mediaVariant(record.profile,record.variant)
      records=raw.jobs
    }catch{damaged=true;throw Error('Saved media jobs are unreadable; the original file was preserved.')}
  }
  function persist() {
    load();fs.mkdirSync(path.dirname(file),{recursive:true})
    const temp=`${file}.${randomUUID()}.tmp`
    try{fs.writeFileSync(temp,JSON.stringify({version:1,jobs:records}),{flag:'wx'});fs.renameSync(temp,file)}finally{if(fs.existsSync(temp))fs.unlinkSync(temp)}
  }
  function scope(projectId:string,owner?:string,expectedPath?:string) {
    const current=deps.owner()
    if(!current||owner&&current!==owner)throw Error('The Evani account changed. Reconnect before using this media job.')
    const project=deps.project(projectId)
    if(!project?.path||!path.isAbsolute(project.path))throw Error('The project folder is unavailable.')
    if(expectedPath&&fold(project.path)!==fold(expectedPath))throw Error('The project folder changed while this request was pending. Nothing further was dispatched.')
    return {ownerId:current,projectPath:project.path}
  }
  function lookup(projectId:string,jobId:string):LocalJob {
    load();if(!id(jobId))throw Error('Invalid media job identifier.')
    const current=scope(projectId),record=records.find(r=>r.id===jobId&&r.ownerId===current.ownerId&&r.projectId===projectId)
    if(!record||fold(record.projectPath)!==fold(current.projectPath))throw Error('That media job does not belong to this account and project.')
    return record
  }
  async function remoteJob(projectId:string,jobId:string,action:'status'|'cancel'='status'):Promise<CloudMediaJob> {
    const record=lookup(projectId,jobId),reply=await deps.api(action,jobId,record.ownerId)
    lookup(projectId,jobId)
    const job=reply?.job
    if(!object(job)||job.id!==jobId||job.modelId!==record.modelId||!['queued','running','completed','failed','cancelled','unknown'].includes(job.state)||!['reserved','settled','usage-pending'].includes(job.billingState))throw Error('The media server returned an invalid job.')
    if(record.durationBilling&&job.state==='completed'&&job.billingState==='settled'&&!/^[a-f0-9]{64}$/.test(job.result?.artifact?.sha256??''))throw Error('The measured speech artifact is missing its verified fingerprint.')
    if(job.result) {
      if(job.result.type!=='media'||job.result.profile!==record.profile)throw Error('The media result does not match this job.')
      job.result=mediaArtifact(record.profile,job.result.artifact?.url,job.result.artifact?.sha256)
    }
    return job as unknown as CloudMediaJob
  }
  const statusView=(job:CloudMediaJob)=>({id:job.id,modelId:job.modelId,state:job.state,billingState:job.billingState,readyToSave:job.state==='completed'&&job.billingState==='settled'&&!!job.result,...failureView(job),...(['audio-duration-unverified','audio-duration-exceeds-reservation','provider-cost-unverified','provider-cost-exceeds-reservation'].includes(job.billingHoldReason??'')?{billingHoldReason:job.billingHoldReason}:{}),...(job.metering&&Number.isFinite(job.metering.durationSeconds)&&job.metering.durationSeconds>0&&Number.isSafeInteger(job.metering.chargedMicrocredits)&&job.metering.chargedMicrocredits>=0?{metering:job.metering}:{})})
  async function ownedSourceImage(projectId:string,jobId:string) {
    const record=lookup(projectId,jobId),job=await remoteJob(projectId,jobId)
    if(!record.savedSha256||job.state!=='completed'||job.billingState!=='settled'||job.result?.kind!=='image')throw Error('Save a completed image from this account and project before using it as an input.')
    const file=outputPath(record.projectPath,'image',`media-${jobId}.${job.result.artifact.extension}`)
    const stat=fs.lstatSync(file)
    if(stat.isSymbolicLink()||!stat.isFile()||stat.size>MAX_CLOUD_IMAGE_BYTES||fold(fs.realpathSync.native(file))!==fold(file))throw Error('The saved source image is unsafe or too large.')
    const bytes=fs.readFileSync(file),sha256=createHash('sha256').update(bytes).digest('hex')
    if(sha256!==record.savedSha256)throw Error('The saved source image changed; it cannot be used under the original job identity.')
    validateCloudImage({type:'image',source:{type:'base64',media_type:job.result.artifact.mimeType,data:bytes.toString('base64')}},{bytes:0,count:0})
    return {jobId,modelId:job.modelId,fingerprint:hash({id:job.id,modelId:job.modelId,result:mediaSourceIdentity(job.result)}),approval:Object.freeze({jobId,modelId:job.modelId,path:file,sha256,mimeType:job.result.artifact.mimeType})}
  }
  async function save(projectId:string,jobId:string,signal?:AbortSignal) {
    const record=lookup(projectId,jobId),job=await remoteJob(projectId,jobId)
    if(job.state!=='completed'||job.billingState!=='settled'||!job.result)throw Error('The media job has not completed and settled yet.')
    const result=job.result,maxBytes=CLOUD_MEDIA_PROFILES[record.profile].maxBytes
    const filename=`media-${jobId}.${result.artifact.extension}`
    // Check permission before creating directories or requesting any artifact.
    const intended=path.join(record.projectPath,'generated','cloud-media',result.kind,filename)
    if(!deps.writeAllowed(projectId,intended))throw Error('Saving generated media is not allowed in this project folder.')
    let target=outputPath(record.projectPath,result.kind,filename)
    if(!deps.writeAllowed(projectId,target))throw Error('The resolved output path is not allowed.')
    if(fs.existsSync(target)) {
      if(fs.lstatSync(target).isSymbolicLink()||!record.savedSha256||createHash('sha256').update(fs.readFileSync(target)).digest('hex')!==record.savedSha256)throw Error('The output file already exists or was changed; it was not overwritten.')
      return {id:jobId,path:target,kind:result.kind,mimeType:result.artifact.mimeType}
    }
    signal?.throwIfAborted()
    let bytes:Buffer
    try {
      const response=await deps.fetch(result.artifact.url,{redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(120000)]):AbortSignal.timeout(120000)})
      if(!response.ok||!response.body)throw Error()
      const declared=response.headers.get('content-length'),mime=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      if(declared&&(!/^\d+$/.test(declared)||Number(declared)>maxBytes)||mime&&!['application/octet-stream',result.artifact.mimeType,...(result.kind==='audio'?['audio/x-wav','audio/wave']:[])].includes(mime)){await response.body.cancel();throw Error()}
      const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0
      try{while(true){const next=await reader.read();if(next.done)break;size+=next.value.byteLength;if(size>maxBytes){await reader.cancel();throw Error()};chunks.push(next.value)}}finally{reader.releaseLock()}
      bytes=Buffer.concat(chunks)
      if(!mediaBytesMatch(result.artifact.mimeType,bytes))throw Error()
      if(result.artifact.sha256&&createHash('sha256').update(bytes).digest('hex')!==result.artifact.sha256)throw Error()
    }catch{throw Error('The generated media could not be downloaded or verified. The existing job was not restarted.')}
    lookup(projectId,jobId);signal?.throwIfAborted()
    target=outputPath(record.projectPath,result.kind,filename)
    if(!deps.writeAllowed(projectId,target))throw Error('Saving this media file is no longer allowed.')
    const fd=fs.openSync(target,'wx')
    try {
      if(fold(fs.realpathSync.native(target))!==fold(target))throw Error('The output path changed before writing.')
      fs.writeFileSync(fd,bytes)
    }finally{fs.closeSync(fd)}
    record.savedSha256=createHash('sha256').update(bytes).digest('hex');persist()
    return {id:jobId,path:target,kind:result.kind,mimeType:result.artifact.mimeType}
  }
  return {
    async list(projectId:string) {await deps.ready?.();const current=scope(projectId),reply=await deps.api('list',undefined,current.ownerId);scope(projectId,current.ownerId);return {models:(Array.isArray(reply?.models)?reply.models:[]).slice(0,100).map(modelView).map((m:CloudMediaModelView)=>{const capabilities=mediaCapabilityView(m.id);return capabilities?{...m,capabilities}:m})}},
    async start(projectId:string,raw:{requestId:string;modelId:string;purpose:string;input:unknown;attachments?:unknown},signal?:AbortSignal) {
      raw=structuredClone(raw)
      const requestedPath=deps.project(projectId).path,requestedOwner=deps.owner()
      await deps.ready?.()
      const current=scope(projectId,requestedOwner,requestedPath)
      const startKey=JSON.stringify([current.ownerId,projectId,raw.requestId]),rawFingerprint=hash({raw,projectPath:current.projectPath}),pending=starting.get(startKey)
      if(pending){if(pending.fingerprint!==rawFingerprint)throw Error('This request ID already has different pending media work.');return pending.work}
      const work=(async()=>{
      load()
      if(!id(raw.requestId)||typeof raw.modelId!=='string'||typeof raw.purpose!=='string'||!raw.purpose.trim()||raw.purpose.length>200)throw Error('Give a unique request ID, model, and short purpose.')
      // Attachments are project files, checked from their bytes; the helper
      // never supplies upload references directly.
      if(object(raw.input)&&raw.input.media!==undefined)throw Error('Attach project files by path; upload references are made by the app.')
      const files=resolveMediaFiles(current.projectPath,raw.attachments)
      const requested=files.media?{...(object(raw.input)?raw.input:{}),media:files.media}:raw.input
      const prior=records.find(r=>r.id===raw.requestId)
      if(prior){lookup(projectId,raw.requestId);const input=mediaInput(prior.profile,prior.variant,requested,prior.modelId);if(prior.fingerprint!==hash({modelId:raw.modelId,input,purpose:raw.purpose}))throw Error('This request ID belongs to different media work.');return statusView(await remoteJob(projectId,raw.requestId))}
      // Refuse what the model cannot take before any server call.
      checkMediaLocally(raw.modelId,requested)
      const source=object(raw.input)&&raw.input.sourceJobId!==undefined?await ownedSourceImage(projectId,String(raw.input.sourceJobId)):undefined
      const quote=await deps.api('preflight',{modelId:raw.modelId,input:requested},current.ownerId)
      scope(projectId,current.ownerId,current.projectPath);const model=modelView(quote?.model)
      const input=mediaInput(model.profile,model.variant,requested,model.id)
      if(model.id!==raw.modelId||JSON.stringify(input)!==JSON.stringify(quote.input))throw Error('The media quote does not match the requested work.')
      if(input.sourceJobId!==undefined) {
        if(!source||quote.sourceImage?.jobId!==source.jobId||quote.sourceImage?.modelId!==source.modelId||quote.sourceImage?.fingerprint!==source.fingerprint)throw Error('The source image quote does not match the saved project artifact.')
      }else if(source||quote.sourceImage)throw Error('This generator does not accept an input image.')
      // Together models: the price follows the request. The server's maximum
      // must equal the one computed here from the same capability entry.
      const local=model.costCeiling&&mediaCapability(model.id)?mediaQuote(model.id,{prompt:input.prompt,options:input.options,media:input.media}):undefined
      const serverQuote=object(quote.quote)&&Number.isSafeInteger(quote.quote.maximumMicrocredits)&&Number.isSafeInteger(quote.quote.estimateMicrocredits)&&typeof quote.quote.basis==='string'?{estimateMicrocredits:Number(quote.quote.estimateMicrocredits),maximumMicrocredits:Number(quote.quote.maximumMicrocredits),basis:quote.quote.basis.slice(0,200)}:undefined
      if(local&&(serverQuote?serverQuote.maximumMicrocredits!==local.maximumMicrocredits:local.maximumMicrocredits!==model.priceMicrocredits))throw Error('The media price from the server does not match this request. Nothing was submitted.')
      if(!local&&(serverQuote||input.options||input.media))throw Error('The media quote does not match the requested work.')
      const maximum=local?local.maximumMicrocredits:model.priceMicrocredits,priced={...model,priceMicrocredits:maximum}
      const fingerprint=hash({modelId:model.id,input,purpose:raw.purpose}),existing=records.find(r=>r.id===raw.requestId)
      if(existing){if(existing.fingerprint!==fingerprint)throw Error('This request ID belongs to different media work.');return statusView(await remoteJob(projectId,raw.requestId))}
      if(records.length>=500)throw Error('The local media job limit has been reached. Preserve or archive completed records before creating more.')
      if(!await deps.approve(projectId,structuredClone(priced),raw.purpose,Object.freeze({...input,...(source?{sourceImage:source.approval}:{}),...(local?{quote:Object.freeze({...local,basis:serverQuote?.basis??local.basis})}:{}),...(files.attachments.length?{attachments:Object.freeze(attachmentSummary(files.attachments))}:{})}),signal))throw Error('Media generation was not approved; nothing was submitted.')
      scope(projectId,current.ownerId,current.projectPath);signal?.throwIfAborted()
      if(source) {
        const checked=await ownedSourceImage(projectId,source.jobId)
        if(checked.fingerprint!==source.fingerprint||checked.approval.sha256!==source.approval.sha256)throw Error('The source image changed while approval was pending. Nothing was dispatched.')
        scope(projectId,current.ownerId,current.projectPath);signal?.throwIfAborted()
      }
      if(files.attachments.length){await uploadMediaFiles(files.attachments,{api:(action,body,owner)=>deps.api(action,body,owner),fetch:deps.fetch},current.ownerId,signal);scope(projectId,current.ownerId,current.projectPath);signal?.throwIfAborted()}
      const raced=records.find(r=>r.id===raw.requestId)
      if(raced){if(raced.fingerprint!==fingerprint)throw Error('This request ID belongs to different media work.');return statusView(await remoteJob(projectId,raw.requestId))}
      const record:LocalJob={id:raw.requestId,...current,projectId,modelId:model.id,profile:model.profile,variant:model.variant,fingerprint,...(model.audioPricing?{durationBilling:true as const}:{})}
      records.push(record);try{persist()}catch(e){records=records.filter(r=>r!==record);throw e}
      try{await deps.api('submit',{requestId:raw.requestId,modelId:model.id,input,expectedPriceMicrocredits:maximum,expectedExecutionVersion:model.executionVersion,...(source?{expectedSourceFingerprint:source.fingerprint}:{})},current.ownerId)}catch(e){
        scope(projectId,current.ownerId,current.projectPath)
        if(['model-inactive','media-quote-changed','invalid-media-input','invalid-request-id','insufficient-credits','account-held','model-unavailable','cloud-not-configured','idempotency-conflict','rate-limited'].includes((e as {code?:string})?.code??'')){
          records=records.filter(r=>r!==record);persist();if((e as {code?:string})?.code==='model-inactive')throw e;throw Error(`The server refused this media request before dispatch.${(e as {code?:string})?.code==='invalid-media-input'&&e instanceof Error&&e.message.length<400?` ${e.message}`:''} Check the current quote and account before trying again.`)
        }
        return {id:raw.requestId,state:'unknown',billingState:'reserved',readyToSave:false,message:'Submission was not confirmed. Check this same job ID; do not create another request.'}
      }
      return statusView(await remoteJob(projectId,raw.requestId))
      })()
      starting.set(startKey,{fingerprint:rawFingerprint,work})
      try{return await work}finally{if(starting.get(startKey)?.work===work)starting.delete(startKey)}
    },
    async status(projectId:string,jobId:string){await deps.ready?.();return statusView(await remoteJob(projectId,jobId))},
    async cancel(projectId:string,jobId:string){await deps.ready?.();return statusView(await remoteJob(projectId,jobId,'cancel'))},
    async save(projectId:string,jobId:string,signal?:AbortSignal){await deps.ready?.();lookup(projectId,jobId);const key=`${projectId}:${jobId}`;const prior=saving.get(key);if(prior)return prior;const work=downloadQueue.then(()=>save(projectId,jobId,signal));downloadQueue=work.catch(()=>{});saving.set(key,work);try{return await work}finally{saving.delete(key)}}
  }
}
export type CloudMediaDesk=ReturnType<typeof createCloudMediaDesk>
