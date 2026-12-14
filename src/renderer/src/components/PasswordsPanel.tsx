// Settings > Passwords: the website logins saved on this computer
// (src/main/passwordVault.ts). Site and username are listed; a password is
// fetched only when you click Reveal, and hidden again after half a minute.
// AI can list sites and usernames and add a login, but can't use a password.

import { useEffect, useRef, useState } from 'react'
import { PASSWORD_AI_LINE, siteLabel, type PasswordEntryView, type PasswordInput, type PasswordVaultView } from '../../../shared/passwords'
import { api, errorText } from '../util'
import { SettingGroup } from './SettingRow'
import Dictate from './Dictate'
import '../keys.css'

export default function PasswordsPanel() {
  const [view, setView] = useState<PasswordVaultView | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<string | null>(null) // an entry id, or 'new'

  useEffect(() => {
    let live = true
    api
      .passwordsList()
      .then((v) => live && setView(v))
      .catch((e) => live && setError(errorText(e)))
    const off = api.onPasswords((v) => live && setView(v))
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

  return (
    <SettingGroup
      title="Passwords"
      settingId="savedPasswords"
      hint={`Website logins saved on this computer, encrypted. The Browser tab offers to save a login when you sign in. ${PASSWORD_AI_LINE}`}
      plain
    >
      {view.problem && <div className="error-line">{view.problem}</div>}
      {error && <div className="error-line">{error}</div>}
      {notice && <div className="info-line">{notice}</div>}

      <div className="row wrap">
        <button className="primary" disabled={busy || !usable} onClick={() => setEditing('new')}>
          Add a login
        </button>
        <label className="kv-check">
          <input type="checkbox" checked={view.offerToSave} disabled={busy || !usable} onChange={(e) => void run(async () => void (await api.passwordsSetOffer(e.target.checked)))} />
          Offer to save logins in the Browser tab
        </label>
      </div>

      {editing === 'new' && (
        <LoginForm
          busy={busy}
          onCancel={() => setEditing(null)}
          onSave={(input) =>
            run(async () => {
              await api.passwordsAdd(input)
              setEditing(null)
              setNotice(`Saved the login for ${siteLabel(input.site)}.`)
            })
          }
        />
      )}

      {view.entries.length === 0 ? (
        usable && <p className="muted small">No saved logins yet. Sign in to a site in the Browser tab and choose Save, or add one here.</p>
      ) : (
        <div className="kv-list">
          {view.entries.map((entry) =>
            editing === entry.id ? (
              <LoginForm
                key={entry.id}
                entry={entry}
                busy={busy}
                onCancel={() => setEditing(null)}
                onSave={(input) =>
                  run(async () => {
                    await api.passwordsEdit(entry.id, input)
                    setEditing(null)
                  })
                }
              />
            ) : (
              <LoginRow
                key={entry.id}
                entry={entry}
                busy={busy}
                onError={setError}
                onEdit={() => setEditing(entry.id)}
                onDelete={() => {
                  if (!confirm(`Delete the saved login for ${entry.username || 'this site'} on ${siteLabel(entry.origin)}? This can’t be undone.`)) return
                  void run(async () => void (await api.passwordsRemove(entry.id)))
                }}
              />
            )
          )}
        </div>
      )}

      {view.neverSites.length > 0 && (
        <div className="kv-notes small">
          <div className="muted">Never offered to save on:</div>
          {view.neverSites.map((site) => (
            <div key={site} className="row">
              <span>{siteLabel(site)}</span>
              <button className="text-button small" disabled={busy} onClick={() => void run(async () => void (await api.passwordsAllowSite(site)))}>
                Offer again
              </button>
            </div>
          ))}
        </div>
      )}
    </SettingGroup>
  )
}

function LoginRow({
  entry,
  busy,
  onEdit,
  onDelete,
  onError
}: {
  entry: PasswordEntryView
  busy: boolean
  onEdit: () => void
  onDelete: () => void
  onError: (text: string) => void
}) {
  const [shown, setShown] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), [])

  const reveal = async () => {
    if (shown !== null) return setShown(null)
    try {
      setShown(await api.passwordsReveal(entry.id))
      // Hidden again after half a minute.
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setShown(null), 30_000)
    } catch (e) {
      onError(errorText(e))
    }
  }

  return (
    <div className="kv-item">
      <div className="kv-main">
        <div className="kv-title">
          <b>{siteLabel(entry.origin)}</b>
          {entry.addedBy === 'agent' && (
            <span className="kv-badge" title={entry.projectName ? `Added by AI in ${entry.projectName}` : 'Added by AI'}>
              Added by AI
            </span>
          )}
        </div>
        <div className="kv-meta small">
          {entry.username || <span className="muted">No username</span>}
          <span className="muted"> · ••••••••</span>
        </div>
        {entry.note && <div className="kv-notes muted small">{entry.note}</div>}
        {shown !== null && <pre className="kv-value">{shown}</pre>}
      </div>
      <div className="kv-actions">
        <button className="text-button small" disabled={busy} onClick={reveal}>
          {shown !== null ? 'Hide' : 'Reveal'}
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

function LoginForm({
  entry,
  busy,
  onSave,
  onCancel
}: {
  entry?: PasswordEntryView
  busy: boolean
  onSave: (input: PasswordInput) => void
  onCancel: () => void
}) {
  const [site, setSite] = useState(entry?.origin ?? '')
  const [username, setUsername] = useState(entry?.username ?? '')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [note, setNote] = useState(entry?.note ?? '')
  const canSave = !busy && site.trim() && (entry || password)

  return (
    <div className="kv-form">
      <label>
        Website
        <Dictate>
          <input value={site} onChange={(e) => setSite(e.target.value)} placeholder="https://example.com" autoFocus spellCheck={false} />
        </Dictate>
      </label>
      <label>
        Username or email
        <Dictate>
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" spellCheck={false} />
        </Dictate>
      </label>
      <label>
        {entry ? 'New password (leave empty to keep the current one)' : 'Password'}
        <span className="row">
          <Dictate>
            <input type={showPassword ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" spellCheck={false} />
          </Dictate>
          <button type="button" className="text-button small" onClick={() => setShowPassword(!showPassword)}>
            {showPassword ? 'Hide' : 'Show'}
          </button>
        </span>
      </label>
      <label>
        Note (optional)
        <Dictate>
          <input value={note} onChange={(e) => setNote(e.target.value)} />
        </Dictate>
      </label>
      <div className="row end">
        <button onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button className="primary" disabled={!canSave} onClick={() => onSave({ site: site.trim(), username: username.trim(), password, note: note.trim() })}>
          {entry ? 'Save' : 'Add login'}
        </button>
      </div>
    </div>
  )
}
