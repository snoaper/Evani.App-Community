// Settings › Evani Remote (src/main/remote.ts, docs/remote.md): use Evani from
// a phone or any browser. Part of Premium: without it this shows only the
// upgrade prompt (PremiumGate). With it: the
// switch, the address phones open, the one pairing QR code (the address plus a
// one-time secret; scanning it pairs the phone with full access, read and
// control; a fresh one comes when it runs out), the Android app's download
// code, and the paired devices with Revoke.

import { useEffect, useMemo, useRef, useState } from 'react'
import qrcode from 'qrcode-generator'
import type { RemoteScope } from '../../../shared/remoteProtocol'
import PremiumGate, { usePremium } from './PremiumGate'
import { SCOPE_LABEL, seenLabel, type RemotePendingView, type RemoteRelayView, type RemoteView } from '../../../shared/remoteView'
import { PAIRING_SUGGEST } from '../../../shared/cardSuggest'
import { api, errorText } from '../util'
import { SettingGroup, SettingRow, Toggle } from './SettingRow'
import Dictate from './Dictate'
import { RelayPageWarning } from './RelayPageNotice'
import '../remoteSettings.css'
import '../ask.css' // the "Recommended" mark

export default function RemoteSettings() {
  const [view, setView] = useState<RemoteView | null>(null)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const [androidCode, setAndroidCode] = useState(false)
  const premium = usePremium()

  useEffect(() => {
    void api
      .remoteState()
      .then(setView)
      .catch((e) => setError(errorText(e)))
    return api.onRemoteUpdate(setView)
  }, [])

  // The QR code's countdown, and "last seen" (each second while a code is up, else each 20 s).
  const live = view?.offer
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), live ? 1000 : 20_000)
    return () => clearInterval(t)
  }, [live])

  // The one pairing QR code is up whenever this screen is: made on opening and
  // again when it runs out (not after a phone used it, or wrong tries locked it:
  // those show a button). At most one try every 2 seconds. Leaving the screen
  // takes the code down.
  const ready = !!view?.entitled && !!view.enabled && !!view.listening
  const expired = !!view?.offer && view.offer.exp <= now
  const wantsCode = ready && (view?.offerState === 'none' || view?.offerState === 'expired' || expired)
  const lastAuto = useRef(0)
  useEffect(() => {
    if (!wantsCode || Date.now() - lastAuto.current < 2000) return
    lastAuto.current = Date.now()
    void api
      .remotePair()
      .then(setView)
      .catch((e) => setError(errorText(e)))
  }, [wantsCode, now])
  useEffect(
    () => () => {
      void api.remoteCancelPair().catch(() => undefined)
    },
    []
  )

  const act = async (fn: () => Promise<RemoteView>) => {
    setError('')
    try {
      setView(await fn())
    } catch (e) {
      setError(errorText(e))
    }
  }

  if (!view) return error ? <p className="remote-error small">{error}</p> : <p className="muted small">Loading…</p>

  // Not part of this account (Premium): the upgrade prompt, nothing else.
  if (!view.entitled)
    return (
      <SettingGroup title="Evani Remote" settingId="remoteSwitch">
        <div className="remote-buy" data-remote="buy">
          <PremiumGate feature="remote" view={premium} compact />
        </div>
        {view.relay && <RelayStatus relay={view.relay} />}
      </SettingGroup>
    )

  // Through Evani's relay: the way in, nothing else to install on the phone.
  const viaRelay = view.relay?.status === 'connected'
  // The pairing code can be asked for while the relay is in, or coming in (resting or between tries: asking wakes it).
  const relayComing = view.relay?.status === 'connecting' || view.relay?.status === 'offline'
  const canPair = view.listening || relayComing

  const left = view.offer ? Math.max(0, Math.ceil((view.offer.exp - now) / 1000)) : 0
  const offerNote =
    view.offerState === 'locked'
      ? 'That code was locked after 3 wrong tries. Make a new one to pair a phone.'
      : view.offerState === 'used' && !view.pending.length
        ? 'Paired. Your phone is under Paired devices below, with full access.'
        : ''

  return (
    <div className="remote-settings" data-remote="settings">
      <SettingGroup title="Evani Remote">
        <SettingRow id="remoteSwitch" description="Lets your phone open your projects, chats, threads, mail and the Evani library from anywhere, through Evani’s end-to-end encrypted relay. Off until you turn it on.">
          <Toggle id="remoteSwitch" checked={view.enabled} onChange={(on) => void act(() => api.remoteSetEnabled(on))} />
        </SettingRow>
        {view.enabled && (
          <div className="remote-status small" data-remote="status">
            {viaRelay ? (
              <>
                <span className="remote-dot on" /> On. Your phone connects through Evani’s encrypted relay, from anywhere.
              </>
            ) : view.problem ? (
              <span className="remote-error">{view.problem}</span>
            ) : view.listening && view.address ? (
              <>
                <span className="remote-dot on" /> On, on this PC only (a test copy): <b className="remote-address">{view.address}</b>
              </>
            ) : relayComing ? (
              <span className="muted">Waiting for Evani’s relay. Your phone connects once it is in.</span>
            ) : (
              <span className="muted">Starting…</span>
            )}
          </div>
        )}
        {view.enabled && view.relay && <RelayStatus relay={view.relay} />}
        {view.enabled && view.relayPage && <RelayPageWarning page={view.relayPage} />}
        {error &&<p className="remote-error small">{error}</p>}
      </SettingGroup>

      {view.enabled && canPair && (
        <SettingGroup title="Pair a phone" settingId="remotePair">
          <div className="remote-pair">
            {view.offer && left > 0 ? (
              <div className="remote-offer" data-remote="offer" data-offer-url={view.offer.url}>
                <QrCode text={view.offer.url} />
                <div className="remote-offer-text">
                  <p>Open the Evani Remote app on your phone and scan this code. That’s all: the phone is paired with full access, so it can read and send, as if you were here.</p>
                  <p className="muted small">
                    Works once, for {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')} more; a new code comes by itself. It goes through Evani’s encrypted relay: nothing else to install.
                  </p>
                </div>
              </div>
            ) : view.offerState === 'used' || view.offerState === 'locked' ? (
              <div className="remote-pair-start">
                {offerNote && <p className="muted small">{offerNote}</p>}
                <button type="button" className="primary" data-remote="pair" onClick={() => void act(() => api.remotePair())}>
                  {view.offerState === 'used' ? 'Pair another phone' : 'New code'}
                </button>
              </div>
            ) : view.offerWaiting ? (
              <p className="muted small" data-remote="offer-waiting">
                Getting the code ready through Evani’s relay…
              </p>
            ) : (
              <div className="remote-pair-start">
                <button type="button" className="primary" data-remote="pair" onClick={() => void act(() => api.remotePair())}>
                  Show the pairing code
                </button>
              </div>
            )}
            {view.pending.map((p) => (
              <PendingCard key={p.id} pending={p} onDone={setView} onError={setError} />
            ))}
          </div>
        </SettingGroup>
      )}

      {view.enabled && view.android && (
        <SettingGroup title="Android app">
          <div className="remote-pair" data-remote="android">
            {androidCode ? (
              <div className="remote-offer" data-android-url={view.android.url}>
                <QrCode text={view.android.url} label="QR code for getting the Android app" />
                <div className="remote-offer-text">
                  <p>Scan this with your Android phone’s camera to download the Evani Remote app (version {view.android.versionName}). Open the downloaded file to install it, then open the app and scan the pairing code above.</p>
                  <p className="muted small">
                    Or open <b>{view.android.url}</b> on the phone.
                  </p>
                  <button type="button" onClick={() => setAndroidCode(false)}>
                    Hide
                  </button>
                </div>
              </div>
            ) : (
              <div className="remote-pair-start">
                <p className="muted small">An app for Android phones that scans the pairing code above and opens Evani Remote full screen, with its own icon. It updates itself with Evani.App.</p>
                <button type="button" data-remote="android-show" onClick={() => setAndroidCode(true)}>
                  Get the Android app
                </button>
              </div>
            )}
          </div>
        </SettingGroup>
      )}

      <SettingGroup title="Paired devices" settingId="remoteDevices">
        {view.devices.length ? (
          <ul className="remote-devices" data-remote="devices">
            {view.devices.map((d) => (
              <li key={d.id} className="remote-device" data-device={d.name}>
                <span className={`remote-dot${d.online ? ' on' : ''}`} />
                <div className="remote-device-text">
                  <b>{d.name}</b>
                  <span className="muted small">
                    {SCOPE_LABEL[d.scope]} · {seenLabel(d.lastSeen, now, d.online)}
                  </span>
                </div>
                <RevokeButton name={d.name} onRevoke={() => act(() => api.remoteRevoke(d.id))} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small remote-empty">No phones yet. Pair one above; you can cut any of them off here at any time.</p>
        )}
      </SettingGroup>
    </div>
  )
}

// A phone that scanned the code and is waiting: check the number, name it, choose what it may do.
function PendingCard({ pending, onDone, onError }: { pending: RemotePendingView; onDone: (v: RemoteView) => void; onError: (e: string) => void }) {
  const [name, setName] = useState(pending.name)
  const [scope, setScope] = useState<RemoteScope>('view')
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<RemoteView>) => {
    setBusy(true)
    try {
      onDone(await fn())
    } catch (e) {
      onError(errorText(e))
      setBusy(false)
    }
  }
  return (
    <div className="remote-pending" data-remote="pending">
      <p>
        A phone wants to connect. Only allow it if it shows <b className="remote-code">{pending.code}</b> too.
      </p>
      <label className="remote-field">
        <span className="small muted">Name</span>
        <Dictate>
          <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} data-remote="name" />
        </Dictate>
      </label>
      <div className="remote-scopes" role="radiogroup" aria-label="What it may do">
        {(['view', 'send'] as const).map((s) => (
          <label key={s} className="remote-scope">
            <input type="radio" name={`scope-${pending.id}`} checked={scope === s} onChange={() => setScope(s)} data-scope={s} />
            {SCOPE_LABEL[s]}
          </label>
        ))}
      </div>
      <div className="remote-actions">
        <button type="button" className="primary" disabled={busy} data-remote="approve" onClick={() => void run(() => api.remoteApprove(pending.id, name, scope))}>
          Allow
        </button>
        {/* The suggested choice (src/shared/cardSuggest.ts PAIRING_SUGGEST): only you can compare the numbers. */}
        <button type="button" className={PAIRING_SUGGEST.pick === 'reject' ? 'recommended' : undefined} disabled={busy} data-remote="reject" onClick={() => void run(() => api.remoteReject(pending.id))}>
          Don’t allow
          {PAIRING_SUGGEST.pick === 'reject' && <span className="rec-badge">Recommended</span>}
        </button>
      </div>
      <div className="rec-why">
        <strong>Recommended:</strong> {PAIRING_SUGGEST.why}
      </div>
    </div>
  )
}

// Revoke asks once more first: the phone is cut off at once and has to pair again.
function RevokeButton({ name, onRevoke }: { name: string; onRevoke: () => Promise<void> }) {
  const [sure, setSure] = useState(false)
  if (!sure)
    return (
      <button type="button" data-remote="revoke" onClick={() => setSure(true)}>
        Revoke
      </button>
    )
  return (
    <span className="remote-revoke-sure">
      <span className="small">Cut {name} off?</span>
      <button type="button" className="danger" data-remote="revoke-yes" onClick={() => void onRevoke()}>
        Revoke
      </button>
      <button type="button" onClick={() => setSure(false)}>
        Keep
      </button>
    </span>
  )
}

// The QR code as an SVG: black on white in both themes (so cameras read it), with a quiet border.
function QrCode({ text, label = 'QR code for pairing a phone' }: { text: string; label?: string }) {
  const { size, path } = useMemo(() => {
    const qr = qrcode(0, 'M')
    qr.addData(text)
    qr.make()
    const n = qr.getModuleCount()
    let d = ''
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`
    return { size: n, path: d }
  }, [text])
  return (
    <svg className="remote-qr" viewBox={`-4 -4 ${size + 8} ${size + 8}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect x={-4} y={-4} width={size + 8} height={size + 8} fill="#ffffff" />
      <path d={path} fill="#000000" />
    </svg>
  )
}

// Evani's relay: its status, its address and this PC's relay ID (for the relay's list of PCs).
const RELAY_LABEL: Record<RemoteRelayView['status'], string> = {
  connected: 'Connected',
  connecting: 'Connecting…',
  offline: 'Offline',
  'not-premium': 'Not Premium',
  off: 'Off'
}

function RelayStatus({ relay }: { relay: RemoteRelayView }) {
  return (
    <div className="remote-status remote-relay small" data-remote="relay" data-relay-status={relay.status}>
      <div>
        <span className={`remote-dot${relay.status === 'connected' ? ' on' : ''}`} /> Evani relay: <b>{RELAY_LABEL[relay.status]}</b>
        {relay.status === 'offline' && relay.why && <span className="muted"> {relay.why}</span>}
      </div>
      <div className="muted">
        Relay address: <span className="remote-address">{relay.url}</span>
      </div>
      {relay.id && (
        <div className="muted">
          This PC’s relay ID: <span className="remote-address" data-remote="relay-id">{relay.id}</span>
        </div>
      )}
    </div>
  )
}
