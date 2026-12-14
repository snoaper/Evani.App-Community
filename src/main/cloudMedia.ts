import { app } from 'electron'
import { createCloudMediaDesk } from './cloudMediaCore'
import { setCloudMediaDesk } from './cloudMediaTool'
import { getClient } from './evaniPlatform'
import { findProject } from './store'
import { dangerFor } from '../shared/editGrant'
import { grantContext } from './editGrant'
import { realFile } from './editGrantCore'
import { evaniCloudConnections } from './evaniCloudConnection'
import { currentCaller, paidGate } from './modelUseCaller'
import { approvalRequiredText } from './modelUseCore'

// The server's refusals before anything is dispatched (as cloudMediaCore.ts lists them): nothing was charged.
const PRE_DISPATCH=new Set(['model-inactive','media-quote-changed','invalid-media-input','invalid-request-id','insufficient-credits','account-held','model-unavailable','cloud-not-configured','idempotency-conflict','rate-limited'])

// Uses the same signed account client as other paid/model tools, behind the paid-model gate
// (modelUse.ts). No renderer credential entry or new unrestricted file route.
export function registerCloudMediaRuntime():void {
  setCloudMediaDesk(createCloudMediaDesk({
    dataDir:app.getPath('userData'),
    ready:async()=>{await getClient().load()},
    owner:()=>getClient().signedInUserId(),
    project:id=>findProject(id),
    api:async(action,body,owner)=>{
      // The paid-model gate's grant for this cloud_media_start call (approve below took it).
      const call=action==='submit'?currentCaller():undefined,gate=paidGate()
      const requestId=String((body as {requestId?:unknown})?.requestId??'')
      try {
        const models=evaniCloudConnections()
        if(action==='preflight'||action==='submit') {
          const id=(body as {modelId?:unknown})?.modelId
          if(typeof id!=='string'||!models?.isActive(id,'generator',owner))throw Object.assign(Error('This generator is inactive. Open Models to activate it for your Evani Cloud account.'),{code:'model-inactive'})
        }
        const result=await getClient().cloudMedia(action,body,owner)
        if(call?.grantId&&gate)gate.bindJob(call.grantId,requestId,call.quoted)
        // A settled job: its real cost is recorded against the grant that paid for it (a heads-up when above the estimate).
        const job=result?.job
        if(gate&&(action==='status'||action==='cancel')&&job?.billingState==='settled'&&typeof job.id==='string'){const charged=job.metering?.chargedMicrocredits;gate.recordSpend(job.id,Number.isSafeInteger(charged)&&charged>=0?charged/1_000_000:undefined)}
        return action==='list'?{...result,models:(result.models??[]).filter((m:{id:string})=>models?.isActive(m.id,'generator',owner))}:result
      }catch(e){
        // Refused before dispatch: nothing ran, so the grant is ready again. Otherwise (unconfirmed) it stays with the job.
        if(call?.grantId&&gate){if(PRE_DISPATCH.has((e as {code?:string})?.code??''))gate.restore(call.grantId);else gate.bindJob(call.grantId,requestId,call.quoted)}
        throw e
      }
    },
    // No separate Allow card: the user's Approve on the paid-model card (request_model_use) is the approval,
    // one use per click. No grant for this agent and model: an "approval required" error (modelUseCore.ts).
    approve:async(projectId,model,_purpose,input)=>{
      const call=currentCaller(),gate=paidGate()
      if(!call||!gate)throw Object.assign(Error(approvalRequiredText(model.id)),{code:'approval-required'})
      const grant=await gate.takeGrant(projectId,call.agentId,model.id)
      call.grantId=grant.id
      // A fixed price is the real cost; a reserve (cost ceiling, per second) is settled later from the job,
      // with the request's own estimate as its quote meanwhile (a quote above the user's estimate: a heads-up).
      const estimate=input?.quote?.estimateMicrocredits
      if(!model.costCeiling&&!model.audioPricing)call.quoted=model.priceMicrocredits/1_000_000
      else if(typeof estimate==='number'&&Number.isSafeInteger(estimate)&&estimate>=0)call.quoted=estimate/1_000_000
      return true
    },
    writeAllowed:(projectId,file)=>{
      try{const project=findProject(projectId),context=grantContext(project);return !dangerFor(file,context)&&!dangerFor(realFile(file),context)}catch{return false}
    },
    fetch
  }))
}
