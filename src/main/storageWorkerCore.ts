// A single resumable queue for all customer projects. Stored paths are
// reporting data only. An action always rediscovers the project and files.
// A sweep never runs a model, starts a checkout or searches entire drives.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { writeFileAtomic } from './atomicWriteCore'
import type { OverviewFacts } from '../shared/threadOverview'
import type { ThreadReviews } from '../shared/types'

// The same run ID can survive a restart and acquire a new end. Bind
// this read to the exact project, jobs and marks we started from. A
// live Threads review always takes precedence over this private one.
export interface StorageReview {
  id: string
  available: () => boolean
  apply: (facts: OverviewFacts) => OverviewFacts
}
export function bindStorageReviews(start: OverviewFacts) {
  const key = (f: OverviewFacts) => createHash('sha256').update(JSON.stringify([f.projectId,f.folder,f.marks,[...f.pausedJobs].sort(),
    f.runs.map(r=>[r.id,r.startedAt,r.endedAt,r.lastAt,r.steps,r.paused,r.archived,r.resolved,
      r.carriedOnBy,r.continues,r.end,r.handedOver,r.finishedElsewhere,r.files,r.copy,r.lastReview?.at,
      r.summary,r.sessionId,r.workerSessionId,r.codexThreadId,r.worker,r.account])])).digest('hex')
  const expected=key(start)
  return {
    withReview: (result: ThreadReviews, stop:()=>boolean, now=Date.now): StorageReview => {
      let retired=false
      const available=()=>{
        if (!retired && (stop() || now()<result.checkedAt || now()-result.checkedAt>5*60_000)) retired=true
        return !retired
      }
      return {id:start.projectId,available,apply(current) {
        if (current.projectId!==start.projectId) return current
        if (current.reviews || !available() || key(current)!==expected) {
          retired=true
          return current
        }
        return {...current,reviews:result.reviews,reviewsCheckedAt:result.checkedAt}
      }}
    }
  }
}

export const BUILD_STORAGE_SCHEMA = 1
export const REBUILDABLE_IDLE_MS = 48 * 3600_000

// Timers can all become due together after a stream or a sleeping PC.
// Coalesce repeated requests and start only one automatic pass at a time.
// Interactive checks remain separate and always take priority.
export function maintenanceQueue(d: {
  busy: () => boolean
  later: (ms: number, fn: () => void) => void
  failed: (error: unknown) => void
}) {
  const pending = new Map<string, () => Promise<unknown>>()
  let running = false, waiting = false, stopped = false
  const next = () => {
    if (stopped || running || waiting || !pending.size) return
    if (d.busy()) {
      waiting = true
      d.later(15_000, () => { waiting = false; next() })
      return
    }
    const [key, fn] = pending.entries().next().value!
    pending.delete(key)
    running = true
    Promise.resolve().then(fn).catch(d.failed).finally(() => { running = false; next() })
  }
  return {
    run(key: string, fn: () => Promise<unknown>) {
      if (stopped) return
      pending.set(key,fn)
      next()
    },
    busy: () => running,
    stop: () => { stopped = true; pending.clear() }
  }
}
export interface StorageProject { id: string; path: string }
export interface StorageRow {
  key: string
  kind: 'worktree' | 'compiler' | 'external' | 'scratch' | 'result'
  state: 'check' | 'keep' | 'removed' | 'blocked'
  due?: number
  reason: string
  bytes?: number
}
export interface StorageInventory {
  schema: number
  token: string
  checkedAt: number
  complete: boolean
  rows: StorageRow[]
}
export const inventoryId = (p: StorageProject): string => createHash('sha256').update(JSON.stringify([p.id,path.resolve(p.path)])).digest('hex')
export interface StorageWorkerOptions {
  dir: string
  projects: () => readonly StorageProject[]
  enabled: () => boolean
  busy: () => boolean
  now: () => number
  // The token changes when either the category rules or the installed
  // application change. Clients also discover projects added after startup.
  token: () => string
  inventory: (p: StorageProject, stop: () => boolean) => Promise<StorageRow[]>
  service: (p: StorageProject, rows: StorageRow[], stop: () => boolean) => Promise<void>
  log: (msg: string) => void
}

