// The lightning (⚡) on a request's row in the Threads tab: while it is on, every heavy job of the request goes first in the
// Computer queue (src/shared/requestBoost.ts; the scheduler: src/main/computerQueueCore.ts). One click toggles it. Off: a
// faint outline; on: full colour with its tooltip. Only one request in all projects has it on at a time: switching it on turns
// the other off. Switching it ON first shows a small card (Cancel · OK · Don't show this again; the last is saved with the
// queue's settings); switching it off never asks. It reads its own on/off through useRequestBoosted, so it draws again only
// when its own switch changes. Hidden where there is no queue (the phone page, an older PC).

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PromptGroup } from '../../../shared/promptGroups'
import {
  BOOST_CARD_CANCEL, BOOST_CARD_NEVER, BOOST_CARD_OK, BOOST_CARD_TEXT, BOOST_CARD_TITLE, BOOST_DONE_TIP, BOOST_MOVE_TIP, BOOST_OFF_TIP, BOOST_ON_TIP,
  BOOST_SWITCH_LABEL, boostChoiceResult, boostClick, rowDone, type BoostChoice
} from '../../../shared/requestBoost'
import { queueActions, useBoostNoCard, useOtherRequestBoosted, useQueueAvailable, useRequestBoosted } from '../computerQueueStore'

/** The card before the lightning goes on. Esc or a click outside is Cancel; Tab stays inside it; OK has the focus. */
function BoostConfirmCard({ onChoose }: { onChoose: (choice: BoostChoice) => void }) {
  const card = useRef<HTMLDivElement>(null)
  const ok = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    ok.current?.focus()
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onChoose('cancel')
      } else if (e.key === 'Tab' && card.current) {
        const items = [...card.current.querySelectorAll<HTMLElement>('button:not(:disabled)')]
        if (!items.length) return
        const first = items[0], last = items[items.length - 1]
        if (!card.current.contains(document.activeElement)) { e.preventDefault(); first.focus() }
        else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('keydown', key, true)
      before?.focus?.()
    }
  }, [onChoose])
  return createPortal(
    <div className="modal-backdrop" data-test="boost-card-backdrop" onMouseDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onChoose('cancel') }} onClick={(e) => e.stopPropagation()}>
      <div ref={card} className="modal boost-card" role="dialog" aria-modal="true" aria-labelledby="boost-card-title" aria-describedby="boost-card-text" data-test="boost-card" onMouseDown={(e) => e.stopPropagation()}>
        <h2 id="boost-card-title">⚡ {BOOST_CARD_TITLE}</h2>
        <p id="boost-card-text" className="small">{BOOST_CARD_TEXT}</p>
        <div className="row end boost-card-buttons">
          <button type="button" onClick={() => onChoose('cancel')} data-test="boost-card-cancel">{BOOST_CARD_CANCEL}</button>
          <button type="button" ref={ok} className="primary" onClick={() => onChoose('ok')} data-test="boost-card-ok">{BOOST_CARD_OK}</button>
          <button type="button" onClick={() => onChoose('never')} data-test="boost-card-never">{BOOST_CARD_NEVER}</button>
        </div>
      </div>
    </div>,
    document.body
  )
}

export default function RequestBoostSwitch({ group }: { group: PromptGroup }) {
  const projectId = group.request?.projectId ?? ''
  const on = useRequestBoosted(projectId, group.id)
  const other = useOtherRequestBoosted(projectId, group.id)
  const noCard = useBoostNoCard()
  const available = useQueueAvailable()
  const [asking, setAsking] = useState(false)
  if (!available || !projectId) return null
  // A finished request has nothing left to put first (its boost would switch itself off): the switch can only be turned off.
  const finished = !on && rowDone(group, Date.now())
  const tip = on ? BOOST_ON_TIP : finished ? BOOST_DONE_TIP : other ? BOOST_MOVE_TIP : BOOST_OFF_TIP
  const choose = (choice: BoostChoice) => {
    setAsking(false)
    const r = boostChoiceResult(choice)
    if (r) queueActions.setBoost(projectId, group.id, r.on, r.noCard || undefined)
  }
  return (
    <>
      <button
        type="button"
        className={`icon-button request-boost${on ? ' on' : ''}`}
        data-prompt-focus="boost"
        data-test="request-boost"
        aria-pressed={on}
        aria-label={`${BOOST_SWITCH_LABEL}: ${on ? 'on' : 'off'}. ${tip}`}
        title={tip}
        disabled={finished}
        onClick={(e) => {
          e.stopPropagation()
          const what = boostClick(on, noCard)
          if (what === 'ask') setAsking(true)
          else queueActions.setBoost(projectId, group.id, what === 'on')
        }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M13 2 4 14h6l-1 8 9-12h-6z" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
        </svg>
      </button>
      {asking && <BoostConfirmCard onChoose={choose} />}
    </>
  )
}
