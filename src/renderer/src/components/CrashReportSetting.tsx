// Settings › General › Crash reports (src/main/crashReport.ts): the "Send
// crash reports" switch (off unless you turn it on; off means Evani.App asks
// after each crash), how much to send, the report address (under More), and
// "Save report to file" for reports kept on this computer.

import { useEffect, useState } from 'react'
import type { CrashDetail, CrashView } from '../../../shared/crashReports'
import { DETAIL_HINT, DETAIL_LABEL } from '../../../shared/crashReports'
import { api, errorText } from '../util'
import { SettingRow, Toggle, controlId } from './SettingRow'
import '../crashReports.css'

// Which part to show: 'reports' (the switch, what to send, save to file) and 'dev' (the
// report address, under For developers). Leave out for both.
export type CrashPart = 'reports' | 'dev'

export default function CrashReportSetting({ parts }: { parts?: CrashPart[] } = {}) {
  const has = (p: CrashPart) => !parts || parts.includes(p)
  const [view, setView] = useState<CrashView | null>(null)
  const [address, setAddress] = useState('')
  const [error, setError] = useState('')
  const [saved, setSaved] = useState('')

  useEffect(() => {
    api.crashStatus().then((v) => {
      setView(v)
      setAddress(v.endpointFrom === 'setting' ? v.endpoint : '')
    }, (e) => setError(errorText(e)))
    return api.onCrashUpdate(setView)
  }, [])

  const set = async (change: Parameters<typeof api.crashSet>[0]) => {
    setError('')
    try {
      setView(await api.crashSet(change))
    } catch (e) {
      setError(errorText(e))
    }
  }
  const save = async () => {
    setError('')
    setSaved('')
    try {
      const file = await api.crashSave()
      if (file) setSaved(`Saved to ${file}`)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const kept = view?.reports.length ?? 0
  const waiting = view ? view.ask + view.queued : 0
  const where = !view
    ? ''
    : view.endpointSet
      ? view.sendAlways
        ? 'Reports are sent without asking.'
        : 'Off: Evani.App asks you after a crash before sending anything.'
      : 'No report address is set, so reports stay on this computer.'
  const counts = kept ? ` ${kept} report${kept === 1 ? '' : 's'} kept here${waiting ? `, ${waiting} not sent yet` : ''}.` : ''

  const endpoint = (
    <SettingRow id="crashReportEndpoint" stack labelFor={false}>
      <div className="crash-setting-extra">
        <input
          id={controlId('crashEndpoint')}
          type="text"
          aria-label="Report address"
          placeholder={view?.endpointFrom === 'build' || view?.endpointFrom === 'env' ? `Built in: ${view.endpoint}` : 'https://…'}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
        />
        <button onClick={() => void set({ endpoint: address })}>Save address</button>
      </div>
    </SettingRow>
  )
  if (!has('reports')) return (
    <>
      {endpoint}
      {error && <span className="error-line">{error}</span>}
    </>
  )

  return (
    <>
      <SettingRow
        id="crashReports"
        description={view ? `${where}${counts}` : undefined}
        more={
          <>
            <p>
              When Evani.App closes unexpectedly or hits an error, it writes a short report: the error and where in the app it happened,
              the app version, your system, and the last 200 log lines. Before anything is saved, your name, email addresses, folder
              paths, keys and passwords are removed, and chat and mail text is left out. The newest 20 reports are kept on this computer.
            </p>
            <p>
              {DETAIL_LABEL.full}: {DETAIL_HINT.full}
            </p>
          </>
        }
      >
        <Toggle id="crashReports" checked={!!view?.sendAlways} disabled={!view} onChange={(on) => void set({ send: on })} />
      </SettingRow>
      {view?.sendAlways && (
        <SettingRow id="crashReportDetail" description={DETAIL_HINT[view.detail]}>
          <select id={controlId('crashReportDetail')} value={view.detail} onChange={(e) => void set({ detail: e.target.value as CrashDetail })}>
            {(['errors', 'full'] as const).map((d) => (
              <option key={d} value={d}>
                {DETAIL_LABEL[d]}
              </option>
            ))}
          </select>
        </SettingRow>
      )}
      <SettingRow id="crashReportFile" description={saved || undefined}>
        <button id={controlId('crashReportFile')} disabled={!kept} onClick={() => void save()}>
          Save report to file
        </button>
      </SettingRow>
      {has('dev') && endpoint}
      {error && <span className="error-line">{error}</span>}
    </>
  )
}
