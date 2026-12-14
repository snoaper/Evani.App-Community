// "I'm away" (src/shared/away.ts): while you're away, questions are decided for
// you after a wait, so work doesn't sit blocked. The parts of the window:
//   AwaySwitch        the sidebar: the switch, what it does now, and "While you
//                     were away (3)" once something was decided
//   AwaySettingsRows  Settings > Chat & agents > While you're away: the switch,
//                     the slider (None / Low-risk only / Most decisions / Full
//                     auto), the wait, and what each kind of question gets
//   AwaySummary       "While you were away": the two-pane review window (AwayReview.tsx)
//   AwayBurnNote      the Burn mode start dialog: the setting as it is, and a switch
//   AwayDecision      the part of a card in the chat that says it was decided for you
//   AwayTeach         in "While you were away": Right call / I'd have done it differently,
//                     then the offer to learn it (AwayTeach.tsx, src/shared/awayLessons.ts)
//   AwayLessonsRow    Settings: every lesson you taught, with Remove
// Everything saves straight away.

import { useEffect, useState } from 'react'
import type { AskRequest } from '../../../shared/askUser'
import type { AwayLessonsView } from '../../../shared/awayLessons'
import {
  AWAY_LEVELS,
  AWAY_LEVEL_INFO,
  AWAY_RISKS,
  LANE_WORDS,
  MAX_AWAY_WAIT_MINUTES,
  MIN_AWAY_WAIT_MINUTES,
  RISK_LABEL,
  awayLanes,
  awayStatusText,
  shortDate,
  type AwayLevel
} from '../../../shared/away'
import { useAsks } from '../askStore'
import { openAwaySummary, setAway, unseenDecisions, useAway } from '../awayStore'
import { api, errorText } from '../util'
import { SettingRow, Toggle, controlId } from './SettingRow'
import { SAFETY_LEVEL_INFO, safetyStatusText } from '../../../shared/safety'
import { useSafety } from '../safetyStore'
import Dictate from './Dictate'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'
import { AwaySummary } from './AwayReview'
import '../away.css'

const openAwaySettings = () => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'away' } }))

// ---- The sidebar ----

export function AwaySwitch() {
  const away = useAway()
  const safety = useSafety()
  const unseen = unseenDecisions(useAsks())
  const [error, setError] = useState('')
  const toggle = async () => {
    setError('')
    try {
      await setAway({ on: !away.on }, unseen.length)
    } catch (e) {
      setError(errorText(e))
    }
  }
  const awayStatusLabel = away.on ? awayStatusText(away).replace(/^On · /, '') : 'Settings…'
  return (
    <div className={`away-switch${away.on ? ' on' : ''}`} data-tour="sidebar-away">
      <div className="row">
        <label
          className="away-switch-label"
          title={
            away.on
              ? `${AWAY_LEVEL_INFO[away.level].description} Risky things are never approved for you. Click to say you're back.`
              : "Going away? Turn this on and questions are decided for you after a wait, so work carries on. Risky things are never approved for you."
          }
        >
          <input type="checkbox" role="switch" className="set-toggle" checked={away.on} onChange={() => void toggle()} />
          <span>I'm away</span>
        </label>
        <button className="text-button small away-switch-status" title={awayStatusLabel === 'Settings…' ? 'Change what is decided for you, and the wait' : `${awayStatusLabel}. Change what is decided for you, and the wait`} onClick={openAwaySettings}>
          {awayStatusLabel}
        </button>
      </div>
      {away.on && (
        <button className="text-button small away-switch-safety" data-test="away-safety" title={SAFETY_LEVEL_INFO[safety.level].description} onClick={openAwaySettings}>
          {safetyStatusText(safety.level)}
        </button>
      )}
      {unseen.length > 0 && (
        <button className="text-button small away-switch-summary" title="What was decided for you while you were away" onClick={() => openAwaySummary()}>
          While you were away: {unseen.length} decision{unseen.length === 1 ? '' : 's'}
        </button>
      )}
      {error && <div className="error-line">{error}</div>}
      <AwaySummary />
    </div>
  )
}

// ---- Settings ----

