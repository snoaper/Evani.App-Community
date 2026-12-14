// Settings › Computer & browser › Antivirus (owner's card, 2026-11-09: "Show when antivirus blocks Evani").
//   - Blocks: what Windows Defender did to Evani.App's own files lately, in plain words, with "Check now".
//     When all is fine it says so in one quiet line; no warning shows.
//   - Faster drive: whether Evani.App's work folder is on a Windows Dev Drive. If Windows has none, how to
//     make one (Evani.App can't: it needs administrator rights). If it has one, "Use it" only after clear
//     words and the owner's own click; "Switch back" undoes it. Nothing is moved or deleted.
//   - Mac and Linux: one line saying the check doesn't apply, and no Dev Drive offer.
// The main side: src/main/antivirusHealth.ts. Sized by its own width (settings.css .av-health, a container).

import { useEffect, useState } from 'react'
import {
  BLOCK_ADVICE,
  DEV_DRIVE_STEPS,
  DEV_DRIVE_WHY,
  HEALTHY_LINE,
  NOT_WINDOWS_LINE,
  SWITCH_BACK_WORDS,
  blockLine,
  blocksHeadline,
  devDriveOffer,
  devDriveWorkFolder,
  devDriveMoveWords,
  type AntivirusView
} from '../../../shared/antivirusHealth'
import { api } from '../util'
import { SettingGroup, SettingRow } from './SettingRow'

const SHOWN = 5

const when = (at: number | null): string => (at ? new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '')

export default function AntivirusHealthSettings() {
  const [v, setV] = useState<AntivirusView | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<string | null>(null) // the Dev Drive the owner is about to choose
  const [steps, setSteps] = useState(false)

  useEffect(() => {
    let live = true
    api.antivirusView?.()
      .then((x) => {
        if (!live) return
        setV(x)
        // Never checked yet (a fresh start): one check now; the main side keeps it to one at a time.
        if (x.platform === 'windows' && !x.checkedAt && !x.checking) void api.antivirusCheck?.().then((y) => live && setV(y))
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])

  if (!v) return null
  const run = async (fn: () => Promise<AntivirusView>) => {
    setBusy(true)
    try {
      setV(await fn())
    } finally {
      setBusy(false)
    }
  }

  if (v.platform !== 'windows') {
    return (
      <SettingGroup title="Antivirus">
        <SettingRow id="antivirusBlocks" description={NOT_WINDOWS_LINE} />
      </SettingGroup>
    )
  }

  const headline = blocksHeadline(v)
  const offer = devDriveOffer(v)
  const dd = v.devDrive
  const status = v.checking || (busy && !confirm) ? 'Checking…' : headline || (v.checkedAt ? `${HEALTHY_LINE} Last checked ${when(v.checkedAt)}.` : 'Not checked yet.')

  return (
    <SettingGroup title="Antivirus">
      <div className="av-health" data-testid="antivirus-health">
        <SettingRow id="antivirusBlocks" description={<span className={headline ? 'av-alert' : undefined}>{status}</span>} labelFor={false}>
          <button type="button" disabled={busy || v.checking} onClick={() => void run(() => api.antivirusCheck())} data-testid="antivirus-check">
            Check now
          </button>
        </SettingRow>
        {v.error && (
          <p className="set-more-text av-note" role="note">
            {v.error}
          </p>
        )}
        {v.blocks.length > 0 && (
          <div className="set-more-text av-blocks" role="note" data-testid="antivirus-blocks">
            <ul>
              {v.blocks.slice(0, SHOWN).map((b) => (
                <li key={b.key} title={`${b.path}${b.threat ? `\n${b.threat}` : ''}`}>
                  <span className="av-when">{when(b.at)}</span>
                  <span className="av-line">{blockLine(b)}</span>
                </li>
              ))}
              {v.blocks.length > SHOWN && <li className="av-more">and {v.blocks.length - SHOWN} more</li>}
            </ul>
            <p>{BLOCK_ADVICE}</p>
          </div>
        )}

        {offer === 'make-one' && (
          <SettingRow id="devDrive" description={DEV_DRIVE_WHY} labelFor={false}>
            <button type="button" aria-expanded={steps} onClick={() => setSteps(!steps)} data-testid="devdrive-how">
              {steps ? 'Hide the steps' : 'How to make one'}
            </button>
          </SettingRow>
        )}
        {offer === 'make-one' && steps && (
          <div className="set-more-text av-steps" data-testid="devdrive-steps">
            <p>Evani.App can’t make one for you: Windows needs your administrator permission and free disk space.</p>
            <ol>
              {DEV_DRIVE_STEPS.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
            <button type="button" onClick={() => void api.antivirusOpenDevDriveSettings()}>
              Open Windows’ disk settings
            </button>
          </div>
        )}

        {offer === 'use-it' && dd && (
          <SettingRow
            id="devDrive"
            description={`Windows has a Dev Drive (${dd.volumes.join(', ')}), but Evani.App’s work still goes to ${dd.workFolder}. ${DEV_DRIVE_WHY}`}
            labelFor={false}
          >
            {!confirm && (
              <button type="button" className="primary" disabled={busy} onClick={() => setConfirm(dd.volumes[0])} data-testid="devdrive-use">
                Use the Dev Drive…
              </button>
            )}
          </SettingRow>
        )}
        {offer === 'use-it' && dd && confirm && (
          <div className="set-more-text av-confirm" role="group" aria-label="Use the Dev Drive" data-testid="devdrive-confirm">
            {dd.volumes.length > 1 && (
              <p>
                <label>
                  Which Dev Drive:{' '}
                  <select value={confirm} onChange={(e) => setConfirm(e.target.value)}>
                    {dd.volumes.map((x) => (
                      <option key={x} value={x}>
                        {x}
                      </option>
                    ))}
                  </select>
                </label>
              </p>
            )}
            <p>{devDriveMoveWords(devDriveWorkFolder(confirm))}</p>
            <div className="av-actions">
              <button type="button" className="primary" disabled={busy} onClick={() => void run(() => api.antivirusUseDevDrive(confirm)).then(() => setConfirm(null))}>
                Use {confirm}
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirm(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {offer === 'using' && dd && (
          <SettingRow id="devDrive" description={`Evani.App’s new work goes to ${dd.workFolder}, on a Dev Drive.`} more={SWITCH_BACK_WORDS} labelFor={false}>
            <button type="button" disabled={busy} onClick={() => void run(() => api.antivirusSwitchBack())} data-testid="devdrive-switch-back">
              Switch back
            </button>
          </SettingRow>
        )}
      </div>
    </SettingGroup>
  )
}
