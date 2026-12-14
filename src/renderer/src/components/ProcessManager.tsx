// The process manager (src/main/procManager.ts, procStore.ts):
//   ProcButton  the top bar's PC button with a count, and its popover: the heavy
//               things each project left running (emulators, VMs, dev servers,
//               build daemons, Docker), each with Close, and Close all per project
//               (after you confirm). Closing is polite first, then for good.
//               Every row says whose it is: "Project: <name> · Job: <thread>"
//               (the job opens its thread; "Likely" when only its command
//               matches a step the job ran: src/main/procAttrCore.ts). Several
//               rows from one job sit under that job's heading with "Close
//               these". "Started outside Evani.App" only when nothing shows an
//               Evani.App session started it (its folder alone ties it to the
//               project). What Evani.App can't tie to a project shows under
//               "Other heavy programs on this PC" with no Close at all.
//               Above the projects, "Sessions": each Claude Code (or Codex)
//               session Evani.App runs, inside its own jobs (src/main/
//               procOwner.ts): provider, account, name, PID, parent, CPU and
//               memory, status, start time, "Bypass on", "possibly stuck"
//               (never stopped by itself), Stop and Log; ended ones keep their
//               Log. Stop all in the title ends every session and all they started.
//   ProcBadge   the small PC on a project's sidebar row while it has one running.

import { useEffect, useRef, useState } from 'react'
import { jobSections, memoryWords, rowTitle, sessionTitle, type ProcItem, type ProcJob, type ProcProject, type ProcSession } from '../../../shared/procs'
import { closeProc, closeProjectProcs, openSessionLog, refreshProcs, resumePausedJob, stopAllSessions, stopSession, useProcs, useProjectProcs } from '../procStore'
import { resumesInWords, type PausedJobView } from '../../../shared/jobFreeze'
import type { ProcWatch } from '../../../shared/watch'
import { openWatch } from '../watchHost'
import { REVEAL_WORDS, type RevealInfo } from '../../../shared/reveal'
import { RevealButton, useReveal } from './RevealButton'
import { WorkerMonitor } from './WorkerMonitor'
import { api } from '../util'
import { closeTess } from '../tessStore'
import '../procs.css'

function PcIcon({ size = 15 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" className="pc-icon">
      <rect x="1.6" y="2.2" width="12.8" height="8.6" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M6 13.8h4M8 10.8v3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function ago(ms: number, now: number): string {
  if (!ms) return ''
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} hour${h > 1 ? 's' : ''} ago`
  const d = Math.round(h / 24)
  return `${d} days ago`
}

const KIND_WORDS: Record<ProcItem['kind'], string> = {
  emulator: 'Emulator',
  vm: 'Virtual machine',
  server: 'Server',
  build: 'Build',
  media: 'Video',
  container: 'Docker',
  tool: 'Tool',
  browser: 'Browser'
}

// What it will close and what that frees, for the confirm.
export function closeWords(item: ProcItem): string {
  const helpers = item.helpers ? ` and ${item.helpers} helper process${item.helpers > 1 ? 'es' : ''}` : ''
  const frees = item.memory ? ` Frees about ${memoryWords(item.memory)}.` : ''
  return `Close ${item.label}${helpers}?${frees}`
}

// A job's warning before closing what it runs.
export const RUNNING_JOB_WORDS = 'This is part of a running job; closing it may break that job.'

// Open the job that started a row: its project, and its thread in Threads (the orchestrator: its chat).
async function openJob(projectId: string, job: ProcJob): Promise<void> {
  closeTess()
  if (job.agentId !== 'orchestrator') localStorage.setItem('projectTab', 'threads')
  try {
    await api.selectProject(projectId)
  } catch {
    return
  }
  window.dispatchEvent(new Event('vibedeck:reload-state'))
  if (job.agentId === 'orchestrator') return
  setTimeout(() => window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'threads' } })), 60)
  setTimeout(() => window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId, agentId: job.agentId } })), 160)
}

function jobTip(job: ProcJob, projectName: string): string {
  const who = job.agentId === 'orchestrator' ? `Started by ${projectName}'s orchestrator. Click to open its chat.` : `Started by the job "${job.title}"${job.running ? ' (still working)' : ''}. Click to open its thread.`
  return job.sure ? who : `${who}\nLikely, not certain: its command matches a step that job ran, but Evani.App could not see that step start it.`
}

// "Project: Evani.App · Job: Train EVANI AI wake word" (or "Likely: ...", or plainly not known).
function WhoLine({ projectId, projectName, item }: { projectId: string; projectName: string; item: ProcItem }) {
  const job = item.job
  return (
    <div className="proc-who muted" data-test="proc-who">
      <span className="proc-who-project" title={`Project: ${projectName}${item.why ? `\n${item.why}` : ''}`}>
        Project: <b>{projectName}</b>
      </span>
      <span aria-hidden="true">·</span>
      {job ? (
        <span className="proc-who-job ellipsis">
          {job.sure ? 'Job: ' : 'Likely: '}
          {/* Inline text (not a button box) so a long job name wraps after "Likely:" instead of jumping to its own line. */}
          <span
            role="button"
            tabIndex={0}
            className="link-button proc-job-link"
            data-test="proc-job"
            data-sure={job.sure ? '1' : '0'}
            title={jobTip(job, projectName)}
            onClick={() => void openJob(projectId, job)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return
              e.preventDefault()
              void openJob(projectId, job)
            }}
          >
            {job.title}
          </span>
        </span>
      ) : (
        <span
          className="proc-who-job ellipsis"
          data-test="proc-job-unknown"
          title={item.startedOutside ? 'Nothing shows an Evani.App session started it: only its folder or command line ties it to this project.' : "Evani.App can't tell which of this project's jobs started it."}
        >
          {item.startedOutside ? 'Job: none (not started by Evani.App)' : 'Job: not known'}
        </span>
      )}
    </div>
  )
}

