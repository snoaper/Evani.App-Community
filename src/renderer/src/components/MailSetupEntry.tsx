// Finishing an email account (or Cloudflare domain) an agent added to the Mail tab
// (src/main/mailAgentCore.ts): on its "needs you" card and in the Mail tab's
// "Finish setting up" panel.
//
//   - Password, app password or token: a plain password field, never wrapped in
//     Dictate, never remembered anywhere else (not in the card's record, not in
//     the typed-answer cache). It goes to the main process once (mail:finishSetup /
//     mail:finishDomain), which tests the connection before saving it as connected,
//     and the field is emptied straight after, whatever the answer.
//   - Microsoft or Google sign-in (from before domain-only mail): no longer supported, so it
//     says so (RETIRED_DETAIL) in place of a sign-in button; main refuses it too.

import { useState } from 'react'
import { providerPreset, RETIRED_DETAIL, RETIRED_LINE, secretWord, type MailSetupCard } from '../../../shared/mail'
import { api, errorText } from '../util'
import '../mail.css'

interface Props {
  projectId: string
  setup: MailSetupCard
  onDone?: (message: string) => void
  autoFocus?: boolean
}

export default function MailSetupEntry({ projectId, setup, onDone, autoFocus }: Props) {
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const oauth = setup.kind === 'account' && (setup.signIn === 'microsoft' || setup.signIn === 'google')
  // The card carries the provider's plain name ("Another provider…" types its own password).
  const word = setup.kind === 'domain' ? 'Cloudflare API token' : secretWord(setup.provider === providerPreset('other')?.label ? 'other' : setup.provider)

  const finish = async () => {
    if (busy) return
    if (!oauth && !secret.trim()) return
    const value = secret
    setSecret('') // gone from the window as soon as it is sent
    setBusy(true)
    setError('')
    try {
      if (setup.kind === 'domain') await api.mailFinishDomain(projectId, setup.id, value)
      else await api.mailFinishSetup(projectId, setup.id, oauth ? undefined : value)
      onDone?.(`${setup.label} is connected.`)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  if (oauth) {
    return (
      <div className="mail-setup-entry" data-test="mail-setup-entry">
        <p className="small" data-test="mail-setup-retired">
          <strong>{RETIRED_LINE}.</strong> {RETIRED_DETAIL}
        </p>
      </div>
    )
  }

  return (
    <form
      className="mail-setup-entry"
      data-test="mail-setup-entry"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault()
        void finish()
      }}
    >
      <label className="mail-setup-label">
        <span className="small">{setup.kind === 'domain' ? `Cloudflare token for ${setup.label}` : `${word[0].toUpperCase()}${word.slice(1)} for ${setup.label}`}</span>
        <input
          type="password"
          value={secret}
          autoFocus={autoFocus}
          autoComplete="new-password"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          maxLength={1000}
          disabled={busy}
          placeholder={`Paste or type the ${word}`}
          aria-label={`${word} for ${setup.label}`}
          data-test="mail-setup-secret"
          onChange={(e) => setSecret(e.target.value)}
        />
      </label>
      <div className="row">
        <span className="muted small mail-setup-safe">Goes straight into Evani.App’s encrypted store. Agents never see it.</span>
        <button type="submit" className="primary" disabled={busy || !secret.trim()} data-test="mail-setup-submit">
          {busy ? 'Checking…' : 'Connect'}
        </button>
      </div>
      {error && (
        <div className="error-line" data-test="mail-setup-error">
          {error} Try again.
        </div>
      )}
    </form>
  )
}
