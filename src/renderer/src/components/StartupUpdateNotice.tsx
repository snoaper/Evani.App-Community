// At launch, when an update is ready: "A new version of Evani.App is ready." with
// [Update now] and a quiet 5-second countdown bar. The main process (startupGateCore.ts)
// holds back every AI session while it is up. Clicking starts the usual Restart &
// update flow (pause safely, build, install, reopen); not clicking makes it go away
// and start-up carries on. It shows once per launch.

import { useEffect, useRef, useState } from 'react'
import { STARTUP_NOTICE_BUTTON, STARTUP_NOTICE_LINE, STARTUP_NOTICE_UPDATING, type StartupNotice } from '../../../shared/startupNotice'
import { api } from '../util'
import '../startupNotice.css'

export default function StartupUpdateNotice() {
  const [notice, setNotice] = useState<StartupNotice | null>(null)
  const [starting, setStarting] = useState(false)
  // The window's own clock for the bar; the main process decides when the time is up.
  const shownAt = useRef(0)

  useEffect(() => {
    const show = (n: StartupNotice) => {
      shownAt.current = performance.now()
      setNotice(n)
    }
    const offNotice = api.onStartupNotice(show)
    // Opened while it was already up (the window loads after the check): ask.
    api.getStartupNotice().then((n) => n && show(n)).catch(() => {})
    const offEnd = api.onStartupNoticeEnd((why) => {
      // Clicked: the update is on its way, keep saying so. Otherwise it is over.
      if (why === 'clicked') return
      setNotice(null)
      setStarting(false)
    })
    return () => {
      offNotice()
      offEnd()
    }
  }, [])

  if (!notice) return null

  const click = () => {
    if (starting) return
    setStarting(true)
    api.startupUpdateNow().then((started) => {
      if (!started) setNotice(null)
    }).catch(() => setNotice(null))
  }

  // The bar runs down over the time that is left (CSS animation, no re-rendering).
  const left = Math.max(0, notice.remainingMs)
  return (
    <div className="update-notice ready startup-update-notice" role="status" data-test="startup-update-notice">
      <div className="startup-notice-row">
        <span data-test="startup-update-line">{starting ? STARTUP_NOTICE_UPDATING : STARTUP_NOTICE_LINE}</span>
        {!starting && (
          <button className="primary small" data-test="startup-update-now" onClick={click}>
            {STARTUP_NOTICE_BUTTON}
          </button>
        )}
      </div>
      {!starting && (
        <div className="startup-notice-bar" aria-hidden="true">
          <span style={{ animationDuration: `${left}ms` }} data-test="startup-update-bar" />
        </div>
      )}
    </div>
  )
}
