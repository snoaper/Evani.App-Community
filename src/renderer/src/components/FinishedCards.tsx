// Finished cards and the pinned strip in the orchestrator chat (src/shared/finishedCards.ts; Evani.Dev's plan §2.6).
// A custom tab with the "chat" ability posts a finished column or job; the chat shows it here, stacked with others
// that came within 10 minutes. Information only (TOOL-29): never in Waiting on you, no phone push, no approve buttons.
// Every button is the owner's own click: Pin, Open in tab, Re-open for 1, 3 or 5 more rounds (only what the tab
// offers, with its refusal shown), and a comment that goes to the orchestrator as his own message, to the tab's next
// round, or both.
// All text from the tab is data: React text only, never HTML. The one exception is the radar chart, whose SVG
// evaniRadar.js builds and escapes itself (radarChart.ts).

import { memo, useEffect, useRef, useState } from 'react'
import {
  canOpen,
  canPin,
  columnOf,
  commentRoutes,
  defaultRoute,
  headline,
  reopenChoices,
  scoreText,
  stackTitle,
  stateWord,
  FINISHED_LIMITS,
  type CommentRoute,
  type FinishedCard,
  type FinishedView
} from '../../../shared/finishedCards'
import { finishedAct, useFinished, usePicture } from '../finishedStore'
import { radarSvg } from '../radarChart'
import { deviceMayAct, onPhone } from '../onPhone'
import { api, errorText } from '../util'
import Dictate from './Dictate'
import '../finishedCards.css'
import { CardDismissSlot } from './CardDismissSlot'

// Kept while a row is scrolled off the page (the chat draws only the rows on screen).
const expanded = new Set<string>()
const drafts = new Map<string, string>()
const keyOf = (c: FinishedCard): string => `${c.tab}\n${c.ref}`

const ROUTE_WORDS: Record<CommentRoute, string> = {
  orchestrator: 'To the orchestrator',
  next_round: 'To the next round',
  both: 'Both'
}
const ROUTE_TIPS: Record<CommentRoute, string> = {
  orchestrator: 'Posted in this chat as your own message, with a line saying which column it is about.',
  next_round: 'Given to the tab for this column’s next round.',
  both: 'Posted in this chat and given to the tab for the next round.'
}

function Thumb({ projectId, path, alt, big = false }: { projectId: string; path?: string; alt: string; big?: boolean }) {
  const src = usePicture(projectId, path)
  if (!path) return null
  return src ? (
    <img className={big ? 'finished-picture' : 'finished-thumb'} src={src} alt={alt} title={path} draggable={false} />
  ) : (
    <span className={big ? 'finished-picture empty' : 'finished-thumb empty'} title={path} aria-label={alt} />
  )
}

// ---- The comment box (cards and chips) ----

export function FinishedComment({ projectId, card, tab, column, cardRef, title }: { projectId: string; card: FinishedCard | null; tab: string; column: string; cardRef: string | null; title: string }) {
  const key = `${tab}\n${column}`
  const routes = commentRoutes(card)
  const [open, setOpen] = useState(false)
  const [text, setTextState] = useState(() => drafts.get(key) ?? '')
  const [route, setRoute] = useState<CommentRoute>(() => defaultRoute(card))
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!routes.includes(route)) setRoute(routes[0])
  }, [routes.join(), route])
  useEffect(() => {
    if (open) box.current?.focus()
  }, [open])
  const setText = (t: string): void => {
    setTextState(t)
    if (t) drafts.set(key, t)
    else drafts.delete(key)
  }
  if (onPhone() && !deviceMayAct()) return null
  const send = async (): Promise<void> => {
    const words = text.trim()
    if (!words || busy) return
    setBusy(true)
    setNote(null)
    try {
      const r = await finishedAct(projectId, { kind: 'comment', tab, column, ref: cardRef, text: words, route })
      if (!r.ok) {
        setNote({ tone: 'error', text: r.reason })
        return
      }
      // The PC sends the orchestrator's copy through the message box's own send, as the owner's typed words; the
      // phone's PC has already posted it (remote.ts).
      if (r.message && !onPhone() && !(r as { posted?: boolean }).posted) await api.sendChat(projectId, r.message, [], 'steer', true)
      setText('')
      setOpen(false)
      setNote({
        tone: 'ok',
        text: route === 'orchestrator' ? 'Sent to the orchestrator.' : r.saved ? 'Saved for the next round: it is used if you re-open this column.' : route === 'both' ? 'Sent to the orchestrator and the next round.' : 'Given to the next round.'
      })
    } catch (e) {
      setNote({ tone: 'error', text: errorText(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="finished-comment">
      {!open ? (
        <button type="button" className="finished-btn" onClick={() => setOpen(true)} title={`Comment on ${title}`}>
          Comment
        </button>
      ) : (
        <form
          className="finished-comment-form"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <Dictate>
            <textarea
            ref={box}
            rows={2}
            value={text}
            maxLength={FINISHED_LIMITS.comment}
            placeholder={`Your comment on ${title}`}
            aria-label={`Comment on ${title}`}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send()
              } else if (e.key === 'Escape') setOpen(false)
            }}
          />
          </Dictate>
          <div className="finished-comment-row">
            {routes.length > 1 && (
              <div className="finished-routes" role="radiogroup" aria-label="Where the comment goes">
                {routes.map((r) => (
                  <label key={r} className={r === route ? 'on' : ''} title={ROUTE_TIPS[r]}>
                    <input type="radio" name={`route-${key}`} checked={r === route} onChange={() => setRoute(r)} />
                    {ROUTE_WORDS[r]}
                  </label>
                ))}
              </div>
            )}
            <span className="finished-spacer" />
            <button type="button" className="finished-btn" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="finished-btn primary" disabled={busy || !text.trim()} title={ROUTE_TIPS[route]}>
              {busy ? 'Sending…' : 'Send'}
            </button>
          </div>
        </form>
      )}
      {note && (
        <span className={`finished-note ${note.tone}`} role="status">
          {note.text}
        </span>
      )}
    </div>
  )
}