// Which rows have a window to watch (Open), or plainly none (a headless test browser): src/main/watch.ts.
type Watches = Record<number, ProcWatch>

// Which browser rows are hidden test browsers (Unhide browser): components/RevealButton.tsx.
type Reveals = Record<number, RevealInfo>

function ProcRow({
  projectId,
  projectName,
  item,
  onError,
  watch,
  reveal,
  where
}: {
  projectId: string
  projectName?: string // a project's rows: the Project and Job line
  item: ProcItem
  onError: (e: string | null) => void
  watch?: ProcWatch
  reveal?: RevealInfo
  where: string
}) {
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const closing = busy || !!item.closing
  const found = item.outside || item.viewOnly
  const runningJob = !!item.job?.running
  const tip = `${item.command || item.detail}\nProcess id ${item.pid}${item.why ? `\n${item.why}` : ''}`
  const meta = [
    found && item.kind === 'tool' ? '' : KIND_WORDS[item.kind],
    item.memory ? memoryWords(item.memory) : '',
    item.cpu && item.cpu >= 1 ? `${item.cpu}% CPU` : '',
    item.disk ? `disk ${memoryWords(item.disk)}/s` : '',
    item.startedAt ? `started ${ago(item.startedAt, Date.now())}` : '',
    item.helpers ? `${item.helpers} helper process${item.helpers > 1 ? 'es' : ''}` : '',
    item.ports.length && !/port/.test(item.label) ? `port${item.ports.length > 1 ? 's' : ''} ${item.ports.slice(0, 3).join(', ')}` : ''
  ].filter(Boolean)
  const doClose = async () => {
    setConfirming(false)
    setBusy(true)
    onError(null)
    const r = await closeProc(projectId, item.id)
    setBusy(false)
    if (!r.ok) onError(r.error ?? `Couldn't close ${item.label}.`)
  }
  return (
    <>
      <li
        className={`proc-row${closing ? ' closing' : ''}${item.viewOnly ? ' view-only' : ''}`}
        data-test="proc-row"
        data-pid={item.pid}
        data-outside={item.outside ? '1' : undefined}
        data-started-outside={item.startedOutside ? '1' : undefined}
      >
        <div className="proc-text">
          <div className="proc-label" title={tip}>
            <span className="ellipsis" data-test="proc-title">
              {rowTitle(item.label)}
            </span>
            {item.fromBefore && (
              <span className="proc-pill" title="It was running when Evani.App last closed, and still is. Evani.App never closes these by itself.">
                left running from before
              </span>
            )}
            {item.startedOutside && (
              <span className="proc-pill outside" data-test="proc-outside" title={`${item.why ?? ''}\nNothing shows an Evani.App session started it.`.trim()}>
                started outside Evani.App
              </span>
            )}
          </div>
          {projectName !== undefined && <WhoLine projectId={projectId} projectName={projectName} item={item} />}
          <div className="proc-meta muted ellipsis" title={tip}>
            {meta.join(' · ')}
          </div>
          {item.viewOnly && item.why && (
            <div className="proc-detail proc-why muted ellipsis" title={tip}>
              {item.why}
            </div>
          )}
          {reveal && (
            <div className="proc-reveal" data-test="proc-reveal">
              <RevealButton info={reveal} where={where} ask={{ projectId, startedAt: item.startedAt, label: item.label }} />
              {reveal.how === 'none' && (
                <span className="proc-reveal-why muted" data-test="proc-nowindow">
                  {REVEAL_WORDS.noWindow}
                </span>
              )}
            </div>
          )}
        </div>
        {watch?.kind === 'window' && (
          <button
            className="proc-close proc-watch"
            data-test="proc-watch"
            title={`Watch ${item.label} live. Watching only: you can't click into it.`}
            onClick={() => openWatch({ key: `proc:${item.pid}`, title: item.label, where, pid: item.pid })}
          >
            Open
          </button>
        )}
        {!reveal && watch?.kind === 'none' && (
          <span className="proc-nowindow muted" data-test="proc-nowindow">
            {watch.message}
          </span>
        )}
        {!item.viewOnly && (
          <button
            className="proc-close"
            data-test="proc-close"
            disabled={closing || confirming}
            title={`Close ${item.label}${item.helpers ? ' and what it started' : ''}: asked politely first, then ended after a few seconds${runningJob ? `. ${RUNNING_JOB_WORDS}` : ''}`}
            onClick={() => (item.outside || runningJob ? setConfirming(true) : void doClose())}
          >
            {closing ? 'Closing…' : 'Close'}
          </button>
        )}
      </li>
      {confirming && (
        <li className="proc-confirm" data-test="proc-confirm-one">
          <span>
            {runningJob && <b className="proc-confirm-warn">{RUNNING_JOB_WORDS} </b>}
            {closeWords(item)}
          </span>
          <button className="proc-confirm-yes" data-test="proc-confirm-one-yes" onClick={() => void doClose()}>
            Close
          </button>
          <button className="text-button" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </li>
      )}
    </>
  )
}

