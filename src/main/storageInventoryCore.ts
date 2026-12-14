// Narrow first-use inventory. Never descend into the user's source tree
// looking for things to delete. Only Evani's assigned places, recorded
// outputs and Git's own checkout list can introduce candidates.
import fs from 'node:fs'
import path from 'node:path'
import { devWorkRoot } from '../../scripts/devWork.mjs'
import { madeFor, readMade, resolveKey } from '../../scripts/fileRecord.mjs'
import { TEARDOWN_WHY } from './jobTeardownCore'
import { isOwnName } from '../shared/diskExternal'
import { cargoBuildKind } from './diskBuildCore'
import { linkFree, recoveryIdentity } from './diskHoldCore'
import { noteCovers } from './diskScanCore'
import { adminDir, COPY_IDLE_SETTLED_MS, listCopies, type GitRun, type CopyInfo } from './diskCopiesCore'
import { sizeKey } from './diskFastScanCore'
import { readLedger, type Ledger } from './diskLedgerCore'
import type { DiskItem } from '../shared/diskRetention'
import { REBUILDABLE_IDLE_MS, type StorageProject, type StorageRow } from './storageWorkerCore'
import { managedEvaniFolder } from './diskCacheProof'
import { runBounded, gitEnvironment } from './boundedRunCore'