// ---- One card ----

function openInTab(projectId: string, card: FinishedCard, setNote: (s: string | null) => void): void {
  const column = card.open?.column ?? columnOf(card)
  if (!column) return
  void finishedAct(projectId, { kind: 'open', tab: card.tab, column, round: card.open?.round ?? card.best?.round ?? null }).then((r) => {
    if (!r.ok) setNote(r.reason)
  })
  window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: `custom:${card.tab}` } }))
}

function CardDetails({ card, projectId, view }: { card: FinishedCard; projectId: string; view: FinishedView }) {
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const phone = onPhone()
  const mayAct = deviceMayAct()
  const column = columnOf(card)
  const pinned = !!column && view.pins.some((p) => p.tab === card.tab && p.column === column)
  const tabName = view.tabs[card.tab] || 'its tab'
  const svg = radarSvg(card.radar, `finished-radar-${card.ref}`, card.title)
  const run = async (fn: () => Promise<{ ok: boolean; reason?: string }>, done?: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    setNote(null)
    const r = await fn()
    setBusy(false)
    setNote(r.ok ? (done ?? null) : (r.reason ?? 'The tab said no.'))
  }
  const reopen = reopenChoices(card)
  return (
    <div className="finished-details">
      {(card.best?.pictures.length || card.reference?.pictures.length) ? (
        <div className="finished-pictures">
          {card.best?.pictures.map((p, i) => (
            <figure key={`b${i}`}>
              <Thumb projectId={projectId} path={p} alt={`Best, picture ${i + 1}`} big />
              {i === 0 && <figcaption>Best{card.best?.round != null ? `, round ${card.best.round}` : ''}</figcaption>}
            </figure>
          ))}
          {card.reference?.pictures.map((p, i) => (
            <figure key={`r${i}`}>
              <Thumb projectId={projectId} path={p} alt={`Reference, picture ${i + 1}`} big />
              {i === 0 && <figcaption>Reference</figcaption>}
            </figure>
          ))}
        </div>
      ) : null}
      {svg ? (
        // evaniRadar.js escapes every label and reason itself (radarChart.ts); nothing else is ever set as HTML.
        <div className="finished-radar" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        card.type !== 'job_finished' && <p className="finished-muted">Classic scoring: no radar for this column.</p>
      )}
      {card.end?.why && (
        <p>
          <strong>Why it ended:</strong> {card.end.why}
        </p>
      )}
      {card.job?.why && <p>{card.job.why}</p>}
      {card.history.length > 0 && (
        <div className="finished-history" aria-label="Rounds">
          {card.history.map((h) => (
            <span key={h.n} className={h.best ? 'best' : ''} title={h.best ? 'The best round' : undefined}>
              {h.n}: {h.total != null ? Math.round(h.total) : '–'}
            </span>
          ))}
        </div>
      )}
      {card.end?.note && <p className="finished-end-note">{card.end.note}</p>}
      {card.outcome && (
        <p className="finished-outcome">
          {card.outcome.folded != null && <span>{card.outcome.folded ? 'Folded into the library.' : 'Not folded into the library.'} </span>}
          {card.outcome.send && (
            <span>
              Send: {card.outcome.send}
              {card.outcome.sendWhy ? ` (${card.outcome.sendWhy})` : ''}.{' '}
            </span>
          )}
          {card.outcome.judgeCard &&
            (canOpen(card) && !phone ? (
              <button type="button" className="finished-link" onClick={() => openInTab(projectId, card, setNote)} title={`Open ${tabName} to see judge card ${card.outcome.judgeCard}`}>
                A Judge card waits in {tabName}
              </button>
            ) : (
              <span>A Judge card waits in {tabName}.</span>
            ))}
        </p>
      )}
      {card.reopenedAt && <p className="finished-muted">Re-opened.</p>}
      {card.savedComment && <p className="finished-muted">A comment is saved for its next round.</p>}
      <div className="finished-actions">
        {canOpen(card) && !phone && (
          <button type="button" className="finished-btn" onClick={() => openInTab(projectId, card, setNote)} title={`Open this column in ${tabName}`}>
            Open in tab
          </button>
        )}
        {mayAct && column && canPin(card) && !pinned && (
          <button type="button" className="finished-btn" disabled={busy} onClick={() => void run(() => finishedAct(projectId, { kind: 'pin', tab: card.tab, column, ref: card.ref }), 'Pinned to the top of the chat.')}>
            Pin
          </button>
        )}
        {mayAct && column && pinned && (
          <button type="button" className="finished-btn" disabled={busy} onClick={() => void run(() => finishedAct(projectId, { kind: 'unpin', tab: card.tab, column }))}>
            Unpin
          </button>
        )}
        {mayAct && column && reopen.length > 0 && (
          <span className="finished-reopen" role="group" aria-label="Re-open for more rounds">
            <span className="finished-muted">Re-open for</span>
            {reopen.map((n) => (
              <button
                key={n}
                type="button"
                className="finished-btn"
                disabled={busy}
                title={`Run this column for ${n} more round${n === 1 ? '' : 's'}`}
                onClick={() => void run(() => finishedAct(projectId, { kind: 'reopen', tab: card.tab, column, ref: card.ref, rounds: n }), `Re-opened for ${n} more round${n === 1 ? '' : 's'}.`)}
              >
                {n}
              </button>
            ))}
            <span className="finished-muted">more</span>
          </span>
        )}
      </div>
      {note && (
        <p className="finished-note" role="status">
          {note}
        </p>
      )}
      {column && <FinishedComment projectId={projectId} card={card} tab={card.tab} column={column} cardRef={card.ref} title={card.title} />}
    </div>
  )
}

