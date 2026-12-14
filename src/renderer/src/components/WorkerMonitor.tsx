import { useEffect, useState } from 'react'
import type { WorkerSnapshot } from '../../../shared/workerMonitor'
import { memoryWords, type ProcView } from '../../../shared/procs'
import { pauseJob, resumeJob, stopJob, useJobPauses } from '../workStore'
import { api, errorText } from '../util'
import { StatusChipFace } from './RunStatusChip'
import Dictate from './Dictate'

type Inspect = (job: WorkerSnapshot) => void
const attention = (job: WorkerSnapshot) => job.status.kind === 'stuck' || job.status.kind === 'you'

function elapsed(start: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000))
  const minutes = Math.floor(seconds / 60)
  return minutes >= 60 ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm' : minutes + 'm ' + seconds % 60 + 's'
}

function Resources({ job, view }: { job: WorkerSnapshot; view: ProcView }) {
  const budget = job.budget
  const processes = view.projects.find(p => p.projectId === job.projectId)?.items
    .filter(p => p.job?.sure && p.job.agentId === job.id) ?? []
  const sessions = job.id === 'orchestrator'
    ? view.sessions?.filter(s => s.projectId === job.projectId && s.kind === 'orchestrator') ?? [] : []
  return <div className="worker-detail">
    {budget && <>
      <strong>Whole request</strong>
      {budget.limits.parallel > 0 && <div>{budget.active} / {budget.limits.parallel} helpers running</div>}
      {budget.limits.minutes > 0 && <div>{elapsed(budget.startedAt)} / {budget.limits.minutes} min</div>}
      {budget.limits.tokens > 0 && <div>{budget.tokens.toLocaleString()} / {budget.limits.tokens.toLocaleString()} tokens</div>}
      {budget.limits.dollars > 0 && <div>Estimated usage USD {budget.dollars.toFixed(2)} / {budget.limits.dollars.toFixed(2)}</div>}
    </>}
    <strong>Worker processes</strong>
    {sessions.map(s => <div key={s.id}>{s.provider} · {s.cpu.toFixed(1)}% CPU · {memoryWords(s.memory)}</div>)}
    {processes.map(p => <div key={p.id}>{p.label} {p.cpu != null && ' · ' + p.cpu.toFixed(1) + '% CPU'} {p.memory != null && ' · ' + memoryWords(p.memory)}</div>)}
    {!sessions.length && !processes.length && 'No measured process linked to this job.'}
  </div>
}