export const storageGit: GitRun = async (cwd,args,timeoutMs=30_000) => {
  const r = await runBounded('git',['-c','core.quotepath=off','-c','core.longpaths=true',...args],{
    cwd,timeoutMs,maxBytes:8*1024*1024,env:{...gitEnvironment(process.env,true),GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'}
  })
  return {code:r.code??1,stdout:r.stdout}
}

export type BuildSite = 'scratch' | 'copy' | 'record' | 'external'
export interface DiscoveredBuild {
  site: BuildSite
  root: string
  folder: string
  checkout?: CopyInfo
  id: string
  identity: string
}
export interface StorageDiscovery {
  rows: StorageRow[]
  builds: Map<string,DiscoveredBuild>
  copies: CopyInfo[]
}

// An independent project may itself be a worktree, a nested child or
// an alternate spelling of one. Protect the whole intersection in either
// direction, even if the cached list of allowed roots is older.
export async function independentProject(project:StorageProject, pathToCheck:string, registered:readonly StorageProject[]):Promise<boolean> {
  const match=(folder:string)=>sizeKey(folder)===sizeKey(pathToCheck)||under(folder,pathToCheck)||under(pathToCheck,folder)
  for(const other of registered){
    if (!other.path || other.id===project.id) continue
    const absolute=path.resolve(other.path)
    if(match(absolute))return true
    try {
      if(match(await fs.promises.realpath(absolute)))return true
    } catch (e) {
      if((e as NodeJS.ErrnoException).code!=='ENOENT') return true
    }
  }
  return false
}
type Env = Record<string,string|undefined>
const targetName = /^(?:target(?:-[\w-]+)?|check-target|[\w-]+-target)$/i
const rel = (folder:string,p:string) => path.relative(folder,p).replace(/\\/g,'/')
const under = (folder:string,p:string) => {
  const part = path.relative(folder,p)
  return !!part && part !== '..' && !part.startsWith('..'+path.sep) && !path.isAbsolute(part)
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

export function inAssignedCopy(root:string, folder:string, env:Env): boolean {
  const r = rel(root,folder)
  return /^\.evani\/(?:tmp\/[^/]+\/[^/]+|worktrees\/[^/]+)$/i.test(r) ||
    under(devWorkRoot(root,env),folder)
}

export async function scratchBuilds(root:string, stop:()=>boolean): Promise<string[]> {
  const tmp = path.join(root,'.evani','tmp')
  if (!linkFree(tmp) || !await managedEvaniFolder(root)) return []
  const jobs = await fs.promises.readdir(tmp,{withFileTypes:true}).catch(()=>[])
  const found:string[]=[]
  for (const job of jobs) {
    if (stop()) break
    if (!job.isDirectory() || job.isSymbolicLink()) continue
    const base=path.join(tmp,job.name)
    const children=await fs.promises.readdir(base,{withFileTypes:true}).catch(()=>[])
    if (children.some(e=>/^(?:\.git|\.rustc_info\.json|CACHEDIR\.TAG)$/i.test(e.name))) continue
    for (const c of children) if (c.isDirectory() && !c.isSymbolicLink() && targetName.test(c.name)) found.push(path.join(base,c.name))
    await tick()
  }
  return found
}

// A target in someone else's checkout or outside a named Evani
// workspace cannot be claimed even by a project record.
export function externalBuildHome(folder:string): boolean {
  if (!path.isAbsolute(folder) || !targetName.test(path.basename(folder)) || !linkFree(folder)) return false
  let managed = false
  for (let dir=path.dirname(folder); dir!==path.dirname(dir); dir=path.dirname(dir)) {
    if (isOwnName(path.basename(dir))) managed=true
    for (const name of ['.git','.hg','.svn','HEAD','Cargo.toml']) {
      try { fs.lstatSync(path.join(dir,name)); return false }
      catch (e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') return false }
    }
  }
  return managed
}

export const explicitBuild = (root:string,folder:string,env:Env,external=false) => {
  const e=madeFor(readMade(root, true),root,folder,env)
  if (!e?.created || !e.again || e.category !== (external ? 'external-temp' : 'build-cache') || e.more || !e.job) return false
  if (external && (e.end?.how !== 'finished' || !externalBuildHome(folder))) return false
  const exact=resolveKey(root,e.path,env)
  return !!exact && sizeKey(exact) === sizeKey(folder)
}

// The original directory and the latest deep write must both be covered.
// Keep the first upper bound even though a rename updates the parent.
export function externalTimeProof(root:string, folder:string, env:Env,
  birth:number, newest:number, now:number):boolean {
  const record=readMade(root,true)
  const e=madeFor(record,root,folder,env)
  if (!e?.created || !e.again || !e.job || e.more || e.category!=='external-temp' || e.end?.how!=='finished' ||
      !e.at || !e.end.at || !Number.isFinite(birth) || !Number.isFinite(newest) || !noteCovers(e,birth,newest)) return false
  const exact=resolveKey(root,e.path,env)
  return !!exact && sizeKey(exact)===sizeKey(folder) && birth<=(e.since??e.at)+2000 &&
    newest<=e.end.at+2000 && now>=Math.max(e.end.at,e.at,newest)+REBUILDABLE_IDLE_MS
}

// A busy project may still have a completely separate, finished task.
// This exception is limited to the compiler profile in its assigned Git
// copy, with an exact record and a known end for every contributing job.
export function settledCopy(root:string, folder:string, now:number, ended:(job:string)=>boolean,env:Env=process.env, idleMs=REBUILDABLE_IDLE_MS):boolean {
  const entry=madeFor(readMade(root,true),root,folder,env)
  if (entry?.category!=='worktree' || entry.end?.how!=='finished' || entry.more || !entry.job ||
      Math.max(entry.end.at,entry.at)>now-idleMs) return false
  const exact=resolveKey(root,entry.path,env)
  return !!exact && sizeKey(exact)===sizeKey(folder) && [entry.job,...(entry.jobs??[])].every(ended)
}

export function anyOrigin(root:string, folder:string, env:Env=process.env):boolean {
  for (const e of readMade(root,true).values()) {
    const target=resolveKey(root,e.path,env)
    if (!target || sizeKey(target)===sizeKey(folder) || under(folder,target) || under(target,folder)) return true
  }
  return false
}

// A legacy copy can predate the job register. Its missing label proves
// nothing. Require a wholly clean, merged checkout and positive proof of
// both the assigned location and its Git registration. The actual remover
// repeats its Git checks, including untracked files and hidden commits.
export function plainMergedCopy(item:DiskItem, now:number):boolean {
  return item.cls==='copy' && item.source==='copy' && item.kind==='dir' &&
    item.expired && item.deletable && item.firm==='safe' && !item.keptByYou &&
    !item.tickOnly && !item.policy && !item.listOnly && !item.partial && !item.jobsMore &&
    !item.job && !item.jobs?.length && item.status?.length===2 &&
    item.status.includes('merged') && item.status.includes('clean') &&
    item.newest>0 && now-item.newest>=REBUILDABLE_IDLE_MS
}

export async function assignedBeforeRegister(p:StorageProject,copy:CopyInfo,env:Env=process.env):Promise<boolean>{
  const dir=copy.path
  if(!copy.head || copy.locked || copy.prunable || !inAssignedCopy(p.path,dir,env) || !linkFree(dir) ||
      !linkFree(p.path) || anyOrigin(p.path,dir,env) || anyOrigin(dir,dir,env))return false
  if(under(p.path,dir)){
    if(!await managedEvaniFolder(p.path))return false
  }else if(sizeKey(path.dirname(dir))!==sizeKey(devWorkRoot(p.path,env)))return false
  try{
    const marker=path.join(dir,'.git')
    const st=await fs.promises.lstat(marker)
    if(!st.isFile() || st.isSymbolicLink() || st.size>4096 || !linkFree(marker))return false
    const admin=adminDir(dir)
    if(!admin || sizeKey(path.dirname(admin))!==sizeKey(path.join(p.path,'.git','worktrees')) || !linkFree(admin)) return false
    const back=path.join(admin,'gitdir')
    const bs=await fs.promises.lstat(back)
    if(!bs.isFile() || bs.size>4096 || bs.isSymbolicLink() || !linkFree(back))return false
    return sizeKey(path.resolve(admin,(await fs.promises.readFile(back,'utf8')).trim()))===sizeKey(marker)
  }catch{return false}
}

// An automatic deadline on a whole handed-out task folder described
// notes, tests and outputs together in older builds. Preserve those files.
// Compiler output inside that folder can have its own shorter lifetime,
// but never defeat an owner's Keep, an explicit date on the compiler
// folder, an open assignment, or a separately registered child.
export function compilerProtected(ledger: Ledger, folder: string, now: number): boolean {
  const facts = ledger.facts(folder)
  if (!facts) return false
  return [facts.own, ...facts.inside].some(e => {
    if (!e) return false
    if (e.tracked || e.jobOpen || e.status === 'open' || e.status === 'not-a-job' ||
        e.retention === 'keep-for-good') return true
    if (e.containerTimer && e === facts.own && e.kind === 'dir' && e.jobEndedAt &&
        now >= e.jobEndedAt + REBUILDABLE_IDLE_MS) return false
    return (e.expiresAt ?? 0) > now || (e.keepUntil ?? 0) > now
  })
}

// Check aliases and both sides of a containment relation. An explicit
// Keep on a parent protects its children; a protected child keeps a tree.
export function touchesKeep(root:string, folder:string, kept:readonly string[], env:Env=process.env):boolean {
  const match=(v:string)=>{
    const a=sizeKey(folder), b=sizeKey(v)
    return a===b || a.startsWith(b+path.sep) || b.startsWith(a+path.sep)
  }
  for(const key of kept) {
    if(!key) continue
    const f=resolveKey(root,key,env)
    if(f && match(f)) return true
  }
  return false
}

// The disk origin record and the worker register are independent. An
// entry can cover the job's containing scratch folder or only one child.
export function outputJobHolds(root:string, folder:string, now:number, ended:(job:string)=>boolean, env:Env=process.env):boolean {
  const records = readMade(root, true)
  for(const e of records.values()){
    const at=resolveKey(root,e.path,env)
    if(!at || !(sizeKey(at)===sizeKey(folder) || under(at,folder) || under(folder,at))) continue
    // The automatic merge condition is verified by Git when retiring
    // the checkout. Its compiler output has a separate lifetime.
    const copyCondition = e.category==='worktree' && e.end?.how==='finished' &&
      e.hold?.why===TEARDOWN_WHY.copy && e.hold.when===TEARDOWN_WHY.copyWhen
    if(e.more || (e.hold && !copyCondition && (!e.hold.until || e.hold.when || e.hold.until>now)) || e.category==='kept' ||
       (e.end && e.end.how!=='finished')) return true
    const jobs=new Set([...(e.jobs??[]),...(e.job?[e.job]:[])])
    if(!jobs.size || [...jobs].some(j=>!ended(j)))return true
  }
  return false
}

// A register date is a lower bound. Keep never turns into a scheduled
// removal, and an entry inside a larger folder can only protect it.
export async function classifyStorage(project: StorageProject, o:{
  now:number; stop:()=>boolean; git?:GitRun; env?:Env; kept?:ReadonlySet<string>; workBase?:string|null
}):Promise<StorageDiscovery> {
  const root=await fs.promises.realpath(project.path)
  if (sizeKey(root)!==sizeKey(project.path) || !linkFree(root)) throw Error('Project path changed')
  const env=o.env ?? process.env
  const git=await listCopies(root,o.git)
  const verified=!!git.main?.head && sizeKey(git.main.path)===sizeKey(root)
  const rows:StorageRow[]=[]
  const builds=new Map<string,DiscoveredBuild>()
  const made=readMade(root, true)
  const ledger=await readLedger([root],{env,strict:true})
  const visited=new Set<string>()
  const protectedByOwner=(id:string,folder:string):boolean=>{
    if(o.kept?.has(id) || o.kept?.has(folder))return true
    const facts=ledger.facts(folder)
    return !!facts && [facts.own,...facts.inside].some(e=>e && (e.tracked || e.retention==='keep-for-good' || e.status==='not-a-job' ||
      e.status==='open' || e.jobOpen || (e.expiresAt??0)>o.now || (e.keepUntil??0)>o.now))
  }
  const register=async (folder:string,site:BuildSite,copy?:CopyInfo) => {
    const key=sizeKey(folder)
    if (o.stop() || visited.has(key)) return
    visited.add(key)
    const st=await fs.promises.lstat(folder).catch(()=>null)
    if (!st?.isDirectory() || st.isSymbolicLink() || !linkFree(folder)) return
    const kind=cargoBuildKind(folder)
    const identity=recoveryIdentity(folder)
    if (!kind || !identity) return
    const id=under(root,folder)?rel(root,folder):folder
    const blocked= !verified || !!copy?.locked || !!copy?.prunable || touchesKeep(root,folder,[...(o.kept??[])],env) ||
      compilerProtected(ledger,folder,o.now) ||
      (!!copy && (o.kept?.has(copy.path)||o.kept?.has(rel(root,copy.path))))
    const due=Math.max(st.mtimeMs,st.birthtimeMs)+REBUILDABLE_IDLE_MS
    rows.push({key:id,kind:'compiler',state:blocked?'keep':'check',due,reason:blocked?'Protected by its project, register or owner':'Verify compiler contents, Git, jobs and references before cleanup'})
    if (!blocked) builds.set(id,{site,root,folder,identity,id,...(copy?{checkout:copy}:{})})
  }
  const tagged=await managedEvaniFolder(root)
  for(const copy of git.copies){
    if (o.stop()) break
    const id=under(root,copy.path)?rel(root,copy.path):copy.path
    const own=verified && !copy.locked && !copy.prunable && inAssignedCopy(root,copy.path,env) &&
      (under(root,copy.path)?tagged:!!o.workBase && under(o.workBase,copy.path))
    const blocked= !own || protectedByOwner(id,copy.path)
    if (blocked || !linkFree(copy.path)) {
      rows.push({key:id,kind:'worktree',state:'keep',reason:'Retain unassigned or protected checkout'})
    } else {
      const st=await fs.promises.lstat(copy.path).catch(()=>null)
      const source=madeFor(made,root,copy.path,env)
      const exact=source && resolveKey(root,source.path,env)
      const ended=source?.category==='worktree' && source.job && !source.more && source.end?.how==='finished' &&
        exact && sizeKey(exact)===sizeKey(copy.path) ? Math.max(source.at,source.end.at) : undefined
      const date=st?.isDirectory() ? Math.max(st.birthtimeMs,st.mtimeMs,ended??0)+(ended?COPY_IDLE_SETTLED_MS:REBUILDABLE_IDLE_MS) : undefined
      rows.push({key:id,kind:'worktree',state:date?'check':'blocked',due:date,reason:'Confirm integrated changes, clean Git state and no current use'})
    }
    if (own) {
      // Treat the cache separately. A dirty source file cannot authorize
      // throwing away the checkout, nor does it make .rlib files unique.
      await register(path.join(copy.path,'target'),'copy',copy)
      await register(path.join(copy.path,'rust-shell','target'),'copy',copy)
    }
    await tick()
  }
  if(tagged) for(const dir of await scratchBuilds(root,o.stop)) {
    if (o.stop()) break
    await register(dir,'scratch')
  }
  for(const e of made.values()) {
    if(o.stop())break
    const folder=resolveKey(root,e.path,env)
    if(!folder || visited.has(sizeKey(folder)))continue
    if(e.category==='build-cache' && e.created && e.again && e.job && !e.more &&
        (under(root,folder)||(o.workBase && under(devWorkRoot(root,env),folder))) && targetName.test(path.basename(folder))) {
      await register(folder,'record')
      continue
    }
    const external=!under(root,folder)
    if (external && e.category==='external-temp' && e.created && e.again && e.job && !e.more &&
        e.end?.how==='finished' && externalBuildHome(folder)) {
      await register(folder,'external')
      if (rows[rows.length-1]?.key === folder) {
        const row=rows[rows.length-1]
        row.due=Math.max(row.due??0,e.end.at+REBUILDABLE_IDLE_MS,e.at+REBUILDABLE_IDLE_MS,e.hold?.until??0)
        continue
      }
    }
    const kind=external?'external':e.category==='scratch'||e.category==='test-scratch'?'scratch':'result'
    const generated=kind==='scratch' && /^\.evani\/tmp\/[^/\\]+$/.test(e.path) && e.end?.how==='finished'
    const onHold= !generated || e.more || !e.job || !!e.hold?.when || protectedByOwner(e.path,folder)
    rows.push({key:e.path,kind,state:onHold?'keep':'check',due:Math.max(e.hold?.until??0,Math.max(e.end?.at??0,e.at)+REBUILDABLE_IDLE_MS),
      reason:onHold?'Keep until ownership and use are settled':'Recheck the registered job and path on the cleanup pass'})
    if(rows.length%64===0)await tick()
  }
  return {rows,builds,copies:git.copies}
}
