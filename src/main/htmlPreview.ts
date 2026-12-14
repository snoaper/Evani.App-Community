import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {Worker} from 'node:worker_threads'
import {app} from 'electron'
import {captureHtmlPreview} from './htmlPreviewHost'
import {rememberServedFile} from './cardTargetCore'
import {createHtmlPreviews} from './htmlPreviewCore'
import {createHtmlPreviewHandler} from './htmlPreviewHandlerCore'
import type {MeasureInput} from './previewMeasureCore'
import {createPreviewMeasureQueue} from './previewMeasureQueueCore'
import type {PreviewJobs} from './previewWorker'
import type {PreviewShotInput,SavedShot} from './htmlPreviewSaveCore'
import {setHtmlPreviewHandler} from './htmlPreviewTool'
import {findProject,getState} from './store'
import {grantContext} from './editGrant'
import {workFoldersForPreview} from './workFolders'
import {dangerFor} from '../shared/editGrant'
import {hiddenTabsFor,isTabShown} from '../shared/projectTabs'
// extraRoots: the project's own git worktrees and dev work folder, where its helpers work (workFolders.ts); a page in one of them is still the project's.
export const htmlPreviews=createHtmlPreviews({project:id=>findProject(id).path,extraRoots:id=>workFoldersForPreview(findProject(id).path),allowed:(id,file)=>!dangerFor(file,grantContext(findProject(id))),onServed:(url,file)=>rememberServedFile(url,file)})
// One measure at a time (the computer queue's one heavy graphics-card job, SAFE-17): the next waits for the last to end.
const scheduleMeasure=createPreviewMeasureQueue()
function previewWork<K extends keyof PreviewJobs>(kind:K,input:PreviewJobs[K]['input'],signal?:AbortSignal):Promise<PreviewJobs[K]['output']>{
  signal?.throwIfAborted()
  return new Promise((resolve,reject)=>{
    type Reply={result:PreviewJobs[K]['output']}|{error:string}
    let reply:Reply|undefined
    const worker=new Worker(path.join(__dirname,'previewWorker.js'),{workerData:{kind,input}})
    const abort=()=>worker.postMessage(signal?.reason instanceof Error?signal.reason.message:'The measure was stopped.')
    signal?.addEventListener('abort',abort,{once:true})
    worker.once('message',(message:Reply)=>{reply=message})
    worker.once('error',reject)
    worker.once('exit',code=>{
      signal?.removeEventListener('abort',abort)
      if(code===0&&reply&&'result'in reply)resolve(reply.result)
      else reject(Error(reply&&'error'in reply?reply.error:`The preview worker exited (${code}).`))
    })
  })
}
function measure(i:MeasureInput,signal?:AbortSignal,validate?:()=>Promise<void>){
  return scheduleMeasure(async (activeSignal)=>{
    await validate?.()
    const result=await previewWork('measure',{input:i,profile:path.join(app.getPath('userData'),'tmp','preview-measure',randomUUID())},activeSignal)
    activeSignal.throwIfAborted()
    return result
  },signal)
}
// Serialize writes to visual-review.json, including a capture and a measure of the same view.
let saving:Promise<unknown>=Promise.resolve()
let awaitingSave=0
function saveShot(input:PreviewShotInput,validate:()=>Promise<void>):Promise<SavedShot>{
  if(awaitingSave>=8)return Promise.reject(Error('The preview save queue is full. Try again after the waiting captures finish.'))
  awaitingSave++
  const task=saving.then(async()=>{
    await validate()
    return previewWork('save',input)
  }).finally(()=>{awaitingSave--})
  saving=task.catch(()=>{})
  return task
}
export function registerHtmlPreview(){setHtmlPreviewHandler(createHtmlPreviewHandler({previews:htmlPreviews,capture:captureHtmlPreview,measure,saveShot,browserShown:id=>isTabShown(hiddenTabsFor(findProject(id),getState().settings),'browser')}))}