// Heavy programs Evani.App can't tie to a project: shown, never closed from here.
function OthersGroup({ items, watches, reveals }: { items: ProcItem[]; watches: Watches; reveals: Reveals }) {
  return (
    <section className="proc-group proc-others" data-test="proc-others">
      <div className="proc-group-head">
        <span className="proc-group-name ellipsis">Other heavy programs on this PC</span>
        <span className="muted small">{items.length}</span>
      </div>
      <div className="proc-note muted small">Evani.App only closes programs it can tie to a project, so these have no Close button. They show what else is using your PC.</div>
      <ul className="proc-list">
        {items.map((item) => (
          <ProcRow key={item.id} projectId="" item={item} onError={() => {}} watch={watches[item.pid]} reveal={reveals[item.pid]} where="A program on this PC" />
        ))}
      </ul>
    </section>
  )
}

// ---- Provider sessions (src/main/procOwner.ts) ----

const PROVIDER_WORDS: Record<ProcSession['provider'], string> = { claude: 'Claude Code', codex: 'Codex' }

const STUCK_WORDS =
  'No output for a long time, not waiting for you, and a program it started is still running. It may just be slow: Evani.App never stops it by itself. Stop it if it is stuck.'

function sessionStatus(s: ProcSession): string {
  switch (s.state) {
    case 'starting':
      return 'Starting'
    case 'paused':
      return 'Paused'
    case 'stopping':
      return 'Stopping'
    case 'stopped':
      return 'Stopped'
    case 'exited':
      return s.kept ? 'Ended · keeps a dev server for a page you have open' : 'Ended · finishing up'
    default:
      return s.waiting ? 'Waiting for you' : 'Working'
  }
}

