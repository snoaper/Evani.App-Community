// "Your phone screens are out of date" (shared/relayPage.ts, src/main/remote.ts checkRelayPage): phones on
// Evani's relay load the relay's own copy of the phone page, which Restart & update doesn't refresh.
// - RelayPageWarning: the line in Settings › Evani Remote, for as long as the relay's copy is older.
// - RelayPageNotice (default): once for each out-of-date relay copy, after the update that made it so,
//   in the Update ready card's look (.update-notice.ready), placed like CustomTabsNotice.tsx. OK closes it.
// Both offer "Ask EVANI AI to update them" when Evani.App's own project is here (a message to its chat, queued
// if it's busy); otherwise one plain line saying what to ask. Neither deploys anything.

import { useEffect, useRef, useState } from 'react'
import { RELAY_PAGE_WORDS as W, askUpdateMessage } from '../../../shared/relayPage'
import { PAGES_WORDS as P } from '../../../shared/phonePages'
import type { RemoteView } from '../../../shared/remoteView'
import { api, errorText } from '../util'
import { noticePlace, samePlace, type NoticePlace } from '../noticePlace'
import '../remoteSettings.css'

type Page = NonNullable<RemoteView['relayPage']>

function useAsk(page: Page | null): { ask: (() => Promise<boolean>) | null; asked: boolean; error: string } {
  const [asked, setAsked] = useState(false)
  const [error, setError] = useState('')
  if (!page?.askProjectId) return { ask: null, asked, error }
  const id = page.askProjectId
  return {
    asked,
    error,
    ask: async () => {
      setError('')
      try {
        await api.sendChat(id, askUpdateMessage(page.pcBuild, page.relayBuild), [], 'queue')
        setAsked(true)
        return true
      } catch (e) {
        setError(errorText(e))
        return false
      }
    }
  }
}

// "Update phone screens" with its own Yes/No first (that press is the go-ahead). Never shown when the relay's copy is
// newer than this PC's. When this PC can't update the server: the button is there but off, with one plain line.
// The progress comes through page.pages (the PC pushes a new view as it changes).
function UpdatePages({ page, primary }: { page: Page; primary?: boolean }) {
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState('')
  const pages = page.pages
  if (page.newer || !pages) return null
  const running = pages.phase === 'running'
  const go = () => {
    setAsking(false)
    setError('')
    void api.remoteUpdatePages().catch((e) => setError(errorText(e)))
  }
  return (
    <>
      {asking ? (
        <span className="rpn-confirm" role="group" data-test="update-pages-confirm">
          <span>{P.confirm}</span>
          <button type="button" className="primary small" data-test="update-pages-yes" onClick={go}>
            {P.yes}
          </button>
          <button type="button" className="small" data-test="update-pages-no" onClick={() => setAsking(false)}>
            {P.no}
          </button>
        </span>
      ) : (
        <button type="button" className={primary ? 'primary small' : 'small'} data-test="update-pages" data-remote="update-pages" disabled={!pages.available || running} onClick={() => setAsking(true)}>
          {P.button}
        </button>
      )}
      {pages.line && (running || !pages.available || pages.phase !== 'idle' || pages.relay === 'newer') && (
        <span className="muted" data-test="update-pages-line">
          {pages.line}
        </span>
      )}
      {error && <span className="remote-error">{error}</span>}
    </>
  )
}

export function RelayPageWarning({ page }: { page: Page }) {
  const { ask, asked, error } = useAsk(page)
  const update = !page.newer && !!page.pages
  return (
    <div className="remote-status remote-relay-page small" role="status" data-remote="relay-page">
      <div>
        <span className="remote-dot warn" /> {page.newer ? W.newerSettings : W.settings}
      </div>
      {page.newer ? null : update ? (
        <div>
          <UpdatePages page={page} primary />
        </div>
      ) : asked ? (
        <div className="muted" data-remote="relay-page-asked">
          {W.asked}
        </div>
      ) : ask ? (
        <button type="button" className="small" data-remote="relay-page-ask" onClick={() => void ask()}>
          {W.ask}
        </button>
      ) : (
        <div className="muted" data-remote="relay-page-line">
          {W.askLine}
        </div>
      )}
      {error && <div className="remote-error">{error}</div>}
    </div>
  )
}

export default function RelayPageNotice() {
  const [page, setPage] = useState<Page | null>(null)
  const [spot, setSpot] = useState<NoticePlace | null>(null)
  const [underSettings, setUnderSettings] = useState(false)
  const self = useRef<HTMLDivElement>(null)
  const { ask, error } = useAsk(page)

  useEffect(() => {
    const take = (v: RemoteView) => setPage(v.relayPage?.notice ? v.relayPage : null)
    void api
      .remoteState()
      .then(take)
      .catch(() => {})
    return api.onRemoteUpdate(take)
  }, [])

  // Below the header and tab bar, and under any other update card that is showing (never on top of it).
  // Out of the way while Settings is open: Settings › Evani Remote says the same, and the card would sit on
  // the dialog's header.
  useEffect(() => {
    if (!page) return
    const place = () => {
      const settingsOpen = !!document.querySelector('.settings-modal')
      setUnderSettings((s) => (s === settingsOpen ? s : settingsOpen))
      const next = noticePlace(self.current)
      setSpot((s) => (s && samePlace(s, next) ? s : next))
    }
    place()
    const timer = setInterval(place, 500)
    window.addEventListener('resize', place)
    return () => {
      clearInterval(timer)
      window.removeEventListener('resize', place)
    }
  }, [page])

  if (!page || underSettings) return null

  const close = () => {
    setPage(null)
    void api.remoteRelayPageSeen().catch(() => {})
  }

  return (
    <div ref={self} className="update-notice ready relay-page-notice" data-notice-stack="" style={spot ?? undefined} role="status" data-test="relay-page-notice">
      <div className="rpn-text">
        <strong>{page.newer ? W.newerTitle : W.noticeTitle}</strong>
        <span>{page.newer ? W.newerNotice : W.notice}</span>
        {!page.newer && !page.pages && !ask && <span className="muted">{W.askLine}</span>}
        {error && <span className="remote-error">{error}</span>}
      </div>
      <div className="rpn-buttons">
        {!page.newer && page.pages && <UpdatePages page={page} primary />}
        {!page.newer && !page.pages && ask && (
          <button className="primary small" data-test="relay-page-notice-ask" onClick={() => void ask().then((ok) => ok && close())}>
            {W.ask}
          </button>
        )}
        <button className={ask || (!page.newer && page.pages) ? 'small' : 'primary small'} data-test="relay-page-notice-ok" onClick={close}>
          {W.ok}
        </button>
      </div>
    </div>
  )
}
