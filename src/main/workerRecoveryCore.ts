import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AskRequest } from '../shared/askUser'

const APPROVALS = new Set(['permission','publish','realinput','desktop','xpost','xlogin','device','build','mail','evani','lookguard','tabaccess','browsersite','modeluse','adminjob','resource','reset','restart'])
// These are app-owned decisions, not a worker's report that approval was denied.
export function declinedRecoveryAction(request: Pick<AskRequest,'projectId'|'agentId'|'createdAt'|'source'|'state'|'answer'>, projectId:string, runId:string, startedAt:number):boolean {
  if(request.projectId!==projectId||request.agentId!==runId||request.createdAt<startedAt||!APPROVALS.has(request.source??''))return false
  return request.state==='dismissed'||request.state==='answered'&&/^(?:don[’']t|do not|deny|decline|cancel|no\b)/i.test(request.answer??'')
}
interface RecoveryReceipt { projectId:string;taskKey:string;at:number;attempts:1 }
const validKey=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
const invalid=()=>Error('The saved automatic-recovery receipt is unavailable. No automatic recovery was dispatched.')
// This private ledger is independent of the capped display history. A receipt
// is fsynced and atomically renamed before a recovery can send any model work.
// No TTL/pruning: an old submission must not acquire a fresh automatic budget.
export function createWorkerRecoveryLedger(file:string) {
  let cached:Map<string,RecoveryReceipt>|undefined
  function read(fresh=false):Map<string,RecoveryReceipt> {
    if(cached&&!fresh)return cached
    try {
      const stat=fs.statSync(file);if(!stat.isFile()||stat.size>4*1024*1024)throw invalid()
      const raw=JSON.parse(fs.readFileSync(file,'utf8'))
      if(raw?.version!==1||!Array.isArray(raw.receipts)||raw.receipts.length>20000)throw invalid()
      const receipts=new Map<string,RecoveryReceipt>()
      for(const r of raw.receipts){if(!r||!validKey(r.taskKey)||receipts.has(r.taskKey)||typeof r.projectId!=='string'||!r.projectId||r.projectId.length>200||!Number.isSafeInteger(r.at)||r.at<0||r.attempts!==1)throw invalid();receipts.set(r.taskKey,r)}
      cached=receipts;return receipts
    }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT'){cached=new Map();return cached}throw invalid()}
  }
  return {
    used(taskKey:string):boolean {if(!validKey(taskKey))throw invalid();return read().has(taskKey)},
    claim(projectId:string,taskKey:string,at:number):boolean {
      if(!validKey(taskKey)||!projectId||projectId.length>200||!Number.isSafeInteger(at)||at<0)throw invalid()
      if(read(true).has(taskKey))return false
      let lock:number|undefined,temp:string|undefined
      try {
        fs.mkdirSync(path.dirname(file),{recursive:true})
        lock=fs.openSync(file+'.lock','wx')
        const receipts=new Map(read(true));if(receipts.has(taskKey))return false
        if(receipts.size>=20000)throw invalid()
        receipts.set(taskKey,{projectId,taskKey,at,attempts:1})
        const serialized=JSON.stringify({version:1,receipts:[...receipts.values()]})
        if(Buffer.byteLength(serialized)>4*1024*1024)throw invalid()
        temp=file+'.'+randomUUID()+'.tmp'
        const fd=fs.openSync(temp,'wx')
        try{fs.writeFileSync(fd,serialized);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
        fs.renameSync(temp,file);temp=undefined;cached=receipts;return true
      }catch{throw invalid()}
      finally{if(temp)try{fs.unlinkSync(temp)}catch{};if(lock!==undefined){fs.closeSync(lock);try{fs.unlinkSync(file+'.lock')}catch{}}}
    }
  }
}