function CardRow({ card, projectId, view, startOpen = false }: { card: FinishedCard; projectId: string; view: FinishedView; startOpen?: boolean }) {
  const key = keyOf(card)
  const [open, setOpenState] = useState(() => startOpen || expanded.has(key))
  const setOpen = (v: boolean): void => {
    if (v) expanded.add(key)
    else expanded.delete(key)
    setOpenState(v)
  }
  const round = card.best?.round ?? card.end?.rounds ?? null
  return (
    <div className={`finished-card${open ? ' open' : ''}`} data-testid="finished-card">
      <button type="button" className="finished-summary" aria-expanded={open} onClick={() => setOpen(!open)} title={open ? 'Show less' : 'Show the pictures, scores and history'}>
        <Thumb projectId={projectId} path={card.best?.pictures[0]} alt={`${card.title}, best picture`} />
        <span className="finished-text">
          <span className="finished-headline" title={headline(card)}>
            {headline(card)}
          </span>
          {(card.end?.why || card.job?.why) && <span className="finished-why">{card.end?.why || card.job?.why}</span>}
        </span>
        <span className="finished-score">
          {scoreText(card.best?.total) && <strong>{scoreText(card.best?.total)}</strong>}
          {round != null && (
            <span className="finished-muted">
              round {round}
              {card.end?.maxRounds ? ` of ${card.end.maxRounds}` : ''}
            </span>
          )}
        </span>
        <span className="finished-chevron" aria-hidden>
          {open ? '▾' : '▸'}
        </span>
      </button>
      {open && <CardDetails card={card} projectId={projectId} view={view} />}
    </div>
  )
}

