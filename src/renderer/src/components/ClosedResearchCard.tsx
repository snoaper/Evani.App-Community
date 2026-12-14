// A settled "Research" card: closed (its work already started or finished, or the orchestrator closed it)
// or one you picked from. One dimmed line, "✓ Research · <topic> · Closed: <why>" or "· Picked: <option>", that opens read-only when you click it
// (the summary, the options as plain text, Details for the builders). It never has a pick button,
// "Question this", or an ask box: closed means nothing is waiting on you. Open cards: PriorArtCard.tsx.
// Kept free of the app's API so it can be rendered on its own in tests.

import { useEffect, useRef, useState, type Ref } from 'react'
import { pickedOutcome } from '../../../shared/settledCards'
import { DISMISSED_WHY, LICENCE_LABEL, choiceIndexes, closedLine, isInfoCard, plainWords, whatIFound, whatINeed, type PriorArtCard as Card } from '../../../shared/research'
import { CardDismissSlot } from './CardDismissSlot'
import '../ask.css'
import '../research.css'

// `flash`: shown from its tag or a notification (PriorArtCard.tsx): it opens, lit up for a moment. `cardRef`: what scrolls into view.
// `onOpenChange`: told when it opens or closes, so a long chat that redraws the card keeps it as it was.
export default function ClosedResearchCard({ card, onOpenLink, startOpen = false, cardRef, flash = false, onOpenChange }: { card: Card; onOpenLink?: (url: string) => void; startOpen?: boolean; cardRef?: Ref<HTMLDivElement>; flash?: boolean; onOpenChange?: (open: boolean) => void }) {
  const [open, setOpen] = useState(startOpen)
  useEffect(() => {
    if (flash) setOpen(true)
  }, [flash])
  const told = useRef(startOpen)
  useEffect(() => {
    if (open === told.current) return
    told.current = open
    onOpenChange?.(open)
  }, [open])
  const r = card.report
  const need = whatINeed(card)
  const picked = !!card.choice // picked from: settled too, "Picked: <option>"
  const outcome = picked ? pickedOutcome(card, need.options.map((o) => o.text)) : card.dismissed ? DISMISSED_WHY : `Closed: ${closedLine(card.closed?.why ?? '')}`
  const topic = plainWords(r.topic)
  const chosen = choiceIndexes(card.choice) // every approach picked (none for Build fresh)
  // Research that was for information only (ORCH-34): its answer and reading list, never options to pick.
  const found = isInfoCard(card) ? whatIFound(card) : undefined
  return (
    <div ref={cardRef} data-prior-art={card.id} className={`ask-card prior-art-card answered pa-closed${open ? ' open' : ''}${flash ? ' flash' : ''}`} data-card-state="closed">
      <div className="pa-closed-line">
        <button type="button" className="pa-closed-row" aria-expanded={open} onClick={() => setOpen((v) => !v)} title={open ? 'Hide this closed card' : 'Show this closed card'}>
          <span className="pa-need-check">✓</span>
          <span className="pa-closed-text">
            <strong>Research</strong> · {topic} · {outcome}
          </span>
          <span className="pa-closed-toggle">{open ? 'Hide ▾' : 'Show ▸'}</span>
        </button>
        <CardDismissSlot />
      </div>
      {open && (
        <div className="pa-closed-body">
          {found ? (
            <>
              <div className="pa-need-answered">{found.answer}</div>
              <div className="pa-need-researched">{found.researched}</div>
              {found.nextRequest && <div className="pa-next-help">Suggested next step: {found.nextRequest}</div>}
            </>
          ) : (
            <div className="pa-need-researched">{need.researched}</div>
          )}
          {picked && need.answered && <div className="pa-need-answered">{need.answered}</div>}
          {!found && <ol className="pa-need-options">
            {need.options.map((o, i) => (
              <li key={o.n} className={`${o.recommended ? 'rec' : ''}${picked && chosen.includes(i) ? ' picked' : ''}`}>
                <div className="pa-need-line">
                  <span className="pa-need-n">{o.n}.</span>
                  <span className="pa-need-text">{o.text}</span>
                  {o.recommended && <span className="rec-badge pa-top">Recommended</span>}
                  {picked && chosen.includes(i) && <span className="pa-need-chosen">Your choice</span>}
                </div>
              </li>
            ))}
          </ol>}
          <details className="pa-details">
            <summary>Details for the builders</summary>
            <div className="pa-details-body">
              {card.file && <span className="muted small">Saved in {card.file}</span>}
              {r.recommendation && <div className="ask-card-summary pa-recommendation">{r.recommendation}</div>}
              <ol className="pa-findings">
                {r.findings.map((f, i) => {
                  const lic = LICENCE_LABEL[f.licenceClass]
                  return (
                    <li key={i} className="pa-finding">
                      <div className="pa-title-row">
                        <a
                          href={f.url}
                          onClick={(e) => {
                            e.preventDefault()
                            onOpenLink?.(f.url)
                          }}
                        >
                          {f.title}
                        </a>
                        <span className={`pa-licence ${f.licenceClass}`} title={`${f.licence}: ${lic.title}`}>
                          {f.licence && f.licence.toLowerCase() !== 'unknown' ? `${f.licence} · ` : ''}
                          {lic.text}
                        </span>
                      </div>
                      {f.what && <div className="pa-what">{f.what}</div>}
                      {f.borrow && (
                        <div className="pa-borrow">
                          <span className="muted">Borrow:</span> {f.borrow}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ol>
            </div>
          </details>
        </div>
      )}
    </div>
  )
}
