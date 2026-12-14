// Remove only a proven compiler profile, never a containing checkout.
// This is also the repair path for old workers that left a target under
// their own scratch or inside an otherwise valuable, dirty worktree.
import fs from 'node:fs'
import path from 'node:path'
import { linkFree, recoveryIdentity, holdPlanFor } from './diskHoldCore'
import { cargoBuildKind, cargoBusy, isCargoTagText } from './diskBuildCore'
import { inspectCargoTree, managedEvaniFolder } from './diskCacheProof'
import { inUse, inUseAbove, otherRootAt, removeIdleCargo, shownHoldNow } from './diskScanCore'
import { sizeKey } from './diskFastScanCore'
import { adminDir, listCopies, runGit, type GitRun } from './diskCopiesCore'
import { explicitBuild, externalTimeProof, inAssignedCopy, type DiscoveredBuild } from './storageInventoryCore'
import { REBUILDABLE_IDLE_MS, type StorageRow } from './storageWorkerCore'
import type { DiskItem } from '../shared/diskRetention'
import type { RemovalNotes } from './diskRemovedCore'

type Env=Record<string,string|undefined>
export interface BuildChecks {
  now:()=>number
  stop:()=>boolean
  allowed:()=>readonly string[]
  running:()=>Promise<string[]|null>
  outside?:(folder:string)=>Promise<boolean>
  current:(item:DiskItem,container:string,checkout?:string)=>Promise<boolean>
  notes:(item:DiskItem)=>RemovalNotes
  git?:GitRun
  env?:Env
}

const profileNames=['debug','release'] as const
const WHY='Compiler output for a former build. A fresh build recreates it.'
const real=async (folder:string) => {
  try {
    const st=await fs.promises.lstat(folder)
    return st.isDirectory() && !st.isSymbolicLink() && linkFree(folder) &&
      sizeKey(await fs.promises.realpath(folder))===sizeKey(folder)
  } catch {return false}
}

async function cargoOwner(target:string):Promise<boolean> {
  const marker=path.join(target,'CACHEDIR.TAG')
  const info=path.join(target,'.rustc_info.json')
  try {
    const a=await fs.promises.lstat(marker), b=await fs.promises.lstat(info)
    if(!a.isFile() || !b.isFile() || a.size>4096 || a.isSymbolicLink() || b.isSymbolicLink() ||
        !isCargoTagText(await fs.promises.readFile(marker,'utf8')))return false
    const names=await fs.promises.readdir(target)
    return !names.some(n=>/^(?:\.git|\.hg|\.svn|\.evani)$/i.test(n)) &&
      !(names.includes('HEAD') && names.includes('objects') && names.includes('refs'))
  } catch {return false}
}

// Check both the current index and HEAD. A staged deletion or an ignored
// file that was previously added explicitly is still source.
async function ignoredOutput(checkout:string,folder:string,git:GitRun):Promise<boolean>{
  const name=path.relative(checkout,folder).replace(/\\/g,'/')
  if(!name||name.startsWith('../')||name==='..'||path.isAbsolute(name))return false
  for(const args of [['ls-files','-z','--',name],['ls-tree','-r','--name-only','-z','HEAD','--',name]]){
    const r=await git(checkout,args)
    if(r.code!==0||r.stdout.length)return false
  }
  return (await git(checkout,['check-ignore','-q','--',name])).code===0
}

async function verifiedSite(site:DiscoveredBuild,d:BuildChecks) {
  const {folder,root,checkout}=site
  const git=d.git??runGit
  const env=d.env??process.env
  if(d.stop() || !await real(root) || !await real(folder) || recoveryIdentity(folder)!==site.identity ||
      !await cargoOwner(folder) || cargoBusy(folder))return false
  if(site.site==='copy'){
    if (!checkout || !inAssignedCopy(root,checkout.path,env) || !await real(checkout.path))return false
    if(!['target', 'rust-shell/target'].includes(path.relative(checkout.path,folder).replace(/\\/g,'/')))return false
    const registered=await listCopies(root,git)
    const match=registered.copies.find(c=>sizeKey(c.path)===sizeKey(checkout.path))
    if(!registered.main || sizeKey(registered.main.path)!==sizeKey(root) || !match?.head || match.locked || match.prunable ||
        match.head!==checkout.head || match.branch!==checkout.branch)return false
    const admin=adminDir(checkout.path)
    if(!admin || sizeKey(path.dirname(admin))!==sizeKey(path.join(root,'.git','worktrees')) || !linkFree(admin))return false
    const target=await fs.promises.readFile(path.join(admin,'gitdir'),'utf8')
    if(sizeKey(path.resolve(admin,target.trim()))!==sizeKey(path.join(checkout.path,'.git')))return false
    if(path.relative(root,checkout.path).replace(/\\/g,'/').startsWith('.evani/') && !await managedEvaniFolder(root))return false
    if(!await ignoredOutput(checkout.path,folder,git))return false
  }else if(site.site==='scratch'){
    const rel=path.relative(root,folder).replace(/\\/g,'/')
    if(!/^\.evani\/tmp\/[^/]+\/(?:target(?:-[\w-]+)?|check-target|[\w-]+-target)$/i.test(rel) || !await managedEvaniFolder(root))return false
    const siblings=await fs.promises.readdir(path.dirname(folder))
    if(siblings.some(n=>/^(?:\.git|\.rustc_info\.json|CACHEDIR\.TAG)$/i.test(n)) ||
       siblings.includes('HEAD') && siblings.includes('objects') && siblings.includes('refs'))return false
    if(!await ignoredOutput(root,folder,git))return false
  }else if(site.site==='external'){
    if(!d.outside || !explicitBuild(root,folder,env,true) || !await d.outside(folder))return false
  }else{
    if(!explicitBuild(root,folder,env))return false
    const rel=path.relative(root,folder)
    if(path.isAbsolute(rel) || rel.startsWith('..'+path.sep) || rel==='..')return false
    if(!await ignoredOutput(root,folder,git))return false
  }
  return !d.stop()
}

