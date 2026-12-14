// "Ready to review in App Studio" (or "ready to try in the Browser"): the card
// under the orchestrator's reply when it calls studio_review
// (src/main/appStudioReviewCore.ts). For an app's screens the main button opens
// the before-and-after review in App Studio; for a page, scene or game
// (src/shared/reviewTarget.ts) it's Open in Browser, the working copy in the
// project's Browser tab, with App Studio second. Either way both are there.
// Nothing else happens until you look, decide, and (only after approval, with
// two confirmations) ship.

import type { StudioReviewCard as Card } from '../../../shared/appStudioApps'
import { goToProject } from '../askStore'
import { openStudioReview } from '../appStudioStore'
import { useEffect, useState } from 'react'
import SettledCard from './SettledCard'
import { reviewCardOutcome, type ReviewAppView } from '../../../shared/settledCards'
import { api, errorText } from '../util'
import { openCardStudioReview, type CardNotice } from '../cardOpen'
import CardNoticeLine from './CardNoticeLine'
import { browserUrls } from '../../../shared/cardLinks'
import { reviewCardWords } from '../../../shared/reviewTarget'
import { LinkedText, OpenInBrowserButton, openInProjectBrowser } from './CardLinks'
import { openProjectTab, type TabOpenOutcome } from '../projectTabOpen'
import CardComment from './CardComment'
import { PhoneStudioDecide } from './PhoneStudioDecide'
import { onPhone } from '../onPhone'
import '../ask.css'
import { CardDismissSlot } from './CardDismissSlot'

export async function showStudioReview(projectId: string, appId?: string, reviewId?: string): Promise<TabOpenOutcome> {
  // The project comes on screen and its panel says the tab opened (projectTabOpen.ts), then the review opens in it.
  const outcome = await openProjectTab(projectId, 'studio')
  if (outcome === 'opened') openStudioReview(projectId, { ...(appId ? { appId } : {}), ...(reviewId ? { reviewId } : {}) })
  return outcome
}

// You opened the card's review (it opened, maybe with a note): the card is handled, folds to one line and never comes
// back for the same changes (src/main/appStudioReview.ts markReviewCardHandled; the owner, 2026-11-18).
function markOpened(card: Card, how: 'browser' | 'studio', notice: CardNotice | null): CardNotice | null {
  if (!notice || notice.tone === 'note') void api.studioReviewCardHandled(card.projectId, card.reviewId, how, card.call).catch(() => {})
  return notice
}

// The review's "after" page (the working copy), opened in the project's Browser tab.
function OpenReviewInBrowserButton({ card, primary, onNotice }: { card: Card; primary: boolean; onNotice: (n: CardNotice | null) => void }) {
  const [state, setState] = useState<'idle' | 'starting' | 'failed'>('idle')
  return (
    <button
      type="button"
      className={primary ? 'primary' : undefined}
      disabled={state === 'starting'}
      title={state === 'failed' ? 'The preview didn’t start. Try again, or open it in App Studio to see why.' : 'Open the working copy in the Browser tab'}
      onClick={() => {
        setState('starting')
        onNotice(null)
        api
          .studioReviewAfterUrl(card.projectId, card.reviewId)
          .then((url) => {
            setState('idle')
            return openInProjectBrowser(card.projectId, url).then((n) => {
              markOpened(card, 'browser', n)
              if (n) onNotice(n)
            })
          })
          // Never only a changed label: the card says why it didn't start, in the main process's words.
          .catch((e) => {
            setState('failed')
            onNotice({ tone: 'stuck', message: `The preview didn’t start: ${errorText(e)}` })
          })
      }}
    >
      {state === 'starting' ? 'Starting…' : state === 'failed' ? 'Couldn’t start. Try again' : 'Open in Browser'}
    </button>
  )
}

// The apps and where their reviews stand, per project: what tells a review card it is settled.
const appsCache = new Map<string, ReviewAppView[]>()
function useReviewApps(projectId: string): ReviewAppView[] | null {
  const [apps, setApps] = useState<ReviewAppView[] | null>(appsCache.get(projectId) ?? null)
  useEffect(() => {
    let live = true
    const load = () =>
      api
        .studioApps(projectId)
        .then((list) => {
          appsCache.set(projectId, list)
          if (live) setApps(list)
        })
        .catch(() => {})
    void load()
    const off = api.onStudioAppsChanged((id) => id === projectId && void load())
    return () => {
      live = false
      off?.()
    }
  }, [projectId])
  return apps
}

// Decided (approved, changes requested, rejected) or finished: one dimmed line with Show, no buttons.
export default function StudioReviewCard({ card, apps: given }: { card: Card; apps?: ReviewAppView[] | null }) {
  const fetched = useReviewApps(card.projectId)
  // (The phone can't ask which apps are open: its card stays as it was posted, and App Studio is on the PC.)
  const outcome = reviewCardOutcome(card, given !== undefined ? given : fetched)
  if (!outcome) return <ReviewCardBody card={card} />
  return (
    <SettledCard line={{ who: card.appName, what: 'Review', outcome }}>
      <ReviewCardBody card={card} readOnly />
    </SettledCard>
  )
}

function ReviewCardBody({ card, readOnly = false }: { card: Card; readOnly?: boolean }) {
  const browserFirst = card.primary === 'browser'
  const words = reviewCardWords(browserFirst ? 'browser' : 'studio')
  // An address in the note (e.g. its dev server): open it in the Browser tab too.
  const urls = browserUrls([card.note])
  const phone = onPhone()
  // Open in App Studio says why when it couldn't open (the tab switched off, the project not on screen): never silent.
  const [notice, setNotice] = useState<CardNotice | null>(null)
  return (
    <div className={`ask-card studio-review-card ${readOnly ? 'answered' : 'pending'}`}>
      <div className="ask-card-head">
        <CardDismissSlot />
        <span className="ask-card-icon">⇄</span>
        <span className="ask-card-who">
          <strong>{card.appName}</strong> · {words.ready}
        </span>
      </div>
      <div className="ask-card-summary">
        Before: {card.before} · After: {card.after}
      </div>
      {card.note && (
        <div className="ask-card-question">
          <LinkedText text={card.note} projectId={card.projectId} />
        </div>
      )}
      {!readOnly && phone && <PhoneStudioDecide card={card} />}
      {!readOnly && !phone && (
        <div className="row">
          <span className="muted small ask-card-note">{words.note}</span>
          <OpenInBrowserButton urls={urls} projectId={card.projectId} primary={false} />
          {!browserFirst && <OpenReviewInBrowserButton card={card} primary={false} onNotice={setNotice} />}
          <button
            className={browserFirst ? undefined : 'primary'}
            data-testid="studio-review-open"
            onClick={() => void openCardStudioReview(card.projectId, card.appId, card.reviewId).then((n) => setNotice(markOpened(card, 'studio', n)), (e) => setNotice({ tone: 'stuck', message: errorText(e) }))}
          >
            Open in App Studio
          </button>
          {browserFirst && <OpenReviewInBrowserButton card={card} primary onNotice={setNotice} />}
        </div>
      )}
      {!readOnly && <CardNoticeLine notice={notice} onChange={setNotice} />}
      {!readOnly && <CardComment cardKey={`studio:${card.reviewId}`} projectId={card.projectId} card={{ kind: 'App Studio review', title: `${card.appName} · ${words.ready}` }} />}
    </div>
  )
}
