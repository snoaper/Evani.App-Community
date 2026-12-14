// Settings > Computer & browser > Disk clean-up: clearing old screenshots by themselves (on, after a
// day), how many old builds to keep besides the live one (2), and what happens to older versions (Archived Versions: Manual review, the default, or Automatic, with its
// risks in plain words; shared/diskVersions.ts), and "Remove what can go by itself" (on, the owner's choice of
// 11 Nov 2026: what a check sorts as "can go" is removed without ticking each item, in the two moments its More text
// spells out; never unknown origin or anything outside Evani.App's folders). Each saves straight away; the main
// process keeps every value in range (src/shared/diskRetention.ts). Below them, "Held for 2 days" (DiskHeldList.tsx:
// what the 2-day hold keeps now, each with Show and Put back) and "Recently removed": the list of what Disk clean-up
// removed (DiskRemovedList.tsx; read only). The checking and ticking itself is in EVANI AI's Disk clean-up
// tab alone, for every project (2 Dec 2026): there is no project tab and no reminder card any more.

import { useEffect, useState } from 'react'
import { DISK_NEW_REMOVAL_READY, CHECK_ONLY_LABEL, CLEAN_UP_LABEL, diskSettingsOf, type DiskSettings } from '../../../shared/diskRetention'
import { ARCHIVE_AUTO_RISKS, ARCHIVE_MODES, type ArchiveMode } from '../../../shared/diskVersions'
import type { AppState, Settings } from '../../../shared/types'
import { api, errorText } from '../util'
import type { BuildLocationView } from '../../../shared/buildLocation'
import { SettingRow, Toggle, controlId } from './SettingRow'
import DiskRemovedList from './DiskRemovedList'
import DiskHeldList from './DiskHeldList'
import RegisterSettings from './RegisterSettings'

