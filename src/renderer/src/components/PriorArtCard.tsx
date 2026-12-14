// "Prior art": a research worker's report (src/shared/research.ts), under the
// orchestrator's call to it. It opens with a boxed "What I need from you": what was
// researched, the decision in one sentence, one plain line per option (the
// recommended one marked, with its reason), what each button does, and the Ask or
// challenge box. Once you've picked, the box says what you chose and whether it's
// built instead of the buttons. The technical part (the long summary, links,
// licences, quality signals and what to borrow) sits in "Details for the builders",
// closed by default. Tick one or more options (the recommended ones start ticked) and press
// "Use selected", or press "Build fresh": either answers the orchestrator (src/main/research.ts);
// "Ask or challenge" sends a question without picking anything.

import { useEffect, useRef, useState } from 'react'
import { createTickKeeper } from '../../../shared/researchTicks'
import { clearAskFocus, useAskFocus, useAsks } from '../askStore'
import { FOCUS_FLASH_MS, focusedResearchAsk } from '../../../shared/askShow'
import { choiceIndexes, dismissLabel, githubOffer, isInfoCard, plainWords, useChoice, whatINeed, type GithubAnswer, type PriorArtCard as Card, type PriorArtChoice } from '../../../shared/research'
import { api, errorText } from '../util'
import { openInProjectBrowser } from './CardLinks'
import ClosedResearchCard from './ClosedResearchCard'
import ResearchDetails from './ResearchDetails'
import ResearchInfoCard from './ResearchInfoCard'
import Dictate from './Dictate'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'
import CardComment from './CardComment'
import { PhoneWordsBox, ViewOnlyNote } from './PhoneCards'
import { phoneCardAct } from '../phoneCalls'
import { onPhone } from '../onPhone'
import '../ask.css'
import '../research.css'
import { CardDismissSlot } from './CardDismissSlot'

// Shown from its "needs you" tag, a notification or Threads (askStore.showAsk): the chat brings the card's
// row on screen (ChatMessages), then the card centres itself and lights up for a moment, like a question card.
// Kept outside the card: a long chat draws only the rows on screen, so the card can be taken down and drawn
// again while the chat settles, and it must still be lit (until when, per card) and, when closed, still open.
const litUntil = new Map<string, number>()
// His ticks and his answer to "Should we use it?", per card, kept while the card is taken down and drawn again or its
// content refreshes (shared/researchTicks.ts, ORCH-39): never reset to the Recommended ones under his cursor.
const keptTicks = createTickKeeper<GithubAnswer>()
const openClosedCards = new Set<string>()

function useShownFromTag(cardId: string, settled: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  const [, redraw] = useState(0)
  const target = focusedResearchAsk(useAsks(), useAskFocus(), cardId)
  useEffect(() => {
    if (!target) return
    litUntil.set(cardId, Date.now() + FOCUS_FLASH_MS)
    if (settled) openClosedCards.add(cardId) // a closed card opens
    redraw((n) => n + 1)
    // A moment later, so the chat's own "stay at the bottom" scrolling doesn't undo it, and once more after the
    // chat has measured its rows. Looked up each time (the card may have been drawn again). Not cancelled when the focus clears.
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const scroll = () => document.querySelector(`[data-prior-art="${CSS.escape(cardId)}"]`)?.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' })
    setTimeout(scroll, 60)
    setTimeout(scroll, 400)
    clearAskFocus(target)
  }, [target, cardId, settled])
  const until = litUntil.get(cardId) ?? 0
  const flash = until > Date.now()
  useEffect(() => {
    if (!flash) return
    const t = setTimeout(() => redraw((n) => n + 1), until - Date.now() + 20)
    return () => clearTimeout(t)
  }, [flash, until])
  const keepOpen = (open: boolean) => (open ? openClosedCards.add(cardId) : openClosedCards.delete(cardId))
  return { ref, flash, startOpen: openClosedCards.has(cardId), keepOpen }
}

