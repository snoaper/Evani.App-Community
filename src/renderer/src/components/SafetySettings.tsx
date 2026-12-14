// Settings › Safety & working alone: how much Evani.App may allow by itself when
// Claude asks permission for a step while you're away or in Burn mode (the
// level), and your safety guide: instructions in your own words that every
// orchestrator, worker, Burn mode step, "I'm away" answer and EVANI AI is given.
// A project can have its own guide instead of the general one. Settings shows
// it in parts (the level, the Bypass asks, the guides, the folders and keys),
// each in its own card.
// The rules: src/shared/safety.ts. Kept (and protected) by src/main/safety.ts.

import { useEffect, useState } from 'react'
import {
  CATEGORY_LABEL,
  PREVIEW_TOOLS,
  GUIDE_MAX,
  SAFETY_CATEGORIES,
  SAFETY_LEVELS,
  SAFETY_LEVEL_INFO,
  STARTER_GUIDE,
  allowsCategory,
  type SafetyLevel
} from '../../../shared/safety'
import { BYPASS_SAFETY_NOTE, bypassAsksOf, type BypassAsks } from '../../../shared/bypass'
import { keysFolderOf } from '../../../shared/keyFolder'
import { grantRows, type FolderKey } from '../../../shared/keyFolderKeys'
import type { AppState, Settings } from '../../../shared/types'
import { grantWhen, type PermissionGrantView } from '../../../shared/permissionRegister'
import { setSafetyGuide, setSafetyLevel, useSafety } from '../safetyStore'
import { api, errorText } from '../util'
import { SettingRow, Toggle, controlId } from './SettingRow'
import Dictate from './Dictate'

export type SafetyPart = 'level' | 'bypass' | 'guides' | 'allowed' | 'folders'

function SafetyPreview({ projectId }: { projectId: string }) {
  const [tool, setTool] = useState<string>('PowerShell')
  const [value, setValue] = useState('git status')
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.previewSafety>>>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  async function check() {
    setPending(true)
    setError('')
    setResult(undefined)
    try { setResult(await api.previewSafety(projectId, tool, value)) }
    catch (e) { setError(errorText(e)) }
    finally { setPending(false) }
  }
  return <details className="safety-preview">
    <summary>Test a step against every safety level</summary>
    <p className="muted small">Preview only. Other project permissions and protected actions still apply.</p>
    <div className="safety-example">
    <select aria-label="Step type" disabled={pending} value={tool} onChange={e => {
      const next = e.target.value
      setTool(next)
      setValue(next === 'Read' || next === 'Edit' ? 'README.md' : next === 'WebFetch' ? 'https://example.com' : 'git status')
      setResult(undefined)
      setError('')
    }}>
      {PREVIEW_TOOLS.map(name => <option key={name}>{name}</option>)}
    </select>
    <Dictate projectId={projectId}>
      <input aria-label="Example command, path or URL" value={value} maxLength={2000}
        disabled={pending} onChange={e => { setValue(e.target.value); setResult(undefined); setError('') }} />
    </Dictate>
    <button type="button" className="primary" disabled={pending || !value.trim()} onClick={() => void check()}>Preview decision</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {result && <div role="status">
      <p>{CATEGORY_LABEL[result.category]} · {result.why}</p>
      <ul className="safety-cats">
        {SAFETY_LEVELS.map(level => <li key={level} className={result.levels.includes(level) ? 'on' : ''}>
          <span className="safety-mark" aria-hidden="true">{result.levels.includes(level) ? '✓' : '–'}</span>
          <span>{SAFETY_LEVEL_INFO[level].label}</span>
          <span className="safety-word">{result.levels.includes(level) ? 'Allowed by level' : 'Waits for you'}</span>
        </li>)}
      </ul>
    </div>}
  </details>
}

