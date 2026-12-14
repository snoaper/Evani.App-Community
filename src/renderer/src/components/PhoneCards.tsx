// The cards as Evani Remote's phone draws them (src/shared/remoteCards.ts, docs/remote.md "Every card on the phone").
// The owner, 2026-11-17: "all card ls should ba answerable on the phone no card should push to open on pc".
//   PhoneGenericCard any chat item this page has no card for (a newer PC): its title, its plain text and "Reload this
//                    screen to answer it here."
//   PhoneAskCard     a "needs you" card the phone doesn't answer with the desktop's own card: its plain words, its
//                    reading (ASK-19), its Before and After (ASK-22), and its options as buttons where one tap is the
//                    answer (publish, permission, folder, build, device, an X post with its words and pictures, ...),
//                    an X sign-in's "Sign in with the saved login", a mail card's password field, Dismiss where the PC
//                    card has it, or a ready card with Looks good / Needs changes. The buttons use the same answer path
//                    as the PC's (askStore).
// A view-only phone sees all of them; the buttons hide themselves there (phone.css, data-scope="view").

import { useEffect, useRef, useState } from 'react'
import { createSendGuard, pressClass } from '../../../shared/answerPress'
import { askCanDismiss, askNote, recommendationOf, recommendationsOf, sourceOf, type AskRequest } from '../../../shared/askUser'
import { confirmForCard, confirmWords, startsRestartOption } from '../../../shared/remoteRestart'
import { readyCardView } from '../../../shared/readyWords'
import { decisionCardView } from '../../../shared/decisionCard'
import { cardAboutLine, cardHeaderLabel } from '../../../shared/cardContext'
import { choiceButton, PICK_FIRST } from '../../../shared/decisionAction'
import { pickAnswer, SEND_MY_ANSWER, typeAnswer } from '../../../shared/cardAnswer'
import { askSettledLine } from '../../../shared/settledCards'
import { RELOAD_LINE, VIEW_ONLY_LINE, cardTakesWords, genericCardOf, phoneAnswerError } from '../../../shared/remoteCards'
import type { EmbedOpen } from '../../../shared/chatEmbeds'
import { phoneCardAct, phoneCardPicture } from '../phoneCalls'
import CardReadingButton from './CardReadingButton'
import CardChangeView from './CardChangeView'
import MailSetupEntry from './MailSetupEntry'
import { EmbedShown } from './ChatEmbedView'
import { cardModeOf } from '../../../shared/jobPhone'
import { OUTBOX_LINE, type OutboxMark } from '../../../shared/phoneOutbox'
import { usePcRecord } from '../phoneJobs'
import { answerAsk, checkAsk, dismissAsk, useAsk, useAskFocus, useProjectName } from '../askStore'
import { errorText } from '../util'
import SettledCard from './SettledCard'
import QuestionOptionText from './QuestionOptionText'
import CompletedRequest from './CompletedRequest'
import '../ask.css'
import { cardThreadLabel } from '../../../shared/cardThreadLabel'
import { CardDismissSlot } from './CardDismissSlot'

// A card this page is too old to draw (a newer PC): reloading gets the PC's newer page, which answers it.
export function ReloadLine() {
  return (
    <div className="phone-note muted small" data-test="phone-reload">
      {RELOAD_LINE}{' '}
      <button type="button" className="text-button" onClick={() => location.reload()}>
        Reload
      </button>
    </div>
  )
}

// What a view-only phone sees where the buttons would be.
export function ViewOnlyNote() {
  return (
    <div className="phone-note muted small phone-viewonly-note" data-test="phone-viewonly">
      {VIEW_ONLY_LINE}
    </div>
  )
}

export function PhoneGenericCard({ item }: { item: unknown }) {
  const g = genericCardOf(item)
  const kind = (item as { kind?: unknown } | null)?.kind
  return (
    <div className="ask-card pending phone-generic" data-test="phone-generic-card" data-kind={typeof kind === 'string' ? kind : ''}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">!</span>
        <span className="ask-card-who">{g.title}</span>
      </div>
      {g.text && <div className="ask-card-summary">{g.text}</div>}
      <ReloadLine />
    </div>
  )
}

const typedChanges = new Map<string, string>() // what you typed in a ready card's Needs changes box
const changingCards = new Set<string>() // ready cards with the Needs changes box open

