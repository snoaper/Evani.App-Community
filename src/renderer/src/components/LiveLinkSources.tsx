// Evani.Live › Screen share › "Receive from Evani.Link": another PC's screen through Evani.Link, the
// owner's own PC-to-PC link (src/shared/liveLink.ts, src/main/liveLink.ts, docs/evani-link-receive.md).
//
//   - the paired PCs sharing their screen now, picked like a screen (the same tile and "on" mark);
//   - what the picked one is doing: connecting, receiving W×H at N fps, source lost, reconnecting;
//   - the link's health while it is received: delay, pictures a second, dropped (linkReadout);
//   - the picture asked for: full HD at 60 by default; the sharper-picture option is set in Settings › Evani Plus now (a pointer here);
//   - plain setup words when Evani.Link isn't running on this PC, or is too old;
//   - the one state line of the Evani.Link built into Evani.App, in the same words as Settings › Evani Plus
//     › Evani.Link and screen share (builtInLinkWords in src/shared/linkAgent.ts, the one source): on and linked, the other PC runs a
//     different Evani.Link, couldn't be built on this PC, switched off;
//   - Look again.
// It sizes by its own width (the section's @container), so it fits a 700 px half window.

import { useEffect, useState } from 'react'
import type { LiveView } from '../../../shared/liveStream'
import { builtInLinkWords } from '../../../shared/linkAgent'
import { EMPTY_LINK_VIEW, LINK_FEATURE, LINK_NETWORK_HELP, LINK_SENDER_HELP, linkAgentWords, linkLinkWords, linkNameOf, linkReadout, isLinkSourceId } from '../../../shared/liveLink'
import { api } from '../util'
import { useLinkAgent } from '../linkAgentStore'
import { useLinkLook } from './LinkLookViewer'
import { LOOK_BUTTON } from '../../../shared/linkSetup'

type Act = (key: string, fn: () => Promise<{ ok: boolean; error?: string }>) => void

// Evani.Link and its screen-share option are set up and switched on in Settings › Evani Plus now: here only pointers stay.
const LINK_SHARP_MOVED = 'The sharper picture is one setting for the whole link, in Settings › Evani Plus.'
const openLinkSettings = () => window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'plus', setting: 'evaniLink' } }))

const DOT ={ good: 'connected', busy: 'connecting', bad: 'lost', off: 'idle' } as const

