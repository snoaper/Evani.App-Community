import fs from 'node:fs'
import path from 'node:path'
import { planFile, MAX_IMAGE_BYTES, MAX_MARKDOWN_BYTES } from './artifactsCore'
import { localArtifactPath, LOCAL_ARTIFACT_UNAVAILABLE, type LocalArtifactResult } from '../shared/localArtifactUrl'
import { inside } from './projectFilesCore'
import { inspectStaticRaster } from '../shared/cloudImages'
import { ARTIFACT_MESSAGES } from '../shared/artifacts'
import { PICTURE_CLEARED_TEXT } from '../shared/clearedPicture'

// GIF (including static GIF) is deliberately unavailable: this path does not
// decode animations or maintain an animation frame/memory budget.
const raster: Record<string,string> = { png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp' }
export interface LocalArtifactDeps {
  denied(full:string):boolean
  keysFolders:readonly string[]
  currentProjectPath():string|undefined
  videoSrc(projectId:string,relativePath:string):string
  servePage(full:string,root:string):Promise<string>
  maxImageBytes?:number
}
const unavailable=():LocalArtifactResult=>({action:'error',message:LOCAL_ARTIFACT_UNAVAILABLE})
const absent=async(full:string):Promise<boolean>=>{
  try{await fs.promises.lstat(full);return false}catch(e){return (e as NodeJS.ErrnoException).code==='ENOENT'}
}
// This read path never calls shell.openPath/showItemInFolder. Image rendering can
// call mode=image automatically; page serving requires an explicit open click.
export async function resolveLocalArtifact(project:{id:string;path:string},given:unknown,mode:'image'|'open',deps:LocalArtifactDeps):Promise<LocalArtifactResult> {
  const normalized=localArtifactPath(given)
  if(!normalized||!['image','open'].includes(mode))return unavailable()
  try {
    const named=path.resolve(project.path,normalized)
    const privatePath=async(full:string)=>{
      if(deps.denied(full))return true
      for(const folder of deps.keysFolders){const real=await fs.promises.realpath(folder).catch(()=>folder);if(inside(folder,full,true)||inside(real,full,true))return true}
      return false
    }
    if(deps.currentProjectPath()!==project.path||await privatePath(named))return unavailable()
    const plan=await planFile(project.path,normalized)
    if(!plan.ok){
      // Cleanup may remove a whole screenshot directory. Only report a missing
      // project raster after checking its nearest existing real ancestor; a
      // denied/outside path never becomes a filesystem-existence oracle.
      if(plan.message===ARTIFACT_MESSAGES.missing&&raster[path.extname(named).slice(1).toLowerCase()]&&inside(project.path,named)&&await absent(named)){
        const realRoot=await fs.promises.realpath(project.path)
        let parent=path.dirname(named)
        while(inside(project.path,parent,true)){
          let real:string
          try{real=await fs.promises.realpath(parent)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT'||!await absent(parent))return unavailable();const next=path.dirname(parent);if(next===parent)break;parent=next;continue}
          if(inside(realRoot,real,true)&&!await privatePath(real)&&deps.currentProjectPath()===project.path)return {action:'error',message:PICTURE_CLEARED_TEXT,missing:true}
          break
        }
      }
      return unavailable()
    }
    if(deps.currentProjectPath()!==project.path||await privatePath(plan.full))return unavailable()
    const current=()=>deps.currentProjectPath()===project.path&&!deps.denied(plan.full)
    if(plan.kind==='image'){
      const ext=path.extname(plan.full).slice(1).toLowerCase(),mime=raster[ext]
      if(!mime)return unavailable() // SVG is never admitted by the inline path.
      const limit=Math.min(MAX_IMAGE_BYTES,deps.maxImageBytes??MAX_IMAGE_BYTES)
      const handle=await fs.promises.open(plan.full,'r')
      try {
        const stat=await handle.stat();if(!stat.isFile()||stat.size>limit)return unavailable()
        const bytes=Buffer.alloc(Math.min(stat.size+1,limit+1)),read=await handle.read(bytes,0,bytes.length,0)
        if(read.bytesRead>limit||!current())return unavailable()
        inspectStaticRaster(bytes.subarray(0,read.bytesRead),mime) // max 4096 per side, 16M pixels, no animation
        // Re-resolve after IO: a changed project/path cannot return stale bytes.
        const again=await planFile(project.path,normalized);if(!again.ok||again.full!==plan.full||!current())return unavailable()
        return {action:'image',name:plan.name,src:`data:${mime};base64,${bytes.subarray(0,read.bytesRead).toString('base64')}`}
      }finally{await handle.close()}
    }
    if(mode==='image'||!current())return unavailable()
    if(plan.kind==='video')return {action:'video',name:plan.name,src:deps.videoSrc(project.id,plan.rel)}
    if(plan.kind==='audio')return {action:'audio',name:plan.name,src:deps.videoSrc(project.id,plan.rel)} // only on an explicit open click (mode 'open'), played in the sound bar
    if(plan.kind==='page'){const url=await deps.servePage(plan.full,project.path);return current()?{action:'browser',url}:unavailable()}
    if(plan.kind==='markdown'){
      const handle=await fs.promises.open(plan.full,'r')
      try{const bytes=Buffer.alloc(MAX_MARKDOWN_BYTES+1),read=await handle.read(bytes,0,bytes.length,0);if(!current())return unavailable();return {action:'markdown',name:plan.name,text:bytes.subarray(0,Math.min(read.bytesRead,MAX_MARKDOWN_BYTES)).toString('utf8'),clipped:read.bytesRead>MAX_MARKDOWN_BYTES}}finally{await handle.close()}
    }
    return unavailable()
  }catch{return unavailable()}
}