// What Stop does, for its confirm.
function stopWords(s: ProcSession): string {
  const what = s.processes > 1 ? `${s.name} and the ${s.processes - 1} program${s.processes > 2 ? 's' : ''} it started` : s.name
  const after = s.kind === 'orchestrator' || s.kind === 'chat' ? ' The chat keeps its history; your next message starts it again.' : ''
  return `Stop ${what}?${after}`
}

function SessionRow({ s, now }: { s: ProcSession; now: number }) {
  const [busy, setBusy] = useState<'' | 'stop' | 'log'>('')
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const provider = PROVIDER_WORDS[s.provider]
  const tip = [
    `${provider}${s.account ? ` · ${s.account}` : ''}`,
    s.name,
    s.pid ? `Process id ${s.pid}` : 'Starting: no process yet',
    `Parent: ${s.parent}`,
    `${s.processes} process${s.processes === 1 ? '' : 'es'} now (it and what it started)`,
    s.bypass ? 'Bypass is on for this project: ordinary steps go ahead without asking; the safety list still blocks or asks.' : ''
  ]
    .filter(Boolean)
    .join('\n')
  const meta = [sessionStatus(s), s.startedAt ? `started ${ago(s.startedAt, now)}` : '', s.memory ? memoryWords(s.memory) : '', s.cpu >= 1 ? `${s.cpu}% CPU` : ''].filter(Boolean)
  // The count first: the parent's long name is what gets cut with "…" in a narrow list.
  const detail = [s.processes > 1 ? `${s.processes} processes` : '', s.pid ? `PID ${s.pid}` : '', `parent: ${s.parent}`].filter(Boolean)
  const stop = async () => {
    setConfirming(false)
    setBusy('stop')
    setError(null)
    const r = await stopSession(s.id)
    setBusy('')
    if (!r.ok) setError(r.error ?? `Couldn't stop ${s.name}.`)
  }
  const log = async () => {
    setBusy('log')
    setError(null)
    const r = await openSessionLog(s.id)
    setBusy('')
    if (!r.ok) setError(r.error ?? 'The log couldn’t be opened.')
  }
  const stopping = busy === 'stop' || s.state === 'stopping'
  return (
    <>
      <li className={`proc-row proc-session${stopping ? ' closing' : ''}`} data-test="proc-session" data-id={s.id} data-pid={s.pid}>
        <div className="proc-text">
          <div className="proc-label" title={tip}>
            <span className="ellipsis" data-test="proc-session-name">
              {s.name}
            </span>
            {s.bypass && (
              <span className="proc-pill" data-test="proc-session-bypass" title="Bypass is on for this project: ordinary steps go ahead without asking. The safety list still blocks or asks for risky ones.">
                Bypass on
              </span>
            )}
            {s.possiblyStuck && (
              <span className="proc-pill stuck" data-test="proc-session-stuck" title={STUCK_WORDS}>
                possibly stuck
              </span>
            )}
          </div>
          <div className="proc-who muted ellipsis" data-test="proc-session-who" title={tip}>
            <span>{provider}</span>
            {s.account && (
              <>
                <span aria-hidden="true">·</span>
                <b className="ellipsis">{s.account}</b>
              </>
            )}
          </div>
          <div className="proc-meta muted ellipsis" title={tip}>
            {meta.join(' · ')}
          </div>
          <div className="proc-meta muted ellipsis" data-test="proc-session-detail" title={tip}>
            {detail.join(' · ')}
          </div>
          {error && (
            <div className="proc-error" role="alert">
              {error}
            </div>
          )}
        </div>
        <div className="proc-actions">
          <button type="button" className="proc-close proc-log" data-test="proc-session-log" disabled={!!busy} title="Every command it ran and every file it changed, with what the safety list decided" onClick={() => void log()}>
            {busy === 'log' ? 'Opening…' : 'Log'}
          </button>
          <button
            type="button"
            className="proc-close"
            data-test="proc-session-stop"
            disabled={stopping || confirming}
            title="Stop it: closed the usual way first, then it and everything it started are ended"
            onClick={() => setConfirming(true)}
          >
            {stopping ? 'Stopping…' : 'Stop'}
          </button>
        </div>
      </li>
      {confirming && (
        <li className="proc-confirm" data-test="proc-session-confirm">
          <span>{stopWords(s)}</span>
          <button className="proc-confirm-yes" data-test="proc-session-confirm-yes" onClick={() => void stop()}>
            Stop
          </button>
          <button className="text-button" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </li>
      )}
    </>
  )
}