// What the phone's cards read about the PC's decision (Stage 5 S7, switch jobs.phone on: PHONE-010) and an answer that
// waits for the PC (PHONE-012). Off: the page's own table, as before.
const outboxOf = (r: AskRequest): OutboxMark | null => (r as { outbox?: OutboxMark }).outbox ?? null
const modeOf = (r: AskRequest, pc: boolean) => cardModeOf(r as { source?: unknown; phone?: unknown }, pc)

export function PhoneAskCard({ askId }: { askId: string }) {
  const r = useAsk(askId)
  const focus = useAskFocus()
  const pc = usePcRecord()
  if (!r) return null
  if (outboxOf(r) && r.state === 'pending') return <PhoneOutboxBody r={r} sent={outboxOf(r)!} />
  const mode = modeOf(r, pc)
  const body = mode === 'check' ? <PhoneReadyBody r={r} /> : mode === 'restart' ? <PhoneRestartBody r={r} /> : <PhoneViewBody r={r} />
  const line = askSettledLine(r, 'phone')
  if (!line) return body
  return (
    <SettledCard line={line} forceOpen={focus === askId} wrap={/^Chosen on your /.test(line.outcome)}>
      {body}
    </SettledCard>
  )
}

// A card answered on this phone while the PC was out of reach (Stage 5 S7, PHONE-012): its words, what was tapped and
// "Waiting for your PC: your answer will be sent." No buttons (never a second tap); it goes by itself when the PC is back.
function PhoneOutboxBody({ r, sent }: { r: AskRequest; sent: OutboxMark }) {
  const projectName = useProjectName(r.projectId)
  return (
    <div data-ask={r.id} data-source={sourceOf(r)} className="ask-card phone-ask pending phone-outbox" data-test="phone-outbox-card">
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">…</span>
        <span className="ask-card-who">
          {projectName ? `${projectName} · ` : ''}
          {r.thread}
        </span>
      </div>
      <div className="ask-card-question">{r.question}</div>
      <div className="phone-outbox-answer" data-test="phone-outbox-answer">
        Your answer: <strong>{sent.what}</strong>
      </div>
      <div className="phone-outbox-line muted small" role="status" data-test="phone-outbox-line">
        {OUTBOX_LINE}
      </div>
    </div>
  )
}

