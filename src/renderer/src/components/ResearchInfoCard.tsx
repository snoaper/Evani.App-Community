// An open research card for research that was for information only (ORCH-34; shared/research.ts cardPurpose):
// read-only. "What I found" with the answer in one sentence, the recommendation, the finds and sources as a plain
// reading list with their links, and a "Suggested next step": a ready-written request the owner can edit and put
// into the chat's message box himself with "Use as my next request" (never sent by itself, nothing starts until he
// sends it). Keeps "Question this", the follow-up box, Comment and Dismiss. No tick boxes, no "Use this approach",
// no "Build fresh": the main process refuses any pick on this card too (researchCore.ts choose).
// Cards that ask for an approach: PriorArtCard.tsx. Closed ones: ClosedResearchCard.tsx.

import { useRef, useState, type Ref } from 'react'
import { WHAT_I_FOUND, plainWords, whatIFound, type PriorArtCard as Card } from '../../../shared/research'
import { api, errorText } from '../util'
import { openInProjectBrowser } from './CardLinks'
import Dictate from './Dictate'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'
import CardComment from './CardComment'
import { PhoneWordsBox } from './PhoneCards'
import { phoneCardAct } from '../phoneCalls'
import ResearchDetails from './ResearchDetails'
import { onPhone } from '../onPhone'
import '../ask.css'
import '../research.css'
import { CardDismissSlot } from './CardDismissSlot'

// The owner's edits to a card's suggested request, kept outside the card: a long chat draws only the rows on
// screen, so the card can be taken down and drawn again, and the edit must survive that.
const editedNext = new Map<string, string>()

// The chat's message box takes the text (ChatPanel.tsx 'vibedeck:compose'): added to whatever is typed there, never sent.
export function putInMessageBox(projectId: string, text: string): void {
  window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId, text } }))
}

export default function ResearchInfoCard({ card, cardRef, flash = false }: { card: Card; cardRef?: Ref<HTMLDivElement>; flash?: boolean }) {
  const phone = onPhone() // asking stays on the PC, like the other research cards
  const found = whatIFound(card)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [question, setQuestion] = useState('')
  const [about, setAbout] = useState<number | undefined>(undefined) // 1-based place in the reading list
  const [sending, setSending] = useState(false)
  const [next, setNextState] = useState(() => editedNext.get(card.id) ?? found.nextRequest ?? '')
  const [placed, setPlaced] = useState(false)
  const pics = useImageAttach()
  const box = useRef<HTMLTextAreaElement>(null)
  const r = card.report
  const asked = card.questions ?? []

  const setNext = (v: string) => {
    editedNext.set(card.id, v)
    setNextState(v)
    setPlaced(false)
  }

  const useAsNext = () => {
    const text = next.trim()
    if (!text) return
    putInMessageBox(card.projectId, text)
    setPlaced(true)
  }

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
    setQuestion(`About #${n} (${f?.title ?? ''}): `)
    setTimeout(() => {
      const el = box.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    }, 0)
  }

  // A follow-up goes to the orchestrator as a new message ("[Research question] …"); it picks and builds nothing.
  const send = async () => {
    let text = question.trim()
    let option = about
    if (option) {
      const lead = `About #${option} (${r.findings[option - 1]?.title ?? ''}):`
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

  const openLink = (url: string) => void openInProjectBrowser(card.projectId, url)

  return (
    <div ref={cardRef} data-prior-art={card.id} data-research-purpose="info" className={`ask-card prior-art-card pa-info-card${flash ? ' flash' : ''}`}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">⌕</span>
        <span className="ask-card-who">
          <strong>Research</strong> · {plainWords(r.topic)}
        </span>
      </div>

      <div className="pa-need info pa-found">
        <div className="pa-need-title">{WHAT_I_FOUND}</div>
        <div className="pa-need-decision pa-found-answer">{found.answer}</div>
        <div className="pa-need-researched">{found.researched}</div>
        {found.recommendation && <div className="pa-found-rec">{found.recommendation}</div>}

        {found.reading.length > 0 && (
          <div className="pa-read">
            <div className="pa-read-title">What I read</div>
            <ol className="pa-read-list">
              {found.reading.map((f) => (
                <li key={f.n}>
                  <div className="pa-read-line">
                    <span className="pa-need-n">{f.n}.</span>
                    <a
                      className="pa-read-link"
                      href={f.url}
                      title={`${f.title}: open it in the Browser tab`}
                      {...(phone ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                      onClick={(e) => {
                        if (phone) return // a plain link in the phone's own browser
                        e.preventDefault()
                        openLink(f.url)
                      }}
                    >
                      {f.title}
                    </a>
                    {!phone && (
                      <button type="button" className="text-button pa-external" title="Open in your own web browser" onClick={() => void api.browserOpenExternal(f.url)}>
                        ↗
                      </button>
                    )}
                  </div>
                  {f.what && <div className="pa-read-what">{f.what}</div>}
                  {!phone && (
                    <div className="pa-use">
                      <button type="button" className="text-button pa-question-this" onClick={() => questionThis(f.n)} title="Ask about this one, or push back on it">
                        Question this
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ol>
          </div>
        )}

        <div className="pa-next" data-test="pa-next">
          <div className="pa-read-title">Suggested next step</div>
          {found.nextRequest ? (
            <>
              <div className="pa-next-help">If you want to go ahead, here is a request you could send. Change it as you like.</div>
              <Dictate projectId={card.projectId}>
                <textarea
                  className="pa-next-text"
                  rows={3}
                  value={next}
                  maxLength={2000}
                  aria-label="Suggested next request"
                  onChange={(e) => setNext(e.target.value)}
                />
              </Dictate>
              <div className="pa-submit">
                <button
                  type="button"
                  data-test="pa-use-next"
                  disabled={!next.trim()}
                  onClick={useAsNext}
                  title="Puts this request into the chat's message box. Nothing is sent or started until you press Send there."
                >
                  Use as my next request
                </button>
                {placed && <span className="muted small pa-next-placed">It's in the message box below. Nothing is sent until you press Send.</span>}
              </div>
            </>
          ) : (
            <div className="pa-next-help">{found.nextNone ? `Nothing to do next: ${found.nextNone.charAt(0).toLowerCase()}${found.nextNone.slice(1)}` : 'No next step suggested. If you want something built, ask for it in the chat.'}</div>
          )}
        </div>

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
              <button type="button" disabled={sending || !question.trim() || pics.adding} onClick={() => void send()} title="Send to the orchestrator (Enter sends, Shift+Enter adds a line). Nothing is built from it.">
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
          <button type="button" data-test="pa-dismiss" disabled={busy} onClick={() => void dismiss()} title="Close this card. The report is kept.">
            Dismiss
          </button>
        </div>
        {error && <div className="set-error small">{error}</div>}
      </div>

      <ResearchDetails card={card} phone={phone} info />
      <CardComment cardKey={`research:${card.id}`} projectId={card.projectId} card={{ kind: 'Research', title: plainWords(r.topic) }} />
    </div>
  )
}