function WorkerRow({ job, view, inspect }: { job: WorkerSnapshot; view: ProcView; inspect: Inspect }) {
  const [detail, setDetail] = useState<'files' | 'resources' | 'message' | null>(null)
  const [message, setMessage] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [sent, setSent] = useState(false)
  const { projectId, id, status, facts } = job
  const pause = useJobPauses().find(p => p.projectId === projectId && p.agentId === id)
  const paused = !!pause || status.kind === 'paused'
  const model = facts?.model || job.model || job.worker
  const effort = facts?.model ? facts.effort : job.effort
  const changes = facts?.changes
  const files = Array.from(new Set([...job.files, ...changes?.files ?? []]))
  async function act(action: () => Promise<unknown>) {
    if (pending) return
    setError('')
    setPending(true)
    try { await action() } catch (e) { setError(errorText(e)) } finally { setPending(false) }
  }
  async function steer() {
    await api.sendToThread(projectId, id, message.trim(), 'steer', [], true)
    setMessage('')
    setSent(true)
    setDetail(null)
  }
  return <li className="worker-item" data-health={status.kind}>
    <div className="worker-line">
      <strong className="ellipsis" title={job.project}>{job.project}</strong>
      {job.startedAt && <span className="muted">{elapsed(job.startedAt)}</span>}
      <StatusChipFace kind={paused ? 'paused' : status.kind} tip={pause?.step || status.tip}
        text={pause?.phase === 'pausing' ? 'Pausing' : paused ? 'Paused' : status.word} checked={status.checked} />
    </div>
    <div className="worker-task" title={job.task}>{job.task}</div>
    <div className="muted worker-route">
      {facts?.reroutedFrom && <span>Rerouted from {facts.reroutedFrom} → </span>}
      {model}{effort && ' · ' + effort}{job.steps > 0 && ' · ' + job.steps + ' steps'}
    </div>
    <div className="worker-step">{pause?.step || job.step}</div>
    {facts?.goal && <div>Goal · {facts.goal}</div>}
    <div className="worker-actions">
      <button className="primary" onClick={() => inspect(job)}>Inspect</button>
      {id !== 'orchestrator' && <>
        <button disabled={pending || paused} aria-expanded={detail === 'message'} onClick={() => { setSent(false); setDetail(detail === 'message' ? null : 'message') }}>Steer</button>
        <button disabled={pending || pause?.phase === 'pausing'} onClick={() => void act(() => paused ? resumeJob(projectId, id) : pauseJob(projectId, id, job.task, job.worker))}>{paused ? 'Resume' : 'Pause'}</button>
        <button disabled={pending} className="worker-stop" onClick={() => void act(() => stopJob(projectId, id))}>Stop</button>
      </>}
      <div className="worker-links">
        <button className="text-button" aria-expanded={detail === 'files'} onClick={() => setDetail(detail === 'files' ? null : 'files')}>Changes{files.length > 0 && ' (' + Math.max(job.fileCount, files.length) + ')'}</button>
        <button className="text-button" aria-expanded={detail === 'resources'} onClick={() => setDetail(detail === 'resources' ? null : 'resources')}>Resources</button>
      </div>
    </div>
    {detail === 'resources' && <Resources job={job} view={view} />}
    {detail === 'message' && <form className="worker-detail" onSubmit={e => { e.preventDefault(); void act(steer) }}>
      <Dictate projectId={projectId}>
        <textarea aria-label="Message to this worker" value={message} onChange={e => setMessage(e.target.value)} disabled={pending} />
      </Dictate>
      <button className="primary" disabled={!message.trim() || pending || paused}>Send to worker</button>
    </form>}
    {detail === 'files' && <div className="worker-detail">
      {changes && <div>Current turn · +{changes.added} −{changes.removed}{changes.partial && ' (partial)'}</div>}
      {files.map(file => <div key={file}>{file}</div>)}
      {job.fileCount > job.files.length && <div>Showing the first {job.files.length} recorded files.</div>}
      {!files.length && 'No file changes reported.'}
      {id !== 'orchestrator' && files.length > 0 && <p>Stop this worker to review which edits can be undone safely.</p>}
      {!!facts?.instructions?.length && <><strong>Instructions loaded</strong>{facts.instructions.map((file, i) => <div key={i}>{file}</div>)}</>}
    </div>}
    {sent && <div role="status">Message submitted</div>}
    {error && <div role="alert" className="proc-error">{error}</div>}
  </li>
}

export function WorkerMonitor({ view, inspect }: { view: ProcView; inspect: Inspect }) {
  const [jobs, setJobs] = useState<WorkerSnapshot[]>()
  const [failed, setFailed] = useState(false)
  const [filter, setFilter] = useState('')
  useEffect(() => {
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        const rows = await api.liveWorkers()
        if (!closed) {
          setJobs(rows)
          setFailed(false)
        }
      } catch {
        if (!closed) setFailed(true)
      }
      if (!closed) timer = setTimeout(read, 3000)
    }
    void read()
    return () => { closed = true; clearTimeout(timer) }
  }, [])
  if (failed) return <div role="status">Worker status unavailable. Reconnecting…</div>
  if (!jobs) return null
  const results = jobs.filter(j => [j.project, j.task, j.model, j.facts?.model, j.status.word].join(' ').toLowerCase().includes(filter.toLowerCase().trim()))
  const count = jobs.filter(attention).length
  return <section className="worker-monitor" aria-label="AI task manager">
    <div className="worker-line worker-heading"><strong>AI task manager</strong>
      <span className="muted">{jobs.length} active</span>
      {count > 0 && <span className="count-pill waiting">{count} to check</span>}
    </div>
    {(jobs.length > 3 || filter) && <Dictate>
      <input type="search" aria-label="Filter workers" placeholder="Find a project, job or model" value={filter} onChange={e => setFilter(e.target.value)} />
    </Dictate>}
    {!results.length && filter && <div className="muted">No matching workers</div>}
    <ul>{results.sort((a,b) => Number(attention(b)) - Number(attention(a))).map(job =>
      <WorkerRow key={JSON.stringify([job.projectId, job.id])} job={job} view={view} inspect={inspect} />)}</ul>
  </section>
}
