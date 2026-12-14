// Owner-approved admin work on the phone (SAFE-33; data: adminApprovalStore.ts, words: src/shared/adminJobs.ts). A job's
// one ask: Evani.App's fixed words, then the job's title and plan quoted and labelled as its own (S5), the code the PC
// card shows too, and Yes for this job / No. One always-ask command: the whole command and the folder it runs in (M3), Yes
// only once the command has been on screen from its first line to its end and its folder line has been wholly on screen (R3-M1: each request is a fresh card, so no scroll position is carried over; R2-S2: on a short
// screen or with large text the folder can sit below the card's fold); a view-only phone is told one waits, never shown it (S6). A card that has
// just taken another's place can't be answered for a moment (S4). While a job's yes is live, a small "Admin active" strip
// with Stop. Phones paired since the switch was turned on are named (S8). Uses the phone approval card's styles.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  ADMIN_COMMAND_CARD_TITLE,
  ADMIN_COMMAND_FOLDER_LABEL,
  ADMIN_COMMAND_HIDDEN,
  ADMIN_COMMAND_LABEL,
  ADMIN_COMMAND_LOADING,
  ADMIN_COMMAND_NO,
  ADMIN_COMMAND_NO_FOLDER,
  ADMIN_COMMAND_SCROLL,
  ADMIN_COMMAND_YES,
  ADMIN_JOB_CARD_TITLE,
  ADMIN_JOB_CARD_WORDS,
  ADMIN_JOB_NO,
  ADMIN_JOB_PLAN_LABEL,
  ADMIN_JOB_TITLE_LABEL,
  ADMIN_JOB_YES,
  ADMIN_PHONE_NEW,
  adminCommandCardWords,
  adminNewPhonesWords
} from '../../../shared/adminJobs'
import type { AdminApprovalStore } from './adminApprovalStore'

// Whether `el` is wholly inside the visible part of its scrolling `root` and of the screen (R2-S2).
function wholeInView(el: HTMLElement, root: HTMLElement): boolean {
  const r = el.getBoundingClientRect()
  const b = root.getBoundingClientRect()
  const top = b.top + root.clientTop
  const bottom = top + root.clientHeight
  const screen = window.innerHeight || document.documentElement.clientHeight
  return r.height > 0 && r.top >= top - 1 && r.bottom <= bottom + 1 && r.top >= -1 && r.bottom <= screen + 1
}

// R3-M1: the start of the command box: scrolled to its top, with its first line wholly inside the card's visible body and the screen.
function startInView(el: HTMLElement, root: HTMLElement): boolean {
  if (el.scrollTop > 2) return false
  const r = el.getBoundingClientRect()
  const b = root.getBoundingClientRect()
  const top = b.top + root.clientTop
  const bottom = top + root.clientHeight
  const screen = window.innerHeight || document.documentElement.clientHeight
  const line = Math.min(r.height, parseFloat(getComputedStyle(el).lineHeight) || 20)
  return r.height > 0 && r.top >= top - 1 && r.top + line <= bottom + 1 && r.top >= -1 && r.top + line <= screen + 1
}

