// Settings > Keys: the key vault (src/main/keyVault.ts). API keys and other
// secrets, kept encrypted on this computer; each project gets only the ones you
// tick, as environment variables for its agents and preview servers. The
// window only ever sees keys masked ("••••a1b2"); Reveal asks for one value,
// Copy puts it on the clipboard straight from the main process.
//
//   Key vault            add, edit, reveal, copy, delete; add a key file;
//                        import a folder of key files (then offer to move the
//                        originals out of VibeArea, where every agent can read them)
//   Keys for <project>   tick keys for the project on screen; money/admin keys
//                        need an extra OK; optionally write its .env file

import { useEffect, useRef, useState } from 'react'
import { KEY_PRESET_EVENT, takeKeyPreset, type KeyPreset } from '../keyPreset'
import {
  envVarProblem,
  inferSensitivity,
  suggestEnvVar,
  type KeyEntryView,
  type KeyImportChoice,
  type KeyImportScan,
  type KeyKind,
  type KeySensitivity,
  type KeyVaultView
} from '../../../shared/keyVault'
import { api, errorText } from '../util'
import { SettingGroup } from './SettingRow'
import Dictate from './Dictate'
import '../keys.css'

interface Props {
  project?: { id: string; name: string }
}

const MONEY_LABEL = 'Can spend money or change admin settings'

