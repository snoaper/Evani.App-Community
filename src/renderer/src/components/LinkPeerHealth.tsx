// The other PC's health under the Evani.Link box (the owner, 21 Nov 2026: "the other pc evani keeps closing anyway for
// us to check on it's health"): whether its Evani.App runs, for how long and which version, how busy it is, a warning
// when its memory is nearly full, and its last unexpected close. The words: shared/pcHealth.ts healthLines; the data
// comes with project sync's hellos (BuiltInLinkPeer.health). Nothing shows for a PC this one isn't synced with.
// Each line wraps inside its own width (the lqp container), so it fits a 700 px half window and a 2560 px screen alike.

import { useEffect, useState } from 'react'
import type { BuiltInLinkPeer } from '../../../shared/linkAgent'
import { closeTitle, healthLines, pcWho } from '../../../shared/pcHealth'

export default function LinkPeerHealth({ peer }: { peer: BuiltInLinkPeer | null }) {
  const [now, setNow] = useState(() => Date.now())
  const f = peer?.health
  // "up 12 min" moves on between hellos
  useEffect(() => {
    setNow(Date.now())
    if (!f) return
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [f])
  if (!peer || !f) return null
  const who = pcWho(peer.name, peer.device?.form)
  const lines = healthLines(f, who, now)
  if (!lines.length) return null
  const crash = closeTitle(f, who, now)
  return (
    <div className="link-peer-health" data-test="link-peer-health" role="group" aria-label={`${who}: health`}>
      <span className="link-peer-health-title" title={peer.name || who}>
        {peer.name && who !== peer.name ? `${who} (${peer.name})` : who}
      </span>
      {lines.map((l) => (
        <span key={l.key} className="link-peer-health-line" data-tone={l.tone} data-test={`link-peer-health-${l.key}`} title={l.key === 'close' ? crash : l.text}>
          <span className="link-quick-dot" data-tone={l.tone === 'warn' ? 'busy' : l.tone} aria-hidden="true" />
          <span className="link-peer-health-text">{l.text}</span>
        </span>
      ))}
    </div>
  )
}