export default function AdminApprovals({ store, canAct }: { store: AdminApprovalStore; canAct: boolean }) {
  useEffect(() => {
    store.start()
    return () => store.stop()
  }, [store])
  const { list, sending, error, shown, shownAt } = useSyncExternalStore(store.subscribe, store.state, store.state)
  const [folded, setFolded] = useState('')
  const [, setTick] = useState(0)
  const [seenStart, setSeenStart] = useState('')
  const [seenEnd, setSeenEnd] = useState('')
  const [seenFolder, setSeenFolder] = useState('')
  const box = useRef<HTMLPreElement | null>(null)
  const body = useRef<HTMLDivElement | null>(null)
  const folderLine = useRef<HTMLDivElement | null>(null)
  const item = list.waiting[0]
  const id = item?.id ?? ''
  // S4: the buttons count only a moment after this card took the place of another.
  const armed = store.armedIn(id)
  useEffect(() => {
    if (armed <= 0) return
    const t = setTimeout(() => setTick((x) => x + 1), armed + 30)
    return () => clearTimeout(t)
  }, [id, shown, shownAt, armed])
  // M3: Yes for one command only once its whole text has been in view (it fits, or was scrolled to its end), and (R2-S2)
  // its folder line, under the command, has been wholly inside the card's scrolling body and the screen: so the command's
  // last lines and its folder were both on screen, however short the screen or large the text. Checked after every render
  // until then, when the box or the card's body scrolls, and whenever either changes size: a card that first comes up
  // squeezed (the "New request" line above it, a small window) and then has room counts as soon as it fits.
  const atEnd = () => {
    const el = box.current
    const b0 = body.current
    if (el && b0 && seenStart !== id && startInView(el, b0)) setSeenStart(id)
    if (el && seenEnd !== id && el.scrollHeight - el.scrollTop - el.clientHeight <= 2) setSeenEnd(id)
    const f = folderLine.current
    const b = body.current
    if (f && b && seenFolder !== id && wholeInView(f, b)) setSeenFolder(id)
  }
  useLayoutEffect(() => {
    if (seenStart !== id || seenEnd !== id || seenFolder !== id) atEnd()
  })
  useEffect(() => {
    if ((seenStart === id && seenEnd === id && seenFolder === id) || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => atEnd())
    for (const el of [box.current, body.current]) if (el) ro.observe(el)
    return () => ro.disconnect()
  }, [id, seenStart, seenEnd, seenFolder, item?.command])
  if (item && folded !== item.id) {
    const job = item.kind === 'job'
    const hidden = !job && !!item.hidden
    const needsScroll = !job && !hidden && (seenStart !== item.id || seenEnd !== item.id || seenFolder !== item.id)
    const wait = armed > 0
    return (
      <div key={item.id} className="phone-approval admin-approval" data-remote="admin-approval" data-id={item.id} role="dialog" aria-modal="true" aria-labelledby="admin-approval-title">
        <div className="phone-approval-head">
          <span className="phone-approval-title" id="admin-approval-title">
            {job ? ADMIN_JOB_CARD_TITLE : ADMIN_COMMAND_CARD_TITLE}
          </span>
          <span className="remote-spacer" />
          <button type="button" className="text-button small" data-remote="admin-later" onClick={() => setFolded(item.id)}>
            Later
          </button>
        </div>
        <div className="phone-approval-body" ref={body} onScroll={atEnd}>
          <div className="phone-approval-thread muted small" title={item.project}>
            {item.project}
          </div>
          {wait && (
            <div className="admin-approval-new small" data-remote="admin-new" role="status">
              {ADMIN_PHONE_NEW}
            </div>
          )}
          <div className="phone-approval-caption">{job ? ADMIN_JOB_CARD_WORDS : hidden ? (canAct ? ADMIN_COMMAND_LOADING : ADMIN_COMMAND_HIDDEN) : adminCommandCardWords(item.why ?? '')}</div>
          <div className="phone-approval-question" data-remote="admin-job-title">
            <div className="muted small">{ADMIN_JOB_TITLE_LABEL}</div>“{item.thread}”
          </div>
          {job ? (
            <div className="phone-approval-question" data-remote="admin-purpose">
              <div className="muted small">{ADMIN_JOB_PLAN_LABEL}</div>“{item.purpose}”
              {!!item.steps?.length && (
                <ul>
                  {item.steps.map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            !hidden && (
              <>
                <div className="muted small">{ADMIN_COMMAND_LABEL}</div>
                <pre ref={box} onScroll={atEnd} className="phone-approval-question admin-command" data-remote="admin-command" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '40vh', overflowY: 'auto', flexShrink: 0 }}>
                  {item.command}
                </pre>
                <div ref={folderLine} className="phone-approval-caption admin-command-folder" data-remote="admin-folder">
                  <span className="muted small">{ADMIN_COMMAND_FOLDER_LABEL}</span> <code>{item.cwd || ADMIN_COMMAND_NO_FOLDER}</code>
                </div>
              </>
            )
          )}
          <div className="phone-approval-caption" data-remote="admin-code">
            {job ? `Code ${item.code}: Evani.App on your PC shows the same code.` : `Code ${item.code}.`}
          </div>
          {!!list.newPhones?.length && (
            <p className="muted small" data-remote="admin-new-phones">
              {adminNewPhonesWords(list.newPhones)}
            </p>
          )}
          {!canAct && <p className="muted small">This phone can only view. Pair it again with full access to answer.</p>}
          {canAct && needsScroll && (
            <p className="muted small" data-remote="admin-scroll">
              {ADMIN_COMMAND_SCROLL}
            </p>
          )}
          {error && (
            <p className="phone-approval-error" role="alert">
              {error}
            </p>
          )}
        </div>
        {canAct && !hidden && (
          <div className="phone-approval-actions">
            <button type="button" className="phone-approval-reject" data-remote="admin-no" disabled={!!sending || wait} onClick={() => void store.decide(item.projectId, item.id, false)}>
              {job ? ADMIN_JOB_NO : ADMIN_COMMAND_NO}
            </button>
            <button type="button" className="primary phone-approval-approve" data-remote="admin-yes" disabled={!!sending || wait || needsScroll} onClick={() => void store.decide(item.projectId, item.id, true)}>
              {sending ? 'Sending…' : job ? ADMIN_JOB_YES : ADMIN_COMMAND_YES}
            </button>
          </div>
        )}
      </div>
    )
  }
  const live = list.active[0]
  if (!live && !item) return null
  return (
    <div className="phone-approval-strip" data-remote="admin-active">
      <span className="phone-approval-dot" aria-hidden="true" />
      <span className="phone-approval-strip-text" title={live ? [`${live.thread} · approved ${live.by}`, ...(live.workers ?? []).map((w) => `· ${w}`), ...(list.newPhones?.length ? [adminNewPhonesWords(list.newPhones)] : [])].join('\n') : ''}>
        {item ? 'An admin approval waits for you' : list.active.length === 1 ? `Admin active: ${live.thread}` : `Admin active for ${list.active.length} jobs`}
        {!item && !!list.newPhones?.length && ' · a phone was paired since'}
      </span>
      {item ? (
        <button type="button" className="text-button small" onClick={() => setFolded('')}>
          Open
        </button>
      ) : (
        canAct && (
          <button type="button" className="text-button small" data-remote="admin-stop" disabled={!!sending} onClick={() => void store.stopGrant(live.projectId, live.id)}>
            Stop
          </button>
        )
      )}
    </div>
  )
}
