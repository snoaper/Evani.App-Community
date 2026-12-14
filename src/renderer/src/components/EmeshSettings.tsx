// Settings › Tabs › E.Mesh (src/main/emeshService.ts, the Evani Bible's TOOL-47): only on a PC that can run E.Mesh. Its state
// in plain words, Install E.Mesh (the owner's own click every time; the download size is shown before it starts), and the
// folder E.Mesh is in. Start and Stop are in the E.Mesh tab itself. Nothing here starts or installs anything by itself. Where
// E.Mesh's files aren't on this PC, the Install row says what Install will do: use the E.Mesh already in his own project
// folder (proven his checkout), or download E.Mesh into its own folder the way customers get it. Beside his own copy, the other
// choice is offered ("Use a fresh copy instead"), and once chosen, the way back.

import { useCallback, useEffect, useRef, useState } from 'react'
import { emeshFolderLines, type EmeshInfo, type ServiceState, type ServiceStatus } from '../../../shared/emeshService'
import { api, errorText } from '../util'
import { SettingGroup, SettingRow } from './SettingRow'
import '../customTabsSettings.css'

const STATE_WORDS: Record<ServiceState, string> = {
  'not-installed': 'Not installed on this PC yet.',
  installing: 'Installing…',
  'install-failed': 'The install didn’t finish.',
  'cant-run': 'This PC can’t run E.Mesh.',
  stopped: 'Installed, not running. Start it in the E.Mesh tab.',
  starting: 'Starting…',
  running: 'Running.',
  error: 'Something went wrong.'
}

