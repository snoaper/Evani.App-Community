// "Running or stuck?" on a Threads row and a group row (the rules: src/shared/runStatus.ts): one
// status chip with a word (never colour alone), ticking from the one shared clock (liveClock.tsx), and
// Check now: a quick read-only look by the main process (threads:checkNow) that answers in one plain
// sentence. When it looks stuck, Nudge it and Restart it reuse the repair desk (threads:nudge:
// thread_repair / thread_restart, or the stall watch's check-in while it still runs); Restart asks first.

import { useEffect, useState } from 'react'
import { CLOSING_STATUS, checkFailText, checkSentence, groupCheckSentence, groupRunStatus, qqHold, runStatus, type CheckAnswer, type RunEvidence, type RunStatus, type RunStatusKind } from '../../../shared/runStatus'
import { useNow } from '../liveClock'
import { api } from '../util'
import '../runStatus.css'

export interface StatusJob {
  id: string
  title: string
  evidence: Omit<RunEvidence, 'now'>
}

// Check now has nothing to add for a job that has ended.
const CHECKABLE: RunStatusKind[] = ['running', 'quiet', 'stuck', 'you', 'others', 'paused']

type Answer = CheckAnswer & { stuckId?: string; at: number }

// The chip itself (also drawn by the Threads legend, ThreadsLegend.tsx).
export function StatusChipFace({ kind, text, tip, checked }: { kind: RunStatusKind; text: string; tip: string; checked?: boolean }) {
  return (
    <span className="run-status-chip" data-kind={kind} data-checked={checked ? 'healthy' : undefined} data-test="run-status-chip" title={tip} aria-label={`Status: ${text}`}>
      <span className="run-status-dot" aria-hidden="true" />
      <span className="run-status-text">{text}</span>
    </span>
  )
}

// `record`: Stage 5 S2 (jobs.readers on): the job record's own chip (src/shared/jobStatus.ts shownOf), the same words the
// row, the thread view, list_threads and the phone show; never Stuck, Quiet or "Stopped before finishing".
// `tallied`: the row under it already counts its tasks, so Check now's answer doesn't count them again (runStatus.ts).
// `stoppedBy`: the job was stopped (you or its orchestrator) and nothing of it runs (src/shared/jobStop.ts).
export default function RunStatusChip({ projectId, jobs, checking = false, qq, qqNothing = false, stoppedBy, testId = 'run-status', record, tallied = false }: { projectId: string; jobs: StatusJob[]; checking?: boolean; qq?: string; qqNothing?: boolean; stoppedBy?: 'owner' | 'orchestrator'; testId?: string; record?: { kind: RunStatusKind; text: string; tip: string }; tallied?: boolean }) {
  const now = useNow()
  const statuses = jobs.map((j) => runStatus({ ...j.evidence, now }))
  // One job reads as its own status, except on a row still under Working only for its delivery check,
  // or whose QQ check (QQ on) hasn't passed: that says so (groupRunStatus), never "Finished".
  // Being closed (src/main/closingArchiveCore.ts): "Closing…" whatever the job record's chip says, until it archives.
  const closing = jobs.some((j) => j.evidence.closing)
  const s: RunStatus = closing
    ? CLOSING_STATUS
    : record
    ? { kind: record.kind, word: record.text.split(' · ')[0], text: record.text, tip: record.tip }
    : jobs.length === 1 && !checking && !qqHold(qq, qqNothing) && !stoppedBy ? statuses[0] : groupRunStatus(statuses, { checking, qq, qqNothing, stoppedBy })
  const [busy, setBusy] = useState(false)
  const [looking, setLooking] = useState(false)
  const [answer, setAnswer] = useState<Answer | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [acted, setActed] = useState<{ ok: boolean; text: string } | null>(null)
  const ids = jobs.map((j) => j.id).join(',')
  // Another set of jobs (a row reused for a new group): an old answer isn't about them.
  useEffect(() => { setAnswer(null); setActed(null); setConfirm(false) }, [ids])

  const check = async () => {
    setBusy(true)
    setLooking(true)
    setActed(null)
    setConfirm(false)
    try {
      const found = await api.checkThreadsNow(projectId, jobs.map((j) => j.id))
      if (!found.length) setAnswer({ status: s, text: "Couldn't find these jobs any more: the list may have just changed.", offer: false, at: Date.now() })
      else setAnswer({ ...(jobs.length === 1 ? { ...checkSentence(found[0]), ...(found[0].id ? { stuckId: found[0].id } : {}) } : groupCheckSentence(found, { checking, qq, qqNothing, tallied })), at: Date.now() })
    } catch (e) {
      // Why, in plain words (on the phone: not connected, the PC didn't answer, the PC needs updating...).
      setAnswer({ status: s, text: checkFailText(e), offer: false, at: Date.now() })
    } finally {
      setBusy(false)
      setLooking(false)
    }
  }
  const act = async (kind: 'nudge' | 'restart') => {
    if (!answer?.stuckId) return
    setBusy(true)
    setConfirm(false)
    try {
      setActed(await api.nudgeThread(projectId, answer.stuckId, kind))
    } catch (e) {
      setActed({ ok: false, text: checkFailText(e, kind) })
    } finally {
      setBusy(false)
    }
  }
  const checkable = !closing && (CHECKABLE.includes(s.kind) || !!answer)
  return (
    <div className="run-status" data-test={testId} onClick={(e) => e.stopPropagation()}>
      <div className="run-status-line">
        <StatusChipFace kind={s.kind} text={s.text} tip={s.tip} checked={s.checked} />
        {checkable && (
          <button className="text-button thread-action run-status-check" data-test="run-status-check" disabled={busy}
            title="A quick look, without asking anyone: is it alive, when did it last do something, and what is it doing now"
            onClick={() => void check()}>
            {looking ? 'Checking…' : 'Check now'}
          </button>
        )}
      </div>
      {answer && (
        <div className="run-status-answer" data-kind={answer.status.kind} data-test="run-status-answer" role="status">
          <span className="run-status-answer-text">{answer.text}</span>
          {answer.offer && answer.stuckId && !acted && (
            <span className="run-status-actions">
              {confirm ? (
                <>
                  <span className="run-status-confirm">Restart it from its last step?</span>
                  <button className="text-button thread-action primary" data-test="run-status-restart-yes" disabled={busy} onClick={() => void act('restart')}>Yes, restart</button>
                  <button className="text-button thread-action" data-test="run-status-restart-no" disabled={busy} onClick={() => setConfirm(false)}>No</button>
                </>
              ) : (
                <>
                  <button className="text-button thread-action primary" data-test="run-status-nudge" disabled={busy} title="Ask it to get moving again (its next open step, or the orchestrator checks on it)" onClick={() => void act('nudge')}>Nudge it</button>
                  <button className="text-button thread-action" data-test="run-status-restart" disabled={busy} title="Carry it on from its last finished step (asks first)" onClick={() => setConfirm(true)}>Restart it</button>
                </>
              )}
            </span>
          )}
          {acted && <span className={`run-status-acted${acted.ok ? '' : ' failed'}`} data-test="run-status-acted">{acted.text}</span>}
          <button className="icon-button small run-status-close" aria-label="Close this answer" title="Close" onClick={() => { setAnswer(null); setActed(null); setConfirm(false) }}>×</button>
        </div>
      )}
    </div>
  )
}