// first: shown above this PC's screens and windows while a PC is sharing (the obvious pick), else below them.
export function LiveLinkSources({ view, pid, busy, act, first = false }: { view: LiveView; pid: string; busy: Record<string, boolean>; act: Act; first?: boolean }) {
  const link = view.link ?? EMPTY_LINK_VIEW
  const [now, setNow] = useState(() => Date.now())
  // "Still connecting…" after 10 s needs a clock while it connects
  useEffect(() => {
    if (link.link?.state !== 'connecting') return
    const t = setInterval(() => setNow(Date.now()), 2000)
    return () => clearInterval(t)
  }, [link.link?.state])
  const picked = view.sourceId && isLinkSourceId(view.sourceId) ? linkNameOf(view.sourceId) || 'The other PC' : null
  const look = useLinkLook() // "Look at it": the shared screen inside this window, without streaming it
  const { view: built } = useLinkAgent() // the one shared copy of the built-in Evani.Link's state (also Settings › Evani Plus and the sidebar switch)
  const words = built && built.run !== 'unsupported' ? builtInLinkWords(built) : null
  // Evani.App's own Evani.Link isn't running (off, not built, other copy, starting, stopping): its words say why
  const own = words && built?.run !== 'running' ? words : null
  const setup = own ?? linkAgentWords(link)
  const readout = picked ? linkReadout(link.link) : null
  const retry = (
    <button className="small" disabled={busy['link:retry'] || link.searching} onClick={() => act('link:retry', () => api.liveLink(pid, 'retry'))} data-test="live-link-retry">
      Look again
    </button>
  )

  return (
    <div className={`live-link${first ? ' first' : ''}`} data-test="live-link" data-agent={link.agent}>
      <div className="live-link-head">
        <h4>{LINK_FEATURE}</h4>
        <span className="live-link-sub muted small ellipsis" title="Show another of your PCs’ screens, through Evani.Link">
          Another of your PCs’ screens
        </span>
      </div>

      {words && !own && (
        <div className="live-link-state" data-test="live-link-state" data-tone={words.tone} title={[words.title, ...words.lines].join(' ')}>
          <div className="row small live-link-state-title">
            <span className={`live-link-dot ${DOT[words.tone]}`} aria-hidden="true" />
            <span className="ellipsis">{words.title}</span>
          </div>
          {words.lines.length > 0 && <p className="muted small live-link-clamp live-link-state-lines">{words.lines.join(' ')}</p>}
        </div>
      )}

      {setup ? (
        <div className="live-link-setup" role="status" data-test="live-link-setup" data-tone={own?.tone} title={own ? [own.title, ...own.lines].join(' ') : undefined}>
          <b>{setup.title}</b>
          {setup.lines.map((l) => (
            <p key={l} className={own ? 'small live-link-clamp' : 'small'}>
              {l}
            </p>
          ))}
          {link.agent !== 'starting' && (
            <div className="row wrap live-link-setup-buttons">
              {retry}
              <button className="small" onClick={openLinkSettings} data-test="live-link-settings">
                Evani.Link settings
              </button>
            </div>
          )}
        </div>
      ) : (
        <>
          {link.sources.length === 0 ? (
            <div className="live-link-none row wrap" data-test="live-link-none">
              <p className="muted small live-link-clamp" title={LINK_SENDER_HELP}>
                {link.searching ? 'Looking for your PCs…' : link.text || 'No PC is sharing its screen right now.'} {link.searching || link.text ? '' : LINK_SENDER_HELP}
              </p>
              {retry}
            </div>
          ) : (
            <div className="live-sources live-link-list" role="listbox" aria-label="Your PCs sharing their screen">
              {link.sources.map((s) => {
                const on = s.id === view.sourceId
                return (
                  <button
                    key={s.id}
                    role="option"
                    aria-selected={on}
                    className={`live-source${on ? ' on' : ''}`}
                    title={`${s.name}${s.width ? ` · ${s.width} × ${s.height}` : ''}`}
                    disabled={busy.source}
                    onClick={() => !on && act('source', () => api.liveSetSource(pid, s.id))}
                    data-test="live-link-source"
                    data-id={s.id}
                  >
                    <span className="live-thumb live-link-thumb" aria-hidden="true">
                      <span className="live-link-mark">PC</span>
                    </span>
                    <span className="live-source-title ellipsis">{s.name}</span>
                    <span className="live-source-kind muted small ellipsis">{s.width ? `Its screen · ${s.width} × ${s.height}` : 'Its screen'}</span>
                  </button>
                )
              })}
            </div>
          )}
          {link.sources.length > 0 && (api as Partial<typeof api>).linkSetupLookSource && (
            <div className="live-link-look row wrap small" data-test="live-link-look-row">
              {link.sources.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="small"
                  disabled={look.busy}
                  title={`Look at ${s.name}’s screen here, without streaming it`}
                  onClick={() => void look.open(() => (api as Partial<typeof api>).linkSetupLookSource!(s.id))}
                  data-test="live-link-look"
                >
                  <span className="ellipsis">{link.sources.length > 1 ? `${LOOK_BUTTON}: ${s.name}` : LOOK_BUTTON}</span>
                </button>
              ))}
              {look.error && (
                <span className="live-link-look-failed" role="alert" data-test="live-link-look-failed">
                  {look.error}
                </span>
              )}
            </div>
          )}
          {look.viewer}
          {picked && (
            <div className="live-link-link row wrap small" data-test="live-link-link" data-state={link.link?.state ?? 'idle'}>
              <span className={`live-link-dot ${link.link?.state ?? 'idle'}`} aria-hidden="true" />
              <span className="ellipsis" title={linkLinkWords(link.link, picked, now) || 'Picked'}>
                {linkLinkWords(link.link, picked, now) || `${picked} is picked. Its screen shows in the Layout preview.`}
              </span>
            </div>
          )}
          {readout && (
            <dl className="live-link-health small" title={readout.title} aria-label="How the link is doing" data-test="live-link-health">
              <div>
                <dt className="muted">Delay</dt>
                <dd data-test="live-link-delay">{readout.delay}</dd>
              </div>
              <div>
                <dt className="muted">Pictures a second</dt>
                <dd data-test="live-link-fps">{readout.fps}</dd>
              </div>
              <div>
                <dt className="muted">Dropped</dt>
                <dd data-test="live-link-dropped">{readout.dropped}</dd>
              </div>
            </dl>
          )}
          {link.sharpOffered && (
            <p className="muted small live-link-sharp live-link-clamp" data-test="live-link-sharp-moved" title={LINK_SHARP_MOVED}>
              {LINK_SHARP_MOVED}{' '}
              <button type="button" className="text-button small" onClick={openLinkSettings} data-test="live-link-sharp-go">
                Open Evani Plus
              </button>
            </p>
          )}
          <p className="muted small live-link-help live-link-clamp" title={LINK_NETWORK_HELP}>
            {LINK_NETWORK_HELP} Pictures only: its sound isn’t carried.
          </p>
        </>
      )}
    </div>
  )
}