export default function PriorArtCard({ card }: { card: Card }) {
  const shownFromTag = useShownFromTag(card.id, !!card.choice || !!card.closed)
  const phone = onPhone() // the picks go through research.choose; asking and challenging stay on the PC
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [question, setQuestion] = useState('')
  const [about, setAbout] = useState<number | undefined>(undefined) // 1-based option the question is about
  const [sending, setSending] = useState(false)
  const pics = useImageAttach() // pictures with your question
  const box = useRef<HTMLTextAreaElement>(null)
  const r = card.report
  const done = !!card.choice
  const closed = !done && !!card.closed // closed without a pick: the work it was for already started or finished
  const need = whatINeed(card)
  const canPick = !done && !closed && !need.noDecision
  // Ticks: the recommended approaches start ticked (any of them can be unticked, and any others ticked).
  const [ticked, setTickedState] = useState<number[]>(() => keptTicks.get(card.id, need.options.filter((o) => o.recommended).map((o) => o.n - 1)))
  const tickedNow = keptTicks.shown(ticked, need.options.length)
  // "We found a ready-made project on GitHub that does this. Should we use it?": its answer rides on the same
  // ticks ("Don't use it" unticks it, any other way ticks it) and goes with Use selected (shared/research.ts githubOffer).
  const offer = canPick ? githubOffer(r) : undefined
  const [ghAnswer, setGhAnswerState] = useState<GithubAnswer>(() => keptTicks.github(card.id) ?? offer?.recommended ?? 'adapt')
  // Every change he makes is kept outside the card too (keptTicks), so a redraw starts from his ticks.
  const setTicked = (next: (t: number[]) => number[]) => setTickedState((t) => {
    const n = next(t)
    keptTicks.set(card.id, n)
    return n
  })
  const setGhAnswer = (a: GithubAnswer) => {
    keptTicks.set(card.id, keptTicks.get(card.id, ticked), a)
    setGhAnswerState(a)
  }
  const ghTicked = !!offer && tickedNow.includes(offer.index)
  const toggle = (i: number) => {
    const on = !ticked.includes(i)
    setTicked((t) => (t.includes(i) ? t.filter((x) => x !== i) : [...t, i]))
    if (offer && i === offer.index) setGhAnswer(on ? (ghAnswer === 'skip' ? offer.recommended : ghAnswer) : 'skip')
  }
  const answerGithub = (a: GithubAnswer) => {
    if (!offer) return
    setGhAnswer(a)
    setTicked((t) => (a === 'skip' ? t.filter((x) => x !== offer.index) : t.includes(offer.index) ? t : [...t, offer.index]))
  }
  const pick = () => useChoice(tickedNow, offer && ghTicked && ghAnswer !== 'skip' ? { [offer.index]: ghAnswer } : undefined)

  const choose = async (choice: PriorArtChoice) => {
    setBusy(true)
    setError('')
    try {
      await api.researchChoose(card.id, choice)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  // Dismiss / OK, close: closes the card with no pick; nothing is built from it.
  const dismiss = async () => {
    setBusy(true)
    setError('')
    try {
      await api.researchDismiss(card.id)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const questionThis = (n: number) => {
    const f = r.findings[n - 1]
    setAbout(n)
    setQuestion(`About option #${n} (${f?.title ?? ''}): `)
    setTimeout(() => {
      const el = box.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    }, 0)
  }

  // The "About option #n (name): " lead-in is only for the reader: the option goes as its own field.
  const send = async () => {
    let text = question.trim()
    let option = about
    if (option) {
      const lead = `About option #${option} (${r.findings[option - 1]?.title ?? ''}):`
      if (text.startsWith(lead)) text = text.slice(lead.length).trim()
      else option = undefined
    }
    if (!text || sending || pics.adding) return
    setSending(true)
    setError('')
    try {
      await api.researchAsk(card.id, text, option, pics.payload())
      setQuestion('')
      setAbout(undefined)
      pics.clear()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSending(false)
    }
  }

  const asked = card.questions ?? []
  const picked = choiceIndexes(card.choice)
  const pickedIndex = picked[0] ?? -1
  // The button's words, and the help line above it names the same button.
  const useLabel = tickedNow.length === 0 ? 'Use selected' : tickedNow.length === 1 ? 'Use this approach' : `Use these ${tickedNow.length} approaches`

  // Closed, or picked from: one dimmed line, read-only when opened (the label and the look share this state).
  if (closed || done)
    return <ClosedResearchCard card={card} onOpenLink={(url) => void openInProjectBrowser(card.projectId, url)} cardRef={shownFromTag.ref} flash={shownFromTag.flash} startOpen={shownFromTag.startOpen} onOpenChange={shownFromTag.keepOpen} />

  // Research that was for information only (ORCH-34): read-only, "What I found", no picker and no build from it.
  if (isInfoCard(card)) return <ResearchInfoCard card={card} cardRef={shownFromTag.ref} flash={shownFromTag.flash} />

  return (
    <div ref={shownFromTag.ref} data-prior-art={card.id} className={`ask-card prior-art-card${done || closed ? ' answered' : ''}${shownFromTag.flash ? ' flash' : ''}`}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">⌕</span>
        <span className="ask-card-who">
          <strong>Research</strong> · {plainWords(r.topic)}
        </span>
      </div>

      <div className={`pa-need${done || closed ? ' done' : need.noDecision ? ' info' : ''}`}>
        <div className="pa-need-title">{done ? 'Your choice' : closed ? 'Closed' : need.noDecision ? 'Nothing to decide' : 'What I need from you'}</div>
        <div className="pa-need-researched">{need.researched}</div>
        {done ? (
          <div className="pa-need-answered">
            <span className="pa-need-check">✓</span> {need.answered}
          </div>
        ) : closed ? (
          <div className="pa-need-answered">
            <span className="pa-need-check">✓</span> {card.closed!.why.replace(/[.]+$/, '')}. Nothing more to pick here.
          </div>
        ) : (
          <div className="pa-need-decision">{need.noDecision ? `No decision needed. ${need.decision}` : need.decision}</div>
        )}
        <ol className="pa-need-options">
          {need.options.map((o, i) => (
            <li key={o.n} className={`${o.recommended ? 'rec' : ''}${picked.includes(i) ? ' picked' : ''}`}>
              <div className="pa-need-line">
                {canPick && (
                  <input
                    type="checkbox"
                    className="pa-tick"
                    checked={tickedNow.includes(i)}
                    disabled={busy}
                    onChange={() => toggle(i)}
                    aria-label={`Use option ${o.n}`}
                    title="Tick the approaches to build on, then press Use selected"
                  />
                )}
                <span className="pa-need-n">{o.n}.</span>
                <span className="pa-need-text">{o.text}</span>
                {o.recommended && <span className="rec-badge pa-top">Recommended</span>}
                {picked.includes(i) && <span className="pa-need-chosen">Your choice</span>}
              </div>
              {offer?.index === i && (
                <fieldset className="pa-gh" data-test="pa-github" disabled={busy}>
                  <legend className="pa-gh-q">{offer.question}</legend>
                  <div className="pa-gh-note">{offer.note}</div>
                  <div className="pa-gh-choices" role="radiogroup" aria-label={offer.question}>
                    {offer.choices.map((c) => (
                      <label key={c.answer} className={`pa-gh-choice${ghAnswer === c.answer ? ' on' : ''}`}>
                        <input type="radio" name={`pa-gh-${card.id}`} checked={(ghTicked ? ghAnswer : 'skip') === c.answer} onChange={() => answerGithub(c.answer)} />
                        <span className="pa-gh-body">
                          <span className="pa-gh-label">
                            {c.label}
                            {c.answer === offer.recommended && <span className="rec-badge pa-top">Recommended</span>}
                          </span>
                          <span className="pa-gh-cons">{c.consequence}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                  <div className="rec-why pa-why">
                    <strong>Why I recommend it:</strong> {offer.why}
                  </div>
                  <details className="pa-gh-details">
                    <summary>Details</summary>
                    <div className="pa-gh-details-body small">
                      <div>
                        GitHub:{' '}
                        <a
                          href={offer.details.url}
                          title={`Open ${offer.details.url}`}
                          {...(phone ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                          onClick={(e) => {
                            if (phone) return
                            e.preventDefault()
                            void openInProjectBrowser(card.projectId, offer.details.url)
                          }}
                        >
                          {offer.details.repo}
                        </a>
                      </div>
                      <div>Licence: {offer.details.licence}</div>
                      {offer.details.lastCommit && <div>Last commit: {offer.details.lastCommit}</div>}
                      {offer.details.stars && <div>Stars: {offer.details.stars}</div>}
                      {offer.details.fit && <div>Fit: {offer.details.fit}</div>}
                    </div>
                  </details>
                </fieldset>
              )}
              {o.recommended && (i === 0 ? need.why : o.why) && !done && !closed && (
                <div className="rec-why pa-why">
                  <strong>Why I recommend it:</strong> {i === 0 ? need.why : o.why}
                </div>
              )}
              {!phone && <div className="pa-use">
                <button type="button" className="text-button pa-question-this" onClick={() => questionThis(o.n)} title="Ask about this one, or push back on where it ranks">
                  Question this
                </button>
              </div>}
            </li>
          ))}
        </ol>
        {canPick && (
          <div className="pa-need-how">
            <div>
              <strong>Tick</strong> one or more approaches, then press <strong>{useLabel}</strong>: a worker builds on exactly the ones you ticked.
            </div>
            <div>
              <strong>Build fresh</strong>: a worker builds it from scratch, copying none of these.
            </div>
            <div className={phone ? 'pa-submit phone-act' : 'pa-submit'}>
              <button
                type="button"
                className="primary"
                data-test="pa-use-selected"
                disabled={busy || tickedNow.length === 0}
                onClick={() => void choose(pick())}
                title="A worker builds on the approaches you ticked (the licence rules are passed on)"
              >
                {useLabel}
              </button>
              <button type="button" disabled={busy} onClick={() => void choose({ kind: 'fresh' })} title="Tell the orchestrator not to base the work on any of these">
                Build fresh
              </button>
            </div>
          </div>
        )}
        {phone && canPick && <ViewOnlyNote />}
        {phone ? (
          <PhoneWordsBox label="Ask" placeholder="Ask about this research, or push back on it" sent="Asked. The answer comes on this card." send={(question) => phoneCardAct(card.projectId, { kind: 'research-ask', cardId: card.id, question })} />
        ) : (
        <ImageBox attach={pics}>
        <div className="pa-ask">
          <Dictate projectId={card.projectId}>
            <textarea
              data-slash={card.projectId}
              ref={box}
              className={question ? 'has-text' : ''}
              rows={1}
              value={question}
              maxLength={2000}
              placeholder="Not sure? Ask a question or push back here"
              aria-label="Ask or challenge this research"
              onPaste={pics.onPaste}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void send()
                }
              }}
            />
          </Dictate>
          <ImagePickButton attach={pics} />
          <button type="button" disabled={sending || !question.trim() || pics.adding} onClick={() => void send()} title="Send to the orchestrator (Enter sends, Shift+Enter adds a line). This does not pick an approach.">
            Send
          </button>
        </div>
        </ImageBox>
        )}
        {asked.length > 0 && (
          <div className="pa-asked small">
            <span className="muted">Asked:</span>
            <ul>
              {asked.map((q, n) => (
                <li key={n} title={q.text}>
                  {q.option ? <span className="muted">#{q.option} </span> : null}
                  {q.text}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className={phone ? 'pa-submit phone-act pa-dismiss' : 'pa-submit pa-dismiss'}>
          <button
            type="button"
            className={need.noDecision ? 'primary' : undefined}
            data-test="pa-dismiss"
            disabled={busy}
            onClick={() => void dismiss()}
            title="Close this card without picking anything. Nothing is built from it, and the report is kept."
          >
            {dismissLabel(need.noDecision)}
          </button>
        </div>
        {error && <div className="set-error small">{error}</div>}
      </div>

      <ResearchDetails card={card} phone={phone} pickedIndex={pickedIndex} />
      <CardComment cardKey={`research:${card.id}`} projectId={card.projectId} card={{ kind: 'Research', title: plainWords(r.topic) }} />
    </div>
  )
}