// A card's words, its choices and where it stands. Its choices are buttons where the phone may answer it (one tap is the
// answer, as one click on the PC: src/shared/remoteCards.ts 'choose'), else a plain list.
function PhoneViewBody({ r }: { r: AskRequest }) {
  const projectName = useProjectName(r.projectId)
  const pending = r.state === 'pending'
  const [pressed, setPressed] = useState<number | null>(null) // the option tapped while its answer is on its way
  const sendGuard = useRef(createSendGuard()) // one send at a time
  const [error, setError] = useState('')
  const [picked, setPicked] = useState<number | null>(null) // a decision card's choice, sent with its button
  // Your own words (the box behind Write your own answer): a choice or your words, never both (src/shared/cardAnswer.ts).
  const [ownText, setOwnText] = useState('')
  const typeOwn = (value: string) => {
    const next = typeAnswer({ choice: picked, text: ownText }, value)
    setOwnText(next.text)
    setPicked(next.choice)
  }
  const pickChoice = (i: number) => {
    const next = pickAnswer({ choice: picked, text: ownText }, i)
    setOwnText(next.text)
    setPicked(next.choice)
  }
  const pc = usePcRecord()
  const mode = modeOf(r, pc)
  const tappable = pending && !r.fyi && mode === 'choose' && !!r.options?.length
  const source = sourceOf(r)
  // Dismiss on every open card (askCanDismiss; src/shared/cardDismiss.ts): Not now, never a Yes.
  const canDismiss = pending && !r.fyi && (mode === 'choose' || mode === 'restart') && askCanDismiss(r)
  const ownWords = pending && mode === 'choose' && cardTakesWords(r)
  const [ownOpen, setOwnOpen] = useState(false)
  const dismiss = () =>
    void sendGuard.current.run(async () => {
      setError('')
      try {
        await dismissAsk(r.id)
      } catch (e) {
        setError(phoneAnswerError(errorText(e)).text)
      }
    })
  // An X sign-in card's "Sign in with the saved login": the X tab's own sign-in button (x.signIn on the PC).
  const [signNote, setSignNote] = useState('')
  const signIn = () =>
    void sendGuard.current.run(async () => {
      setError('')
      setSignNote('Signing in…')
      try {
        const out = await phoneCardAct(r.projectId, { kind: 'x-sign-in' })
        setSignNote(out?.text || 'Done.')
      } catch (e) {
        setSignNote('')
        setError(phoneAnswerError(errorText(e)).text)
      }
    })
  // A decision card (an agent's question, a report's decision, Evani.App's fallback card; ASK-03): radios with nothing
  // picked for you, a highlighted picked row, and a send button that names the chosen action, as on the PC.
  const decision = decisionCardView(r)
  const radios = tappable && !!decision && !r.multi
  const choose = (i: number) =>
    void sendGuard.current.run(async () => {
      setPressed(i)
      setError('')
      try {
        await answerAsk(r.id, { option: i })
      } catch (e) {
        setError(phoneAnswerError(errorText(e)).text)
      } finally {
        setPressed(null)
      }
    })
  const headsUp = !!r.fyi
  const picks = recommendationsOf(r)
  const isRec = (i: number) => picks.some((p) => p.index === i)
  const reviewOptions = sourceOf(r) === 'qqloop'
  const stateLabel = { answered: 'Answered', dismissed: 'Dismissed', resolved: 'No longer needed', pending: '' }[r.state]
  const choiceLabel = (i: number) => decision?.choices[i]?.label ?? r.options?.[i] ?? ''
  const sendWord = picked !== null && picked < (r.options?.length ?? 0)
    ? choiceButton({ question: r.original.question, options: r.original.options?.length ? r.original.options : r.options, optionButtons: r.original.optionButtons }, picked)
    : PICK_FIRST
  return (
    <div data-ask={r.id} data-source={sourceOf(r)} className={`ask-card phone-ask ${r.state}${headsUp ? ' heads-up' : ''}${decision ? ' decision-card' : ''}`}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">{headsUp ? '✓' : r.options?.length ? '?' : '!'}</span>
        <span className="ask-card-who" title={cardThreadLabel(cardHeaderLabel(r), 400) || undefined}>
          {projectName ? `${projectName} · ` : ''}
          {cardThreadLabel(cardHeaderLabel(r))}
        </span>
        {!(headsUp || decision) && <span className="ask-card-stage ask-card-needs">· needs you</span>}
        {pending && decision && !headsUp && <span className="ask-card-status" data-test="needs-answer">Needs your answer</span>}
        {!pending && <span className="ask-card-state">{stateLabel}</span>}
      </div>
      <div className="ask-card-question">{decision?.question ?? r.question}</div>
      {/* ASK-23: what the card is about, as on the PC. */}
      {(decision ? decision.about : cardAboutLine(r)) && <div className="ask-card-summary ask-card-about" data-test="phone-about">{decision ? decision.about : cardAboutLine(r)}</div>}
      {(decision?.summary ?? r.summary) && <div className="ask-card-summary">{decision?.summary ?? r.summary}</div>}
      {/* ASK-22: what changes, with its Before and After opening right here (the PC reads them: embed.view). */}
      {r.change && <CardChangeView projectId={r.projectId} change={r.change} />}
      {/* An X post as the PC card shows it: its words, its reply, its note and its pictures. */}
      {r.xpost && <PhoneXPost r={r} />}
      {/* ASK-19: the document to read before choosing, opened here on the phone (asks.reading). */}
      {pending && r.reading && (
        <div className="ask-card-reading" data-test="ask-reading">
          <CardReadingButton askId={r.id} projectId={r.projectId} reading={r.reading} primary={false} />
        </div>
      )}
      {/* A mail card's password or token: its own field, straight to the PC once (mail.finish), never kept here. */}
      {pending && source === 'mail' && r.mail && <MailSetupEntry projectId={r.projectId} setup={r.mail} />}
      {radios && (
        <div className="phone-act phone-decision" data-test="phone-choose">
          <div className="ask-card-options question-options decision-options" role="radiogroup" aria-label="Choices">
            {r.options!.map((label, i) => (
              <label key={i} className={['ask-radio-option', picked === i ? 'selected' : '', pressClass(pressed, i)].filter(Boolean).join(' ')} data-test="phone-choice">
                <input type="radio" name={`phone-choice-${r.id}`} value={i} checked={picked === i} disabled={pressed !== null} onChange={() => pickChoice(i)}aria-label={`${choiceLabel(i)}${isRec(i) ? ' (recommended)' : ''}`} />
                <QuestionOptionText label={choiceLabel(i) || label} description={decision!.choices[i]?.description} recommended={isRec(i)} why={picks.find((p) => p.index === i)?.why} />
              </label>
            ))}
          </div>
          <div className="row decision-actions">
            <span className="decision-buttons">
              <button type="button" className="primary" data-test="phone-send" disabled={picked === null || pressed !== null} aria-busy={pressed !== null || undefined} onClick={() => picked !== null && choose(picked)}>
                {sendWord}
              </button>
            </span>
          </div>
          {pressed !== null && <div className="muted small" data-test="phone-choose-sending">Sending to your PC…</div>}
        </div>
      )}
      {tappable && !radios && (
        <div className="ask-card-options phone-act phone-choose-options" role="group" aria-label="Choices" data-test="phone-choose">
          {r.options!.map((label, i) => (
            <div key={i} className="phone-choose-option">
              <button type="button" disabled={pressed !== null} className={[isRec(i) ? 'recommended' : '', pressClass(pressed, i)].filter(Boolean).join(' ') || undefined} aria-busy={pressed === i || undefined} onClick={() => choose(i)}>
                {label}
                {isRec(i) && <span className="rec-badge">Recommended</span>}
              </button>
              {r.original.optionDescriptions?.[i] && <div className="muted small">{r.original.optionDescriptions[i]}</div>}
            </div>
          ))}
          {pressed !== null && <div className="muted small" data-test="phone-choose-sending">Sending to your PC…</div>}
        </div>
      )}
      {pending && source === 'xlogin' && (
        <div className="row phone-act" data-test="phone-xlogin">
          <button type="button" className="primary" onClick={signIn} data-test="phone-xlogin-signin">
            Sign in with the saved login
          </button>
        </div>
      )}
      {signNote && <div className="muted small" role="status" data-test="phone-xlogin-note">{signNote}</div>}
      {ownWords && !ownOpen && (
        <button type="button" className="link-button ask-quiet-link phone-act" data-test="phone-own-answer" onClick={() => setOwnOpen(true)}>
          Write your own answer
        </button>
      )}
      {/* Your words alone: typing clears the picked choice, picking a choice clears your words (src/shared/cardAnswer.ts). */}
      {ownWords && ownOpen && (
        <PhoneWordsBox
          label={radios ? SEND_MY_ANSWER : 'Send answer'}
          placeholder={radios ? 'Your own answer (instead of a choice)…' : 'Your own answer…'}
          sent="Answer sent."
          value={ownText}
          onText={typeOwn}
          send={(text) => answerAsk(r.id, { text })}
        />
      )}
      {canDismiss && (
        <div className="row phone-act">
          <span className="muted small ask-card-note">{askNote(r)}</span>
          <button type="button" title="Close this without answering" onClick={dismiss} data-test="phone-dismiss">
            Dismiss
          </button>
        </div>
      )}
      {!tappable && !!r.options?.length && (
        <ul className={`ask-card-options phone-options${reviewOptions ? ' question-options' : ''}`} aria-label="Choices">
          {r.options.map((label, i) => (
            <li key={i} className={isRec(i) ? 'recommended' : undefined}>
              {reviewOptions ? <QuestionOptionText label={label} originalLabel={r.original.options?.[i]} recommended={isRec(i)} why={picks.find((p) => p.index === i)?.why} /> : <>
                {label}
                {isRec(i) && <span className="rec-badge">Recommended</span>}
              </>}
              {/* An agent's decision, or a report's (its decision block, or Evani.App's fixed card): what each choice
                  does, the No's consequence included (src/shared/decisionRule.ts, src/shared/cardContract.ts). */}
              {!reviewOptions && (sourceOf(r) === 'ask' || sourceOf(r) === 'report') && r.original.optionDescriptions?.[i] && <div className="muted small">{r.original.optionDescriptions[i]}</div>}
            </li>
          ))}
        </ul>
      )}
      {!reviewOptions && !radios && pending && picks[0]?.why && (
        <div className="rec-why">
          <strong>Recommended:</strong> {picks[0].why}
        </div>
      )}
      {pending && !headsUp && (mode === 'view' ? <ReloadLine /> : <ViewOnlyNote />)}
      {r.state === 'answered' && r.answer && (
        <div className="ask-card-result">
          <strong>Your answer:</strong> {r.answer}
        </div>
      )}
      {r.state === 'resolved' && !headsUp && <div className="ask-card-result muted small">{r.resolvedWhy || 'Sorted elsewhere.'}</div>}
      {error && (
        <div className="error-line" role="alert" data-test="phone-choose-error">
          {error}
        </div>
      )}
    </div>
  )
}

