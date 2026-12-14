// The one-time plain note when Disk Clean Up first removes by itself (21 Nov 2026: the automatic clean-up shipped on
// after the third independent safety review). Shown in a project's Disk Clean Up tab and the all-projects view while
// "Remove what can go by itself" is on, until it is closed (shared/diskRetention.ts AUTO_ON_NOTE, autoOnNoteShown).
// Closing it saves `autoNoteSeen` with the rest of the disk settings, so it never shows again.

import { useState } from 'react'
import { AUTO_ON_NOTE, autoOnNoteShown, diskSettingsOf, type DiskSettings } from '../../../shared/diskRetention'
import { api } from '../util'

const openSettings = () => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'computer', setting: 'diskAutoRemove' } }))

export default function DiskAutoOnNote({ settings }: { settings: DiskSettings | null | undefined }) {
  const [closed, setClosed] = useState(false)
  if (closed || !autoOnNoteShown(settings)) return null
  const close = () => {
    setClosed(true)
    // Only the note's own flag changes, on top of what is SAVED, never what this tab was told (as DiskArchiveTip.tsx).
    void api
      .getState()
      .then((state) => api.setSettings({ diskClean: { ...diskSettingsOf(state.settings), autoNoteSeen: true } }))
      .catch(() => {})
  }
  return (
    <div className="disk-note disk-tip" role="note" data-testid="disk-auto-on-note">
      <p>
        <strong>New:</strong> {AUTO_ON_NOTE} You can turn it off in{' '}
        <button type="button" className="link" onClick={openSettings}>
          Settings › Disk space
        </button>
        .
      </p>
      <button type="button" onClick={close} data-testid="disk-auto-on-note-close">
        Got it
      </button>
    </div>
  )
}