function EndedSessionRow({ s, now }: { s: ProcSession; now: number }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const log = async () => {
    setBusy(true)
    setError(null)
    const r = await openSessionLog(s.id)
    setBusy(false)
    if (!r.ok) setError(r.error ?? 'The log couldn’t be opened.')
  }
  return (
    <li className="proc-row view-only" data-test="proc-ended-session" data-id={s.id}>
      <div className="proc-text">
        <div className="proc-label" title={s.name}>
          <span className="ellipsis">{s.name}</span>
        </div>
        {/* When it ended comes first: a long account is what gets cut with "…". */}
        <div className="proc-meta muted ellipsis" title={[sessionTitle(s), s.bypass ? 'Bypass was on' : ''].filter(Boolean).join('\n')}>
          {[s.endedAt ? `Ended ${ago(s.endedAt, now)}` : 'Ended', s.bypass ? 'Bypass was on' : '', PROVIDER_WORDS[s.provider], s.account].filter(Boolean).join(' · ')}
        </div>
        {error && (
          <div className="proc-error" role="alert">
            {error}
          </div>
        )}
      </div>
      <button type="button" className="proc-close proc-log" data-test="proc-ended-log" disabled={busy} onClick={() => void log()} title="Every command it ran and every file it changed">
        {busy ? 'Opening…' : 'Log'}
      </button>
    </li>
  )
}