export default function KeysPanel({ project }: Props) {
  const [view, setView] = useState<KeyVaultView | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<string | null>(null) // a key id, or 'new'
  const [scan, setScan] = useState<KeyImportScan | null>(null)
  const [moveOffer, setMoveOffer] = useState<{ scanId: string; folder: string } | null>(null)
  const [exposed, setExposed] = useState<string | null>(null) // originals left where agents can read them
  const [preset, setPreset] = useState<KeyPreset | null>(null) // another card's "Add this key" (keyPreset.ts)

  // The next key another card asked for, or close the form.
  const nextPreset = () => {
    const p = takeKeyPreset()
    setPreset(p)
    setEditing(p ? 'new' : null)
  }

  useEffect(() => {
    const take = () => {
      const p = takeKeyPreset()
      if (!p) return
      setPreset(p)
      setScan(null)
      setEditing('new')
    }
    take()
    window.addEventListener(KEY_PRESET_EVENT, take)
    return () => window.removeEventListener(KEY_PRESET_EVENT, take)
  }, [])

  useEffect(() => {
    let live = true
    api
      .keysList()
      .then((v) => live && setView(v))
      .catch((e) => live && setError(errorText(e)))
    const off = api.onKeys((v) => live && setView(v))
    return () => {
      live = false
      off()
    }
  }, [])

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  if (!view) return <p className="muted">{error || 'Loading…'}</p>
  const usable = view.available && !view.problem

  const startImport = (pickFn: () => Promise<KeyImportScan | null>) =>
    run(async () => {
      const s = await pickFn()
      if (s) {
        setScan(s)
        setMoveOffer(null)
        setExposed(null)
        setEditing(null)
      }
    })

  const projectName = (id: string) => (id === project?.id ? project.name : null)

  return (
    <>
      <SettingGroup
        title="Key vault"
        settingId="keyVault"
        hint="Agents get a project’s keys as environment variables, never in the chat. Evani.App hides any vault key it sees in chats, transcripts and notifications."
        plain
      >
        {view.problem && <div className="error-line">{view.problem}</div>}
        {error && <div className="error-line">{error}</div>}
        {notice && <div className="info-line">{notice}</div>}

        <div className="row wrap">
          <button className="primary" disabled={busy || !usable} onClick={() => (setEditing('new'), setScan(null))}>
            Add a key
          </button>
          <button disabled={busy || !usable} onClick={() => startImport(api.keysPickFile)} title="A service-account .json, a keystore, a .properties file…">
            Add a key file…
          </button>
          <button disabled={busy || !usable} onClick={() => startImport(api.keysImportFolder)}>
            Import from folder…
          </button>
        </div>

        {editing === 'new' && (
          <KeyForm
            key={preset ? `preset-${preset.envVar}` : 'new'}
            preset={preset ?? undefined}
            onCancel={() => nextPreset()}
            onSave={(input) =>
              run(async () => {
                await api.keysAdd(input)
                nextPreset()
                setNotice(`Added “${input.name}”.`)
              })
            }
            busy={busy}
          />
        )}

        {scan && (
          <ImportReview
            scan={scan}
            busy={busy}
            onCancel={() => setScan(null)}
            onImport={(choices) =>
              run(async () => {
                const r = await api.keysImport(scan.scanId, choices)
                setNotice(
                  `Imported ${r.imported} ${r.imported === 1 ? 'key' : 'keys'}.${r.skipped.length ? `\nNot imported:\n${r.skipped.map((s) => `• ${s}`).join('\n')}` : ''}`
                )
                if (r.imported && scan.insideVibeArea) setMoveOffer({ scanId: scan.scanId, folder: scan.folder })
                else if (r.imported && scan.exposed) setExposed(scan.folder)
                setScan(null)
              })
            }
          />
        )}

        {moveOffer && (
          <div className="kv-move">
            <div>
              <b>The original files are still in {moveOffer.folder}.</b> Any agent in any project can read plain files under VibeArea, so it’s
              safer to move them somewhere else. Evani.App moves the whole folder (it never deletes it). Pick a place that isn’t synced to the
              cloud if you can.
            </div>
            <div className="row">
              <button
                className="primary"
                disabled={busy}
                onClick={() => {
                  if (!confirm(`Move “${moveOffer.folder}” out of VibeArea? You’ll pick where next. Nothing is deleted.`)) return
                  void run(async () => {
                    const to = await api.keysMoveFolder(moveOffer.scanId, true)
                    if (to) {
                      setMoveOffer(null)
                      setNotice(`Moved the folder to ${to}.`)
                    }
                  })
                }}
              >
                Move folder…
              </button>
              <button disabled={busy} onClick={() => setMoveOffer(null)}>
                Leave it
              </button>
            </div>
          </div>
        )}

        {exposed && (
          <div className="kv-move">
            <div>
              The originals are still in {exposed}, where any agent in any project can read them. Once the keys work from the vault,
              move them out of VibeArea or delete them.
            </div>
            <div className="row">
              <button onClick={() => setExposed(null)}>OK</button>
            </div>
          </div>
        )}

        {view.entries.length === 0 ? (
          usable && <p className="muted small">No keys yet. Add one, or import a folder of key files.</p>
        ) : (
          <div className="kv-list">
            {view.entries.map((k) =>
              editing === k.id ? (
                <KeyForm
                  key={k.id}
                  entry={k}
                  busy={busy}
                  onCancel={() => setEditing(null)}
                  onSave={(input) =>
                    run(async () => {
                      await api.keysEdit(k.id, input)
                      setEditing(null)
                    })
                  }
                />
              ) : (
                <KeyRow
                  key={k.id}
                  entry={k}
                  busy={busy}
                  projectName={projectName}
                  onEdit={() => (setEditing(k.id), setScan(null))}
                  onError={setError}
                  onCopy={() =>
                    run(async () => {
                      await api.keysCopy(k.id)
                      setNotice(`Copied “${k.name}”. The clipboard is cleared again in a minute.`)
                    })
                  }
                  onDelete={() => {
                    const users = k.projects.length + k.unconfirmed.length
                    if (
                      !confirm(
                        `Delete “${k.name}” from the vault?${users ? ` ${users === 1 ? 'A project uses it; it loses' : `${users} projects use it; they lose`} it the next time ${users === 1 ? 'its chat starts' : 'their chats start'}.` : ''} This can’t be undone.`
                      )
                    )
                      return
                    void run(async () => {
                      await api.keysRemove(k.id)
                    })
                  }}
                />
              )
            )}
          </div>
        )}
      </SettingGroup>

      <ProjectKeys project={project} view={view} usable={usable} />
    </>
  )
}

// ---- One key in the list ----

