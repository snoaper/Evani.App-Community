// "Use Remote Computer's Resources" with its switch, and "View Screen Share": the second row of the owner's Evani.Link
// card (19 Nov 2026), with what shows while the switch turns off. One component for both places it shows:
//   - under the Evani.Link box at the top left of the wide sidebar, always (LinkQuickSwitch.tsx; the owner, 20 Nov);
//   - in the drop-down the narrow rail's dot opens (LinkQuickPanel.tsx).
// Wiring (tests/linkPanel.test.mjs): the resources switch goes through the one store every window follows
// (linkResourcesStore.ts, linkResources:changed), never the main side directly; View Screen Share is the Settings card's
// own read (useLinkSetup) and its "Look at it" request (linkSetup:look), shown in the same viewer (LinkLookViewer.tsx),
// which the caller opens through onLook.
//
// Turning the resources switch off while jobs run on the other PC shows "Turning off… N jobs saving progress" at once,
// can't be clicked again until it is off, and lists each job coming back; after the time limit it names the ones that
// didn't report back. Its rows size by the nearest `lqp` container (sidebarRail.css).

import { otherScreenLine } from '../../../shared/linkSetup'
import { RESOURCES_INFO, RESOURCES_LABEL, RESOURCES_NEEDS_LINK, SCREEN_SHARE_BUTTON, missedLine, resourcesLine, resourcesShownOn, stepWords, turningOffWords } from '../../../shared/linkResources'
import { useLinkAgent } from '../linkAgentStore'
import { useLinkResources } from '../linkResourcesStore'
import { api } from '../util'
import { controlId, Toggle } from './SettingRow'
import { useLinkSetup } from './LinkAgentSettings'

// A switch-on goes only from a real click or key press (as on the Settings card).
const fromOwner = (): boolean => (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive === true

export default function LinkResourcesRow({ toggleId, onLook }: { toggleId: string; onLook: (h: string) => void }) {
  const { view: v } = useLinkAgent()
  const res = useLinkResources()
  const peersKey = v ? `${v.enabled}:${v.run}:${v.peers.map((p) => `${p.name}=${p.linked}`).join(',')}` : ''
  const setup = useLinkSetup(peersKey)
  if (!v) return null
  const peer = v.peers.find((p) => p.linked) ?? v.peers[0] ?? null
  const peerName = peer?.name ?? ''

  // Use Remote Computer's Resources
  const rv = res.view
  const draining = rv?.state === 'draining'
  const resOn = resourcesShownOn(res)
  const resLocked = res.going !== null || draining || !rv
  const resWhy = !rv ? '' : !v.peers.length && rv.state === 'on' ? RESOURCES_NEEDS_LINK : ''
  const flipResources = (on: boolean) => {
    if (resLocked) return
    if (on && !fromOwner()) return
    void res.set(on)
  }
  const out = draining ? (rv?.jobs ?? []).filter((j) => j.step !== 'back').length : 0

  // View Screen Share: the linked PC's screen, when it shares it (the Settings card's "Look at it").
  const s = setup.s
  const running = v.enabled && v.run === 'running'
  const sp = s.peers.find((p) => p.name === peerName && p.linked) ?? s.peers.find((p) => p.sharing) ?? s.peers[0] ?? null
  const a = api as Partial<typeof api>
  // Only while Evani.Link itself says a PC is linked: the screen-share read can still list a PC from before it unpaired.
  const anyLinked = v.peers.some((p) => p.linked)
  const canLook = running && anyLinked && !!sp?.sharing && !!a.linkSetupLook
  const lookWhy = !running ? 'Switch Evani.Link on first.' : !anyLinked || !sp ? 'No other PC is linked.' : !sp.sharing ? otherScreenLine(sp) : ''

  return (
    <>
      <div className="lqp-res" data-test="link-quick-resources" data-state={rv?.state ?? 'none'}>
        <svg className="lqp-chip" viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="6" y="6" width="12" height="12" rx="2" />
          <rect x="9.5" y="9.5" width="5" height="5" rx="0.5" />
          <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
        </svg>
        <div className="lqp-res-words">
          <span className="lqp-res-top">
            <label className="lqp-res-label" htmlFor={controlId(toggleId)} title={RESOURCES_LABEL}>
              {RESOURCES_LABEL}
            </label>
            <span className="lqp-info" role="img" aria-label={RESOURCES_INFO} title={RESOURCES_INFO} tabIndex={0}>
              i
            </span>
          </span>
          <span className="lqp-res-line" title={resourcesLine(peerName)}>
            {resourcesLine(peerName)}
          </span>
        </div>
        <Toggle id={toggleId} checked={resOn} disabled={resLocked} title={draining ? turningOffWords(out) : resWhy || RESOURCES_LABEL} onChange={flipResources} />
        <span className="lqp-sep" aria-hidden="true" />
        <button type="button" className="lqp-look" disabled={!canLook} title={lookWhy || `${SCREEN_SHARE_BUTTON}: ${sp?.name ?? peerName}`} onClick={() => sp && canLook && onLook(sp.h)} data-test="link-quick-look">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2" y="3" width="20" height="13" rx="2" />
            <path d="M8 21h8M12 16v5" />
          </svg>
          <span className="lqp-look-text">{SCREEN_SHARE_BUTTON}</span>
          <svg className="lqp-look-full" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5" />
          </svg>
        </button>
      </div>

      {/* While it turns off: where each job coming back is. After it: the ones that didn't report back. */}
      {(draining || res.going === false) && (
        <div className="lqp-drain" role="status" data-test="link-quick-draining">
          <span className="lqp-going">
            <span className="spinner" aria-hidden="true" />
            {turningOffWords(draining ? out : 0)}
          </span>
          {draining && (rv?.jobs.length ?? 0) > 0 && (
            <ul className="lqp-jobs" data-test="link-quick-jobs">
              {rv!.jobs.map((j) => (
                <li key={j.job} data-step={j.step}>
                  <span className="lqp-job-title" title={j.title}>
                    {j.title}
                  </span>
                  <span className="lqp-job-step">{stepWords(j)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {!draining && (rv?.missed.length ?? 0) > 0 && (
        <div className="lqp-missed" role="alert" data-test="link-quick-missed">
          <p>{missedLine(rv!.missed)}</p>
          <ul className="lqp-jobs">
            {rv!.missed.map((j) => (
              <li key={j.job} data-step={j.step}>
                <span className="lqp-job-title" title={j.title}>
                  {j.title}
                </span>
                <span className="lqp-job-step">{stepWords(j)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {(res.failed || rv?.failed) && (
        <p className="lqp-failed" role="alert" data-test="link-quick-failed">
          {res.failed || rv?.failed}
        </p>
      )}
    </>
  )
}