function SessionsGroup({ running, ended }: { running: ProcSession[]; ended: ProcSession[] }) {
  const [now, setNow] = useState(Date.now())
  const [showEnded, setShowEnded] = useState(false)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 20_000)
    return () => clearInterval(t)
  }, [])
  const stuck = running.filter((s) => s.possiblyStuck).length
  return (
    <section className="proc-group proc-sessions" data-test="proc-sessions">
      <div className="proc-group-head">
        <span className="proc-group-name ellipsis">Sessions</span>
        <span className="muted small">
          {running.length} running{stuck ? ` · ${stuck} possibly stuck` : ''}
        </span>
      </div>
      {running.length > 0 ? (
        <>
          <div className="proc-note muted small">Each runs inside Evani.App’s own jobs: it and everything it starts end when you stop it or close Evani.App.</div>
          <ul className="proc-list">
            {running.map((s) => (
              <SessionRow key={s.id} s={s} now={now} />
            ))}
          </ul>
        </>
      ) : (
        <div className="proc-note muted small">No sessions are running.</div>
      )}
      {ended.length > 0 && (
        <>
          <button type="button" className="text-button proc-ended-toggle" data-test="proc-ended-toggle" aria-expanded={showEnded} onClick={() => setShowEnded(!showEnded)}>
            {showEnded ? 'Hide ended sessions' : `Ended sessions (${ended.length}): see their logs`}
          </button>
          {showEnded && (
            <ul className="proc-list">
              {ended.map((s) => (
                <EndedSessionRow key={s.id} s={s} now={now} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  )
}

// Stop all: every session Evani.App runs, and everything they started (after you confirm).
function StopAll({ sessions }: { sessions: ProcSession[] }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const n = sessions.length
  return (
    <>
      <div className="proc-popover-title">
        <span>Running for your projects</span>
        {n > 0 && !confirming && (
          <button type="button" className="text-button proc-stop-all" data-test="proc-stop-all" disabled={busy} onClick={() => setConfirming(true)} title="Stop every session Evani.App runs, and everything they started">
            {busy ? 'Stopping…' : 'Stop all'}
          </button>
        )}
      </div>
      {confirming && (
        <div className="proc-confirm" data-test="proc-stop-all-confirm">
          <span>
            Stop {n === 1 ? 'the session' : `all ${n} sessions`} and everything {n === 1 ? 'it' : 'they'} started? Chats keep their history; your next message starts them again. Programs you started yourself aren’t touched.
          </span>
          <button
            className="proc-confirm-yes"
            data-test="proc-stop-all-yes"
            onClick={async () => {
              setConfirming(false)
              setBusy(true)
              setError(null)
              const r = await stopAllSessions()
              setBusy(false)
              if (!r.ok) setError(r.error ?? 'Not everything could be stopped.')
            }}
          >
            Stop all
          </button>
          <button className="text-button" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      )}
      {error && (
        <div className="proc-error" role="alert" data-test="proc-stop-all-error">
          {error}
        </div>
      )}
    </>
  )
}

// Jobs paused to bring the load down (src/main/jobFreeze.ts): "Paused — resumes in N min", and Resume now.
function PausedRow({ job, now }: { job: PausedJobView; now: number }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const resume = async () => {
    setBusy(true)
    setError(null)
    const r = await resumePausedJob(job.id)
    setBusy(false)
    if (!r.ok) setError(r.error ?? 'It couldn’t be resumed just now.')
  }
  const where = [job.projectName, job.worker].filter(Boolean).join(' · ')
  return (
    <li className="proc-row" data-test="proc-paused-row" data-id={job.id}>
      <div className="proc-text">
        <div className="proc-label" title={`${job.label}\nWhy: ${job.reason}`}>
          <span className="ellipsis">{rowTitle(job.label)}</span>
          <span className="proc-pill" data-test="proc-paused-pill">
            Paused — {resumesInWords(job.until, now)}
          </span>
        </div>
        <div className="muted small ellipsis" title={job.reason}>
          {where ? `${where} · ` : ''}
          {job.processes > 1 ? `${job.processes} processes · ` : ''}
          {job.reason}
        </div>
        {error && (
          <div className="proc-error" role="alert">
            {error}
          </div>
        )}
      </div>
      <button type="button" className="proc-close" data-test="proc-resume-now" disabled={busy} onClick={() => void resume()} title="It carries on right where it was">
        {busy ? 'Resuming…' : 'Resume now'}
      </button>
    </li>
  )
}

function PausedGroup({ jobs }: { jobs: PausedJobView[] }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 20_000)
    return () => clearInterval(t)
  }, [])
  return (
    <section className="proc-group proc-paused" data-test="proc-paused">
      <div className="proc-group-head">
        <span className="proc-group-name ellipsis">Paused to bring the load down</span>
        <span className="muted small">{jobs.length}</span>
      </div>
      <div className="proc-note muted small">They keep their progress and carry on by themselves when the time is up.</div>
      <ul className="proc-list">
        {jobs.map((j) => (
          <PausedRow key={j.id} job={j} now={now} />
        ))}
      </ul>
    </section>
  )
}

// Several processes from one job: its name, how many, and Close these (after you confirm).
function JobGroup({
  projectId,
  projectName,
  job,
  items,
  onError,
  watches,
  reveals
}: {
  projectId: string
  projectName: string
  job: ProcJob
  items: ProcItem[]
  onError: (e: string | null) => void
  watches: Watches
  reveals: Reveals
}) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const n = items.length
  return (
    <li className="proc-job-group" data-test="proc-job-group" data-job={job.key}>
      <div className="proc-job-head">
        <button type="button" className="link-button proc-job-name ellipsis" title={jobTip(job, projectName)} onClick={() => void openJob(projectId, job)}>
          {job.sure ? '' : 'Likely: '}
          {job.title}
        </button>
        <span className="muted small proc-job-count">· {n} processes</span>
        {!confirming && (
          <button className="text-button proc-close-these" data-test="proc-close-these" disabled={busy} onClick={() => setConfirming(true)}>
            {busy ? 'Closing…' : 'Close these'}
          </button>
        )}
      </div>
      {confirming && (
        <div className="proc-confirm" data-test="proc-confirm-these">
          <span>
            {job.running && <b className="proc-confirm-warn">{RUNNING_JOB_WORDS} </b>}
            Close these {n} and everything they started?
          </span>
          <button
            className="proc-confirm-yes"
            data-test="proc-confirm-these-yes"
            onClick={async () => {
              setConfirming(false)
              setBusy(true)
              onError(null)
              const results = await Promise.all(items.map((i) => closeProc(projectId, i.id)))
              setBusy(false)
              const errors = results.filter((r) => !r.ok).map((r) => r.error ?? "Couldn't close one of them.")
              if (errors.length) onError(errors.join(' '))
            }}
          >
            Close these
          </button>
          <button className="text-button" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      )}
      <ul className="proc-list">
        {items.map((item) => (
          <ProcRow key={item.id} projectId={projectId} projectName={projectName} item={item} onError={onError} watch={watches[item.pid]} reveal={reveals[item.pid]} where={projectName} />
        ))}
      </ul>
    </li>
  )
}

function ProjectGroup({ group, current, watches, reveals }: { group: ProcProject; current: boolean; watches: Watches; reveals: Reveals }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const n = group.items.length
  const name = group.name ?? 'A project'
  return (
    <section className={`proc-group${current ? ' current' : ''}`} data-test="proc-group" data-project={group.projectId}>
      <div className="proc-group-head">
        <span className="proc-group-name ellipsis">{group.name ?? 'A project'}</span>
        <span className="muted small">{n} running</span>
        {!confirming && (
          <button className="text-button proc-close-all" data-test="proc-close-all" disabled={busy} onClick={() => setConfirming(true)}>
            {busy ? 'Closing…' : 'Close all'}
          </button>
        )}
      </div>
      {confirming && (
        <div className="proc-confirm" data-test="proc-confirm">
          <span>
            {group.items.some((i) => i.job?.running) && <b className="proc-confirm-warn">Some are part of a running job; closing them may break it. </b>}
            Close {n === 1 ? 'it' : `all ${n}`}, and everything {n === 1 ? 'it' : 'they'} started?
          </span>
          <button
            className="proc-confirm-yes"
            data-test="proc-confirm-yes"
            onClick={async () => {
              setConfirming(false)
              setBusy(true)
              setError(null)
              const r = await closeProjectProcs(group.projectId)
              setBusy(false)
              if (!r.ok) setError(r.error ?? "Couldn't close everything.")
            }}
          >
            Close all
          </button>
          <button className="text-button" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      )}
      <ul className="proc-list">
        {jobSections(group.items).map((sec) =>
          sec.job ? (
            <JobGroup key={`job:${sec.job.key}`} projectId={group.projectId} projectName={name} job={sec.job} items={sec.items} onError={setError} watches={watches} reveals={reveals} />
          ) : (
            <ProcRow key={sec.items[0].id} projectId={group.projectId} projectName={name} item={sec.items[0]} onError={setError} watch={watches[sec.items[0].pid]} reveal={reveals[sec.items[0].pid]} where={name} />
          )
        )}
      </ul>
      {error && (
        <div className="proc-error" role="alert" data-test="proc-error">
          {error}
        </div>
      )}
    </section>
  )
}

// While the list is open: one look at which programs have a window (again when the list changes).
function useProcWatches(open: boolean, items: ProcItem[]): Watches {
  const [watches, setWatches] = useState<Watches>({})
  const key = items.map((i) => i.pid).join(',')
  useEffect(() => {
    if (!open || !items.length) return
    let stale = false
    api
      .watchProcs(items.map((i) => ({ pid: i.pid, kind: i.kind, label: i.label, detail: i.detail })))
      .then((w) => !stale && setWatches(w))
      .catch(() => {})
    return () => {
      stale = true
    }
  }, [open, key])
  return watches
}

export function ProcButton({ currentProjectId }: { currentProjectId?: string }) {
  const view = useProcs()
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    void refreshProcs()
    // The sessions' CPU, memory and state stay fresh while it stays open (the main process looks every 5 s for 2 minutes after each ask).
    const again = setInterval(() => void refreshProcs(), 90_000)
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      clearInterval(again)
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const groups = [...view.projects].sort((a, b) => Number(b.projectId === currentProjectId) - Number(a.projectId === currentProjectId))
  const others = view.others ?? []
  const paused = view.paused ?? []
  const sessions = view.sessions ?? []
  const ended = view.ended ?? []
  const all = groups.flatMap((g) => g.items).concat(others)
  const watches = useProcWatches(open, all)
  const reveals = useReveal(
    all.filter((i) => i.kind === 'browser').map((i) => i.pid),
    open
  )
  const stuck = sessions.filter((s) => s.possiblyStuck).length
  const title =
    (stuck ? `${stuck} session${stuck > 1 ? 's' : ''} may be stuck. ` : '') +
    (view.total
      ? `${view.total} heavy process${view.total > 1 ? 'es' : ''} your projects started ${view.total > 1 ? 'are' : 'is'} running. Click to see or close ${view.total > 1 ? 'them' : 'it'}.`
      : 'Processes your projects started: nothing heavy is running')

  return (
    <div className="proc-control" ref={box}>
      <button
        type="button"
        className={`proc-button${view.total || paused.length || stuck ? ' has-procs' : ''}${open ? ' open' : ''}`}
        data-test="proc-button"
        title={'AI task manager and processes · ' + title}
        aria-label={'AI task manager and processes · ' + title}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <PcIcon />
        {view.total > 0 && <span className="proc-count">{view.total > 99 ? '99+' : view.total}</span>}
      </button>
      {open && (
        <div className="proc-popover" role="dialog" aria-label="Running processes" data-test="proc-popover">
          <WorkerMonitor view={view} inspect={job => {
            setOpen(false)
            void openJob(job.projectId, { agentId: job.id, key: job.id, running: true, sure: true, title: job.task })
          }} />
          <StopAll sessions={sessions} />
          {!view.available && (
            <div className="proc-note muted small">Evani.App's process helper isn't running, so it can't see or close what projects start right now.</div>
          )}
          {view.safety?.note && (
            <div className="proc-note proc-safety muted small" role="status" data-test="proc-safety">
              {view.safety.note}
            </div>
          )}
          {(sessions.length > 0 || ended.length > 0) && <SessionsGroup running={sessions} ended={ended} />}
          {paused.length > 0 && <PausedGroup jobs={paused} />}
          {groups.length === 0 && others.length === 0 ? (
            <div className="proc-empty muted small" data-test="proc-empty">
              Nothing heavy is running. Emulators, virtual machines, dev servers, test browsers, build daemons, Docker and big scripts show up here while a project has them running, even ones started outside Evani.App, until you close them.
            </div>
          ) : groups.length === 0 ? (
            <div className="proc-empty muted small">Nothing heavy is running for your projects.</div>
          ) : (
            groups.map((g) => <ProjectGroup key={g.projectId} group={g} current={g.projectId === currentProjectId} watches={watches} reveals={reveals} />)
          )}
          {others.length > 0 && <OthersGroup items={others} watches={watches} reveals={reveals} />}
        </div>
      )}
    </div>
  )
}

// The small PC on a project's sidebar row while it has something heavy running.
export function ProcBadge({ projectId }: { projectId: string }) {
  const group = useProjectProcs(projectId)
  if (!group?.items.length) return null
  const n = group.items.length
  const names = group.items.slice(0, 4).map((i) => i.label)
  return (
    <span className="proc-badge" data-test="proc-badge" title={`Running: ${names.join(', ')}${n > 4 ? ` and ${n - 4} more` : ''}\nClose them from the PC button in the top bar.`}>
      <PcIcon size={12} />
      {n > 1 && <span className="proc-badge-count">{n}</span>}
    </span>
  )
}