function KeyRow({
  entry: k,
  busy,
  projectName,
  onEdit,
  onCopy,
  onDelete,
  onError
}: {
  entry: KeyEntryView
  busy: boolean
  projectName: (id: string) => string | null
  onEdit: () => void
  onCopy: () => void
  onDelete: () => void
  onError: (text: string) => void
}) {
  const [shown, setShown] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), [])

  const reveal = async () => {
    if (shown !== null) return setShown(null)
    try {
      setShown(await api.keysReveal(k.id))
      // Hidden again after half a minute.
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setShown(null), 30_000)
    } catch (e) {
      onError(errorText(e))
    }
  }

  const users = k.projects.length
  const here = k.projects.map(projectName).find(Boolean)
  return (
    <div className="kv-item">
      <div className="kv-main">
        <div className="kv-title">
          <b>{k.name}</b>
          {k.sensitivity === 'money' && (
            <span className="kv-badge money" title={MONEY_LABEL}>
              Money / admin
            </span>
          )}
          {k.kind === 'file' && <span className="kv-badge">File</span>}
        </div>
        <div className="kv-meta small">
          <code>{k.envVar}</code> <span className="muted">{k.hint}</span>
          <span className="muted">
            {' · '}
            {users ? (here ? (users === 1 ? `Used by ${here}` : `Used by ${here} and ${users - 1} more`) : `Used by ${users} ${users === 1 ? 'project' : 'projects'}`) : 'Not given to any project'}
          </span>
        </div>
        {k.notes && <div className="kv-notes muted small">{k.notes}</div>}
        {shown !== null && <pre className="kv-value">{shown}</pre>}
      </div>
      <div className="kv-actions">
        <button className="text-button small" disabled={busy} onClick={reveal}>
          {shown !== null ? 'Hide' : 'Reveal'}
        </button>
        <button className="text-button small" disabled={busy} onClick={onCopy}>
          Copy
        </button>
        <button className="text-button small" disabled={busy} onClick={onEdit}>
          Edit
        </button>
        <button className="text-button small kv-danger" disabled={busy} onClick={onDelete}>
          Delete
        </button>
      </div>
    </div>
  )
}

// ---- Adding or editing a key ----

function KeyForm({
  entry,
  preset,
  busy,
  onSave,
  onCancel
}: {
  entry?: KeyEntryView
  preset?: KeyPreset // a new key's name and variable, filled in by another card
  busy: boolean
  onSave: (input: { name: string; envVar: string; notes: string; sensitivity: KeySensitivity; value?: string }) => void
  onCancel: () => void
}) {
  const [name, setName] = useState(entry?.name ?? preset?.name ?? '')
  const [value, setValue] = useState('')
  const [showValue, setShowValue] = useState(false)
  const [envVar, setEnvVar] = useState(entry?.envVar ?? preset?.envVar ?? '')
  const [envEdited, setEnvEdited] = useState(!!entry || !!preset)
  const [notes, setNotes] = useState(entry?.notes ?? preset?.notes ?? '')
  const [money, setMoney] = useState(entry?.sensitivity === 'money')
  const [moneyEdited, setMoneyEdited] = useState(!!entry)

  const kind: KeyKind = entry?.kind ?? 'text'
  // Until you change them, the variable and the money/admin tick follow the name.
  const onName = (text: string) => {
    setName(text)
    if (!envEdited) setEnvVar(text.trim() ? suggestEnvVar(text, { kind }) : '')
    if (!moneyEdited) setMoney(inferSensitivity(text).sensitivity === 'money')
  }
  const problem = envVar ? envVarProblem(envVar) : null
  const canSave = !busy && name.trim() && envVar.trim() && !problem && (entry || value.trim())

  return (
    <div className="kv-form">
      <label>
        Name
        <Dictate>
          <input value={name} onChange={(e) => onName(e.target.value)} placeholder="e.g. OpenAI" autoFocus spellCheck={false} />
        </Dictate>
      </label>
      {kind === 'text' && (
        <label>
          {entry ? 'New value (leave empty to keep the current one)' : 'Value'}
          <span className="row">
            <Dictate>
              <input
                type={showValue ? 'text' : 'password'}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={entry ? entry.hint : 'Paste the key'}
                autoComplete="off"
                spellCheck={false}
              />
            </Dictate>
            <button type="button" className="text-button small" onClick={() => setShowValue(!showValue)}>
              {showValue ? 'Hide' : 'Show'}
            </button>
          </span>
        </label>
      )}
      <label>
        Environment variable
        <Dictate>
          <input
            value={envVar}
            onChange={(e) => {
              setEnvVar(e.target.value)
              setEnvEdited(true)
            }}
            placeholder="OPENAI_API_KEY"
            spellCheck={false}
          />
        </Dictate>
        {problem && <span className="set-error small">{problem}</span>}
        {!problem && kind === 'file' && <span className="muted small">Holds the path of a copy of the file, made outside the project while its chat runs.</span>}
      </label>
      <label>
        Notes (optional)
        <Dictate>
          <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. paper trading account" />
        </Dictate>
      </label>
      <label className="kv-check">
        <input
          type="checkbox"
          checked={money}
          onChange={(e) => {
            setMoney(e.target.checked)
            setMoneyEdited(true)
          }}
        />
        {MONEY_LABEL} <span className="muted small">(trading, payments, admin or signing keys: each project then needs your extra OK)</span>
      </label>
      <div className="row end">
        <button onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button
          className="primary"
          disabled={!canSave}
          onClick={() =>
            onSave({ name: name.trim(), envVar: envVar.trim(), notes: notes.trim(), sensitivity: money ? 'money' : 'normal', ...(value.trim() ? { value } : {}) })
          }
        >
          {entry ? 'Save' : 'Add key'}
        </button>
      </div>
    </div>
  )
}