export function AwaySettingsRows() {
  const away = useAway()
  const safety = useSafety()
  const [wait, setWait] = useState<string | null>(null)
  const [error, setError] = useState('')
  const save = async (change: Parameters<typeof setAway>[0]) => {
    setError('')
    try {
      await setAway(change)
    } catch (e) {
      setError(errorText(e))
    }
  }
  const index = AWAY_LEVELS.indexOf(away.level)
  const lanes = awayLanes({ ...away, on: true })
  const saveWait = () => {
    if (wait === null) return
    void save({ waitMinutes: Number(wait) })
    setWait(null)
  }
  return (
    <>
      <SettingRow
        id="away"
        description={error ? <span className="set-error">Couldn’t save: {error}</span> : undefined}
        more={
          <>
            <p>
              Turn this on when you leave. A question from an orchestrator or a thread waits for you first; if you haven't answered by
              the end of the wait, EVANI AI, your assistant, decides it the way you would (your lessons first), so work carries on. If it
              can't, it waits for you. You can still answer anything yourself while you're here.
            </p>
            <p>
              Each decision shows in the project's chat (the question, what was chosen and why) and in “While you were away” in the
              sidebar, where “Recall &amp; apply new answer” sends your new answer to the job that asked. A decision made for you is never your
              own answer or permission.
            </p>
            <p>
              Never decided for you, whatever you choose here: committing or pushing, deploying or publishing, posting to X, sending
              messages, deleting data, payments, signing in, and restarting Evani.App. Risky questions get the safe answer (not now) or
              wait for you. Unclear questions (no risky actions in them, but hard to place) are decided by EVANI AI from “Most
              decisions” up, still never approving any of those; at “Low-risk only” they wait. X posts, missed schedules and blocked
              writes always wait for you.
            </p>
          </>
        }
      >
        <Toggle id="away" checked={away.on} onChange={(on) => void save({ on })} />
      </SettingRow>
      <SettingRow
        id="awayLevel"
        stack
        labelFor={false}
        description={
          <>
            {AWAY_LEVEL_INFO[away.level].description} <span className="away-safety-line">{safetyStatusText(safety.level)} (set under Safety, below).</span>
          </>
        }
      >
        <div className="away-slider">
          <input
            id={controlId('awayLevel')}
            type="range"
            min={0}
            max={AWAY_LEVELS.length - 1}
            step={1}
            value={index}
            aria-label="How much is decided for you while you're away"
            aria-valuetext={AWAY_LEVEL_INFO[away.level].label}
            onChange={(e) => void save({ level: AWAY_LEVELS[Number(e.target.value)] as AwayLevel })}
          />
          <div className="away-slider-stops">
            {AWAY_LEVELS.map((level) => (
              <button key={level} type="button" className={`text-button small${level === away.level ? ' active' : ''}`} onClick={() => void save({ level })}>
                {AWAY_LEVEL_INFO[level].label}
              </button>
            ))}
          </div>
          <div className="away-lanes" aria-label="What each kind of question gets once the wait is over">
            {AWAY_RISKS.map((risk) => (
              <div key={risk} className={`away-lane ${lanes[risk].action}`}>
                <span className={`away-risk ${risk}`}>{RISK_LABEL[risk]}</span>
                <span>{LANE_WORDS[lanes[risk].action]}</span>
              </div>
            ))}
          </div>
        </div>
      </SettingRow>
      <SettingRow
        id="awayWait"
        more="This only applies while you're away. A question stays open for your answer this long, then it's decided for you. It is separate from “Longest wait for your answer” (also in Chat & agents), which is how long a thread waits before carrying on without an answer. Both start when the question is asked, and whichever is shorter comes first: if this one is shorter, the thread gets the decision; if the other is, the thread carries on and the decision still reaches it afterwards."
      >
        <input
          id={controlId('awayWait')}
          type="number"
          min={MIN_AWAY_WAIT_MINUTES}
          max={MAX_AWAY_WAIT_MINUTES}
          value={wait ?? String(away.waitMinutes)}
          onChange={(e) => setWait(e.target.value)}
          onBlur={saveWait}
          onKeyDown={(e) => e.key === 'Enter' && saveWait()}
        />
        <span className="set-unit">minutes</span>
      </SettingRow>
      <AwayLessonsRow />
    </>
  )
}

// ---- Burn mode ----

