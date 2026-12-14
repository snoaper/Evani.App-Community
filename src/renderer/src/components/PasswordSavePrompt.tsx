// The Browser tab's "Save this login?" banner (src/main/passwordVault.ts holds
// the login in memory while it's up). Nothing is saved until you choose Save;
// the password itself never reaches the window, only the site and username.

import { useEffect, useState } from 'react'
import { PASSWORD_AI_LINE, siteLabel, type PasswordOffer, type PasswordOfferAnswer } from '../../../shared/passwords'
import { api, errorText } from '../util'
import Dictate from './Dictate'

export default function PasswordSavePrompt({ projectId }: { projectId: string }) {
  const [offer, setOffer] = useState<PasswordOffer | null>(null)
  const [username, setUsername] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    const show = (next: PasswordOffer | null) => {
      if (!live) return
      setOffer(next)
      setUsername(next?.username ?? '')
      setError('')
    }
    api
      .passwordsOffers()
      .then((offers) => show(offers.find((o) => o.projectId === projectId) ?? null))
      .catch(() => {})
    const off = api.onPasswordOffer((message) => {
      if (message.projectId === projectId) show(message.offer)
    })
    return () => {
      live = false
      off()
    }
  }, [projectId])

  if (!offer) return null

  const answer = async (choice: PasswordOfferAnswer) => {
    setBusy(true)
    setError('')
    try {
      await api.passwordsAnswer(offer.offerId, choice, choice === 'save' ? username.trim() : undefined)
      setOffer(null)
    } catch (e) {
      setError(errorText(e))
      if (/gone/i.test(errorText(e))) setOffer(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="banner password-offer" title={PASSWORD_AI_LINE}>
      <span>
        {offer.update ? 'Update the saved password for' : 'Save this login for'} <b>{siteLabel(offer.origin)}</b>?
      </span>
      <Dictate>
        <input
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="Username"
          aria-label="Username"
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
          style={{ maxWidth: 220 }}
        />
      </Dictate>
      {error && <span className="set-error small">{error}</span>}
      <span className="spacer" />
      <button className="primary" disabled={busy} onClick={() => void answer('save')} title="Saved encrypted on this computer (Settings > Passwords)">
        {offer.update ? 'Update' : 'Save'}
      </button>
      <button disabled={busy} onClick={() => void answer('notNow')}>
        Not now
      </button>
      <button disabled={busy} onClick={() => void answer('never')} title="Never offer to save logins for this site (you can change this in Settings > Passwords)">
        Never for this site
      </button>
    </div>
  )
}
