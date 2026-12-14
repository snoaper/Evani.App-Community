// Settings › Safety & working alone › What agents may do alone: "Approve Windows admin prompts for jobs" (SAFE-33;
// src/shared/adminPrompts.ts has the words, src/main/adminPrompts.ts the switch, the helper and the log). Three rows:
// the switch with its one-line warning and, while the helper runs, "Admin is on" with a one-click Turn off; the
// one-time set-up; the admin log. Each row sizes itself by its own width (REPO-11): long commands end in "…" with
// the whole command in a tooltip.

import { useCallback, useEffect, useState } from 'react'
import {
  ADMIN_LOG_DESCRIPTION,
  ADMIN_NOT_COVERED,
  ADMIN_SAME_PROMPT_LIMIT,
  ADMIN_SELF_BUILT,
  ADMIN_SETUP_DESCRIPTION,
  ADMIN_SWITCH_DESCRIPTION,
  ADMIN_SWITCH_WARNING,
  adminOnWords,
  EMPTY_ADMIN_VIEW,
  logEntryWords,
  type AdminPromptsView
} from '../../../shared/adminPrompts'
import { ADMIN_REVOKE, adminJobLine, membersWords } from '../../../shared/adminJobs'
import { api, errorText } from '../util'
import { SettingRow, Toggle } from './SettingRow'

