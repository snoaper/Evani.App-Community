// The one-time note in the Disk clean-up tab (owner's rule, 2026-10-30): older versions are listed
// under Archived Versions for you to review, and this can be made automatic in Settings. Closing it
// saves `tipSeen` with the rest of the disk settings (shared/diskRetention.ts), so it never shows again.

import { useState } from 'react'
import { diskSettingsOf, type DiskSettings } from '../../../shared/diskRetention'
import { ARCHIVE_KEEP } from '../../../shared/diskVersions'
import { api } from '../util'

const openSettings = () => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'computer', setting: 'diskArchive' } }))

export default function DiskArchiveTip({ settings }: { settings: DiskSettings | null | undefined }) {
  const [closed, setClosed] = useState(false)
  if (!settings || settings.tipSeen || closed) return null
  const close = () => {
    setClosed(true)
    // Only the tip's own flag changes, on top of what is SAVED: never what this tab was told. (While removing by itself
    // is switched off in the code, the tab is told both by-itself settings are off, shared/diskRetention.ts
    // effectiveDiskSettings; saving that back would switch the owner's own choices off for good.)
    void api
      .getState()
      .then((state) => api.setSettings({ diskClean: { ...diskSettingsOf(state.settings), tipSeen: true } }))
      .catch(() => {})
  }
  return (
    <div className="disk-note disk-tip" role="note" data-testid="disk-archive-tip">
      <p>
        <strong>New: Archived Versions.</strong> Older versions of the same model, build or copy, on any drive, are listed for you to review. The newest {ARCHIVE_KEEP} of each always stay.{' '}
        {settings.archiveMode === 'auto' ? 'Automatic is on, so old build output is removed by itself; other older versions wait for your tick. You can switch back to Manual review in' : 'Nothing goes until you confirm, with a reminder once a week. You can make this automatic in'}{' '}
        <button type="button" className="link" onClick={openSettings}>
          Settings › Disk space
        </button>
        .
      </p>
      <button type="button" onClick={close} data-testid="disk-archive-tip-close">
        Got it
      </button>
    </div>
  )
}
