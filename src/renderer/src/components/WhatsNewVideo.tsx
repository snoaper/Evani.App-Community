// The what's-new video pop-up: after an update, the first time Evani.App opens, the new version's
// motion video (its changelog entry's media, src/shared/whatsNewVideo.ts) plays in a small card with
// Skip and close. It never blocks work: no backdrop, nothing else is held up, and it sits on the
// project side below the tab bar like the other start-up cards (noticePlace.ts). It starts muted
// (the controls turn the sound on) so nothing plays out loud unasked. It shows once per version;
// What's New keeps the same video to watch again. It waits while the sign-in screen or a tour is up,
// and a headless test copy (tours off) shows it only when a check asks (window.__evaniWhatsNewVideo).

import { useEffect, useRef, useState } from 'react'
import { mediaUrl, type ChangelogEntry } from '../../../shared/changelog'
import { POPUP_DELAY_MS, POPUP_WORDS, VIDEO_SHOWN_KEY, appTourDue, popupEntry } from '../../../shared/whatsNewVideo'
import { currentWhatsNewEntries } from '../whatsNewStore'
import { activeTour, toursAutomatic, triedThisSession, useActiveTour } from '../tourStore'
import { noticePlace, samePlace, type NoticePlace } from '../noticePlace'
import '../whatsNew.css'

const MEDIA_BASE = new URL('whats-new/', document.baseURI).href

function readShown(): string {
  try {
    return localStorage.getItem(VIDEO_SHOWN_KEY) ?? ''
  } catch {
    return ''
  }
}
function writeShown(version: string): void {
  try {
    localStorage.setItem(VIDEO_SHOWN_KEY, version)
  } catch {
    /* storage blocked: it may show once more next time */
  }
}

export default function WhatsNewVideo({ hidden, toursSeen }: { hidden: boolean; toursSeen?: unknown }) {
  const [entry, setEntry] = useState<ChangelogEntry | null>(null)
  const [spot, setSpot] = useState<NoticePlace | null>(null)
  const tour = useActiveTour()
  const self = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const decided = useRef(false)
  const seen = useRef(toursSeen)
  seen.current = toursSeen

  const show = (e: ChangelogEntry | null): boolean => {
    if (!e) return false
    writeShown(e.version) // once per version, even if the window closes while it plays
    setEntry(e)
    return true
  }

  // Once per start, when the window is free (signed in, no tour on screen and none about to start).
  // A start-up tour that is still due (a first open's setup tour) goes first: both wait the same
  // moment after the window clears, so without this the video could win and hold the tour back.
  useEffect(() => {
    if (hidden || tour || decided.current || !toursAutomatic()) return
    let timer: ReturnType<typeof setTimeout>
    const attempt = (): void => {
      if (activeTour() || appTourDue(seen.current, triedThisSession)) {
        timer = setTimeout(attempt, POPUP_DELAY_MS)
        return
      }
      decided.current = true
      show(popupEntry(currentWhatsNewEntries(), readShown()))
    }
    timer = setTimeout(attempt, POPUP_DELAY_MS)
    return () => clearTimeout(timer)
  }, [hidden, tour])

  // Headless checks only: look again now (force: whatever was shown before).
  useEffect(() => {
    ;(window as unknown as { __evaniWhatsNewVideo?: unknown }).__evaniWhatsNewVideo = {
      check: (force?: boolean) => show(popupEntry(currentWhatsNewEntries(), force ? '' : readShown())),
      shown: readShown
    }
  }, [])

  useEffect(() => {
    if (!entry) return
    const place = () => {
      const next = noticePlace(self.current)
      setSpot((s) => (s && samePlace(s, next) ? s : next))
    }
    place()
    const timer = setInterval(place, 500)
    window.addEventListener('resize', place)
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close()
    window.addEventListener('keydown', onKey)
    return () => {
      clearInterval(timer)
      window.removeEventListener('resize', place)
      window.removeEventListener('keydown', onKey)
    }
  }, [entry])

  if (!entry || hidden || !entry.media) return null
  const m = entry.media

  function close() {
    video.current?.pause()
    setEntry(null)
  }

  return (
    <div
      ref={self}
      className="update-notice ready wn-popup"
      data-notice-stack=""
      style={spot ? { top: spot.top, left: spot.left, maxWidth: spot.maxWidth } : undefined}
      role="dialog"
      aria-modal="false"
      aria-label={POPUP_WORDS.heading(entry.version)}
      data-test="whatsnew-popup"
      data-version={entry.version}
    >
      <div className="wn-popup-head">
        <div className="wn-popup-titles">
          <strong>{POPUP_WORDS.heading(entry.version)}</strong>
          <span className="wn-popup-sub">{entry.title}</span>
        </div>
        <button className="icon-button small" aria-label={POPUP_WORDS.close} title={POPUP_WORDS.close} data-test="whatsnew-popup-close" onClick={close}>
          ✕
        </button>
      </div>
      <video
        ref={video}
        className="wn-popup-video"
        data-test="whatsnew-popup-video"
        src={mediaUrl(MEDIA_BASE, m.file)}
        poster={m.poster ? mediaUrl(MEDIA_BASE, m.poster) : undefined}
        controls
        autoPlay
        muted
        playsInline
        preload="auto"
        onEnded={close}
      />
      <div className="wn-popup-foot">
        <span className="wn-popup-again">{POPUP_WORDS.again}</span>
        <button className="secondary small" data-test="whatsnew-popup-skip" onClick={close}>
          {POPUP_WORDS.skip}
        </button>
      </div>
    </div>
  )
}