export function createStorageWorker(d: StorageWorkerOptions) {
  let running = false
  let cursor = 0
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  let started = false
  const deferred = new Map<string, number>()
  const wanted = new Set<string>()
  const nextCheck = new Map<string,{ at: number, token: string, enabled: boolean }>()
  const waitUntil = (id: string, entry: StorageInventory) => {
    const enabled = d.enabled()
    // Check due candidates on time, with an hourly floor on retrying
    // blocked work. Nothing due means no disk reads for six hours.
    const expiry = enabled ? entry.rows.reduce((at,r) =>
      (r?.state==='check' || r?.state==='blocked') && Number.isFinite(r.due) ? Math.min(at, r.due!) : at, Infinity) : Infinity
    const at = Math.min(entry.checkedAt + 6*3600_000, Math.max(entry.checkedAt + 3600_000, expiry))
    nextCheck.set(id,{at,token:entry.token,enabled})
    return at
  }
  const file = (id: string) => path.join(d.dir,id+'.json')
  const save = async (id: string, value: StorageInventory) => {
    await fs.promises.mkdir(d.dir,{recursive:true})
    if ((await fs.promises.lstat(d.dir)).isSymbolicLink()) throw Error('A linked storage inventory is not writable')
    await writeFileAtomic(file(id), JSON.stringify(value))
  }
  async function load(id: string): Promise<StorageInventory | undefined> {
    try {
      const st = await fs.promises.lstat(file(id))
      if (st.isFile() && !st.isSymbolicLink() && st.size < 8 * 1024 ** 2) {
        const s = JSON.parse(await fs.promises.readFile(file(id),'utf8'))
        if (s?.schema === BUILD_STORAGE_SCHEMA && s.token === d.token() && Number.isFinite(s.checkedAt) && Array.isArray(s.rows)) return s
      }
    } catch { /* Missing or interrupted inventory. Reclassify from current evidence. */ }
    return undefined
  }

  // At most one project per turn, with the other projects getting their
  // turn even if a removable drive disappeared or one project is busy.
  async function step(): Promise<'busy' | 'idle' | 'more'> {
    if (stopped || running || d.busy()) return 'busy'
    running = true
    try {
      const seen = new Set<string>()
      const projects = d.projects().filter(p => {
        if (!p.id || !p.path || !path.isAbsolute(p.path)) return false
        const key = process.platform === 'win32' ? path.resolve(p.path).toLowerCase() : path.resolve(p.path)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      const need = d.token()
      for (let n=0; n<projects.length; n++) {
        const p=projects[cursor++ % projects.length]
        const id=inventoryId(p)
        if ((deferred.get(id) ?? 0) > d.now()) continue
        const next=nextCheck.get(id)
        if (!wanted.has(p.id)) {
          if (next && next.token===need && next.enabled===d.enabled() && next.at > d.now() && next.at - d.now() <= 6*3600_000) continue
          const older=await load(id)
          if (older?.complete && d.now()>=older.checkedAt && waitUntil(id,older)>d.now() && (!next || next.enabled===d.enabled())) continue
        }
        const moved = () => !d.projects().some(x=>x.id===p.id && x.path===p.path)
        const stop = () => stopped || d.busy() || need !== d.token() || moved()
        if (stop()) return 'busy'
        wanted.delete(p.id)
        try {
          const rows=await d.inventory(p,stop)
          if (stop()) { wanted.add(p.id); return 'busy' }
          const snapshot: StorageInventory={schema:BUILD_STORAGE_SCHEMA,token:need,checkedAt:d.now(),complete:false,rows}
          // Persist classification first, including on installations where
          // automatic deletion is disabled. A crash retries with fresh facts.
          await save(id,snapshot)
          if (!stop() && d.enabled() && rows.some(r=>r.state==='check' && (r.due ?? Infinity)<=d.now())) {
            await d.service(p,rows,()=>stop() || !d.enabled())
            for (const row of rows) if (row.state==='check' && (row.due??Infinity)<=d.now()) row.state='blocked'
          }
          if (stop()) { wanted.add(p.id); return 'busy' }
          snapshot.complete=true
          await save(id,snapshot)
          waitUntil(id,snapshot)
          deferred.delete(id)
          d.log('Storage inventory checked '+rows.length+' entries, retired '+rows.filter(r=>r.state==='removed').length+' in '+p.id)
        } catch (e) {
          deferred.set(id,d.now()+15*60_000)
          d.log('Storage inventory deferred for '+p.id+' ('+(e as Error).message+')')
        }
        return 'more'
      }
      return 'idle'
    } finally { running=false }
  }
  function schedule(ms: number) {
    if (timer || running || stopped) return
    timer=setTimeout(async()=>{
      timer=undefined
      const result=await step().catch(e=>{d.log('Storage inventory deferred: '+(e as Error).message); return 'busy'})
      schedule(result==='idle'?5*60_000:result==='busy'?60_000:7000)
    },ms)
    timer.unref?.()
  }
  return {
    step,
    start: () => { if (!stopped) { started=true; schedule(1000) } },
    wake(projectId:string) {
      if (stopped) return
      wanted.add(projectId)
      if (!started) return
      if (timer) { clearTimeout(timer); timer=undefined }
      schedule(30_000)
    },
    stop() { stopped=true; if (timer) clearTimeout(timer); timer=undefined },
    busy: () => running,
    read: (p:StorageProject)=>load(inventoryId(p))
  }
}
