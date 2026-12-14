// Settings › Computer & browser › Browser: what the AI may do in the Browser tab
// (src/shared/browserAgentPolicy.ts; enforced in the main process, browserAgentPolicyCore.ts):
// "Let agents use the browser", Ask for permission or Block list, and the blocked sites.
// The block list editor shows in Block list mode; in Ask mode saved blocked sites still apply,
// and one line says so. Saved straight away.

import { useState } from 'react'
import type { Settings } from '../../../shared/types'
import { blockedStillApplyLine, browserAgentPolicyOf, MAX_BLOCKED_SITES, normalizeSiteEntry, type BrowserAgentMode, type BrowserAgentPolicy } from '../../../shared/browserAgentPolicy'
import { GOOGLE_PICTURE_LIMITS, GOOGLE_PICTURES_SETTING_LINE, googlePicturesOn } from '../../../shared/googlePictures'
import { SettingRow, Toggle, controlId } from './SettingRow'
import '../settings.css'

export default function BrowserAgentPolicySetting({ settings, save }: { settings: Settings; save: (patch: Partial<Settings>) => Promise<void> | void }) {
  const [policy, setPolicy] = useState<BrowserAgentPolicy>(() => browserAgentPolicyOf(settings))
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [google, setGoogle] = useState(() => googlePicturesOn(settings))

  const apply = (next: BrowserAgentPolicy) => {
    setPolicy(next)
    void save({ browserAgent: next })
  }

  const add = () => {
    const n = normalizeSiteEntry(draft)
    if ('error' in n) return setError(n.error)
    if (policy.blocked.includes(n.host)) return setError(`${n.host} is already blocked.`)
    if (policy.blocked.length >= MAX_BLOCKED_SITES) return setError(`You can block up to ${MAX_BLOCKED_SITES} sites.`)
    setError('')
    setDraft('')
    apply({ ...policy, blocked: [...policy.blocked, n.host] })
  }

  const remove = (host: string) => apply({ ...policy, blocked: policy.blocked.filter((h) => h !== host) })
  const count = policy.blocked.length

  return (
    <>
      <SettingRow
        id="browserAgent"
        more={
          <>
            <p>
              This is Evani.App’s own Browser tab, not your Chrome. Turned off, the AI’s browser tools stay listed but refuse every step and
              say that browser access is turned off in Settings, so the AI can tell you. Your own clicks, typed addresses and Open in Browser
              links always work.
            </p>
          </>
        }
      >
        <Toggle id="browserAgent" checked={policy.enabled} onChange={(on) => apply({ ...policy, enabled: on })} />
      </SettingRow>
      <SettingRow
        id="browserAgentMode"
        more={
          <>
            <p>
              Ask for permission: the first time the AI wants a site in a chat, you get a card. Allow this site lets it use that site for the
              rest of that chat only; a new chat asks again. Block list: the AI may open any site except the ones you list, with no cards.
            </p>
            <p>Pages on this computer (your dev servers, pages Evani.App serves) never need asking. Blocked sites stay blocked in both modes.</p>
          </>
        }
      >
        <select
          id={controlId('browserAgentMode')}
          value={policy.mode}
          disabled={!policy.enabled}
          onChange={(e) => apply({ ...policy, mode: e.target.value as BrowserAgentMode })}
        >
          <option value="ask">Ask for permission</option>
          <option value="blocklist">Block list</option>
        </select>
      </SettingRow>
      {policy.mode === 'blocklist' ? (
        <SettingRow id="browserAgentBlocked" stack labelFor={false}>
          {count > 0 && (
            <ul className="desktop-approvals" data-test="browser-blocked-list">
              {policy.blocked.map((host) => (
                <li key={host}>
                  <span className="desktop-approval-name" title={`${host} and every page under it`}>
                    {host}
                  </span>
                  <button type="button" onClick={() => remove(host)}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          <form
            className="browser-block-add"
            onSubmit={(e) => {
              e.preventDefault()
              add()
            }}
          >
            <input
              id={controlId('browserAgentBlocked')}
              type="text"
              value={draft}
              placeholder="example.com"
              aria-label="A site to block"
              aria-invalid={!!error}
              spellCheck={false}
              onChange={(e) => {
                setDraft(e.target.value)
                if (error) setError('')
              }}
            />
            <button type="submit">Block</button>
          </form>
          {error ? <p className="error small">{error}</p> : count === 0 && <p className="muted small">None yet. Type a site, like example.com; its subdomains are blocked too.</p>}
        </SettingRow>
      ) : (
        count > 0 && (
          <p className="muted small browser-block-note" data-test="browser-blocked-note">
            {blockedStillApplyLine(count)}
          </p>
        )
      )}
      <SettingRow
        id="googlePictures"
        more={
          <p>
            {GOOGLE_PICTURES_SETTING_LINE} Sign in to Google in the Browser tab yourself first. Helpers never sign in, accept Google’s terms or answer
            its checks for you: they stop and tell you. One picture at a time, at most {GOOGLE_PICTURE_LIMITS.perHour} an hour.
          </p>
        }
      >
        <Toggle
          id="googlePictures"
          checked={google && policy.enabled}
          disabled={!policy.enabled}
          title={policy.enabled ? undefined : 'Turn on “Let agents use the browser” first.'}
          onChange={(on) => {
            setGoogle(on)
            void save({ googlePictures: on })
          }}
        />
      </SettingRow>
    </>
  )
}
