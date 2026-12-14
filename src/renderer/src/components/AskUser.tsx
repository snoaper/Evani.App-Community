// "Needs you" requests (ask_user questions, and everything else waiting on
// you: permission prompts, blocked writes, reports and replies that ask you
// something, missed scheduled runs; see src/shared/askUser.ts):
//   AskTags  the sidebar's tags above the usage meter, one per open request,
//            stacking upwards (10 shown, then it scrolls)
//   AskCard  the card in the project's chat: the question in plain words,
//            option buttons, an answer box and Dismiss (only the options for
//            Allow / Don't allow kinds), and "Open thread" for a thread's report.
//            A thread ready to check leads with three plain lines (what's different,
//            What to check, What it means: src/shared/readyWords.ts; file counts,
//            commits, logs and code under Details); its preview opens only from its
//            buttons, never by itself,
//            Compare before & after first when it changed web pages (VisualCompare.tsx:
//            only its own commits or edits, side by side, changed words highlighted),
//            "What to check" (the files on this computer to look at or listen to, with
//            Play / Open / Show in folder and Open folder: CardFiles.tsx), then
//            Looks good / Needs changes (a feedback box with the mic and an optional
//            screenshot of the Browser tab, sent to the thread word for word), then
//            Open thread / Open in Browser / Open Git tab / Dismiss. What it asks
//            depends on what you can do now (src/shared/readyState.ts): try it; try it
//            after Restart & update (Restart & update now, Check after restart, or
//            Approve without trying); or nothing to try (OK / Needs changes).

import { useEffect, useRef, useState } from 'react'
import { ASK_LIMITS, askCanDismiss, askNote, changesRequested, firstWords, recommendationOf, recommendationsOf, sidebarTags, sourceOf, isOrchestratorQuestion, type AskRequest } from '../../../shared/askUser'
import { answerAsk, checkAsk, clearAskFocus, dismissAsk, laterAsk, showAsk, useAsk, useAskFocus, useAskNote, useAsks, useProjectName } from '../askStore'
import { api, errorText } from '../util'
import { openRestartAnyway, useUpdatePending } from '../updatePendingStore'
import { LinkedText, OpenInBrowserButton } from './CardLinks'
import CardNoticeLine from './CardNoticeLine'
import { openCardStudioReview, openCardTab, openCardThread, type CardNotice } from '../cardOpen'
import CardFilesList from './CardFiles'
import CardReadingButton from './CardReadingButton'
import CardChangeView from './CardChangeView'
import ReviewDetailDialog from './ReviewDetailDialog'
import { qqDetailButtonText } from '../../../shared/qqReviewDetail'
import { browserUrls, readyBrowserUrls, readyCardButtons } from '../../../shared/cardLinks'
import XPostReview, { XPostOutcome } from './XPostReview'
import PublishAsk from './PublishAsk'
import CardComment, { type CardDecline } from './CardComment'
import { askKindLabel } from '../../../shared/cardComment'
import EvaniPublishAsk from './EvaniPublishAsk'
import { InlineCompare, startCompare, useCompareStatus, type CompareOutcome } from './VisualCompare'
import type { CompareTarget } from '../visualCompareStore'
import { COMPARE_MISSING } from '../../../shared/visualReview'
import { withoutComparedPages } from '../../../shared/visualReview'
import { readyCardView, splitCardFiles } from '../../../shared/readyWords'
import { doneCheckForDisplay, type ReadyDoneCheck } from '../../../shared/doneCheck'
import { openXTab } from '../xWebStore'
import '../ask.css'
import Dictate from './Dictate'
import { useImageAttach } from '../useImageAttach'
import { ImageBox, ImagePickButton } from './ImageAttach'
import { AwayDecision } from './AwayControls'
import MailSetupEntry from './MailSetupEntry'
import SettledCard from './SettledCard'
import { CardDismissSlot } from './CardDismissSlot'
import KitReviewCard from './KitReviewCard'
import ModelUseCard from './ModelUseCard'
import AdminJobCard from './AdminJobCard'
import { askSettledLine } from '../../../shared/settledCards'
import { RESOURCE_PAUSING_LINE } from '../../../shared/jobFreeze'
import { cardModeOf } from '../../../shared/jobPhone'
import { usePcRecord } from '../phoneJobs'
import { noticeStatus } from '../../../shared/noticeList'
import { onPhone } from '../onPhone'
import { PhoneAskCard, ViewOnlyNote } from './PhoneCards'
import QuestionOptionText from './QuestionOptionText'
import { cardThreadLabel } from '../../../shared/cardThreadLabel'
import { createSendGuard, pressClass } from '../../../shared/answerPress'
import { decisionCardView } from '../../../shared/decisionCard'
import { cardAboutLine, cardHeaderLabel } from '../../../shared/cardContext'
import { choiceButton, PICK_FIRST } from '../../../shared/decisionAction'
import { answerPayload, pickAnswer, SEND_MY_ANSWER, startAnswer, typeAnswer } from '../../../shared/cardAnswer'
import CompletedRequest from './CompletedRequest'

export function AskTags({ projectNames }: { projectNames: Record<string, string> }) {
  // Only what still waits on you: once answered (Looks good, Needs changes, a
  // reply) the tag goes, until the thread comes back with something new.
  const open = sidebarTags(useAsks())
  // A click on a tag or notice whose item is gone since: one short plain line here, for a few seconds.
  const note = useAskNote()
  const noteLine = note ? (
    <div className="ask-tag-note" role="status" data-test="ask-tag-note">
      {note}
    </div>
  ) : null
  if (!open.length) return noteLine
  return (
    <>
    {noteLine}
    {/* Oldest at the bottom, next to the meter; newer ones above it. */}
    {/* Its height is the sidebar bottom area's to give (.sidebar-footer-notes): it scrolls inside that. */}
    <div className="ask-tags" aria-label="Questions waiting for you">
      {open.map((r) => (
        <button
          key={r.id}
          className={sourceOf(r) === 'ready' ? 'ask-tag ready' : 'ask-tag'}
          title={`${r.question}\n${r.summary}\n\nClick to answer`}
          onClick={() => void showAsk(r.id)}
        >
          <span className="ask-tag-dot" />
          <span className="ask-tag-text">
            <span className="ask-tag-where">
              {projectNames[r.projectId] ?? 'Project'} · {r.thread}
            </span>{' '}
            · {noticeStatus(r)}
          </span>
        </button>
      ))}
    </div>
    </>
  )
}

function delivered(r: AskRequest): string {
  if (r.check?.via === 'studio') return 'Answered in App Studio.'
  if (r.delivery === 'app') return 'Done.'
  if (r.delivery === 'tool') return r.agentId === 'orchestrator' ? 'The orchestrator got it and carried on.' : 'The thread got it and carried on.'
  if (r.delivery === 'thread') return 'Passed on to the thread by the orchestrator.'
  if (r.delivery === 'orchestrator') return sourceOf(r) === 'resource' ? RESOURCE_PAUSING_LINE : 'Sent to the orchestrator.'
  return ''
}