function BuildLocationSetting() {
  const [view, setView] = useState<BuildLocationView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let mounted = true
    if (typeof api.diskBuildLocation === 'function') {
      void api.diskBuildLocation('status').then(v => { if (mounted) setView(v) }).catch(e => { if (mounted) setError(errorText(e)) })
    }
    return () => { mounted = false }
  }, [])
  const choose = async (action: 'choose' | 'reset') => {
    setBusy(true)
    setError('')
    try { setView(await api.diskBuildLocation(action)) }
    catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  return (
    <SettingRow id="diskBuildLocation" stack labelFor={false}
      more="Each project reuses compiler output across its workers. Choose a local folder or another drive for new builds on this computer. Existing builds, source files and recovery stay in place. Explicit project build paths still apply.">
      <div style={{ minWidth: 0, display: 'grid', gap: 7 }}>
        <span style={{ overflowWrap: 'anywhere' }} data-testid="disk-build-path">{view?.selected || 'Automatic · Inside each project’s .evani folder'}</span>
        {view?.note && <span className="set-error" role="status">{view.note}</span>}
        {error && <span className="set-error" role="alert">{error}</span>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="text-button small" disabled={busy} onClick={() => void choose('choose')} data-testid="disk-build-choose">Choose folder…</button>
          {(view?.selected || view?.available === false) && <button type="button" className="text-button small" disabled={busy} onClick={() => void choose('reset')} data-testid="disk-build-reset">Use automatic location</button>}
        </div>
      </div>
    </SettingRow>
  )
}

export default function DiskCleanupSettings({ settings, onChange }: { settings: Settings; onChange: (state: AppState) => void }) {
  const saved = diskSettingsOf(settings)
  // Number boxes keep what's typed until it's a whole number, then save.
  const [text, setText] = useState({ shotDays: String(saved.shotDays), keepBuilds: String(saved.keepBuilds) })
  useEffect(() => {
    setText({ shotDays: String(saved.shotDays), keepBuilds: String(saved.keepBuilds) })
  }, [saved.shotDays, saved.keepBuilds])

  const save = async (changes: Partial<DiskSettings>) => onChange(await api.setSettings({ diskClean: { ...saved, ...changes } }))
  const number = (key: 'shotDays' | 'keepBuilds') => (v: string) => {
    setText((t) => ({ ...t, [key]: v }))
    if (/^\d+$/.test(v.trim())) void save({ [key]: Number(v) })
  }

  return (
    <>
      <SettingRow
        id="diskShots"
        more="Pictures and recordings made while checking work, kept in each project’s .evani/shots folder and in Evani.App’s own screenshot folders. Turned off, old ones are only listed in EVANI AI’s Disk clean-up for you to delete. From 1 to 30 days."
      >
        <Toggle id="diskShotsOn" checked={saved.shotAutoDelete} onChange={(on) => void save({ shotAutoDelete: on })} title="Clear old screenshots by themselves" />
        <input id={controlId('diskShots')} type="number" min={1} max={30} value={text.shotDays} disabled={!saved.shotAutoDelete} onChange={(e) => number('shotDays')(e.target.value)} />
        <span className="set-unit">{saved.shotDays === 1 ? 'day' : 'days'}</span>
      </SettingRow>
      {!DISK_NEW_REMOVAL_READY && (
        <p className="set-more-text" role="note" data-testid="disk-shots-paused">
          Paused for now: old screenshots are only listed in EVANI AI’s Disk clean-up, where you tick and confirm what goes. Clearing them by themselves comes back in a coming update.
        </p>
      )}
      <BuildLocationSetting />
      <SettingRow id="diskBuilds" more="The live build is always kept. From 0 to 20.">
        <input id={controlId('diskBuilds')} type="number" min={0} max={20} value={text.keepBuilds} onChange={(e) => number('keepBuilds')(e.target.value)} />
        <span className="set-unit">builds</span>
      </SettingRow>
      <SettingRow
        id="diskArchive"
        more={
          <>
            {ARCHIVE_MODES.map((m) => (
              <p key={m.id}>
                <strong>{m.label}:</strong> {m.hint}
              </p>
            ))}
            <p>
              <strong>Automatic’s risks:</strong> {ARCHIVE_AUTO_RISKS}
            </p>
          </>
        }
      >
        <select id={controlId('diskArchive')} value={saved.archiveMode} onChange={(e) => void save({ archiveMode: e.target.value as ArchiveMode })} data-testid="disk-archive-mode">
          {ARCHIVE_MODES.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </SettingRow>
      {saved.archiveMode === 'auto' && (
        <p className="set-more-text disk-auto-risks" role="note" data-testid="disk-archive-risks">
          {ARCHIVE_AUTO_RISKS}
        </p>
      )}
      <SettingRow
        id="diskAutoRemove"
        more={
          <>
            <p>
              <strong>On:</strong> once a week Evani.App runs the clean-up of “{CLEAN_UP_LABEL}” in EVANI AI’s Disk clean-up by itself: it checks every project, decides Keep or Remove for each thing it made, and removes what is marked Remove, with no questions. The weekly run leaves screenshots, release builds, older versions and older results for your own press (“{CHECK_ONLY_LABEL}” marks them), and never runs while Evani.Live is streaming. The first comes a week after this update. In between, every few hours, things whose job has finished and whose keep date has passed go too.
            </p>
            <p>
              <strong>When you press “{CLEAN_UP_LABEL}” yourself:</strong> the same, straight away, whether this switch is on or off. Each thing is looked at again as it goes: one that is in use, has changed since the check or holds work not yet in the main version stays, and the result says why. “{CHECK_ONLY_LABEL}” beside it removes nothing and shows the two lists.
            </p>
            <p>
              <strong>Never removed:</strong> anything Evani.App did not make, anything outside Evani.App’s own folders, working copies with changes not saved or work not in the main version, reference pictures, anything a job that is running, paused or on hold uses, and anything made while such a job was working, until that job ends.
            </p>
            <p>
              <strong>Off:</strong> no weekly clean-up; things go only when you press “{CLEAN_UP_LABEL}”.
            </p>
          </>
        }
      >
        <Toggle id="diskAutoRemove" checked={saved.autoRemove} onChange={(on) => void save({ autoRemove: on })} title="Remove what can go by itself" />
      </SettingRow>
      {!DISK_NEW_REMOVAL_READY && (
        <p className="set-more-text" role="note" data-testid="disk-auto-remove-pending">
          Removing by itself arrives in a coming update. This switch has no effect yet: a check only lists, and you tick and confirm what goes.
        </p>
      )}
      {/* The file register's two settings (RegisterSettings.tsx), above the long list of what was removed */}
      <RegisterSettings settings={settings} onChange={onChange} />
      <SettingRow
        id="diskHeld"
        stack
        labelFor={false}
        more="What Disk clean-up removes is moved to a hold folder on the same drive and kept for 2 days, then deleted for good. Holding takes no extra room; it only waits to free it. A drive keeps some space free for the PC to work (5% of the drive, between 10 GB and 30 GB): when it has less, things are deleted for good until it is back above that, and the rest is held. Put back moves a thing back where it was, never over something that is there now."
      >
        <DiskHeldList />
      </SettingRow>
      <SettingRow
        id="diskRemoved"
        stack
        labelFor={false}
        more="Everything Disk clean-up removes is written down first, in the project it was in (the file removed.jsonl in its .evani folder; what goes from Evani.App’s own work folder is written in Evani.App’s data folder), with whether it is held for 2 days or deleted for good. If it can’t be written down, nothing is removed by itself. Nothing goes to the Recycle Bin. The list keeps the newest 1,000 of each project."
      >
        <DiskRemovedList />
      </SettingRow>
    </>
  )
}