// Only directly under a validated Cargo target. A directory with foreign
// contents, including a hand-written script or a saved game, stays intact.
export async function retireBuild(site:DiscoveredBuild,row:StorageRow,d:BuildChecks):Promise<number>{
  let retired=0
  if(row.state!=='check'||row.key!==site.id||(row.due??Infinity)>d.now()||d.stop())return 0
  const target=site.folder
  const owner=site.checkout?.path??site.root
  if (!cargoBuildKind(target) || !await verifiedSite(site,d)) return 0
  // WASM builds and Evani's xtask build use a second target level.
  // Never recurse into arbitrary sibling folders or external outputs.
  const subtargets = site.site==='external' ? [''] : ['', 'wasm32-unknown-unknown', 'xtask']
  profiles: for(const sub of subtargets) for(const profile of profileNames){
    const base=path.join(target,sub)
    const folder=path.join(base,profile)
    const baseId=recoveryIdentity(base)
    const baseOK=async()=>{
      if (!baseId || baseId!==recoveryIdentity(base) || !await real(base))return false
      if (!sub) return true
      if (sub==='xtask') return await cargoOwner(base) && !cargoBusy(base)
      const marker=path.join(base,'CACHEDIR.TAG')
      try {
        const tag=await fs.promises.lstat(marker)
        if (!tag.isFile() || tag.size>4096 || tag.isSymbolicLink() || !isCargoTagText(await fs.promises.readFile(marker,'utf8')))return false
        return (await fs.promises.readdir(base)).every(n=>['CACHEDIR.TAG','.rustc_info.json','debug','release','tmp'].includes(n))
      } catch {return false}
    }
    if (!await baseOK())continue
    if(d.stop()||!await real(folder)||otherRootAt(folder,owner,d.allowed())||await shownHoldNow(folder))continue
    const st=await fs.promises.lstat(folder)
    const proof=await inspectCargoTree(folder,d.stop,site.root,profile)
    if(!proof||!proof.count||!proof.bytes)continue
    const newest=Math.max(st.mtimeMs,st.birthtimeMs,proof.newest)
    const observed=site.site==='external' ? await fs.promises.lstat(target) : null
    const through=Math.max(newest,st.ctimeMs,observed?.ctimeMs??0,observed?.mtimeMs??0)
    if(observed && !externalTimeProof(site.root,target,d.env??process.env,observed.birthtimeMs,through,d.now()))continue
    if(!Number.isFinite(newest)||newest<=0||d.now()-newest<REBUILDABLE_IDLE_MS){
      row.due=Math.max(row.due??0,newest+REBUILDABLE_IDLE_MS)
      continue
    }
    const it:DiskItem = {
      id:site.site==='external'?folder:path.relative(site.root,folder).replace(/\\/g,'/'), path:folder, bytes:proof.bytes,files:proof.count,
      cls:'archive',kind:'dir',source:'version',category:'build-cache',origin:'place',rebuild:'cargo',
      newest,expired:true,deletable:true,why:WHY,firm:'safe',verdict:'disposable'
    }
    const recheck=async()=>{
      if(d.stop()||!await baseOK()||!await verifiedSite(site,d)||otherRootAt(folder,owner,d.allowed())||await shownHoldNow(folder))return false
      if(observed) {
        const current=await fs.promises.lstat(target)
        if(current.birthtimeMs!==observed.birthtimeMs ||
            !externalTimeProof(site.root,target,d.env??process.env,observed.birthtimeMs,through,d.now()))return false
        // Before the move a change to the containing folder invalidates this decision.
        if (fs.existsSync(folder) && (current.ctimeMs!==observed.ctimeMs || current.mtimeMs!==observed.mtimeMs))return false
      }
      const running=await d.running()
      if(!running||inUse(base,running)||inUse(target,running)||inUseAbove(target,owner,running)||inUse(folder,running))return false
      return await d.current(it,target,site.checkout?.path) && !d.stop() && !cargoBusy(target) && await baseOK() && !d.stop()
    }
    if(!await recheck())continue
    const hold=holdPlanFor(folder,undefined,true)
    if(!hold || hold.blocked)continue
    const notes=d.notes(it)
    if(!notes.before(it.id,folder,proof.bytes))continue
    try {
      await removeIdleCargo(folder,proof.bytes,proof,recheck,d.stop)
      retired+=proof.bytes
    }catch(error){
      notes.failed(it.id,false,(error as Error).message)
      break profiles
    } finally { notes.done?.() }
  }
  if(retired){
    row.state='removed'
    row.bytes=retired
    row.reason='Verified compiler output moved to recovery. Project files stayed in place.'
  }
  return retired
}