// ---- Importing files: tick, check and edit each proposed key ----

function ImportReview({
  scan,
  busy,
  onImport,
  onCancel
}: {
  scan: KeyImportScan
  busy: boolean
  onImport: (choices: KeyImportChoice[]) => void
  onCancel: () => void
}) {
  const [choices, setChoices] = useState<KeyImportChoice[]>(() =>
    scan.rows.map((r) => ({ rowId: r.rowId, include: !r.skip, name: r.name, envVar: r.envVar, sensitivity: r.sensitivity, kind: r.kind }))
  )
  const set = (i: number, change: Partial<KeyImportChoice>) => setChoices((list) => list.map((c, j) => (j === i ? { ...c, ...change } : c)))
  const picked = choices.filter((c) => c.include)
  const bad = picked.some((c) => !c.name.trim() || envVarProblem(c.envVar))
  const names = picked.map((c) => c.envVar.trim().toUpperCase())
  const dupes = names.length !== new Set(names).size

  return (
    <div className="kv-import">
      <div className="small">
        <b>{scan.rows.length === 1 && !scan.rows[0].part ? 'Add this file' : `Found in ${scan.folder}`}</b>
        <div className="muted">
          Tick the keys to keep and check their names. Evani.App reads the files itself; nothing is shown to the agent. Keys marked money/admin need an extra OK
          for each project.
        </div>
      </div>
      <div className="kv-import-table">
        <div className="kv-import-head small muted">
          <span />
          <span>File</span>
          <span>Name</span>
          <span>Environment variable</span>
          <span>Kind</span>
          <span title={MONEY_LABEL}>Money / admin</span>
        </div>
        {scan.rows.map((r, i) => {
          const c = choices[i]
          const problem = c.include ? envVarProblem(c.envVar) : null
          return (
            <div key={r.rowId} className={`kv-import-row small${r.skip ? ' skipped' : ''}`}>
              <input type="checkbox" checked={c.include} disabled={!!r.skip} onChange={(e) => set(i, { include: e.target.checked })} aria-label={`Import ${r.file}`} />
              <span className="ellipsis" title={r.part ? `${r.file} › ${r.part}` : r.file}>
                {r.file}
                {r.part && <span className="muted"> › {r.part}</span>}
                {r.skip && <div className="muted">{r.skip}</div>}
              </span>
              {r.skip ? (
                <span className="kv-span" />
              ) : (
                <>
                  <span>
                    <Dictate>
                      <input value={c.name} disabled={!c.include} onChange={(e) => set(i, { name: e.target.value })} aria-label="Name" />
                    </Dictate>
                  </span>
                  <span>
                    <Dictate>
                      <input
                        value={c.envVar}
                        disabled={!c.include}
                        onChange={(e) => set(i, { envVar: e.target.value })}
                        aria-label="Environment variable"
                        spellCheck={false}
                        className={problem ? 'kv-bad' : ''}
                        title={problem ?? ''}
                      />
                    </Dictate>
                  </span>
                  {r.switchable ? (
                    <select value={c.kind} disabled={!c.include} onChange={(e) => set(i, { kind: e.target.value as KeyKind })} aria-label="Kind">
                      <option value="text">Text</option>
                      <option value="file">File</option>
                    </select>
                  ) : (
                    <span className="muted">{r.kind === 'file' ? 'File' : 'Text'}</span>
                  )}
                  <span title={r.why ?? ''}>
                    <input
                      type="checkbox"
                      checked={c.sensitivity === 'money'}
                      disabled={!c.include}
                      onChange={(e) => set(i, { sensitivity: e.target.checked ? 'money' : 'normal' })}
                      aria-label={MONEY_LABEL}
                    />
                  </span>
                </>
              )}
            </div>
          )
        })}
      </div>
      {dupes && <div className="muted small">Two ticked keys share a variable name: that’s fine in the vault, but a project can only get one of them.</div>}
      <div className="row end">
        <button onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button className="primary" disabled={busy || !picked.length || bad} onClick={() => onImport(choices)}>
          Import {picked.length} {picked.length === 1 ? 'key' : 'keys'}
        </button>
      </div>
    </div>
  )
}

