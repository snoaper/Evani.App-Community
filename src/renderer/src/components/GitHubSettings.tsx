// Settings → GitHub: the GitHub app ID that signing in with a code needs (a
// public Client ID, not a secret), how to get one, and the one GitHub account
// Evani.App uses for every project, with Sign out. The token itself never
// reaches this window (src/main/github.ts keeps it encrypted).

import { useEffect, useState } from 'react'
import type { GitHubStatus } from '../../../shared/github'
import { api, errorText } from '../util'
import { SettingRow, controlId } from './SettingRow'
import Dictate from './Dictate'
import '../github.css'

// Which part to show: 'account' (the GitHub account, with Sign out) and 'dev' (the GitHub
// app ID, under For developers). Leave out for both.
export type GitHubPart = 'account' | 'dev'

export default function GitHubSettings({ parts }: { parts?: GitHubPart[] } = {}) {
  const has = (p: GitHubPart) => !parts || parts.includes(p)
  const [status, setStatus] = useState<GitHubStatus | null>(null)
  const [clientId, setClientId] = useState('')
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    void api.githubStatus().then((s) => {
      setStatus(s)
      setClientId(s.clientId)
    })
    return api.onGitHub((s: GitHubStatus) => setStatus(s))
  }, [])

  const save = async () => {
    setError('')
    setSaved(false)
    try {
      const s = await api.githubSetClientId(clientId.trim())
      setStatus(s)
      setClientId(s.clientId)
      setSaved(true)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const how = (
    <div className="gh-settings">
      <ol>
        <li>On GitHub, open your picture → Settings → Developer settings → OAuth Apps → New OAuth App.</li>
        <li>Give it any name (for example Evani.App). For both web addresses, type http://localhost; they aren’t used.</li>
        <li>Press Register application, then tick Enable Device Flow and press Update application.</li>
        <li>Copy the Client ID shown at the top and paste it here. It isn’t a secret; don’t create a client secret.</li>
      </ol>
      <p className="muted">Rather not? In a project’s GitHub tab, choose “Use a token instead” and paste a personal access token.</p>
    </div>
  )

  const account = status?.account
  return (
    <>
      {has('dev') && (
      <SettingRow id="githubClientId" more={how} stack>
        <form
          className="gh-row"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <Dictate>
            <input
              id={controlId('githubClientId')}
              value={clientId}
              spellCheck={false}
              autoComplete="off"
              placeholder="Ov23li… or Iv1.…"
              onChange={(e) => {
                setClientId(e.target.value)
                setSaved(false)
              }}
            />
          </Dictate>
          <button type="submit" disabled={!status || clientId.trim() === status.clientId}>
            Save
          </button>
        </form>
        {saved && <div className="gh-ok small">Saved.</div>}
        {error && <div className="gh-hint bad">{error}</div>}
      </SettingRow>
      )}
      {has('account') && (
      <SettingRow id="githubAccount" labelFor={false}>
        {account ? (
          <span className="gh-account">
            <b>{account.login}</b>
            {status?.via === 'token' ? ' (token)' : ''}
            <button onClick={async () => setStatus(await api.githubSignOut())}>Sign out</button>
          </span>
        ) : (
          <span className="muted small">Not signed in. Sign in from a project’s GitHub tab.</span>
        )}
      </SettingRow>
      )}
    </>
  )
}