export default function SafetySettings({
  project,
  settings,
  onChange,
  parts
}: {
  project?: { id: string; name: string }
  settings?: Settings
  onChange?: (state: AppState) => void
  parts?: SafetyPart[] // left out: all
}) {
  const show = (p: SafetyPart) => !parts || parts.includes(p)
  const safety = useSafety()
  const [error, setError] = useState('')
  const run = async (fn: () => Promise<unknown>) => {
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <>
      {show('level') && safety.changedOutside && (
        <div className="banner set-warning" role="alert" data-test="safety-changed">
          Your safety settings were changed outside Settings, so they aren't being used: Evani.App asks you for everything until you set them
          again here.
        </div>
      )}
      {show('level') && (
      <SettingRow
        id="safetyLevel"
        stack
        labelFor={false}
        description={error ? <span className="set-error">Couldn’t save: {error}</span> : SAFETY_LEVEL_INFO[safety.level].description}
        more={
          <>
            <p>
              When the agent needs your permission for a step while you're away (with “I'm away” on, after its wait) or during Burn mode,
              this decides whether Evani.App allows it by itself. Anything it doesn't allow is refused or skipped, and the work carries on
              without it, as before.
            </p>
            <p data-test="safety-bypass-note">{BYPASS_SAFETY_NOTE}</p>
            <p>
              Never allowed by itself, at any level: deleting, throwing away work, committing or pushing, publishing or deploying,
              sending messages, spending money, changing Windows settings, restarting Evani.App, and any step Evani.App can't place.
            </p>
          </>
        }
      >
        <div className="safety-levels" role="radiogroup" aria-label="Safety level">
          {SAFETY_LEVELS.map((level) => (
            <button
              key={level}
              type="button"
              role="radio"
              aria-checked={level === safety.level}
              className={`safety-level${level === safety.level ? ' active' : ''}`}
              data-level={level}
              onClick={() => void run(() => setSafetyLevel(level))}
            >
              {SAFETY_LEVEL_INFO[level].label}
            </button>
          ))}
        </div>
        <ul className="safety-cats" aria-label="What this level allows by itself">
          {SAFETY_CATEGORIES.map((c) => {
            const on = allowsCategory(safety.level, c)
            return (
              <li key={c} className={on ? 'on' : ''}>
                <span className="safety-mark" aria-hidden="true">
                  {on ? '✓' : '–'}
                </span>
                <span>{CATEGORY_LABEL[c]}</span>
                <span className="safety-word">{on ? 'allowed by itself' : 'waits for you'}</span>
              </li>
            )
          })}
        </ul>
        {project && <SafetyPreview key={project.id} projectId={project.id} />}
      </SettingRow>
      )}
      {show('bypass') && settings && onChange && <BypassAsksRow settings={settings} onChange={onChange} />}
      {show('guides') && (
        <GuideRow
          id="safetyGuide"
          value={safety.guide}
          placeholder="For example: never delete files; ask me before anything that costs money…"
          onSave={(text) => run(() => setSafetyGuide(null, text))}
        />
      )}
      {show('guides') &&
        (project ? (
        <GuideRow
          id="safetyProjectGuide"
          label={`Safety guide for ${project.name}`}
          value={safety.projects[project.id] ?? ''}
          placeholder={safety.guide ? 'Empty: this project uses the general guide above.' : 'Empty: no guide for this project.'}
          onSave={(text) => run(() => setSafetyGuide(project.id, text))}
          starter={safety.guide || STARTER_GUIDE}
          starterLabel={safety.guide ? 'Start from the general guide' : 'Use the starter guide'}
        />
        ) : (
          <SettingRow id="safetyProjectGuide" labelFor={false} />
        ))}
      {show('allowed') && <PermissionGrants projectId={project?.id} />}
      {show('folders') && (project ? <AllowedEditFolders projectId={project.id} /> : <SettingRow id="allowedEditFolders" labelFor={false} />)}
      {show('folders') && <KeyUseGrants />}
    </>
  )
}