// ---- A stack in the chat (one row) ----

export const FinishedStack = memo(function FinishedStack({ stack, projectId, startOpen = false }: { stack: FinishedCard[]; projectId?: string; startOpen?: boolean }) {
  const view = useFinished(projectId)
  if (!projectId || !stack.length) return null
  // The newest copy of each card (the store updates them in place by ref).
  const cards = stack.map((c) => view.cards.find((v) => v.tab === c.tab && v.ref === c.ref) ?? c)
  return (
    <section className="finished-stack" data-testid="finished-stack" aria-label={cards.length > 1 ? stackTitle(cards.length, cards) : cards[0].title}>
      <header className="finished-stack-head">
        <CardDismissSlot />
        <span className="finished-badge">For your information</span>
        {cards.length > 1 && <strong>{stackTitle(cards.length, cards)}</strong>}
        <span className="finished-muted">From {view.tabs[cards[0].tab] || 'a tab'}</span>
      </header>
      {cards.map((c) => (
        <CardRow key={keyOf(c)} card={c} projectId={projectId} view={view} startOpen={startOpen} />
      ))}
    </section>
  )
})

// ---- The pinned strip, directly above the message box ----
// Removable chips: the column's number and name (long names shorten with "…", the tooltip has the rest), its score
// and state. Several at once; many wrap into rows that scroll inside a small height, so the message box and Send
// never leave the window. Clicking a chip opens its comment form in a panel that floats up over the chat.

function PinChip({ pin, projectId, open, onToggle, onNote }: { pin: FinishedView['pins'][number]; projectId: string; open: boolean; onToggle: () => void; onNote: (note: string | null) => void }) {
  const card = pin.card
  const title = card?.title || pin.title || `Column ${pin.column}`
  const name = pin.item || (/^Columns/i.test(title) ? '' : title)
  const total = scoreText(card?.best?.total)
  const state = stateWord(card)
  const mayAct = deviceMayAct()
  return (
    <div className={`finished-chip${open ? ' open' : ''}`} data-testid="finished-pin">
      <button type="button" className="finished-chip-main" onClick={onToggle} aria-expanded={open} title={`Column ${pin.column}${name ? ` · ${name}` : ''} · ${state}${total ? ` · ${total}` : ''} (${pin.tabName || 'tab'}). It goes to the orchestrator with your messages.`}>
        <span className="finished-chip-col">Col {pin.column}</span>
        {name && <span className="finished-chip-title">{name}</span>}
        {total && <strong className="finished-chip-total">{total}</strong>}
        <span className="finished-chip-state">{state}</span>
      </button>
      {mayAct && (
        <button
          type="button"
          className="finished-chip-x"
          aria-label={`Unpin column ${pin.column}${name ? ` ${name}` : ''}`}
          title="Unpin: stops going with your messages"
          onClick={() =>
            void finishedAct(projectId, { kind: 'unpin', tab: pin.tab, column: pin.column }).then((r) => {
              onNote(r.ok ? null : r.reason)
            })
          }
        >
          ✕
        </button>
      )}
    </div>
  )
}

export function FinishedPins({ projectId }: { projectId: string }) {
  const view = useFinished(projectId)
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  if (!view.pins.length) return null
  const keyOfPin = (p: FinishedView['pins'][number]): string => `${p.tab}
${p.column}`
  const open = view.pins.find((p) => keyOfPin(p) === openKey) ?? null
  const title = open ? open.card?.title || open.title || `Column ${open.column}` : ''
  return (
    <div className={`finished-pins${onPhone() ? ' phone' : ''}`} data-testid="finished-pins" aria-label="Pinned columns">
      <div className="finished-pins-row">
        {view.pins.map((p) => (
          <PinChip key={keyOfPin(p)} pin={p} projectId={projectId} open={keyOfPin(p) === openKey} onToggle={() => setOpenKey(keyOfPin(p) === openKey ? null : keyOfPin(p))} onNote={setNote} />
        ))}
      </div>
      {open && (
        <div className="finished-pin-pop" data-testid="finished-pin-pop">
          <FinishedComment projectId={projectId} card={open.card} tab={open.tab} column={open.column} cardRef={open.ref} title={title} />
          {note && <span className="finished-note error">{note}</span>}
        </div>
      )}
      {!open && note && <span className="finished-note error">{note}</span>}
    </div>
  )
}
