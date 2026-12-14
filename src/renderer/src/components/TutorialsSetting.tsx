// Settings › General › Show tutorials: replay a first-use tour (src/shared/tours.ts), or
// show them all again. A replay changes nothing about what has been seen; "Show all again"
// forgets it on purpose, so the tours start by themselves once more.

import { useState } from 'react'
import type { AppState, Settings } from '../../../shared/types'
import { TOURS, type Tour } from '../../../shared/tours'
import { resetAll, settingsTabsAllSeen, tourSeen } from '../../../shared/toursSeen'
import { api, errorText } from '../util'
import { forgetTried, startTour } from '../tourStore'
import { forgetClosedCards } from '../tabCardStore'
import { setFirstRun } from '../firstRunStore'
import { SettingRow } from './SettingRow'

export default function TutorialsSetting({ settings, onChange }: { settings: Settings; onChange: (state: AppState) => void }) {
  const [note, setNote] = useState('')
  const [error, setError] = useState('')

  const show = (tour: Tour) => {
    setError('')
    // The setup tour points at the main window, so Settings steps aside first.
    if (tour.host === 'app') window.dispatchEvent(new Event('vibedeck:close-settings'))
    startTour(tour.id, true)
  }
  const showAll = async () => {
    setError('')
    try {
      onChange(await api.setSettings({ toursSeen: resetAll() }))
      forgetTried()
      forgetClosedCards()
      setNote('Done. The setup tour shows again once Settings is closed, and each Settings tab’s tour the next time you click that tab. Each tab’s card shows again the first time you open that tab.')
    } catch (e) {
      setError(errorText(e))
    }
  }

  const runSetupAgain = async () => {
    setError('')
    try {
      const v = await api.firstRunRestart()
      window.dispatchEvent(new Event('vibedeck:close-settings'))
      setFirstRun(v)
    } catch (e) {
      setError(errorText(e))
    }
  }

  return (
    <SettingRow id="tutorials" stack labelFor={false}>
      <div className="tutorials">
        {TOURS.map((t) => (
          <div key={t.id} className="tutorial-row" data-tutorial={t.id}>
            <div className="tutorial-text">
              <b>{t.title}</b>
              <span className="muted small">
                {t.blurb} {(t.id === 'settings' ? settingsTabsAllSeen(settings.toursSeen, t) : tourSeen(settings.toursSeen, t)) ? 'Seen.' : 'Not seen yet.'}
              </span>
            </div>
            <button type="button" data-test={`tutorial-${t.id}`} onClick={() => show(t)}>
              Show
            </button>
          </div>
        ))}
        <div className="tutorial-row">
          <span className="muted small">Start every tour from the beginning, as if you had never seen one.</span>
          <button type="button" data-test="tutorial-reset" onClick={() => void showAll()}>
            Show all again
          </button>
        </div>
        {/* Tucked away (for trying it out): first-time setup from the start, as on a new computer. */}
        <details className="tutorial-more" data-test="tutorial-more">
          <summary className="muted small">More</summary>
          <div className="tutorial-row">
            <span className="muted small">Run first-time setup again: the update check, Evani sign-in, AI accounts, tools and the tour, as on a new computer. Nothing you have is removed.</span>
            <button type="button" data-test="first-run-again" onClick={() => void runSetupAgain()}>
              Run setup
            </button>
          </div>
        </details>
        {note && <div className="muted small" role="status">{note}</div>}
        {error && <div className="error-line">{error}</div>}
      </div>
    </SettingRow>
  )
}
