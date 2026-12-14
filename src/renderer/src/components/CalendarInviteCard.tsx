// Evani.Mail: the invite card above an email that carries a meeting invite (iMIP). Accept, Tentative
// or Decline (for the whole series or one occurrence) sends your answer to the organizer through the
// ordinary send path and puts it in your calendar; "Add to calendar" for a shared event; a
// cancellation offers to take it off. Nothing is sent without your click (src/main/calendar.ts).

import { useEffect, useState } from 'react'
import { api, errorText } from '../util'
import { RESPONSE_WORDS, isCalendarAttachment, type CalInviteView, type CalResponse } from '../../../shared/calendar'
import { OPEN_CALENDAR_EVENT, timeText, whenText } from './CalendarPanel'

interface Props {
  projectId: string
  accountId: string
  folder: string
  uid: number
  attachments: { id: string; name: string; size: number; contentType: string }[]
}

type Invite = CalInviteView & { occurrences: { recurrenceId: string; start: number }[] }

export default function CalendarInviteCard({ projectId, accountId, folder, uid, attachments }: Props) {
  const part = attachments.find((a) => isCalendarAttachment(a) && /calendar/i.test(a.contentType)) ?? attachments.find((a) => isCalendarAttachment(a))
  const [invite, setInvite] = useState<Invite | null>(null)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const [sendReply, setSendReply] = useState(true)
  const [occurrence, setOccurrence] = useState('') // '' the whole series
  const [askSend, setAskSend] = useState<CalResponse | null>(null)
  const [done, setDone] = useState('')

  const load = async () => {
    if (!part) return
    try {
      setInvite(await api.calInvite(projectId, accountId, folder, uid, part.id))
    } catch (e) {
      setProblem(errorText(e))
    }
  }
  useEffect(() => {
    setInvite(null)
    setProblem('')
    setDone('')
    setOccurrence('')
    void load()
  }, [projectId, accountId, folder, uid, part?.id])

  if (!part || (!invite && !problem)) return null
  if (!invite)
    return (
      <div className="cal-invite" data-test="cal-invite">
        <span className="muted small">This email has a calendar part that couldn’t be read: {problem}</span>
      </div>
    )

  const respond = async (response: CalResponse | null, confirmed = false) => {
    setBusy(true)
    setProblem('')
    try {
      const r = await api.calRespond(projectId, accountId, folder, uid, part.id, { response, ...(occurrence ? { recurrenceId: occurrence } : {}), sendReply: sendReply && !!invite.organizer }, confirmed)
      if ('confirm' in r) {
        setAskSend(response)
        setBusy(false)
        return
      }
      setAskSend(null)
      setDone(response ? `${RESPONSE_WORDS[response]}${occurrence ? ' for one occurrence' : ''}.${r.sent ? ` Your answer was sent to ${invite.organizer?.name || invite.organizer?.email}.` : ''}` : 'Added to your calendar.')
      await load()
    } catch (e) {
      setProblem(errorText(e))
    }
    setBusy(false)
  }
  const cancelled = async (removeIt: boolean) => {
    setBusy(true)
    try {
      await api.calCancelled(projectId, accountId, folder, uid, part.id, removeIt)
      setDone(removeIt ? 'Taken off your calendar.' : 'Marked as cancelled in your calendar.')
      await load()
    } catch (e) {
      setProblem(errorText(e))
    }
    setBusy(false)
  }
  const openCalendar = () => window.dispatchEvent(new CustomEvent(OPEN_CALENDAR_EVENT))
  const when = whenText(invite)
  const who = invite.organizer ? invite.organizer.name || invite.organizer.email : ''
  const isRequest = invite.method === 'REQUEST'
  const canAnswer = isRequest && !!invite.organizer

  return (
    <div className={`cal-invite${invite.method === 'CANCEL' ? ' cancel' : ''}`} data-test="cal-invite" data-method={invite.method}>
      <div className="cal-invite-icon" aria-hidden="true">
        <span className="cal-invite-month">{new Date(invite.start).toLocaleDateString([], { month: 'short' })}</span>
        <span className="cal-invite-day">{new Date(invite.start).getDate()}</span>
      </div>
      <div className="cal-invite-body">
        <div className="cal-invite-title">
          <strong className="ellipsis" title={invite.summary}>
            {invite.method === 'CANCEL' ? `Cancelled: ${invite.summary}` : invite.summary}
          </strong>
        </div>
        <div className="small">{when}</div>
        {invite.repeats && <div className="small muted">{invite.repeats}</div>}
        {invite.recurrenceId && <div className="small muted">About one occurrence of a repeating meeting.</div>}
        {invite.location && <div className="small ellipsis" title={invite.location}>{invite.location}</div>}
        {who && invite.method !== 'REPLY' && (
          <div className="small muted">
            From {who}
            {invite.people.length > 1 ? ` · ${invite.people.length} people invited` : ''}
          </div>
        )}
        {invite.method === 'REPLY' && invite.replyFrom && (
          <div className="small" data-test="cal-invite-reply">
            {invite.replyFrom.name || invite.replyFrom.email} {invite.replyFrom.response === 'accepted' ? 'accepted' : invite.replyFrom.response === 'tentative' ? 'answered tentative' : invite.replyFrom.response === 'declined' ? 'declined' : 'answered'}
            {invite.inCalendar ? ' (recorded on your calendar)' : ''}.
          </div>
        )}
        {invite.conflicts.length > 0 && isRequest && (
          <div className="small cal-invite-conflict" data-test="cal-invite-conflict">
            Clashes with {invite.conflicts.map((c) => `“${c.summary}” at ${timeText(c.start)}`).join(', ')}
          </div>
        )}
        {invite.myResponse && invite.inCalendar && <div className="small" data-test="cal-invite-answer">Your answer: {RESPONSE_WORDS[invite.myResponse]}</div>}
        {done && (
          <div className="small cal-invite-done" data-test="cal-invite-done">
            {done}
          </div>
        )}
        {problem && <div className="error-line small">{problem}</div>}

        {canAnswer && (
          <>
            <div className="cal-invite-actions">
              <button className={invite.myResponse === 'accepted' ? 'primary' : ''} disabled={busy} onClick={() => void respond('accepted')} data-test="cal-invite-accept">
                ✓ Accept
              </button>
              <button className={invite.myResponse === 'tentative' ? 'primary' : ''} disabled={busy} onClick={() => void respond('tentative')} data-test="cal-invite-tentative">
                ? Tentative
              </button>
              <button className={invite.myResponse === 'declined' ? 'primary' : ''} disabled={busy} onClick={() => void respond('declined')} data-test="cal-invite-decline">
                ✕ Decline
              </button>
              {invite.inCalendar && (
                <button className="text-button small" onClick={openCalendar}>
                  Open calendar
                </button>
              )}
            </div>
            <div className="cal-invite-options small">
              <label>
                <input type="checkbox" checked={sendReply} onChange={(e) => setSendReply(e.target.checked)} data-test="cal-invite-send" />
                Send my answer to {who}
              </label>
              {invite.occurrences.length > 0 && !invite.recurrenceId && (
                <label>
                  For
                  <select value={occurrence} onChange={(e) => setOccurrence(e.target.value)} data-test="cal-invite-occurrence">
                    <option value="">every occurrence</option>
                    {invite.occurrences.map((o) => (
                      <option key={o.recurrenceId} value={o.recurrenceId}>
                        only {new Date(o.start).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}
                        {invite.allDay ? '' : ` ${timeText(o.start)}`}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </>
        )}
        {(invite.method === 'PUBLISH' || invite.method === 'ADD' || (isRequest && !invite.organizer)) && (
          <div className="cal-invite-actions">
            <button disabled={busy || invite.inCalendar} onClick={() => void respond(null)} data-test="cal-invite-add">
              {invite.inCalendar ? 'In your calendar' : 'Add to calendar'}
            </button>
            {invite.inCalendar && (
              <button className="text-button small" onClick={openCalendar}>
                Open calendar
              </button>
            )}
          </div>
        )}
        {invite.method === 'CANCEL' && invite.inCalendar && (
          <div className="cal-invite-actions">
            <button disabled={busy} onClick={() => void cancelled(true)} data-test="cal-invite-remove">
              Remove from calendar
            </button>
            {!invite.cancelledInCalendar && (
              <button className="text-button small" disabled={busy} onClick={() => void cancelled(false)}>
                Keep it, marked cancelled
              </button>
            )}
          </div>
        )}
        {invite.method === 'CANCEL' && !invite.inCalendar && <div className="small muted">It isn’t on your calendar.</div>}
      </div>

      {askSend && (
        <div className="modal-backdrop" onMouseDown={() => setAskSend(null)}>
          <div className="modal cal-modal" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()} data-test="cal-invite-confirm">
            <h3>Send your answer?</h3>
            <p>
              This is the first email sent from this account in Evani.Mail. Your answer (“{RESPONSE_WORDS[askSend]}”) goes to {invite.organizer?.email}.
            </p>
            <div className="modal-actions">
              <button className="primary" onClick={() => void respond(askSend, true)} data-test="cal-invite-confirm-send">
                Send my answer
              </button>
              <button className="text-button" onClick={() => setAskSend(null)}>
                Don’t send
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
