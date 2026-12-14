// "Evani found Claude's command tool and made it available everywhere" (src/main/cliPathSetup.ts):
// once, at install time, when Evani.App made Claude Code or Codex visible to new terminal windows (or
// found one it couldn't). Not while first-time setup covers the app (its tools step shows the note in
// place). In the Update ready card's look (.update-notice.ready), placed like CustomTabsNotice.tsx; it
// never blocks anything. OK closes it for good.

import { useEffect, useRef, useState } from 'react'
import type { CliPathNoticeView } from '../../../shared/cliPath'
import { api } from '../util'
import { noticePlace, samePlace, type NoticePlace } from '../noticePlace'
import '../cliPath.css'

export default function CliPathNotice() {
  const [view, setView] = useState<CliPathNoticeView | null>(null)
  const [spot, setSpot] = useState<NoticePlace | null>(null)
  const self = useRef<HTMLDivElement>(null)
  const show = !!view?.show && !!view.note

  useEffect(() => {
    let alive = true
    void api
      .cliPathNotice()
      .then((v) => alive && setView(v))
      .catch(() => {})
    const off = api.onCliPath((v) => setView(v))
    return () => {
      alive = false
      off()
    }
  }, [])

  // Below the header and tab bar, and under any other update card that is showing (never on top of it).
  useEffect(() => {
    if (!show) return
    const place = () => {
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
  }, [show])

  if (!show) return null

  const ok = () => {
    setView(null)
    void api.cliPathNoticeSeen().catch(() => {})
  }

  return (
    <div ref={self} className="update-notice ready cli-path-notice" data-notice-stack="" style={spot ?? undefined} role="status" data-test="cli-path-notice">
      <div className="cpn-text">
        <strong>AI command tools</strong>
        <span>{view!.note}</span>
      </div>
      <button className="primary small" data-test="cli-path-notice-ok" onClick={ok}>
        OK
      </button>
    </div>
  )
}