// Restart & update (or Pause all and close) waiting for your OK, or the pre-flight wait's card: the PC card's own
// words, What's new and options (AskUser.tsx), answered through the same path. An option that starts something
// (Restart now, Update now, Pause and close, Update anyway) asks first, in the phone's own confirm step.
function PhoneRestartBody({ r }: { r: AskRequest }) {
  const projectName = useProjectName(r.projectId)
  const [confirming, setConfirming] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [pressed, setPressed] = useState<number | null>(null) // the option tapped while its answer is on its way
  const sendGuard = useRef(createSendGuard()) // one send at a time
  const [error, setError] = useState('')
  const pending = r.state === 'pending'
  const pick = recommendationOf(r)
  const act = (fn: () => Promise<void>, tapped?: number) =>
    sendGuard.current.run(async () => {
      setBusy(true)
      setPressed(tapped ?? null)
      setError('')
      try {
        await fn()
        setConfirming(null)
      } catch (e) {
        setError(errorText(e))
      } finally {
        setBusy(false)
        setPressed(null)
      }
    })
  const choose = (i: number) => (startsRestartOption(r, i) ? setConfirming(i) : void act(() => answerAsk(r.id, { option: i }), i))
  const words = confirming !== null ? confirmWords(confirmForCard(r, confirming)) : null
  return (
    <div data-ask={r.id} data-source="restart" data-test="phone-restart-card" className={`ask-card phone-ask phone-restart ${r.state}`}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">{r.options?.length ? '?' : '!'}</span>
        <span className="ask-card-who">
          {projectName ? `${projectName} · ` : ''}
          {r.thread}
        </span>
        {r.state === 'dismissed' && <span className="ask-card-state">Dismissed</span>}
      </div>
      <div className="ask-card-question">{r.question}</div>
      {r.summary && <div className="ask-card-summary">{r.summary}</div>}
      {r.restart?.whatsNew && (
        <div className="ask-card-summary" data-test="restart-whats-new">
          <strong>What’s new:</strong> {r.restart.whatsNew}
        </div>
      )}
      {pending && !!r.options?.length && !words && (
        <div className="ask-card-options phone-act phone-restart-options">
          {r.options.map((label, i) => (
            <button key={i} type="button" disabled={busy} className={[pick?.index === i ? 'recommended' : '', pressClass(pressed, i)].filter(Boolean).join(' ') || undefined} onClick={() => choose(i)}>
              {label}
              {pick?.index === i && <span className="rec-badge">Recommended</span>}
            </button>
          ))}
        </div>
      )}
      {pending && words && confirming !== null && (
        <div className="phone-confirm phone-act" role="group" aria-label="Confirm" data-test="phone-restart-confirm">
          <div className="phone-confirm-title">{words.title}</div>
          <div className="phone-confirm-body">{words.body}</div>
          <div className="row">
            <button type="button" disabled={busy} onClick={() => setConfirming(null)}>
              Back
            </button>
            <button type="button" className="primary" disabled={busy} onClick={() => void act(() => answerAsk(r.id, { option: confirming }))}>
              {words.yes}
            </button>
          </div>
        </div>
      )}
      {pending && pick?.why && !words && (
        <div className="rec-why">
          <strong>Recommended:</strong> {pick.why}
        </div>
      )}
      {pending && (
        <div className="row">
          <span className="muted small ask-card-note">{askNote(r)}</span>
          {!words && (
            <button type="button" className="phone-act" disabled={busy} title="Not now: close this without answering" onClick={() => void act(() => dismissAsk(r.id))}>
              Dismiss
            </button>
          )}
        </div>
      )}
      {pending && <ViewOnlyNote />}
      {r.state === 'resolved' && <div className="ask-card-result muted small">{r.resolvedWhy || 'Sorted.'}</div>}
      {r.state === 'answered' && r.answer && (
        <div className="ask-card-result muted small" data-test="phone-restart-chosen">
          {`Chosen on your ${r.answeredOn === 'phone' ? 'phone' : 'PC'}: “${r.answer}”.`}
        </div>
      )}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}

// A thread's work is ready to check: the three plain lines, then Looks good / Needs changes (words only).
function PhoneReadyBody({ r }: { r: AskRequest }) {
  const projectName = useProjectName(r.projectId)
  // Kept by card, as on the PC (AskUser.tsx changingCards): the box stays open when the chat redraws the row.
  const [changing, setChangingState] = useState(() => changingCards.has(r.id))
  const setChanging = (open: boolean) => {
    if (open) changingCards.add(r.id)
    else changingCards.delete(r.id)
    setChangingState(open)
  }
  const [text, setTextState] = useState(() => typedChanges.get(r.id) ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const setText = (v: string) => {
    if (v) typedChanges.set(r.id, v)
    else typedChanges.delete(r.id)
    setTextState(v)
  }
  const pending = r.state === 'pending'
  const waiting = pending && !!r.later // set to come back after Restart & update: nothing to do now
  const check = r.check
  const view = readyCardView({ ...r, original: { question: r.original?.question ?? '' } }, { updatePending: null, outputs: false })
  const act = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const head = pending ? '' : r.state === 'dismissed' ? 'Dismissed' : check?.verdict === 'good' ? 'Looks good' : check?.verdict === 'changes' ? (check.cleared ? 'Changes made' : 'Changes requested') : 'Done'
  return (
    <div data-ask={r.id} data-source="ready" className={`ask-card ready phone-ask ${r.state}${check?.verdict === 'changes' && !check.cleared ? ' changes' : ''}`}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">✓</span>
        <span className="ask-card-who">
          {projectName ? `${projectName} · ` : ''}
          {r.thread}
        </span>
        <span className="ask-card-stage">· ready to check</span>
        {head && <span className="ask-card-state">{head}</span>}
      </div>
      <CompletedRequest key={r.id} text={r.submittedRequest?.text} />
      <div className="ask-card-question">{view.changed}</div>
      {(view.check || view.impact) && (
        <div className="ask-card-ready-lines">
          {view.check && (
            <div className="ask-card-ready-line">
              <span className="ask-card-ready-label">What to check</span>
              <span>{view.check}</span>
            </div>
          )}
          {view.impact && (
            <div className="ask-card-ready-line">
              <span className="ask-card-ready-label">What it means</span>
              <span>{view.impact}</span>
            </div>
          )}
        </div>
      )}
      {r.doneCheck?.merged && <div className="ask-card-summary">{r.doneCheck.merged}</div>}
      {r.doneCheck?.line && <div className="ask-card-summary">{r.doneCheck.line}</div>}
      {pending && view.stage.note && <div className="ask-card-summary ask-card-ready-note">{view.stage.note}</div>}
      {pending && !waiting && (
        <>
          <div className="row phone-act">
            <button type="button" disabled={busy} onClick={() => setChanging(!changing)} aria-expanded={changing}>
              Needs changes
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy}
              title="You've tried it and it's right: marks it verified (until it's committed) and tells the thread"
              onClick={() => void act(() => checkAsk(r.id, { verdict: 'good' }))}
            >
              Looks good
            </button>
          </div>
          {changing && (
            <form
              className="ask-card-answer ask-card-changes phone-act"
              onSubmit={(e) => {
                e.preventDefault()
                if (!text.trim()) return
                void act(async () => {
                  await checkAsk(r.id, { verdict: 'changes', feedback: text })
                  setText('')
                  setChanging(false)
                })
              }}
            >
              <textarea data-slash="" rows={3} value={text} maxLength={4000} placeholder="What doesn't look right, or what should change?" onChange={(e) => setText(e.target.value)} />
              <div className="row">
                <button type="button" disabled={busy} onClick={() => setChanging(false)}>
                  Cancel
                </button>
                <button type="submit" className="primary" disabled={busy || !text.trim()} title="Sent to the thread word for word; it picks the work up again">
                  Send
                </button>
              </div>
            </form>
          )}
          <ViewOnlyNote />
        </>
      )}
      {waiting && <div className="muted small" data-test="phone-ready-later">It comes back after the next Restart & update.</div>}
      {!pending && check && (
        <div className="ask-card-result">
          {check.verdict === 'good' ? (
            <>It looks good. Marked verified.</>
          ) : (
            <>
              <strong>Sent:</strong> {check.feedback}
              <div className="muted small">{check.cleared ? 'The thread finished again; its new card shows what changed.' : 'Waiting for the thread to make the changes.'}</div>
            </>
          )}
        </div>
      )}
      {r.state === 'resolved' && !check && <div className="ask-card-result muted small">{r.resolvedWhy || 'Sorted elsewhere.'}</div>}
      {error && <div className="error-line">{error}</div>}
    </div>
  )
}

// An X post card on the phone: the post as it would go out (its words, the post it replies to, Claude's note) and its
// pictures, each fetched from the PC (asks.picture). Approve covers exactly what the card showed (xWeb.ts seenOnCard).
function PhoneXPost({ r }: { r: AskRequest }) {
  const x = r.xpost!
  return (
    <div className="phone-xpost" data-test="phone-xpost">
      {x.replyTo && (
        <div className="muted small phone-xpost-reply">
          Replying to @{x.replyTo.handle}
          {x.replyTo.text ? `: “${x.replyTo.text}”` : ''}
        </div>
      )}
      <div className="phone-xpost-text" data-test="phone-xpost-text">
        {x.text}
      </div>
      {!!x.media?.length && (
        <div className="phone-xpost-media">
          {x.media.slice(0, 4).map((name, i) => (
            <PhoneCardPicture key={i} askId={r.id} index={i} name={name} />
          ))}
        </div>
      )}
      {x.note && <div className="muted small">Claude's note: {x.note}</div>}
    </div>
  )
}

function PhoneCardPicture({ askId, index, name }: { askId: string; index: number; name: string }) {
  const [shown, setShown] = useState<EmbedOpen | null>(null)
  const [tries, setTries] = useState(0)
  useEffect(() => {
    let live = true
    phoneCardPicture(askId, index).then(
      (v) => live && setShown(v),
      () => live && setShown({ action: 'error', message: 'This picture could not be shown.' })
    )
    return () => {
      live = false
    }
  }, [askId, index, tries])
  return (
    <div className="embed-item" data-kind="image" data-test="phone-xpost-picture">
      <div className="embed-item-stage">{shown ? <EmbedShown shown={shown} title={name} auto={false} onRetry={() => setTries((n) => n + 1)} onSystem={() => undefined} /> : <div className="embed-note muted">Loading…</div>}</div>
    </div>
  )
}

// A card's own words box on the phone (a 5 Whys comment to its worker, a question on a research card): words only, sent
// with the card's own call. It empties once sent and says so.
// `value` and `onText`: the card keeps the words itself (a decision card clears them when a choice is picked).
export function PhoneWordsBox({ label, placeholder, sent, send, value, onText }: { label: string; placeholder: string; sent: string; send: (words: string) => Promise<unknown>; value?: string; onText?: (words: string) => void }) {
  const [ownText, setOwnText] = useState('')
  const text = value ?? ownText
  const setText = (words: string) => (onText ? onText(words) : setOwnText(words))
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  return (
    <form
      className="ask-card-answer phone-act phone-words"
      data-test="phone-words"
      onSubmit={(e) => {
        e.preventDefault()
        const words = text.trim()
        if (!words || busy) return
        setBusy(true)
        setError('')
        setNote('')
        send(words).then(
          () => {
            setText('')
            setNote(sent)
          },
          (err) => setError(phoneAnswerError(errorText(err)).text)
        ).finally(() => setBusy(false))
      }}
    >
      <textarea rows={2} value={text} maxLength={4000} placeholder={placeholder} aria-label={label} onChange={(e) => setText(e.target.value)} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || !text.trim()}>
          {label}
        </button>
      </div>
      {note && <div className="muted small" role="status">{note}</div>}
      {error && <div className="error-line" role="alert">{error}</div>}
    </form>
  )
}