// A real click on this page just now (Evani.App's own Settings; the main process asks for it on Install).
const clickedNow = (): boolean => (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation?.isActive === true

export function statusLine(s: ServiceStatus | null, error: string): string {
  if (error) return error
  if (!s) return 'Looking…'
  const base = STATE_WORDS[s.state] ?? STATE_WORDS.error
  if (s.state === 'installing' && s.install) return `Installing: ${s.install.text || 'working'}${s.install.pct ? ` (${Math.round(s.install.pct)}%)` : ''}`
  if (s.state === 'running' && s.port) return `Running on this PC (port ${s.port}).`
  // Not installed: E.Mesh's own words say what Install will do (use the E.Mesh already on this PC, or get its files first).
  if (s.state === 'not-installed' && s.message) return s.message
  return s.message && s.state !== 'running' && s.state !== 'stopped' ? `${base} ${s.message}` : base
}

export default function EmeshSettings() {
  const [info, setInfo] = useState<EmeshInfo | null>(null)
  const [status, setStatus] = useState<ServiceStatus | null>(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)

  const look = useCallback(async () => {
    try {
      const i = await api.emeshInfo()
      if (!alive.current) return
      setInfo(i)
      if (!i.offered) return
      const r = await api.emeshStatus()
      if (!alive.current) return
      setStatus(r.status ?? null)
      setError(r.error ?? '')
    } catch (e) {
      if (alive.current) setError(errorText(e))
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void look()
    return () => {
      alive.current = false
    }
  }, [look])

  // While it installs or starts, look again every few seconds; otherwise now and then.
  const moving = status?.state === 'installing' || status?.state === 'starting'
  useEffect(() => {
    const t = setInterval(() => void look(), moving ? 3000 : 15000)
    return () => clearInterval(t)
  }, [moving, look])

  if (!info?.offered) return null

  const canInstall = (status?.state === 'not-installed' || status?.state === 'install-failed' || info.filesMissing) && !moving
  const install = async () => {
    const gesture = clickedNow()
    setBusy(true)
    setNote('')
    // Getting E.Mesh's files first can take a while: its progress shows in the state line meanwhile.
    const peek = setTimeout(() => void look(), 1000)
    try {
      const r = await api.emeshInstall(gesture)
      if (r.status) setStatus(r.status)
      setNote(r.error ?? (r.status ? statusLine(r.status, '') : ''))
    } catch (e) {
      setNote(errorText(e))
    } finally {
      clearTimeout(peek)
      setBusy(false)
      void look()
    }
  }
  const choose = async () => {
    setBusy(true)
    setNote('')
    try {
      const r = await api.emeshChooseDir()
      setInfo(r.info)
      if (r.error) setNote(r.error)
    } catch (e) {
      setNote(errorText(e))
    } finally {
      setBusy(false)
      void look()
    }
  }
  const useDefault = async () => {
    setBusy(true)
    try {
      setInfo(await api.emeshUseDefaultDir())
    } finally {
      setBusy(false)
      void look()
    }
  }
  // "Use this folder": a project folder that holds E.Mesh becomes the E.Mesh folder only on this click (the main process checks
  // the click and uses the folder it suggests itself, and only while it is still the one shown here).
  const useSuggested = async () => {
    const gesture = clickedNow()
    const shown = emeshFolderLines(info).suggestion?.dir ?? ''
    setBusy(true)
    setNote('')
    try {
      const r = await api.emeshUseSuggested(gesture, shown)
      setInfo(r.info)
      if (r.error) setNote(r.error)
    } catch (e) {
      setNote(errorText(e))
    } finally {
      setBusy(false)
      void look()
    }
  }

  // "Use a fresh copy instead" / "Use the copy in my project folder instead": the owner's own click (the main process asks
  // for it). It only changes which way Install goes: nothing is downloaded until his Install clicks.
  const chooseFresh = async (on: boolean) => {
    const gesture = clickedNow()
    setBusy(true)
    setNote('')
    try {
      const r = await api.emeshFresh(gesture, on)
      setInfo(r.info)
      if (r.error) setNote(r.error)
    } catch (e) {
      setNote(errorText(e))
    } finally {
      setBusy(false)
      void look()
    }
  }

  // Every folder line comes from emeshFolderLines: the folder row shows the one folder Install and Start use (the review’s S2),
  // and a folder the owner chose is to be one only he changes (the second review’s m2).
  const lines = emeshFolderLines(info)
  return (
    <SettingGroup title="E.Mesh" hint="E.Mesh turns a picture into a 3D model on this PC, for free. It runs only when you click Start in the E.Mesh tab.">
      <SettingRow id="emeshInstall" label="E.Mesh" description={<span data-test="emesh-state">{statusLine(status, error)}</span>} applies={null} stack={canInstall}>
        {canInstall ? (
          <div className="emesh-install" data-test="emesh-install">
            <p className="muted small" data-test="emesh-size">
              {info.hardware.ok ? `Installing is ${info.size}. It takes 30 to 60 minutes and needs no terminal.` : `This PC can’t install E.Mesh now: ${info.hardware.problems.join('; ')}.`}
            </p>
            {lines.installNote && (
              <p className="muted small" data-test="emesh-files-missing">
                {lines.installNote}
              </p>
            )}
            <button type="button" data-test="emesh-install-button" disabled={busy || !info.hardware.ok || !lines.installOpen} onClick={() => void install()}>
              Install E.Mesh
            </button>
            {lines.fresh && (
              <div className="emesh-fresh" data-test="emesh-fresh">
                <p className="muted small">{lines.fresh.words}</p>
                <button type="button" className={lines.fresh.choose ? undefined : 'link-button small'} data-test="emesh-fresh-button" disabled={busy} onClick={() => void chooseFresh(lines.fresh?.choose === true)}>
                  {lines.fresh.button}
                </button>
              </div>
            )}
          </div>
        ) : undefined}
      </SettingRow>
      <SettingRow id="emeshFolder" label="E.Mesh folder" description={lines.folderWords} applies={null} stack>
        <div className="emesh-folder">
          <span className="ellipsis emesh-folder-path" title={lines.folder ?? ''} data-test="emesh-folder">
            {lines.folder ?? 'Not set'}
          </span>
          <span className="emesh-folder-actions">
            <button type="button" disabled={busy} onClick={() => void choose()}>
              Choose folder…
            </button>
            {info.source === 'setting' && (
              <button type="button" className="link-button small" disabled={busy} onClick={() => void useDefault()}>
                Use the default
              </button>
            )}
          </span>
        </div>
        {info.folderProblem && !info.filesMissing && <p className="error-line small">{info.folderProblem}</p>}
        {lines.suggestion && (
          <div className="emesh-suggest" data-test="emesh-suggest">
            <p className="muted small">{lines.suggestion.words}</p>
            <div className="emesh-folder">
              <span className="ellipsis emesh-folder-path" title={lines.suggestion.dir}>
                {lines.suggestion.dir}
              </span>
              <span className="emesh-folder-actions">
                <button type="button" data-test="emesh-use-suggested" disabled={busy} onClick={() => void useSuggested()}>
                  Use this folder
                </button>
              </span>
            </div>
          </div>
        )}
      </SettingRow>
      {note && (
        <p className="muted small" role="status" data-test="emesh-note">
          {note}
        </p>
      )}
    </SettingGroup>
  )
}
