// Evani Live › Poll (redesign step 2): opens a saved project poll or a blank one. Polls are saved per project
// (Save poll); "Start poll" publishes it as a YouTube poll in the live chat only when the channel may (it owns the
// chat) and no other poll is running (src/shared/liveShow.ts pollProblem, chatPermsOf; main checks again).

import { useEffect, useState } from 'react'
import type { LiveView } from '../../../shared/liveStream'
import { POLL_OPTIONS_MAX, POLL_OPTIONS_MIN, POLL_OPTION_MAX, POLL_QUESTION_MAX, newShowId, pollProblem, type SavedPoll } from '../../../shared/liveShow'
import { api } from '../util'
import Dictate from './Dictate'
import type { Act, Busy } from './LiveStudio'

const blank = (): SavedPoll => ({ id: '', question: '', options: ['', ''] })

export function PollDialog({ view, pid, act, busy, onClose }: { view: LiveView; pid: string; act: Act; busy: Busy; onClose: () => void }) {
  const saved = view.show?.polls ?? []
  const [pick, setPick] = useState<string>(saved[0]?.id ?? '')
  const [draft, setDraft] = useState<SavedPoll>(() => (saved[0] ? structuredClone(saved[0]) : blank()))
  const perms = view.show?.perms
  const active = view.show?.activePoll ?? null
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (e.stopPropagation(), onClose())
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [onClose])
  const choose = (id: string) => {
    setPick(id)
    const p = saved.find((x) => x.id === id)
    setDraft(p ? structuredClone(p) : blank())
  }
  const problem = pollProblem(draft)
  const block = active ? 'A poll is already running. End it before starting another.' : !perms?.poll ? (perms?.why ?? 'Your channel can’t start a poll here.') : problem
  const save = () =>
    act(
      'pollSave',
      async () => {
        const id = draft.id || newShowId(saved.map((p) => p.id), 'poll')
        const r = await api.liveShow(pid, { op: 'savePoll', value: { ...draft, id } })
        if (r.ok) {
          setDraft((d) => ({ ...d, id }))
          setPick(id)
        }
        return r
      },
      'Poll saved for this project.'
    )
  const remove = () =>
    act('pollSave', async () => {
      const r = await api.liveShow(pid, { op: 'polls', value: saved.filter((p) => p.id !== draft.id) })
      if (r.ok) choose('')
      return r
    })
  const start = () => {
    if (block) return
    act('poll', () => api.liveShow(pid, { op: 'startPoll', value: { question: draft.question, options: draft.options } }), 'Poll started in the live chat.')
    onClose()
  }
  const setOpt = (i: number, v: string) => setDraft((d) => ({ ...d, options: d.options.map((o, j) => (j === i ? v : o)) }))
  return (
    <div className="ls-modal-back" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="ls-modal lp" role="dialog" aria-modal="true" aria-labelledby="lp-title" data-test="lp-dialog">
        <div className="ls-modal-head">
          <h2 id="lp-title">Poll</h2>
          <button type="button" className="ls-x" aria-label="Close" onClick={onClose} data-test="lp-close">
            ×
          </button>
        </div>
        <div className="lp-body">
          <aside className="lp-list" aria-label="Saved polls">
            <b className="small muted">Saved for this project</b>
            <button type="button" className={`lp-item${pick === '' ? ' on' : ''}`} onClick={() => choose('')} data-test="lp-blank">
              ＋ New blank poll
            </button>
            {saved.map((p) => (
              <button key={p.id} type="button" className={`lp-item${pick === p.id ? ' on' : ''}`} onClick={() => choose(p.id)} title={p.question} data-test="lp-saved">
                <span className="ellipsis">{p.question || 'Untitled poll'}</span>
                <span className="small muted">{p.options.filter(Boolean).length} answers</span>
              </button>
            ))}
          </aside>
          <div className="lp-edit">
            <label className="ls-field">
              <span className="ls-label small muted">Question</span>
              <Dictate projectId={pid}><input value={draft.question} maxLength={POLL_QUESTION_MAX} onChange={(e) => setDraft({ ...draft, question: e.target.value })} placeholder="What should we build next?" data-test="lp-question" /></Dictate>
            </label>
            {draft.options.map((o, i) => (
              <div key={i} className="ls-field">
                <span className="ls-label small muted">Answer {i + 1}</span>
                <Dictate projectId={pid}><input value={o} maxLength={POLL_OPTION_MAX} onChange={(e) => setOpt(i, e.target.value)} placeholder={i === 0 ? 'Boss fight' : i === 1 ? 'New level' : 'Another answer'} data-test="lp-option" /></Dictate>
                <button type="button" className="text-button small" disabled={draft.options.length <= POLL_OPTIONS_MIN} onClick={() => setDraft({ ...draft, options: draft.options.filter((_, j) => j !== i) })} aria-label={`Remove answer ${i + 1}`}>
                  Remove
                </button>
              </div>
            ))}
            <button type="button" className="text-button small lp-add" disabled={draft.options.length >= POLL_OPTIONS_MAX} onClick={() => setDraft({ ...draft, options: [...draft.options, ''] })} data-test="lp-add-option">
              ＋ Add an answer (up to {POLL_OPTIONS_MAX})
            </button>
            <p className={`small${block ? ' lp-block' : ' muted'}`} data-test="lp-state">
              {block ?? 'Ready: it shows as a YouTube poll in your live chat, and viewers vote there.'}
            </p>
          </div>
        </div>
        <div className="ls-modal-foot">
          <button type="button" disabled={!!problem || busy.pollSave} onClick={save} data-test="lp-save">
            💾 Save poll
          </button>
          {draft.id && (
            <button type="button" className="text-button" disabled={busy.pollSave} onClick={remove} data-test="lp-delete">
              Delete
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="primary" disabled={!!block || busy.poll} title={block ?? undefined} onClick={start} data-test="lp-start">
            Start poll
          </button>
        </div>
      </div>
    </div>
  )
}