export function AwayBurnNote() {
  const away = useAway()
  const safety = useSafety()
  const [busy, setBusy] = useState(false)
  const toggle = async () => {
    setBusy(true)
    try {
      await setAway({ on: !away.on })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="info-line small away-burn" data-test="burn-away">
      <strong>I'm away: {awayStatusText(away)}.</strong>{' '}
      {away.on && away.level !== 'none'
        ? `Anything that still needs you during the burn (like a question in a thread's report) is decided for you after ${away.waitMinutes} minutes. Commits and pushes stay blocked either way.`
        : "Anything that still needs you during the burn (like a question in a thread's report) waits for you."}{' '}
      <span data-test="burn-safety">
        {safetyStatusText(safety.level)}: {safety.level === 'ask' ? 'steps that need permission are skipped during the burn.' : 'steps it allows go ahead during the burn; the rest are skipped.'}
      </span>{' '}
      <button type="button" className="link-button small" disabled={busy} onClick={() => void toggle()}>
        {away.on ? "I'm not away" : "I'm away"}
      </button>{' '}
      <button type="button" className="link-button small" onClick={openAwaySettings}>
        Settings…
      </button>
    </div>
  )
}

// ---- A card in the chat ----

export function AwayDecision({ r }: { r: AskRequest }) {
  const a = r.auto
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pics = useImageAttach() // pictures with your own answer
  if (!a) return null
  const send = async () => {
    if (!text.trim() || pics.adding) return
    setBusy(true)
    setError('')
    try {
      await api.awayFollowUp(r.id, text, pics.payload())
      setOpen(false)
      setText('')
      pics.clear()
    } catch (e) {
      setError(errorText(e))
    }
    setBusy(false)
  }
  return (
    <div className="away-decision" data-test="away-decision">
      <div className="away-decision-head">
        <span className={`away-badge${a.tess ? ' away-badge-tess' : ''}`} data-test={a.tess ? 'away-by-tess' : undefined}>
          {a.tess ? 'Decided by EVANI AI' : a.action === 'reject' ? 'Safe answer while you were away' : 'Decided while you were away'}
        </span>
        <span className={`away-risk ${a.risk}`} title={a.riskWhy}>
          {RISK_LABEL[a.risk]}
        </span>
        {a.lesson && (
          <span className="away-lesson-tag" data-test="away-lesson-tag" title="Decided the way you taught it">
            Your lesson
          </span>
        )}
        <span className="muted small">{new Date(a.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</span>
      </div>
      <div>
        <strong>Chosen:</strong> {a.choice}
      </div>
      <div className="muted small">
        <strong>{a.tess ? 'Why (EVANI AI):' : 'Why:'}</strong> {a.reason} {a.tess ? 'You were away, so EVANI AI decided for you; it isn’t your own answer.' : 'Not your own answer.'}
      </div>
      {a.followUp ? (
        <div className="small">
          <strong>You answered later:</strong> {a.followUp.text}
        </div>
      ) : (
        r.state !== 'pending' &&
        (open ? (
          <form
            className="ask-card-answer"
            onSubmit={(e) => {
              e.preventDefault()
              void send()
            }}
          >
            <ImageBox attach={pics}>
            <Dictate projectId={r.projectId}>
              <textarea
                data-slash={r.projectId}
                rows={2}
                autoFocus
                value={text}
                placeholder="Your own answer; it goes to whoever asked"
                onPaste={pics.onPaste}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void send()
                  }
                }}
              />
            </Dictate>
            </ImageBox>
            <div className="row">
              <ImagePickButton attach={pics} />
              <span className="spacer" />
              <button type="button" disabled={busy} onClick={() => setOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="primary" disabled={busy || !text.trim() || pics.adding}>
                Send my answer
              </button>
            </div>
          </form>
        ) : (
          <div className="row">
            <span className="spacer" />
            {a.undo && (
              <button
                type="button"
                className="text-button small"
                data-test="away-undo"
                disabled={busy}
                title="Ask whoever asked to undo it (a revert; nothing is deleted)"
                onClick={() => {
                  setBusy(true)
                  setError('')
                  api.awayFollowUp(r.id, a.undo!, []).catch((e) => setError(errorText(e))).finally(() => setBusy(false))
                }}
              >
                Undo
              </button>
            )}
            <button type="button" className="text-button small" onClick={() => setOpen(true)} title="Send your own answer to whoever asked">
              Answer differently
            </button>
          </div>
        ))
      )}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}

// ---- Settings: what you taught it ----

export function AwayLessonsRow() {
  const [view, setView] = useState<AwayLessonsView | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    api
      .awayLessons()
      .then(setView)
      .catch((e) => setError(errorText(e)))
  }, [])
  const remove = async (id: string) => {
    setError('')
    try {
      setView(await api.awayForgetLesson(id))
    } catch (e) {
      setError(errorText(e))
    }
  }
  const lessons = view?.lessons ?? []
  return (
    <SettingRow
      id="awayLessons"
      stack
      labelFor={false}
      more={
        <>
          <p>
            In “While you were away”, choose “I’d have done it differently”, then Yes, and Evani.App does that next time for the same kind
            of question (commits, installs, everyday choices…), in that project or in all of them.
          </p>
          <p>
            A lesson is never used beyond your safety level or your safety guide. Spending money, passwords and keys, deleting data,
            posting publicly and sending messages are never learned: you decide those every time. Deploying and restarting Evani.App can
            be learned for one project only.
          </p>
        </>
      }
    >
      <div className="away-lessons" data-test="away-lessons">
        {view?.changedOutside && (
          <div className="error-line">The lessons file was changed outside Evani.App, so no lessons are used. Teach them again to start over.</div>
        )}
        {view && !lessons.length && (
          <div className="muted small">Nothing yet. In “While you were away”, say what you’d have done and choose Yes to teach it.</div>
        )}
        {lessons.map((l) => (
          <div key={l.id} className="away-lesson" data-test="away-lesson">
            <div className="away-lesson-text">
              <div>{l.text}</div>
              <div className="muted small">
                Taught {shortDate(l.at)}
                {l.example ? ` on “${l.example}”` : ''}
              </div>
              {l.held && <div className="away-lesson-held small">Not used now: {l.held}.</div>}
            </div>
            <button type="button" className="text-button small" onClick={() => void remove(l.id)} title="Forget this lesson">
              Remove
            </button>
          </div>
        ))}
        {error && <div className="error-line">{error}</div>}
      </div>
    </SettingRow>
  )
}