// ---- The project on screen: which keys it gets, and its .env ----

function ProjectKeys({ project, view, usable }: { project?: { id: string; name: string }; view: KeyVaultView; usable: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  if (!project) {
    return (
      <SettingGroup title="Keys for a project" settingId="projectKeys" plain>
        <p className="muted small">Open a project to choose which keys it gets.</p>
      </SettingGroup>
    )
  }

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const give = (k: KeyEntryView, on: boolean) => {
    if (on && k.sensitivity === 'money') {
      const ok = confirm(
        `“${k.name}” can spend money or change admin settings.\n\nGive it to ${project.name}? Its agents and preview servers could use it for anything the key allows.`
      )
      if (!ok) return
    }
    void run(async () => {
      await api.keysGrant(project.id, k.id, on, on && k.sensitivity === 'money')
    })
  }

  const writeEnv = () =>
    run(async () => {
      const plan = await api.keysEnvPlan(project.id)
      if (plan.tracked) {
        setError('.env is already saved in this project’s git history, so keys written there could be committed. Take it out of git first (git rm --cached .env).')
        return
      }
      if (!plan.names.length) {
        setError(
          plan.skippedFiles.length ? 'This project only has file keys, which can’t go in a .env file.' : 'Tick some keys for this project first.'
        )
        return
      }
      const ok = confirm(
        `Write ${plan.names.length} ${plan.names.length === 1 ? 'key' : 'keys'} (${plan.names.join(', ')}) into ${plan.file}?\n\n` +
          'This makes a plain-text copy of the keys in the project folder: anything that can read the folder, agents included, can read them.' +
          (plan.envExists ? ' Other lines already in the file are kept.' : '') +
          (plan.skippedFiles.length ? `\n\nFile keys (${plan.skippedFiles.join(', ')}) aren’t written: they’re only available inside Evani.App.` : '')
      )
      if (!ok) return
      let addToGitignore = false
      if (!plan.gitignoreCovers) {
        if (!confirm('.env isn’t in this project’s .gitignore yet. Add it, so git never saves the keys? (The file is only written if it is.)')) return
        addToGitignore = true
      }
      const r = await api.keysWriteEnv(project.id, addToGitignore)
      setNotice(`Wrote ${r.written.length} ${r.written.length === 1 ? 'key' : 'keys'} to ${r.file}${r.gitignoreAdded ? ', and added .env to .gitignore' : ''}.`)
    })

  const given = view.entries.filter((k) => k.projects.includes(project.id)).length
  return (
    <SettingGroup
      title={`Keys for ${project.name}`}
      settingId="projectKeys"
      hint="Tick the keys this project’s agents and preview servers may use. They get them when its chat next starts (restart the chat to apply now); agents are told the variable names, never the values."
      plain
    >
      {error && <div className="error-line">{error}</div>}
      {notice && <div className="info-line">{notice}</div>}
      {view.entries.length === 0 ? (
        <p className="muted small">The vault is empty. Add keys above first.</p>
      ) : (
        <div className="kv-list">
          {view.entries.map((k) => {
            const on = k.projects.includes(project.id)
            const waiting = k.unconfirmed.includes(project.id)
            return (
              <label key={k.id} className="kv-grant">
                <input type="checkbox" checked={on || waiting} disabled={busy || !usable} onChange={(e) => give(k, e.target.checked)} />
                <span className="kv-grant-text">
                  {k.name} <code className="small">{k.envVar}</code>
                  {k.sensitivity === 'money' && <span className="kv-badge money">Money / admin</span>}
                </span>
                {waiting && (
                  <button
                    className="small"
                    disabled={busy}
                    title="It was marked money/admin after you gave it to this project"
                    onClick={(e) => {
                      e.preventDefault()
                      give(k, true)
                    }}
                  >
                    Needs your OK
                  </button>
                )}
              </label>
            )
          })}
        </div>
      )}
      <div className="row kv-env">
        <button disabled={busy || !usable || !given} onClick={writeEnv}>
          Write .env file…
        </button>
        <span className="muted small">For frameworks that read keys from a .env file. Makes a plain-text copy in the project folder (kept out of git).</span>
      </div>
    </SettingGroup>
  )
}
