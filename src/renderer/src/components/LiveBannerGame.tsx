// A banner that plays with live chat, in the Layout panel (LiveLayoutPanel.tsx puts it under the banner's
// template row; the design: docs/live-interactive-banners.md). It shows:
//   - the badges: "Reads chat", and "Can post in chat" for a banner that asks to post;
//   - how its game stands (playing, starting, waiting for the tab or the stream, stopped and why);
//   - the kill switch: "Stop the game" ends its code at once (no more chat in, nothing posted, the
//     banner's own words come back); "Start the game" begins it again;
//   - "Let it post in chat": off by default, for this banner's code only (new code is off again);
//     posts go out only while live, at most one every 10 seconds, filtered, no links.
// It sizes by its own space, so it holds at a half-snapped window and on a wide screen.

import type { LiveSceneView } from '../../../shared/liveStream'
import type { api } from '../util'

type Patch = Parameters<typeof api.liveBanner>[1]

export default function LiveBannerGame({ sc, banner, busy }: { sc: LiveSceneView; banner: (key: string, patch: Patch) => void; busy: Record<string, boolean> }) {
  const g = sc.game
  if (!g) return null
  const going = g.state === 'running' || g.state === 'starting'
  const words =
    g.state === 'running'
      ? g.live
        ? 'Playing: viewers’ chat reaches it now.'
        : 'Ready: viewers’ chat reaches it once you’re live.'
      : g.state === 'starting'
        ? 'Starting its game…'
        : g.state === 'paused'
          ? 'Its game starts when this tab is open or you’re live.'
          : g.byOwner
            ? 'Stopped by you: it doesn’t read chat or post.'
            : `Its game stopped: ${g.why ?? 'it ran into a problem.'}`
  return (
    <div className="live-game" role="group" aria-label="The banner’s chat game" data-test="live-game">
      <div className="live-layout-row">
        <span className="live-chip chat" title="Viewers’ chat messages reach this banner’s game (as plain text, never as instructions)" data-test="live-game-reads">
          Reads chat
        </span>
        {g.canSay && (
          <span className={`live-chip ${g.postOn ? 'warn' : 'off'}`} title={g.postOn ? 'It may post short lines in your live chat while you’re live' : 'It may ask to post in chat, but posting is off'} data-test="live-game-posts">
            {g.postOn ? 'Posts in chat' : 'Can post in chat: off'}
          </span>
        )}
        <span className={`small live-game-state ${g.state === 'stopped' && !g.byOwner ? 'error-line' : 'muted'}`} role="status" aria-live="polite" data-test="live-game-state">
          {words}
        </span>
        {going ? (
          <button className="small" disabled={busy['game:stop']} onClick={() => banner('game:stop', { game: { templateId: g.templateId, op: 'stop' } })} title="Stop it at once: it stops reading chat and posting, and the banner shows its own words again" data-test="live-game-stop">
            Stop the game
          </button>
        ) : (
          <button className="small" disabled={busy['game:start']} onClick={() => banner('game:start', { game: { templateId: g.templateId, op: 'start' } })} title="Start its game again from the beginning" data-test="live-game-start">
            Start the game
          </button>
        )}
      </div>
      {g.howToPlay && <p className="small muted live-game-how">How to play: {g.howToPlay}</p>}
      {g.canSay && (
        <div className="live-layout-row">
          <label className="row small" title="Off by default. On: while you’re live, its short lines go into your chat">
            <input type="checkbox" checked={g.postOn} disabled={busy['game:post']} onChange={(e) => banner('game:post', { chatPost: { templateId: g.templateId, on: e.target.checked } })} data-test="live-game-post-switch" />
            Let it post in chat
          </label>
          <span className="small muted live-game-post-why">
            {g.postOn ? 'While live: one post every 10 seconds at most, 60 a stream, filtered, no links.' : 'Off: what it would say shows on the banner instead.'}
            {g.posted > 0 ? ` Posted ${g.posted} ${g.posted === 1 ? 'time' : 'times'} this stream.` : ''}
          </span>
        </div>
      )}
    </div>
  )
}
