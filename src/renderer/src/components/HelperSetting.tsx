// Settings › App & projects › Help: "Show the Evani helper" (on by default) and its shortcut key
// (src/shared/helperCore.ts; the helper itself: helper/HelperLayer.tsx). Changing the key: press
// Change, then the new keys; a key Evani.App, Windows or the window already uses is refused with why.

import { useEffect, useState } from 'react'
import type { AppState, Settings } from '../../../shared/types'
import { DEFAULT_SHORTCUT, checkShortcut, helperOf, helperToSave, shortcutFromEvent, type Helper } from '../../../shared/helperCore'
import { HELPER_SUMMON_EVENT } from '../helper/HelperLayer'
import { api, errorText } from '../util'
import { SettingRow, Toggle } from './SettingRow'

export default function HelperSetting({ settings, onChange }: { settings: Settings; onChange: (state: AppState) => void }) {
  const helper = helperOf(settings.helper)
  const [recording, setRecording] = useState(false)
  const [error, setError] = useState('')

  const save = async (next: Helper) => {
    setError('')
    try {
      onChange(await api.setSettings({ helper: helperToSave(next) }))
    } catch (e) {
      setError(errorText(e))
    }
  }

  // Recording a new key: the next key press with Ctrl or Alt (or a function key). Esc cancels.
  useEffect(() => {
    if (!recording) return
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (e.key === 'Escape') {
        setRecording(false)
        return
      }
      const pressed = shortcutFromEvent(e)
      if (!pressed) return // only Ctrl, Alt or Shift so far
      const voiceKey = settings.voice?.hotkey
      const ok = checkShortcut(pressed, voiceKey ? [voiceKey] : [])
      setRecording(false)
      if (!ok.ok) {
        setError(ok.reason)
        return
      }
      void save({ ...helperOf(settings.helper), shortcut: ok.shortcut })
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recording, settings.helper, settings.voice?.hotkey])

  const showNow = () => {
    window.dispatchEvent(new Event('vibedeck:close-settings'))
    // Once Settings has gone (the helper never comes out over a dialog).
    setTimeout(() => window.dispatchEvent(new Event(HELPER_SUMMON_EVENT)), 350)
  }

  return (
    <>
      <SettingRow id="helper">
        <Toggle id="helper" checked={helper.enabled} onChange={(on) => void save({ ...helper, enabled: on })} />
      </SettingRow>
      <SettingRow id="helperShortcut" labelFor={false}>
        <div className="helper-shortcut" data-test="helper-shortcut">
          <kbd data-test="helper-shortcut-key">{recording ? 'Press keys…' : helper.shortcut}</kbd>
          <button type="button" disabled={!helper.enabled} onClick={() => { setError(''); setRecording((r) => !r) }} data-test="helper-shortcut-change">
            {recording ? 'Cancel' : 'Change'}
          </button>
          {helper.shortcut !== DEFAULT_SHORTCUT && !recording && (
            <button type="button" disabled={!helper.enabled} onClick={() => void save({ ...helper, shortcut: DEFAULT_SHORTCUT })} data-test="helper-shortcut-reset">
              Reset
            </button>
          )}
          <button type="button" disabled={!helper.enabled || recording} onClick={showNow} data-test="helper-show-now">
            Show it now
          </button>
        </div>
        {error && (
          <div className="error-line" role="alert">
            {error}
          </div>
        )}
      </SettingRow>
    </>
  )
}