// Answers being typed, by request id: a card scrolled out of the chat's view is
// taken off the page (VirtualList.tsx) and gets its text back when it comes back.
// "Done means checked" on a ready card (src/shared/doneCheck.ts): "Not checked: …"
// and the brief's acceptance criteria, ticked, in plain words.
function DoneCheckLines({ check }: { check: ReadyDoneCheck }) {
  return (
    <div className="ask-card-done-check">
      {check.merged && <div className="ask-card-summary ask-card-merged" title={check.merged}>{check.merged}</div>}
      {check.line && <div className="ask-card-summary ask-card-not-checked">{check.line}</div>}
      {check.summary && <div className="ask-card-summary">{check.summary}</div>}
      {!!check.ticks?.length && (
        <ul className="ask-card-ticks">
          {check.ticks.map((t, i) => (
            <li key={i} className={t.met ? 'met' : t.outside ? 'outside' : 'not-met'}>
              <span className="ask-card-tick" aria-label={t.met ? 'Met' : t.outside ? 'Someone else’s work' : 'Not met'}>
                {t.met ? '✓' : t.outside ? '○' : '✗'}
              </span>
              {t.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const typed = new Map<string, string>()
const changingCards = new Set<string>() // 'ready' cards with the Needs changes box open
const ticked = new Map<string, number[]>() // multi questions: the options ticked (kept while the card is out of view)
const chosenCards = new Map<string, number>() // decision cards: the choice picked, not yet sent (kept while out of view)
const ownAnswerOpen = new Set<string>() // decision cards with "Write your own answer" opened

// A card that is settled (answered, dismissed, no longer needed, done) shows as one dimmed line with Show;
// the card itself, read-only, is below it once shown. A waiting card is untouched (AskCardFull).
export function AskCard({ askId }: { askId: string }) {
  const r = useAsk(askId)
  const focus = useAskFocus()
  // Stage 5 S7 (switch jobs.phone on): the PC decides each card's phone mode (PHONE-010), sent with the card.
  const pcCards = usePcRecord()
  if (r && (isOrchestratorQuestion(r) || sourceOf(r) === 'failed')) return null
  // On the phone, a card it can't answer with this card's own buttons (src/shared/remoteCards.ts) is drawn from its plain words (restart cards: the options plus the phone's own confirm step, full access only),
  // and so is a card whose answer waits for the PC (PHONE-012: "Waiting for your PC: your answer will be sent").
  if (r && onPhone() && (!!(r as { outbox?: unknown }).outbox || cardModeOf(r as { source?: unknown; phone?: unknown }, pcCards) !== 'answer')) return <PhoneAskCard askId={askId} />
  const line = r ? askSettledLine(r) : null
  if (!line) return <AskCardFull askId={askId} />
  return (
    <SettledCard line={line} forceOpen={focus === askId} startOpen={(!!r?.kitReview && r.state !== 'dismissed') || !!r?.lookGuard?.outcome} wrap={/^Chosen on your /.test(line.outcome)}>
      <AskCardFull askId={askId} readOnly />
    </SettledCard>
  )
}

function AskCardFull({ askId, readOnly = false }: { askId: string; readOnly?: boolean }) {
  const r = useAsk(askId)
  const focus = useAskFocus()
  const projectName = useProjectName(r?.projectId ?? '')
  const ref = useRef<HTMLDivElement>(null)
  const [text, setTyped] = useState(() => typed.get(askId) ?? '')
  const setText = (value: string) => {
    if (value) typed.set(askId, value)
    else typed.delete(askId)
    setTyped(value)
  }
  const [busy, setBusy] = useState(false)
  // The option that was tapped while its answer is on its way: it looks picked, the others fade; and one send at a time.
  const [pressed, setPressed] = useState<number | null>(null)
  const sendGuard = useRef(createSendGuard())
  // A multi question: the options ticked so far (untouched: the recommended ones, pre-ticked).
  const [ticks, setTicksState] = useState<number[] | undefined>(() => ticked.get(askId))
  const setTicks = (value: number[]) => {
    ticked.set(askId, value)
    setTicksState(value)
  }
  // 'ready' cards: the Needs changes box is open, and whether to attach a screenshot.
  const [changing, setChangingState] = useState(() => changingCards.has(askId))
  const setChanging = (open: boolean) => {
    if (open) changingCards.add(askId)
    else changingCards.delete(askId)
    setChangingState(open)
  }
  // A decision card: the choice picked so far (never pre-picked: the recommendation is only a tag), sent with its button.
  // A choice or your own words, never both (src/shared/cardAnswer.ts): kept words win over a kept choice.
  const [choice, setChoiceState] = useState<number | null>(() => startAnswer({ choice: chosenCards.get(askId), text: typed.get(askId) }).choice)
  const setChoice = (i: number | null) => {
    if (i === null) chosenCards.delete(askId)
    else chosenCards.set(askId, i)
    setChoiceState(i)
  }
  // A decision card's own-answer box: collapsed behind a quiet link until opened (open while it holds words).
  const [ownOpen, setOwnOpenState] = useState(() => ownAnswerOpen.has(askId) || !!typed.get(askId))
  const setOwnOpen = (open: boolean) => {
    if (open) ownAnswerOpen.add(askId)
    else ownAnswerOpen.delete(askId)
    setOwnOpenState(open)
  }
  const [shoot, setShoot] = useState(true)
  const [error, setError] = useState('')
  const [flash, setFlash] = useState(false)
  const [openNotice, setOpenNotice] = useState<CardNotice | null>(null)
  const update = useUpdatePending()
  // Pictures with your words: an agent's question (in the tool's answer) or a thread's Needs changes.
  // Evani.App's own cards (permissions, folders...) act on your words only, so their + is greyed out.
  const pictureSource = r ? sourceOf(r) : 'ask'
  const pics = useImageAttach({
    disabled: pictureSource === 'ask' || pictureSource === 'ready' ? undefined : 'Pictures can’t go with this card: Evani.App acts on your words here. Send them in the chat instead.'
  })
  // Your answer, with the pictures when there are any (an agent's question only).
  const withPics = <T extends object>(value: T): T & { images?: ReturnType<typeof pics.payload> } =>
    pictureSource === 'ask' && pics.images.length ? { ...value, images: pics.payload() } : value

  // Shown from a tag, a notification or Threads: bring it into view. (A moment
  // later, so the chat's own "stay at the bottom" scrolling doesn't undo it.)
  useEffect(() => {
    if (focus !== askId || !ref.current) return
    // Not cancelled when the focus clears (right below), only skipped once unmounted.
    setTimeout(() => ref.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 60)
    setTimeout(() => setFlash(false), 1800)
    setFlash(true)
    clearAskFocus(askId)
  }, [focus, askId, !!r])

  // Compare before & after: checked when the card is shown; a click that finds nothing keeps it greyed out.
  const [compareGone, setCompareGone] = useState<string | null>(null)
  const compareStatus = useCompareStatus(r?.projectId ?? '', r?.agentId ?? '', !!r && r.state === 'pending' && !!r.visual)
  // It opens right under the card, inside the chat (the owner's default); Open full window there moves it out.
  const [inlineCompare, setInlineCompare] = useState<CompareTarget | null>(null)

  if (!r) return null
  const pending = r.state === 'pending'
  const source = sourceOf(r)
  const stateLabel = { answered: 'Answered', dismissed: 'Dismissed', resolved: 'No longer needed', pending: '' }[r.state]
  // A thread's report: open that thread in Threads (and its transcript from there).
  // Open thread / Open Git tab: the card's own project comes on screen and its tab must say it opened; if
  // not, the card says why (switched off, thread tidied away) with one way on (cardOpen.ts). Never silent.
  const openThread = () => void openCardThread(r.projectId, r.agentId).then(setOpenNotice, (e) => setOpenNotice({ tone: 'stuck', message: errorText(e) }))
  const openGitTab = () => void openCardTab(r.projectId, 'git').then(setOpenNotice, (e) => setOpenNotice({ tone: 'stuck', message: errorText(e) }))

  // One send at a time (a second tap while the first is on its way does nothing). `pick`: the option tapped.
  const act = (fn: () => Promise<void>, pick?: number) =>
    sendGuard.current.run(async () => {
      setBusy(true)
      setPressed(pick ?? null)
      setError('')
      try {
        await fn()
        setText('')
        pics.clear()
        chosenCards.delete(askId)
        ownAnswerOpen.delete(askId)
      } catch (e) {
        setError(errorText(e))
      } finally {
        setBusy(false)
        setPressed(null)
      }
    })

  // The Comment control every card carries (CardComment.tsx); a settled card shown read-only has none.
  const commentBox = (decline?: CardDecline) =>
    readOnly ? null : (
      <CardComment cardKey={`ask:${r.id}`} projectId={r.projectId} card={{ kind: askKindLabel(source), title: r.question, worker: r.thread }} decline={decline} />
    )

  if (source === 'ready') {
    const doneCheck = doneCheckForDisplay(r.doneCheck, r.original.context, r.submittedRequest?.text)
    // An address to look at: the Browser tab first, then App Studio (only for apps it reviews for release).
    const buttons = readyCardButtons(r)
    const urls = readyBrowserUrls(r)
    const check = r.check
    // Web pages (or an app App Studio reviews): Compare before & after comes first.
    const visual = r.visual
    // What you can open, watch or listen to; logs, notes and code only under Details.
    const { shown: outputs, tucked } = splitCardFiles(withoutComparedPages(r.outputs, visual))
    // The three plain lines, the technical side for Details, and what it asks of you now:
    // try it, try it after Restart & update, or nothing to try (src/shared/readyState.ts).
    const view = readyCardView(r, { updatePending: update ? update.pending : null, runningBuiltAt: update?.runningBuiltAt, outputs: !!outputs?.files.length })
    const stage = view.stage.stage
    // Evani.App's own change that isn't running yet: Restart & update is the way to try it.
    const needsUpdate = pending && (stage === 'restart' || stage === 'later')
    // A page to try (no before-and-after to compare): Open in Browser leads.
    const pageFirst = (stage === 'try' || stage === 'live') && !visual && buttons.includes('browser') && !!urls.length
    // Checked when the card is shown and again on click (startCompare): nothing to compare greys it out with a note.
    const compareMissing = compareGone ?? (compareStatus && !compareStatus.ok ? compareStatus.why : null)
    const compareCame = (out: CompareOutcome) => (!out.opened ? setCompareGone(out.missing) : out.notice ? setOpenNotice(out.notice) : undefined)
    const compare = async () => {
      setError('')
      try {
        compareCame(await startCompare(r, setInlineCompare))
      } catch (e) {
        setError(errorText(e))
      }
    }
    const looksGood = () =>
      act(async () => {
        await checkAsk(r.id, { verdict: 'good' })
        window.dispatchEvent(new CustomEvent('vibedeck:thread-marked'))
      })
    const sendChanges = () => {
      if (!text.trim() || pics.adding) return
      void act(async () => {
        await checkAsk(r.id, { verdict: 'changes', feedback: text, screenshot: !!urls.length && shoot, ...(pics.images.length ? { images: pics.payload() } : {}) })
        setChanging(false)
      })
    }
    const head = pending
      ? ''
      : r.state === 'dismissed'
        ? 'Dismissed'
        : check?.verdict === 'good'
          ? stage === 'try' || stage === 'live' || check.via === 'studio'
            ? 'Looks good'
            : 'OK'
          : check?.verdict === 'changes'
            ? check.cleared
              ? 'Changes made'
              : 'Changes requested'
            : 'Done'
    return (
      <div ref={ref} data-ask={r.id} className={`ask-card ready ${r.state}${check?.verdict === 'changes' && !check.cleared ? ' changes' : ''}${flash ? ' flash' : ''}`}>
        <div className="ask-card-head">
          <CardDismissSlot />
          <span className="ask-card-icon">✓</span>
          <span className="ask-card-who" title="The project and thread">
            {projectName ? `${projectName} · ` : ''}
            {r.thread}
          </span>
          {/* Where it stands stays whole; a long thread name shortens instead. */}
          <span className="ask-card-stage">· {view.stage.label}</span>
          {head && <span className="ask-card-state">{head}</span>}
        </div>
        <CompletedRequest key={r.id} text={r.submittedRequest?.text} />
        <div className="ask-card-question">
          <LinkedText text={view.changed} projectId={r.projectId} onNotice={setOpenNotice} />
        </div>
        {(view.check || view.impact) && (
          <div className="ask-card-ready-lines">
            {view.check && (
              <div className="ask-card-ready-line">
                <span className="ask-card-ready-label">What to check</span>
                <span>
                  <LinkedText text={view.check} projectId={r.projectId} onNotice={setOpenNotice} />
                </span>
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
        {doneCheck && <DoneCheckLines check={doneCheck} />}
        {view.mixed && <div className="ask-card-summary ask-card-visual-mixed">{view.mixed}</div>}
        {/* The one plain sentence on what you can do now (src/shared/readyState.ts). */}
        {pending && view.stage.note && <div className="ask-card-summary ask-card-ready-note">{view.stage.note}</div>}
        {!!outputs?.files.length && (pending || changesRequested(r)) && <CardFilesList askId={r.id} projectId={r.projectId} outputs={outputs} />}
        {pending ? (
          <>
            <div className="row ask-card-ready-actions">
              {(stage === 'try' || stage === 'live') && (
                <>
                  {visual && (
                    <button
                      type="button"
                      className={compareMissing ? undefined : 'primary'}
                      data-testid="ready-compare"
                      disabled={busy || !!compareMissing}
                      title={
                        compareMissing
                          ? `${COMPARE_MISSING} ${compareMissing}`
                          : visual.review === 'pages'
                            ? 'See each changed page before and after, side by side, with the changed words highlighted (only this thread’s own changes)'
                            : 'Open the app’s before-and-after review in App Studio (only this thread’s own changes)'
                      }
                      onClick={() => void compare()}
                    >
                      Compare before &amp; after
                    </button>
                  )}
                  {!visual && pageFirst && <OpenInBrowserButton urls={urls} projectId={r.projectId} primary onNotice={setOpenNotice} />}
                  <button type="button" disabled={busy} title="It needs more work: tell the thread what to change" onClick={() => setChanging(!changing)}>
                    Needs changes
                  </button>
                  <button
                    type="button"
                    className={visual || pageFirst ? undefined : 'primary'}
                    disabled={busy}
                    title="You've tried it and it's right: marks it verified (until it's committed) and tells the thread"
                    onClick={looksGood}
                  >
                    Looks good
                  </button>
                </>
              )}
              {(stage === 'restart' || stage === 'later') && (
                <>
                  <button type="button" disabled={busy} title="It needs more work: tell the thread what to change" onClick={() => setChanging(!changing)}>
                    Needs changes
                  </button>
                  {stage === 'restart' && (
                    <button
                      type="button"
                      disabled={busy}
                      title="Keep this card for later: it comes back after the next Restart & update, when you can try it"
                      onClick={() => act(() => laterAsk(r.id))}
                    >
                      Check after restart
                    </button>
                  )}
                  <button type="button" className="primary" disabled={busy} title="Open Restart & update, to run Evani.App with this change" onClick={openRestartAnyway}>
                    Restart &amp; update now
                  </button>
                </>
              )}
              {stage === 'behind' && (
                <>
                  <button type="button" disabled={busy} title="It needs more work: tell the thread what to change" onClick={() => setChanging(!changing)}>
                    Needs changes
                  </button>
                  <button type="button" className="primary" disabled={busy} title="Fine by you: marks it done (until it's committed) and closes this card" onClick={looksGood}>
                    OK
                  </button>
                </>
              )}
            </div>
            {visual && compareMissing && (stage === 'try' || stage === 'live') && (
              <div className="muted small ask-card-note" role="status" data-testid="ready-compare-missing" title={compareMissing}>
                {COMPARE_MISSING}
              </div>
            )}
            {visual && inlineCompare && !compareMissing && (stage === 'try' || stage === 'live') && (
              <InlineCompare target={inlineCompare} onClose={() => setInlineCompare(null)} />
            )}
            {changing && (
              <form
                className="ask-card-answer ask-card-changes"
                onSubmit={(e) => {
                  e.preventDefault()
                  sendChanges()
                }}
              >
                <ImageBox attach={pics}>
                <Dictate projectId={r.projectId}>
                  <textarea
                    data-slash={r.projectId}
                    rows={3}
                    value={text}
                    maxLength={ASK_LIMITS.answer}
                    autoFocus
                    placeholder="What doesn't look right, or what should change?"
                    onPaste={pics.onPaste}
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && text.trim()) {
                        e.preventDefault()
                        sendChanges()
                      }
                    }}
                  />
                </Dictate>
                </ImageBox>
                <div className="row">
                  <ImagePickButton attach={pics} />
                  {urls.length ? (
                    <label className="ask-card-shot small" title="A picture of the project's Browser tab goes with your words, if it shows this page">
                      <input type="checkbox" checked={shoot} onChange={(e) => setShoot(e.target.checked)} />
                      Attach a screenshot of the Browser tab
                    </label>
                  ) : (
                    <span className="spacer" />
                  )}
                  <button type="button" disabled={busy} onClick={() => setChanging(false)}>
                    Cancel
                  </button>
                  <button type="submit" className="primary" disabled={busy || !text.trim() || pics.adding} title="Sent to the thread word for word, with any pictures; it picks the work up again">
                    Send
                  </button>
                </div>
              </form>
            )}
            <div className="row ask-card-ready-actions">
              <button type="button" title="Show this thread in Threads" onClick={openThread}>
                Open thread
              </button>
              {buttons.includes('browser') && !pageFirst && <OpenInBrowserButton urls={urls} projectId={r.projectId} primary={false} onNotice={setOpenNotice} />}
              {buttons.includes('studio') && r.studioApp && visual?.review !== 'studio' && (
                <button
                  type="button"
                  title={`Compare ${r.studioApp.name}'s live version with these changes, side by side`}
                  onClick={() => void openCardStudioReview(r.projectId, r.studioApp!.id).then(setOpenNotice, (e) => setOpenNotice({ tone: 'stuck', message: errorText(e) }))}
                >
                  Open in App Studio
                </button>
              )}
              <button
                type="button"
                title="Open the Git tab"
                onClick={openGitTab}
              >
                Open Git tab
              </button>
              {needsUpdate && (
                <button type="button" className="text-button" disabled={busy} title="Fine by you without trying it: marks it verified (until it's committed) and closes this card" onClick={looksGood}>
                  Approve without trying
                </button>
              )}
              <button type="button" className="card-inline-dismiss" disabled={busy} title="Close this card without answering" onClick={() => act(() => dismissAsk(r.id))}>
                Dismiss
              </button>
            </div>
          </>
        ) : check ? (
          <div className="ask-card-result">
            {check.verdict === 'good' ? (
              stage === 'try' || stage === 'live' || check.via === 'studio' ? (
                <>You checked it: it looks good. Marked verified.</>
              ) : (
                <>You said it's fine. Marked verified.</>
              )
            ) : (
              <>
                <strong>Sent:</strong> {firstWords(check.feedback ?? '', 12)}
                {check.screenshot && <span className="muted"> (with a screenshot of the Browser tab)</span>}
              </>
            )}
            {check.noShot && <div className="muted small">{check.noShot}</div>}
            {delivered(r) && <div className="muted small">{delivered(r)}</div>}
            {check.verdict === 'changes' && (
              <div className="muted small">
                {check.cleared ? 'The thread finished again; its new card shows what changed.' : 'Waiting for the thread to make the changes.'}
              </div>
            )}
          </div>
        ) : (
          r.state === 'resolved' && <div className="ask-card-result muted small">{r.resolvedWhy || 'Sorted elsewhere.'}</div>
        )}
        {error && <div className="error-line">{error}</div>}
        <CardNoticeLine notice={openNotice} onChange={setOpenNotice} />
        {check?.verdict === 'changes' && firstWords(check.feedback ?? '', 12) !== (check.feedback ?? '').replace(/\s+/g, ' ').trim() && (
          <details className="ask-card-original">
            <summary>What you sent</summary>
            <div className="ask-card-context">{check.feedback}</div>
          </details>
        )}
        {(!!view.details.length || !!doneCheck?.details?.length || !!tucked?.files.length) && (
          <details className="ask-card-original">
            <summary>Details</summary>
            {view.details.map((line, i) => (
              <div key={i} className="ask-card-context">
                {line}
              </div>
            ))}
            {doneCheck?.details?.map((line, i) => <div key={`check-${i}`} className="ask-card-context">{line}</div>)}
            {!!tucked?.files.length && <CardFilesList askId={`${r.id}-details`} projectId={r.projectId} outputs={tucked} title="Files it changed or made" />}
          </details>
        )}
        {r.original.context && (
          <details className="ask-card-original">
            <summary>Its report</summary>
            <div className="ask-card-context">{r.original.context}</div>
          </details>
        )}
        {commentBox()}
      </div>
    )
  }

  // An agent wants to put a page on claude.ai (Claude Code's Artifact tool): what, and Publish / Don't publish.
  if (source === 'publish' && r.publish) return <PublishAsk r={r} projectName={projectName} flash={flash} cardRef={ref} readOnly={readOnly} />
  // Claude wants to put a folder of the project in the Evani library: what, and Publish / Not now.
  if (source === 'evani' && r.evani && !r.fyi) return <EvaniPublishAsk r={r} projectName={projectName} flash={flash} cardRef={ref} readOnly={readOnly} />

  // Claude drafted a post for the project's X account: the text as it would go out, Approve / Edit / Reject.
  if (source === 'xpost' && r.xpost) {
    const where = r.xpost.handle ? `@${r.xpost.handle}` : 'X'
    return (
      <div ref={ref} data-ask={r.id} className={`ask-card xpost ${r.state}${flash ? ' flash' : ''}`}>
        <div className="ask-card-head">
          <CardDismissSlot />
          <span className="ask-card-icon">𝕏</span>
          <span className="ask-card-who" title="The project and its X account">
            {projectName ? `${projectName} · ` : ''}
            {r.xpost.kind === 'reply' ? `Post this reply as ${where}?` : `Post this to ${where}?`}
          </span>
          {!pending && <span className="ask-card-state">{r.state === 'resolved' ? 'Done' : stateLabel}</span>}
        </div>
        {pending ? (
          <>
            <XPostReview projectId={r.projectId} card={r.xpost} mode="pending" />
            <div className="row">
              <span className="muted small ask-card-note">{askNote(r)}</span>
              <span className="spacer" />
              <button type="button" className="text-button" onClick={() => openXTab(r.projectId)}>
                Open X tab
              </button>
            </div>
          </>
        ) : (
          <XPostOutcome projectId={r.projectId} postId={r.xpost.postId} text={r.xpost.text} why={r.resolvedWhy || (r.answer ? `You chose: ${r.answer}` : undefined)} />
        )}
        {error && <div className="error-line">{error}</div>}
        <CardNoticeLine notice={openNotice} onChange={setOpenNotice} />
        {commentBox()}
      </div>
    )
  }

  // X needs you to finish signing in (a code, a puzzle, a check, or no saved login).
  if (source === 'xlogin') {
    return (
      <div ref={ref} data-ask={r.id} className={`ask-card ${r.state}${flash ? ' flash' : ''}`}>
        <div className="ask-card-head">
          <CardDismissSlot />
          <span className="ask-card-icon">𝕏</span>
          <span className="ask-card-who">
            {projectName ? `${projectName} · ` : ''}X needs you
          </span>
          {!pending && <span className="ask-card-state">{r.state === 'resolved' ? 'Done' : stateLabel}</span>}
        </div>
        <div className="ask-card-question">{r.question}</div>
        <div className="ask-card-summary">{r.original.reason}</div>
        {pending ? (
          <div className="row">
            <span className="muted small ask-card-note">{askNote(r)}</span>
            <button type="button" className="card-inline-dismiss" disabled={busy} onClick={() => act(() => dismissAsk(r.id))}>
              Dismiss
            </button>
            <button type="button" className="primary" onClick={() => openXTab(r.projectId)}>
              Open X tab
            </button>
          </div>
        ) : (
          r.state === 'resolved' && <div className="ask-card-result muted small">{r.resolvedWhy || 'Sorted elsewhere.'}</div>
        )}
        {error && <div className="error-line">{error}</div>}
        <CardNoticeLine notice={openNotice} onChange={setOpenNotice} />
        {commentBox({ label: 'Send and dismiss', run: () => dismissAsk(r.id) })}
      </div>
    )
  }

  // A helper asks to use a paid Evani model (ModelUseCard.tsx): each choice with its estimate next to your
  // balance; Approve is off while the credits don't cover it. The real-cost heads-up is a plain one (below).
  if (source === 'modeluse' && r.modelUse && !r.fyi) {
    const card = r.modelUse
    return (
      <div ref={ref} data-ask={r.id} className={`ask-card ${r.state}${flash ? ' flash' : ''}`}>
        <div className="ask-card-head">
          <CardDismissSlot />
          <span className="ask-card-icon">?</span>
          <span className="ask-card-who">
            {projectName ? `${projectName} · ` : ''}
            {r.thread} needs you
          </span>
          {stateLabel && <span className="ask-card-state">{stateLabel}</span>}
        </div>
        <div className="ask-card-question">{r.question}</div>
        <div className="ask-card-summary">{r.summary}</div>
        <ModelUseCard
          card={card}
          pending={pending && !readOnly}
          busy={busy}
          pressedClass={(i) => pressClass(pressed, i)}
          onApprove={(i) => act(() => answerAsk(r.id, { option: i }), i)}
          onDeny={() => act(() => answerAsk(r.id, { option: card.options.length }), card.options.length)}
        />
        {pending && <div className="muted small ask-card-note">{askNote(r)}</div>}
        {!pending && r.state !== 'dismissed' && <div className="ask-card-result muted small">{r.answer || r.resolvedWhy || stateLabel}</div>}
        {error && <div className="error-line">{error}</div>}
        <CardNoticeLine notice={openNotice} onChange={setOpenNotice} />
      </div>
    )
  }

  // A job asks for owner-approved admin work (AdminJobCard.tsx): Evani.App's own words, the job's plan quoted as its
  // own, the code the phone shows too. Option 0 is "Yes, for this job", option 1 "No, carry on without admin".
  if (source === 'adminjob' && r.adminJob) {
    const card = r.adminJob
    return (
      <div ref={ref} data-ask={r.id} className={`ask-card ${r.state}${flash ? ' flash' : ''}`}>
        <div className="ask-card-head">
          <CardDismissSlot />
          <span className="ask-card-icon">?</span>
          <span className="ask-card-who">
            {projectName ? `${projectName} · ` : ''}
            {r.thread} needs you
          </span>
          {stateLabel && <span className="ask-card-state">{stateLabel}</span>}
        </div>
        <div className="ask-card-question">{r.question}</div>
        <AdminJobCard
          card={card}
          pending={pending && !readOnly}
          busy={busy}
          pressedClass={(i) => pressClass(pressed, i)}
          onYes={() => act(() => answerAsk(r.id, { option: 0 }), 0)}
          onNo={() => act(() => answerAsk(r.id, { option: 1 }), 1)}
        />
        {pending && <div className="muted small ask-card-note">{askNote(r)}</div>}
        {!pending && r.state !== 'dismissed' && <div className="ask-card-result muted small">{r.answer || r.resolvedWhy || stateLabel}</div>}
        {error && <div className="error-line">{error}</div>}
        <CardNoticeLine notice={openNotice} onChange={setOpenNotice} />
      </div>
    )
  }

  // A test device that needs you, or an App Studio build that ended: a heads-up (nothing waits) or a short ask.
  // Also the Evani library's heads-up after your Publish click: published, or why not.
  // QQloop's quality review: what was expected, what was found, the gaps, pass or not yet.
  if (
    source === 'device' ||
    source === 'build' ||
    source === 'failed' ||
    source === 'reset' ||
    source === 'resource' ||
    source === 'qqloop' ||
    source === 'qqreview' ||
    source === 'restart' ||
    source === 'lookguard' ||
    source === 'tabaccess' ||
    source === 'browsersite' ||
    (source === 'modeluse' && r.fyi) ||
    (source === 'evani' && r.fyi)
  ) {
    const picks = recommendationOf(r)
    const headsUp = !!r.fyi
    const described = source === 'qqreview' && r.original.optionDescriptions?.length === r.options?.length ? r.original.optionDescriptions : undefined
    const qq = source === 'qqloop' ? r.qqReview : undefined
    const kit = source === 'qqloop' ? r.kitReview : undefined
    const mark =
      source === 'evani'
        ? /^Couldn/.test(r.original.question)
          ? '!'
          : '✓'
        : kit
          ? '✓'
          : source === 'build' || qq
          ? qq
            ? qq.verdict === 'pass'
              ? '✓'
              : headsUp
                ? '↻'
                : '?'
            : headsUp
              ? '✓'
              : '!'
          : r.options?.length
            ? '?'
            : '!'
    return (
      <div ref={ref} data-ask={r.id} className={`ask-card ${r.state}${headsUp ? ' heads-up' : ''}${flash ? ' flash' : ''}`}>
        <div className="ask-card-head">
          <CardDismissSlot />
          <span className="ask-card-icon">{mark}</span>
          {/* The thread's name as one clean line cut at a word (a reply quote never shown raw), and "needs you" in its own
              place after it, never run on (src/shared/cardThreadLabel.ts; owner, 15 Nov 2026). */}
          <span className="ask-card-who" title={cardHeaderLabel(r) ? `${projectName ? `${projectName} · ` : ''}${cardThreadLabel(cardHeaderLabel(r), 400)}` : undefined}>
            {projectName ? `${projectName} · ` : ''}
            {cardThreadLabel(cardHeaderLabel(r))}
          </span>
          {!(headsUp || source === 'restart') && <span className="ask-card-stage ask-card-needs">· needs you</span>}
          {r.state === 'dismissed' && <span className="ask-card-state">Dismissed</span>}
        </div>
        <div className="ask-card-question">{r.question}</div>
        {/* ASK-23: what the card is about, when its own words carry a situation. */}
        {cardAboutLine(r) && <div className="ask-card-summary ask-card-about" data-test="ask-about">{cardAboutLine(r)}</div>}
        <div className="ask-card-summary">{r.summary}</div>
        {source === 'restart' && r.restart?.whatsNew && (
          <div className="ask-card-summary" data-test="restart-whats-new">
            <strong>What’s new:</strong> {r.restart.whatsNew}
          </div>
        )}
        {qq && <QQReviewBlock qq={qq} />}
        {r.reviewDetail && <ReviewDetailButton r={r} busy={busy} onChoose={(i) => act(() => answerAsk(r.id, { option: i }), i)} />}
        {kit && <KitReviewCard card={kit} />}
        {source === 'lookguard' && r.lookGuard && <LookGuardBlock card={r.lookGuard} pending={pending} />}
        {pending && !!r.options?.length && (
          // A choice that says what it does (a review card's original.optionDescriptions): one plain line under its name.
          <div className={`ask-card-options${described ? ' question-options' : ''}`} data-test={described ? 'ask-described-options' : undefined}>
            {r.options.map((label, i) => (
              <button key={i} disabled={busy} title={described?.[i]} className={[picks?.index === i ? 'recommended' : '', pressClass(pressed, i)].filter(Boolean).join(' ') || undefined} onClick={() => act(() => answerAsk(r.id, { option: i }), i)}>
                {described ? (
                  <QuestionOptionText label={label} originalLabel={r.original.options?.[i]} description={described[i]} recommended={picks?.index === i} />
                ) : (
                  <>
                    {label}
                    {picks?.index === i && <span className="rec-badge">Recommended</span>}
                  </>
                )}
              </button>
            ))}
          </div>
        )}
        {pending && picks?.why && (
          <div className="rec-why">
            <strong>Recommended:</strong> {picks.why}
          </div>
        )}
        {(pending || (headsUp && r.state === 'resolved' && !readOnly)) && (
          <div className="row">
            <span className="muted small ask-card-note">{askNote(r)}</span>
            {!(pending && !askCanDismiss(r)) && (
              <button type="button" className="card-inline-dismiss" disabled={busy} title={headsUp ? 'Clear this' : 'Close this without answering'} onClick={() => act(() => dismissAsk(r.id))}>
                Dismiss
              </button>
            )}
            {source === 'build' && (
              <button type="button" className="primary" title="Open App Studio for this app" onClick={() => void openCardStudioReview(r.projectId, r.studioApp?.id).then(setOpenNotice, (e) => setOpenNotice({ tone: 'stuck', message: errorText(e) }))}>
                Open in App Studio
              </button>
            )}
          </div>
        )}
        {r.state === 'resolved' && !headsUp && <div className="ask-card-result muted small">{r.resolvedWhy || 'Sorted.'}</div>}
        {(source === 'restart' || source === 'tabaccess' || source === 'browsersite') && r.state === 'answered' && r.answer && (
          <div className="ask-card-result muted small">{r.answeredOn === 'phone' ? `Chosen on your phone: “${r.answer}”.` : `You chose “${r.answer}”.`}</div>
        )}
        {error && <div className="error-line">{error}</div>}
        <CardNoticeLine notice={openNotice} onChange={setOpenNotice} />
        {source !== 'lookguard' && source !== 'tabaccess' && source !== 'browsersite' && commentBox(pending && source !== 'restart' && askCanDismiss(r) ? { label: 'Send and dismiss', run: () => dismissAsk(r.id) } : undefined)}
        {!!r.original.context && (
          <details className="ask-card-original">
            <summary>Details</summary>
            <div className="ask-card-context">{r.original.context}</div>
          </details>
        )}
      </div>
    )
  }

  // An agent added an email account or domain to Mail: its password or token goes in a
  // secure field here, straight to the main process (MailSetupEntry.tsx), never the chat.
  if (source === 'mail' && r.mail) {
    return (
      <div ref={ref} data-ask={r.id} data-test="mail-setup-card" className={`ask-card ${r.state}${flash ? ' flash' : ''}`}>
        <div className="ask-card-head">
          <CardDismissSlot />
          <span className="ask-card-icon">✉</span>
          <span className="ask-card-who">{projectName ? `${projectName} · ` : ''}Evani.Mail needs you</span>
          {!pending && <span className="ask-card-state">{r.state === 'resolved' ? 'Done' : stateLabel}</span>}
        </div>
        <div className="ask-card-question">{r.question}</div>
        <div className="ask-card-summary">{r.original.reason}</div>
        {pending ? (
          <>
            <MailSetupEntry projectId={r.projectId} setup={r.mail} />
            <div className="row">
              <span className="muted small ask-card-note">
                {r.mail.kind === 'domain' ? 'It waits under Domains in the Evani.Mail tab until it connects.' : 'It stays in the Evani.Mail tab as “needs sign-in” until it connects.'}
              </span>
              <button type="button" className="card-inline-dismiss" disabled={busy} title="Close this card; you can finish it later in the Evani.Mail tab" onClick={() => act(() => dismissAsk(r.id))}>
                Dismiss
              </button>
            </div>
          </>
        ) : (
          r.state === 'resolved' && <div className="ask-card-result muted small">{r.resolvedWhy || 'Sorted.'}</div>
        )}
        {error && <div className="error-line">{error}</div>}
        <CardNoticeLine notice={openNotice} onChange={setOpenNotice} />
        {commentBox(pending ? { label: 'Send and dismiss', run: () => dismissAsk(r.id) } : undefined)}
      </div>
    )
  }

  // A web address in the question (or a dev server in its words): open it in the Browser tab.
  const decision = decisionCardView(r)
  const askUrls = browserUrls([r.question, r.summary, r.original.question, r.original.reason], [r.original.context])
  // The suggested option, if there is one (Evani.App's own permission and publish cards too:
  // src/shared/cardSuggest.ts): marked, not chosen.
  const recommended = recommendationOf(r)
  const recommendedAll = decision?.recommendations ?? recommendationsOf(r)
  const isRec = (i: number) => recommendedAll.some((x) => x.index === i)
  // Only questions and review questions get option rows; other card kinds keep their layout.
  const stackedOptions = ['ask', 'question', 'report', 'qqloop', 'qqreview'].includes(source)
  // A multi question (ask_user multi): tick boxes and one Submit. Any other keeps one click per option.
  const multi = !!r.multi && !r.choicesOnly && (r.options?.length ?? 0) >= 2
  const optionCount = r.options?.length ?? 0
  // Nothing is ticked for you on a decision card (ASK-03): the recommendation is only its tag.
  const ticksNow = (ticks ?? (decision ? [] : recommendationsOf(r).map((x) => x.index))).filter((i) => i < optionCount).sort((a, b) => a - b)
  // A decision card (an agent's question, a report's decision, Evani.App's own fallback card): one radio per choice, a
  // highlighted picked row, and a send button that names the chosen action (decisionAction.ts choiceButton).
  const radios = !!decision && !multi && optionCount > 0
  const own = text.trim()
  const pickedChoice = radios && choice !== null && choice < optionCount ? choice : null
  // One answer (src/shared/cardAnswer.ts): your words clear the picked choice, a picked choice clears your words.
  const typeOwn = (value: string) => {
    const next = typeAnswer({ choice, text }, value)
    setText(next.text)
    if (next.choice !== choice) setChoice(next.choice)
  }
  const pickChoice = (i: number) => {
    const next = pickAnswer({ choice, text }, i)
    setText(next.text)
    setChoice(next.choice)
  }
  const sendWord = own
    ? radios ? SEND_MY_ANSWER : 'Send answer'
    : pickedChoice !== null
      ? choiceButton({ question: r.original.question, options: r.original.options?.length ? r.original.options : r.options, optionButtons: r.original.optionButtons }, pickedChoice)
      : radios ? PICK_FIRST : 'Send answer'
  const decisionAnswer = answerPayload({ choice: pickedChoice, text }, optionCount)
  const canSend = !busy && !pics.adding && !!decisionAnswer
  const sendDecision = () => {
    if (!canSend || !decisionAnswer) return
    // Only your words, or only the choice: never the two together.
    if ('option' in decisionAnswer) void act(() => answerAsk(r.id, withPics(decisionAnswer)), decisionAnswer.option)
    else void act(() => answerAsk(r.id, withPics(decisionAnswer)))
  }
  // Open thread: a quiet link on a helper's card (its report, or its own question).
  const canOpenThread = source === 'report' || (source === 'ask' && r.agentId !== 'orchestrator')
  const toggleTick = (i: number) => setTicks(ticksNow.includes(i) ? ticksNow.filter((x) => x !== i) : [...ticksNow, i])
  const submitWord = ticksNow.length === 1 ? 'Send 1 answer' : `Send ${ticksNow.length} answers`
  return (
    <div ref={ref} data-ask={r.id} className={`ask-card ${r.state}${decision ? ' decision-card' : ''}${flash ? ' flash' : ''}`}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">?</span>
        <span className="ask-card-who" title={`The project and thread asking: ${projectName ? `${projectName} · ` : ''}${cardThreadLabel(cardHeaderLabel(r), 400)}`}>
          {projectName ? `${projectName} · ` : ''}
          {cardThreadLabel(cardHeaderLabel(r))}
        </span>
        {!decision && <span className="ask-card-stage ask-card-needs">· needs you</span>}
        {/* The one strong yellow on a decision card: its status while it waits for you. */}
        {pending && decision && <span className="ask-card-status" data-test="needs-answer">Needs your answer</span>}
        {!pending && <span className="ask-card-state">{r.auto && !r.auto.followUp ? (r.auto.tess ? 'Decided by EVANI AI' : 'Decided for you') : stateLabel}</span>}
      </div>
      <div className="ask-card-question">
        <LinkedText text={decision?.question ?? r.question} projectId={r.projectId} />
      </div>
      {/* ASK-23: what the card is about (which job, what was happening), before why it asks. */}
      {(decision ? decision.about : cardAboutLine(r)) && (
        <div className="ask-card-summary ask-card-about" data-test="ask-about">
          <LinkedText text={decision ? decision.about : cardAboutLine(r)} projectId={r.projectId} />
        </div>
      )}
      <div className="ask-card-summary">
        <LinkedText text={decision?.summary ?? r.summary} projectId={r.projectId} />
      </div>
      {decision?.notices.map((notice, i) => <div key={i} className="ask-card-summary">{notice}</div>)}
      {/* ASK-22: an update or deploy approval says what changes, with its before and after in the chat's own viewer. */}
      {r.change && <CardChangeView projectId={r.projectId} change={r.change} />}
      {/* Decided while you were away ("I'm away", AwayControls.tsx): what was chosen and why. */}
      {r.auto && <AwayDecision r={r} />}
      {/* EVANI AI couldn't decide it while you were away (src/shared/tessDecides.ts): it waits for you. */}
      {pending && !r.auto && r.tessHeld && (
        <div className="muted small ask-card-tess-held" data-test="tess-held">
          EVANI AI didn’t decide this one while you were away ({r.tessHeld.why}), so it waits for you.
        </div>
      )}
      {!decision && !!r.outputs?.files.length && pending && <CardFilesList askId={r.id} projectId={r.projectId} outputs={r.outputs} />}

      {pending ? (
        <>
          {/* ASK-19: what the owner must read to choose, opened in Evani.App for as long as the card is open. */}
          {r.reading && (
            <div className="ask-card-reading" data-test="ask-reading">
              <CardReadingButton askId={r.id} projectId={r.projectId} reading={r.reading} />
            </div>
          )}
          {(!!askUrls.length || (source === 'studio' && r.studioApp)) && (
            <div className="row ask-card-ready-actions">
              {!!askUrls.length && <OpenInBrowserButton urls={askUrls} projectId={r.projectId} primary={false} onNotice={setOpenNotice} />}
              {/* An App Studio review waiting for your OK: both versions side by side there. */}
              {source === 'studio' && r.studioApp && (
                <button type="button" className="primary" title={`See ${r.studioApp.name}'s old and new versions side by side`} onClick={() => void openCardStudioReview(r.projectId, r.studioApp!.id).then(setOpenNotice, (e) => setOpenNotice({ tone: 'stuck', message: errorText(e) }))}>
                  Open in App Studio
                </button>
              )}
            </div>
          )}
          {!!r.options?.length && multi && (
            <>
              {stackedOptions && <div className="muted small">Choose all that apply, then send your answers.</div>}
              <div className={`ask-card-options multi${stackedOptions ? ' question-options' : ''}`} data-test="ask-multi">
                {r.options.map((label, i) => (
                  <label key={i} className={`ask-tick-option${isRec(i) ? ' recommended' : ''}${ticksNow.includes(i) ? ' ticked' : ''}`} title={decision?.choices[i]?.label ?? r.original.options?.[i]}>
                    <input type="checkbox" checked={ticksNow.includes(i)} disabled={busy} onChange={() => toggleTick(i)} aria-label={`Option ${i + 1}: ${decision?.choices[i]?.label ?? label}`} />
                    <span className="ask-tick-n">{i + 1}.</span>
                    {stackedOptions ? <QuestionOptionText label={decision?.choices[i]?.label ?? label} originalLabel={decision ? undefined : r.original.options?.[i]} description={decision?.choices[i]?.description} recommended={isRec(i)} why={recommendedAll.find((x) => x.index === i)?.why} /> : <span>
                      {label}
                      {isRec(i) && <span className="rec-badge">Recommended</span>}
                    </span>}
                  </label>
                ))}
              </div>
              {/* What the ticked options add up to against what's needed (the "make room" card). */}
              {r.tally && <TallyLine tally={r.tally} ticks={ticksNow} />}
              <div className="row">
                <button
                  type="button"
                  className="primary"
                  data-test="ask-submit-ticks"
                  disabled={busy || ticksNow.length === 0}
                  title="Send exactly the options you ticked"
                  onClick={() => act(() => answerAsk(r.id, withPics({ options: ticksNow, ...(text.trim() ? { text } : {}) })))}
                >
                  {ticksNow.length === 0 ? 'Tick at least one' : submitWord}
                </button>
                <span className="muted small">Tick any of them, or none of them and write your own answer below.</span>
              </div>
            </>
          )}
          {radios && (
            <div className="ask-card-options question-options decision-options" role="radiogroup" aria-label="Choices" data-test="ask-choices">
              {r.options!.map((label, i) => (
                <label
                  key={i}
                  className={['ask-radio-option', pickedChoice === i ? 'selected' : '', pressClass(pressed, i)].filter(Boolean).join(' ')}
                  title={decision!.choices[i]?.label ?? label}
                  data-test="ask-choice"
                >
                  <input
                    type="radio"
                    name={`ask-choice-${r.id}`}
                    value={i}
                    checked={pickedChoice === i}
                    disabled={busy}
                    onChange={() => pickChoice(i)}
                    aria-label={`${decision!.choices[i]?.label ?? label}${isRec(i) ? ' (recommended)' : ''}`}
                  />
                  <QuestionOptionText label={decision!.choices[i]?.label ?? label} description={decision!.choices[i]?.description} recommended={isRec(i)} why={recommendedAll.find((x) => x.index === i)?.why} />
                </label>
              ))}
            </div>
          )}
          {!!r.options?.length && !multi && !radios && (
            <div className={`ask-card-options${stackedOptions ? ' question-options' : ''}`}>
              {r.options.map((label, i) => (
                <button
                  key={i}
                  disabled={busy}
                  className={[isRec(i) ? 'recommended' : '', pressClass(pressed, i)].filter(Boolean).join(' ') || undefined}
                  title={decision?.choices[i]?.label ?? r.original.options?.[i]}
                  onClick={() => act(() => answerAsk(r.id, withPics({ option: i })), i)}
                >
                  {stackedOptions ? <QuestionOptionText label={decision?.choices[i]?.label ?? label} originalLabel={decision ? undefined : r.original.options?.[i]} description={decision?.choices[i]?.description} recommended={isRec(i)} why={recommendedAll.find((x) => x.index === i)?.why} /> : <>
                    {label}
                    {isRec(i) && <span className="rec-badge">Recommended</span>}
                  </>}
                </button>
              ))}
            </div>
          )}
          {!stackedOptions && (recommendedAll.length > 1 ? (
            recommendedAll.some((x) => x.why) && (
              <div className="rec-why">
                {recommendedAll.map((x) => (
                  <div key={x.index}>
                    <strong>Recommended {x.index + 1}:</strong> {x.why ?? 'Recommended too.'}
                  </div>
                ))}
              </div>
            )
          ) : (
            recommended?.why && (
              <div className="rec-why">
                <strong>Recommended:</strong> {recommended.why}
              </div>
            )
          ))}
          {decision ? (
            <form
              className="ask-card-answer decision-answer"
              onSubmit={(e) => {
                e.preventDefault()
                sendDecision()
              }}
            >
              {/* Your own words: behind a quiet link when there are choices; the only way to answer when there are none. */}
              {!r.choicesOnly && (ownOpen || !optionCount) && (
                <ImageBox attach={pics}>
                <Dictate>
                  <textarea
                    data-slash={r.projectId}
                    rows={2}
                    value={text}
                    maxLength={ASK_LIMITS.answer}
                    placeholder={optionCount ? 'Your own answer (instead of a choice)…' : 'Your answer…'}
                    onPaste={pics.onPaste}
                    onChange={(e) => typeOwn(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && own && canSend) {
                        e.preventDefault()
                        sendDecision()
                      }
                    }}
                  />
                </Dictate>
                </ImageBox>
              )}
              <div className="row decision-actions">
                <span className="decision-links">
                  {canOpenThread && (
                    <button type="button" className="link-button ask-quiet-link" title="Show this thread in Threads" onClick={openThread}>
                      Open thread
                    </button>
                  )}
                  {!r.choicesOnly && optionCount > 0 && !ownOpen && (
                    <button type="button" className="link-button ask-quiet-link" data-test="ask-own-answer" title="Answer in your own words instead" onClick={() => setOwnOpen(true)}>
                      Write your own answer
                    </button>
                  )}
                  {!r.choicesOnly && (ownOpen || !optionCount) && <ImagePickButton attach={pics} />}
                </span>
                <span className="decision-buttons">
                  {askCanDismiss(r) && (
                    <button type="button" className="card-inline-dismiss" disabled={busy} title="Close this without answering" onClick={() => act(() => dismissAsk(r.id))}>
                      Dismiss
                    </button>
                  )}
                  <button type="submit" className="primary" data-test="ask-send" disabled={!canSend} title={pickedChoice === null && !own && radios ? 'Pick one of the choices first' : undefined}>
                    {sendWord}
                  </button>
                </span>
              </div>
              {askNote(r) && <div className="muted small ask-card-note">{askNote(r)}</div>}
            </form>
          ) : r.choicesOnly ? (
            <div className="row">
              <span className="muted small ask-card-note">{askNote(r)}</span>
            </div>
          ) : (
            <form
              className="ask-card-answer"
              onSubmit={(e) => {
                e.preventDefault()
                if (text.trim() && !pics.adding) void act(() => answerAsk(r.id, withPics({ text })))
              }}
            >
              <ImageBox attach={pics}>
              <Dictate>
                <textarea
                  data-slash={r.projectId}
                  rows={2}
                  value={text}
                  maxLength={ASK_LIMITS.answer}
                  placeholder={r.options?.length ? 'Or write your own answer…' : 'Your answer…'}
                  onPaste={pics.onPaste}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && text.trim() && !pics.adding) {
                      e.preventDefault()
                      void act(() => answerAsk(r.id, withPics({ text })))
                    }
                  }}
                />
              </Dictate>
              </ImageBox>
              <div className="row">
                <ImagePickButton attach={pics} />
                <span className="muted small ask-card-note">{askNote(r)}</span>
                {source === 'report' && (
                  <button type="button" title="Show this thread in Threads" onClick={openThread}>
                    Open thread
                  </button>
                )}
                <button type="button" className="card-inline-dismiss" disabled={busy} title="Close this without answering" onClick={() => act(() => dismissAsk(r.id))}>
                  Dismiss
                </button>
                <button type="submit" className="primary" disabled={busy || !text.trim() || pics.adding}>
                  Send answer
                </button>
              </div>
            </form>
          )}
        </>
      ) : r.state === 'resolved' ? (
        <div className="ask-card-result muted small">{r.resolvedWhy || 'Sorted elsewhere.'}</div>
      ) : (
        r.state === 'answered' &&
        !r.auto && (
          <div className="ask-card-result">
            <strong>Your answer:</strong> {r.answer}
            {delivered(r) && <div className="muted small">{delivered(r)}</div>}
          </div>
        )
      )}
      {pending && onPhone() && <ViewOnlyNote />}
      {error && <div className="error-line">{error}</div>}
        <CardNoticeLine notice={openNotice} onChange={setOpenNotice} />
      {!decision && commentBox(
        pending && r.choicesOnly && source === 'permission' && (r.options?.length ?? 0) > 1
          ? { run: () => answerAsk(r.id, { option: 1 }) } // the card's own "Don't allow"
          : pending && !r.choicesOnly
            ? { label: 'Send and dismiss', run: () => dismissAsk(r.id) }
            : undefined
      )}
      <details className="ask-card-original">
        <summary>{decision ? 'Details' : source === 'ask' ? 'What it wrote' : 'Details'}</summary>
        {decision && !!r.outputs?.files.length && <CardFilesList askId={r.id} projectId={r.projectId} outputs={r.outputs} />}
        <div>
          <strong>Question:</strong> {r.original.question}
        </div>
        <div>
          <strong>Why:</strong> {r.original.reason}
        </div>
        <div>
          <strong>If nobody answers:</strong> {r.original.impact}
        </div>
        {!!r.original.options?.length && (
          <div>
            <strong>Options:</strong> {r.original.options.join(' · ')}
          </div>
        )}
        {!!r.original.optionDescriptions?.length && <div><strong>Choice effects:</strong> {r.original.optionDescriptions.join(' · ')}</div>}
        {decision?.detailNotes.map((note, i) => <div key={`n${i}`} data-test="ask-detail-note">{note}</div>)}
        {decision && !!r.options?.length && r.options.length !== (r.original.options?.length ?? 0) && (
          <div><strong>Saved answer wording (unconfirmed):</strong> {r.options.join(' · ')}</div>
        )}
        {r.original.context && (
          <div className="ask-card-context">
            <strong>In its words:</strong> {r.original.context}
          </div>
        )}
        {/* ASK-22: technical detail (changed files or routes, a dry run's result) only here, never on the card's face. */}
        {r.original.details && !r.original.context?.includes(r.original.details) && (
          <div className="ask-card-context" data-test="ask-details-technical">
            <strong>Technical detail:</strong> {r.original.details}
          </div>
        )}
        {r.change && (r.change.before.picture || r.change.after.picture) && (
          <div className="ask-card-context" data-test="ask-details-pictures">
            <strong>Before and after from:</strong> {[r.change.before.picture, r.change.after.picture].filter(Boolean).join(' · ')}
          </div>
        )}
      </details>
    </div>
  )
}

// The "which work should pause to make room" card: what the ticked jobs free against what's needed,
// as you tick (AskRequest.tally, src/main/bundleFallback.ts).
function TallyLine({ tally, ticks }: { tally: NonNullable<AskRequest['tally']>; ticks: number[] }) {
  const fmt = (n: number) => `${Math.round(n * 10) / 10}%`
  const freed = ticks.reduce((sum, i) => sum + (tally.values[i] ?? 0), 0)
  const enough = freed + 1e-9 >= tally.needed
  const line = `Ticked: frees ${fmt(freed)} ${tally.unit}. This job needs ${fmt(tally.needed)} more. ${enough ? 'Enough to start it.' : 'Not enough yet.'}`
  return (
    <div className={`muted small ask-tally${enough ? ' enough' : ''}`} data-test="ask-tally" aria-live="polite" title={line}>
      {line}
    </div>
  )
}

// QQloop's quality review on its card: pass or not yet, the score, and what was expected,
// found and still missing, in the reviewer's plain words.
// A look guard approval (src/main/lookGuard.ts): what would change, when it runs out, and the engine's answer.
function LookGuardBlock({ card, pending }: { card: NonNullable<AskRequest['lookGuard']>; pending: boolean }) {
  const clock = new Date(card.expiry).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return (
    <div className="ask-card-summary" data-test="lookguard-block">
      {card.rows.length > 0 && (
        <ul className="lookguard-rows">
          {card.rows.map((row, i) => (
            <li key={i}>
              {row.text}
              {row.looser && <strong> (looser)</strong>}
            </li>
          ))}
          {!!card.extra && <li className="muted">and {card.extra} more</li>}
        </ul>
      )}
      {pending && <div className="muted small">Runs out at {clock}.</div>}
      {card.outcome && (
        <div className={card.outcome.ok ? 'ask-card-result small' : 'error-line'} data-test="lookguard-outcome">
          {card.outcome.ok ? '✓ ' : ''}
          {card.outcome.text}
        </div>
      )}
    </div>
  )
}

// A review card's button to its full view: every finding, the pictures, and the same choices (ReviewDetailDialog.tsx).
function ReviewDetailButton({ r, busy, onChoose }: { r: AskRequest; busy: boolean; onChoose: (i: number) => void }) {
  const [open, setOpen] = useState(false)
  const detail = r.reviewDetail
  if (!detail) return null
  return (
    <div className="ask-card-detail">
      <button type="button" data-test="review-detail-open" title="Open every finding and the pictures behind this card" onClick={() => setOpen(true)}>
        {qqDetailButtonText(detail)}
      </button>
      {open && <ReviewDetailDialog r={r} detail={detail} busy={busy} onChoose={(i) => { setOpen(false); onChoose(i) }} onClose={() => setOpen(false)} />}
    </div>
  )
}

function QQReviewBlock({ qq }: { qq: NonNullable<AskRequest['qqReview']> }) {
  const list = (title: string, items: string[], cls: string) =>
    items.length ? (
      <div className={`qq-list ${cls}`}>
        <strong>{title}</strong>
        <ul>
          {items.map((x, i) => (
            <li key={i}>{x}</li>
          ))}
        </ul>
      </div>
    ) : null
  return (
    <div className="qq-review" data-test="qq-review">
      <div className="qq-review-head">
        <span className={`qq-verdict ${qq.verdict === 'pass' ? 'pass' : 'not-yet'}`}>{qq.verdict === 'pass' ? 'Pass' : 'Not yet'}</span>
        <span className="muted small">
          Round {qq.round} of {qq.limit}
          {qq.score !== undefined ? ` · score ${qq.score} out of 10` : ''}
        </span>
      </div>
      {list('Expected', qq.expected, 'expected')}
      {list('Found', qq.found, 'found')}
      {list('Gaps', qq.gaps, 'gaps')}
    </div>
  )
}