const when = (iso: string) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export default function AdminPromptsSettings() {
  const [v, setV] = useState<AdminPromptsView>(EMPTY_ADMIN_VIEW)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState<'' | 'switch' | 'setup'>('')
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())

  const load = useCallback(() => {
    void api
      .adminPromptsView()
      .then((x) => {
        setV(x)
        setLoaded(true)
      })
      .catch(() => setLoaded(true))
  }, [])
  useEffect(() => {
    load()
    const off = api.onAdminPromptsChanged(load)
    // The "minutes left" line and a helper that ended by itself after idling.
    const t = setInterval(() => {
      setNow(Date.now())
      load()
    }, 30_000)
    return () => {
      off()
      clearInterval(t)
    }
  }, [load])

  const flip = async (on: boolean) => {
    setBusy('switch')
    setError('')
    setNote('')
    try {
      const r = await api.adminPromptsSet(on)
      if (r.error) (r.ok ? setNote : setError)(r.error)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
      load()
    }
  }
  const setup = async (remove: boolean) => {
    setBusy('setup')
    setError('')
    setNote('')
    try {
      const r = await api.adminPromptsSetup(remove)
      if (r.ok) setNote(r.text ?? 'Done.')
      else setError(r.error ?? 'It didn’t work.')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy('')
      load()
    }
  }
  const openLog = async () => {
    const r = await api.adminPromptsOpenLog().catch((e) => ({ ok: false, error: errorText(e) }))
    if (!r.ok) setNote(r.error ?? '')
  }

  const available = v.availability.ok
  const onLine = adminOnWords({ ...v, jobs: v.jobs?.active.length ?? 0 }, now)
  const unsigned = v.signed === 'unsigned'
  return (
    <>
      <SettingRow
        id="adminPrompts"
        description={
          <>
            {ADMIN_SWITCH_DESCRIPTION}
            <span className="admin-warning" data-test="admin-warning">
              {ADMIN_SWITCH_WARNING}
            </span>
            {loaded && !v.availability.ok && (
              <span className="admin-unavailable" data-test="admin-unavailable">
                Not available on this PC: {v.availability.why}
              </span>
            )}
            {onLine && (
              <span className="admin-on" data-test="admin-on">
                <span className="admin-on-dot" aria-hidden="true" />
                <span className="admin-on-words">{onLine}</span>
                <button type="button" className="text-button small" data-test="admin-turn-off" disabled={busy !== ''} onClick={() => void flip(false)}>
                  Turn off
                </button>
              </span>
            )}
            {error && <span className="set-error">{error}</span>}
            {note && !error && <span className="admin-note">{note}</span>}
          </>
        }
        more={
          <>
            <p>
              When a job needs administrator rights (a machine-wide install, a setting under HKLM, a Windows feature), Windows asks you with its own
              prompt. With this on, each job that needs admin rights asks you once at its start, here and on your phone, and your yes covers that
              job’s admin steps until it ends (at most 8 hours). You say yes to Windows once: Evani.App starts a small helper of its own as
              administrator, and the approved jobs’ admin commands go through it with no more pop-ups. It ends when the last approved job ends, when
              you switch this off or quit Evani.App, or after {v.idleMinutes} minutes when no job holds your yes. Nothing stays running: the helper
              keeps a copy of itself in a folder only administrators can change, so it can’t be swapped.
            </p>
            <p>
              Every command first goes through Evani.App’s usual checks and its spending gate. Some are never run as administrator (switching off
              Microsoft Defender or the firewall, Windows’ admin prompt and policy settings, Evani.App’s own folders, hidden or encoded commands,
              script files from folders jobs can change); a few risky ones (new administrator accounts, boot settings, disks, lasting tasks and
              services, certificates, network and proxy settings) always ask you one by one, even in an approved job: on your phone, with the whole
              command shown, or, when no phone is paired, with Windows’ own prompt for that command alone, from “Evani.App: ONE risky admin
              command”, which shows the command itself. Jobs on your other PC (Evani.Link) never use it.
            </p>
            <p data-test="admin-same-prompt">{ADMIN_SAME_PROMPT_LIMIT}</p>
            <p>{ADMIN_NOT_COVERED}</p>
            {unsigned && <p data-test="admin-unsigned">{ADMIN_SELF_BUILT}</p>}
          </>
        }
      >
        <Toggle id="adminPrompts" checked={v.on} disabled={!loaded || busy !== '' || (!available && !v.on)} onChange={(on) => void flip(on)} />
      </SettingRow>
      <SettingRow id="adminJobs" stack labelFor={false} description="Each job’s yes covers its admin steps until it ends (at most 8 hours). Revoke ends it now.">
        {v.jobs?.active.length ? (
          <ul className="permission-grants admin-log" data-test="admin-jobs">
            {v.jobs.active.map((g) => (
              <li key={g.id} data-test="admin-job-row">
                <span className="permission-grant-what" title={[g.jobTitle, g.projectName, `“${g.purpose}”`, ...membersWords(g).map((w) => `· ${w}`)].filter(Boolean).join('\n')}>
                  <span className="permission-grant-project">{g.jobTitle}</span>
                  <span className="permission-grant-label admin-job-line">{adminJobLine(g, now)}</span>
                  {/* M1: who the yes covers: the worker that asked, and each one Evani.App itself handed the job on to. */}
                  <span className="permission-grant-label admin-job-line muted small" data-test="admin-job-workers">
                    Covers: {membersWords(g).join('; ')}
                  </span>
                </span>
                <button type="button" className="text-button small" data-test="admin-job-revoke" disabled={busy !== ''} onClick={() => void api.adminJobsRevoke(g.id, 'settings').finally(load)}>
                  {ADMIN_REVOKE}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small" data-test="admin-jobs-empty">
            No job has your yes right now. A job that needs admin rights asks you at its start, here and on your phone.
          </p>
        )}
        {/* S8: which phones may answer a risky command (paired when this was switched on), and any paired since. */}
        {v.on && v.phones && (
          <p className="muted small admin-job-line" data-test="admin-phones">
            {v.phones.command.length ? `Risky commands can be answered on: ${v.phones.command.join(', ')}.` : 'No phone was paired when this was switched on, so risky commands use Windows’ own prompt.'}
            {v.phones.since.length ? ` Paired since, so job cards only: ${v.phones.since.join(', ')}. Not yours? Revoke it in Evani Remote.` : ''}
          </p>
        )}
      </SettingRow>
      <SettingRow
        id="adminSetup"
        stack
        labelFor={false}
        description={
          <>
            {ADMIN_SETUP_DESCRIPTION}
            {v.firewall.programs.length > 0 && (
              <span className="admin-programs" data-test="admin-programs" title={v.firewall.programs.map((p) => p.path).join('\n')}>
                {v.firewall.done ? 'Set up for ' : 'Would cover '}
                {v.firewall.programs.map((p) => p.name).join(', ')}
              </span>
            )}
          </>
        }
      >
        <div className="admin-setup-buttons">
          <button type="button" className="primary small" data-test="admin-setup" disabled={!v.on || !available || busy !== '' || !v.firewall.programs.length} onClick={() => void setup(false)}>
            {busy === 'setup' ? 'Setting up…' : v.firewall.done ? 'Set up again' : 'Set up'}
          </button>
          {v.firewall.done && (
            <button type="button" className="text-button small" data-test="admin-setup-undo" disabled={!v.on || busy !== ''} onClick={() => void setup(true)}>
              Undo
            </button>
          )}
        </div>
      </SettingRow>
      <SettingRow id="adminLog" stack labelFor={false} description={ADMIN_LOG_DESCRIPTION}>
        {v.log.length ? (
          <ul className="permission-grants admin-log" data-test="admin-log">
            {v.log.map((e, i) => (
              <li key={`${e.at}-${i}`} data-kind={e.kind}>
                <span className="permission-grant-what" title={[e.command, e.job ? `Job: ${e.job}` : '', e.project ? `Project: ${e.project}` : ''].filter(Boolean).join('\n')}>
                  <span className="permission-grant-project">
                    {logEntryWords(e)}
                    {e.job ? ` · ${e.job}` : ''}
                  </span>
                  {e.command && <span className="permission-grant-label">{e.command}</span>}
                </span>
                <span className="permission-grant-when muted small">{when(e.at)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small" data-test="admin-log-empty">
            Nothing yet. Each admin command a job runs, and each one Evani.App refuses, shows here.
          </p>
        )}
        <div className="admin-setup-buttons">
          <button type="button" className="text-button small" data-test="admin-log-open" onClick={() => void openLog()}>
            Open the log folder
          </button>
        </div>
      </SettingRow>
    </>
  )
}
