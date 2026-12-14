// "Check your custom tabs": once, on the first start after an Evani.App update, when there are
// custom tabs (src/main/customTabs.ts noteBuild). It lists each tab with its state; a tab that
// needs an update or checking says so on its own page instead of loading. OK closes it for good
// (for this update). Uses the Update ready card's look (.update-notice.ready). It also tells you, once,
// about a tab Evani withdrew from the gallery (the block list switched it off; customTabsCore notice).
// And it is where the gallery's Install link opens Settings › Tabs on the check's report (always mounted).

import { useEffect, useRef, useState } from 'react'
import { NOTICE_WORDS, STATE_WORDS, type CustomTabView } from '../../../shared/customTabs'
import { api } from '../util'
import { noticePlace, samePlace, type NoticePlace } from '../noticePlace'
import '../customTabs.css'

export default function CustomTabsNotice() {
  const [tabs, setTabs] = useState<CustomTabView[] | null>(null)
  const [withdrawn, setWithdrawn] = useState<CustomTabView[]>([])
  const [spot, setSpot] = useState<NoticePlace | null>(null)
  const self = useRef<HTMLDivElement>(null)

  // Below the header and tab bar (never over their buttons), under any other update card that is
  // showing (never on top of it), and inside the project side at any window width (noticePlace.ts).
  useEffect(() => {
    if (!tabs) return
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
  }, [tabs])

  useEffect(() => {
    let alive = true
    const ask = () =>
      api
        .customTabsNotice()
        .then((n) => {
          if (!alive) return
          setTabs(n.show ? n.tabs : null)
          setWithdrawn(n.show ? (n.withdrawn ?? []) : [])
        })
        .catch(() => {})
    ask()
    // The build is noted once the app is ready, which may be after the window loads.
    const off = api.onCustomTabs(() => void ask())
    // evani://tab/<id>?version=<v>: its check started (or couldn't); the report and Install are in Settings › Tabs.
    const offReview = api.onCustomTabReview(() => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'tabs', setting: 'customTabs' } })))
    return () => {
      alive = false
      off()
      offReview()
    }
  }, [])

  if (!tabs) return null

  const ok = () => {
    setTabs(null)
    setWithdrawn([])
    void api.customTabsNoticeSeen().catch(() => {})
  }

  return (
    <div ref={self} className="update-notice ready custom-tabs-notice" data-notice-stack="" style={spot ?? undefined} role="status" data-test="custom-tabs-notice">
      <div className="ctn-text">
        <strong>{NOTICE_WORDS.title}</strong>
        {(tabs.length > 0 || withdrawn.length === 0) && <span>{NOTICE_WORDS.line}</span>}
        {withdrawn.length > 0 && (
          <span className="ctn-list" data-test="custom-tabs-withdrawn">
            {withdrawn.map((t) => (
              <span key={t.id} className="ctn-tab ctn-flag">
                Evani switched off {t.name}: {t.reason || 'it was withdrawn from the gallery.'}
              </span>
            ))}
          </span>
        )}
        {tabs.length > 0 && (
          <span className="ctn-list">
            {tabs.map((t) => (
              <span key={t.id} className={t.state === 'ready' ? 'ctn-tab' : 'ctn-tab ctn-flag'} title={t.reason}>
                {t.name}: {STATE_WORDS[t.state]}
              </span>
            ))}
          </span>
        )}
      </div>
      <button className="primary small" data-test="custom-tabs-notice-ok" onClick={ok}>
        {NOTICE_WORDS.ok}
      </button>
    </div>
  )
}