// The permission register (ask once: the Evani Bible's REPO-23; src/main/permissionRegister.ts): every step you allowed
// on a card, per project, with when and how it was granted, and Revoke: after that, the next matching step asks again.
// The open project's grants come first; the others follow under their project's name.
function PermissionGrants({ projectId }: { projectId?: string }) {
  const [rows, setRows] = useState<PermissionGrantView[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    const load = () =>
      void api
        .permissionGrants()
        .then((r) => live && setRows(r))
        .catch(() => undefined)
    load()
    const off = api.onPermissionGrantsChanged(load)
    const offState = api.onStateChanged(load)
    return () => {
      live = false
      off()
      offState()
    }
  }, [])
  const revoke = async (id: string) => {
    setError('')
    try {
      setRows(await api.revokePermissionGrant(id))
    } catch (e) {
      setError(errorText(e))
    }
  }
  const ordered = projectId ? [...rows.filter((r) => r.projectId === projectId), ...rows.filter((r) => r.projectId !== projectId)] : rows
  return (
    <SettingRow id="permissionGrants" stack labelFor={false} projectOptional description={error ? <span className="set-error">Couldn’t revoke: {error}</span> : undefined}>
      {ordered.length ? (
        <ul className="permission-grants" data-test="permission-grants">
          {ordered.map((g) => (
            <li key={g.id} data-grant={g.id}>
              <span className="permission-grant-what" title={`${g.project}\n${g.target}`}>
                <span className="permission-grant-project">{g.project}</span>
                <span className="permission-grant-label">{g.label}</span>
              </span>
              <span className="permission-grant-when muted small" title={g.lastUsedAt ? `Last used ${new Date(g.lastUsedAt).toLocaleString()}${g.uses ? ` (${g.uses} time${g.uses === 1 ? '' : 's'})` : ''}` : 'Not used since'}>
                {grantWhen(g)}
              </span>
              <button type="button" className="text-button small" data-test="permission-grant-revoke" onClick={() => void revoke(g.id)}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small" data-test="permission-grants-empty">
          None yet. Saved approvals appear here with their scope. Allow once applies to the current request.
        </p>
      )}
    </SettingRow>
  )
}

// API keys projects may use freely ("Use it freely in this project" on a key card,
// src/shared/keyFolderKeys.ts), every project's, with Remove: after that, its next use asks again.
// Key names only; Evani.App never shows a key's value.
function KeyUseGrants() {
  const [rows, setRows] = useState<{ projectId: string; project: string; key: FolderKey }[]>([])
  const [error, setError] = useState('')
  const rowsOf = (s: AppState) => {
    const folder = keysFolderOf(s.settings)
    return s.projects.flatMap((p) => grantRows(p.keyUseGrants, folder, p.keysFolderGrant).map((key) => ({ projectId: p.id, project: p.name, key })))
  }
  useEffect(() => {
    let live = true
    const load = () =>
      void api
        .getState()
        .then((s) => live && setRows(rowsOf(s)))
        .catch(() => undefined)
    load()
    const off = api.onStateChanged(load)
    return () => {
      live = false
      off()
    }
  }, [])
  const remove = async (projectId: string, key: FolderKey) => {
    setError('')
    try {
      setRows(rowsOf(await api.removeKeyUse(projectId, { file: key.file, field: key.field })))
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <SettingRow id="keyUseGrants" stack labelFor={false} projectOptional description={error ? <span className="set-error">Couldn’t remove: {error}</span> : undefined}>
      {rows.length ? (
        <ul className="allowed-edit-folders" data-test="key-use-grants">
          {rows.map((r) => (
            <li key={`${r.projectId}:${r.key.file}#${r.key.field}`}>
              <span className="allowed-edit-folder" title={r.key.name}>
                {r.project} → {r.key.name}
              </span>
              <button type="button" className="text-button small" onClick={() => void remove(r.projectId, r.key)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small" data-test="key-use-grants-empty">
          None yet. Helpers can always see the names of the keys in your keys folder. The first time a project wants a key, it asks;
          “Use it freely in this project” adds it here.
        </p>
      )}
    </SettingRow>
  )
}

// On Bypass permissions, the only two things that can still ask (src/shared/bypass.ts): both on
// unless you turn them off. Saved at once; the next step reads it.
function BypassAsksRow({ settings, onChange }: { settings: Settings; onChange: (state: AppState) => void }) {
  const asks = bypassAsksOf(settings)
  const [error, setError] = useState('')
  const save = async (changes: Partial<BypassAsks>) => {
    setError('')
    try {
      onChange(await api.setSettings({ bypassAsk: { ...asks, ...changes } }))
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <SettingRow
      id="bypassAsk"
      stack
      labelFor={false}
      description={error ? <span className="set-error">Couldn’t save: {error}</span> : undefined}
      more={
        <p>
          With both off, a project on Bypass never stops to ask, except for your API keys (each key it doesn’t use freely yet, and any
          change to the keys folder). Evani.App still keeps agents out of its own private data, and moving your real mouse or keyboard still
          has its own card.
        </p>
      }
    >
      <div className="bypass-asks" role="group" aria-label="On Bypass, still ask before">
        <label className="bypass-ask">
          <Toggle id="bypassAskSpend" checked={asks.spend} onChange={(on) => void save({ spend: on })} />
          <span>Spending money</span>
        </label>
        <label className="bypass-ask">
          <Toggle id="bypassAskPublish" checked={asks.publish} onChange={(on) => void save({ publish: on })} />
          <span>Publishing something live</span>
        </label>
      </div>
    </SettingRow>
  )
}

// Folders outside the project you allowed edits in ("Allow edits in <folder>" on an edit card,
// src/shared/editGrant.ts), with Remove: after that, an edit there asks again.
function AllowedEditFolders({ projectId }: { projectId: string }) {
  const [folders, setFolders] = useState<string[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    const load = () =>
      void api
        .getState()
        .then((s) => live && setFolders(s.projects.find((p) => p.id === projectId)?.allowedPaths ?? []))
        .catch(() => undefined)
    load()
    const off = api.onStateChanged(load)
    return () => {
      live = false
      off()
    }
  }, [projectId])
  const remove = async (folder: string) => {
    setError('')
    try {
      const s = await api.removeAllowedPath(projectId, folder)
      setFolders(s.projects.find((p) => p.id === projectId)?.allowedPaths ?? [])
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <SettingRow id="allowedEditFolders" stack labelFor={false} description={error ? <span className="set-error">Couldn’t remove: {error}</span> : undefined}>
      {folders.length ? (
        <ul className="allowed-edit-folders" data-test="allowed-edit-folders">
          {folders.map((folder) => (
            <li key={folder}>
              <span className="allowed-edit-folder" title={folder}>
                {folder}
              </span>
              <button type="button" className="text-button small" onClick={() => void remove(folder)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small" data-test="allowed-edit-folders-empty">
          None yet. When a thread asks to change a file outside the project, choose “Allow edits in …” to add its folder here.
        </p>
      )}
    </SettingRow>
  )
}

function GuideRow({
  id,
  label,
  value,
  placeholder,
  onSave,
  starter = STARTER_GUIDE,
  starterLabel = 'Use the starter guide'
}: {
  id: string
  label?: string
  value: string
  placeholder: string
  onSave: (text: string) => Promise<void>
  starter?: string
  starterLabel?: string
}) {
  const [text, setText] = useState(value)
  const [saved, setSaved] = useState(false)
  useEffect(() => setText(value), [value])
  const dirty = text.trim() !== value.trim()
  const save = async (next = text) => {
    await onSave(next)
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }
  return (
    <SettingRow id={id} label={label} stack>
      <Dictate>
        <textarea
          id={controlId(id)}
          className="safety-guide"
          rows={Math.min(12, Math.max(4, text.split('\n').length + 1))}
          maxLength={GUIDE_MAX}
          value={text}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
        />
      </Dictate>
      <div className="row safety-guide-actions">
        {!text.trim() && (
          <button type="button" className="text-button small" onClick={() => setText(starter)}>
            {starterLabel}
          </button>
        )}
        <span className="spacer" />
        {saved && !dirty && <span className="muted small">Saved</span>}
        {value && (
          <button type="button" className="text-button small" onClick={() => void save('')}>
            Clear
          </button>
        )}
        {dirty && (
          <button type="button" className="text-button small" onClick={() => setText(value)}>
            Undo
          </button>
        )}
        <button type="button" className="primary small" disabled={!dirty} onClick={() => void save()}>
          Save
        </button>
      </div>
    </SettingRow>
  )
}
