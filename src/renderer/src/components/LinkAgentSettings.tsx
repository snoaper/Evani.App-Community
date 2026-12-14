// Settings › Evani Plus › Evani.Link and screen share (src/main/linkAgent.ts, src/main/linkSetupCore.ts; the words in
// src/shared/linkAgent.ts and src/shared/linkSetup.ts; docs/evani-link-built-in.md). The one place the Evani.Link built
// into Evani.App is set up. The owner, 18 Nov 2026: no more than five controls on its face, everything else in one fold;
// and 19 Nov 2026: "I just like one button … allow peripherals", mirrored on the other PC (shared/linkPeripherals.ts):
//   - the header: Evani.Link's own power switch (the sidebar's quick switch, LinkQuickSwitch.tsx, is this same switch:
//     both use the one store, shared/linkAgentStore.ts), a status line (one dot, one sentence) and a fix banner only when
//     needed (the firewall, or Windows' network settings);
//   1. "Link a PC" (LinkPairPanel.tsx): the pairing, inline as "Step 1 of 3"; one line per linked PC;
//   2./3. one choice, "Same network only" (the default) or "Over the internet": Evani.Link 0.6.1+'s link_scope, set and
//     read back; with an older agent held back with plain words and never sent (shared/linkSetup.ts says why);
//   4. "Let my other PC run jobs on this PC" (on by default for a PC a project is synced with; the other PC's own Off is
//      mirrored under it);
//   5. "Allow peripherals": keyboard, mouse, screen, camera and mic, both ways, on both PCs at once. It replaces the
//     mouse-and-keyboard step, "which PC may use this one", the screen switch, the sharper picture and the hotkeys list.
//   - "More options", closed: unlinking a PC, Ctrl+Alt+Esc, Evani.Link's own jobs, the public-network allow button, the
//     version and the notes.
// Every switch shows the state read back; switching on waits for a Windows box the main process shows. The switch is
// never greyed out silently: a click that can't take says why under it (the mouse-and-keyboard button's fix).

import { useEffect, useState } from 'react'
import {
  FIREWALL_BUTTON,
  FIREWALL_HELP,
  MAC_PERMISSIONS_TITLE,
  macPermissionRows,
  type MacPermissionKey,
  type MacPermissionState,
  NETWORK_SETTINGS_BUTTON,
  NETWORK_SETTINGS_HELP,
  PUBLIC_ALLOW_BUTTON,
  PUBLIC_ALLOW_WARNING,
  blockingNetwork,
  firewallNetworksLine,
  handCopyNote,
  publicNetworkBlocks,
  publicNetworkLine
} from '../../../shared/linkAgent'
import {
  AGENT_JOBS_CLOSE,
  AGENT_JOBS_HELP,
  AGENT_JOBS_LABEL,
  EMPTY_SETUP_VIEW,
  JOBS_LABEL,
  JOBS_NONE_LINE,
  JOBS_OFF_LINE,
  JOBS_ON_LINE,
  jobsRefusedLine,
  LOOK_BUTTON,
  MORE_OPTIONS,
  NEEDS_LINK,
  OTHER_SCREEN_LABEL,
  NEEDS_POWER,
  REACH_INTERNET,
  REACH_INTERNET_LINE,
  REACH_LABEL,
  REACH_LOCAL,
  REACH_LOCAL_ENFORCED,
  REACH_LOCAL_LINE,
  REACH_CANT_CHECK,
  REACH_NEXT_UPDATE,
  REACH_NOT_ENFORCED,
  REACH_NOT_IN_FORCE,
  REACH_KEEP,
  REACH_OUTSIDE_LINE,
  REACH_TRIAL_LINE,
  INTERNET_COPY_NOTICE,
  UNLINK_LABEL,
  fixBanner,
  hotkeyLine,
  otherScreenLine,
  peripheralsWhy,
  setupStatus,
  unlinkAsk,
  type LinkSetupView
} from '../../../shared/linkSetup'
import {
  BOX_LIMIT_MS,
  CAMERA_SETUP_BUTTON,
  listenLabel,
  stopListenLabel,
  NO_ANSWER,
  PERIPHERALS_LABEL,
  PERIPHERALS_LINE,
  RELEASE_LINE,
  WINDOW_LIMIT_MS,
  peerLines as periphPeerLines,
  pendingPeers,
  turningWords,
  waitingFor,
  waitingForPeer
} from '../../../shared/linkPeripherals'
import { LINK_NETWORK_NOTE, LINK_PREVIEW_LABEL, LINK_PREVIEW_LIMITS, LINK_PREVIEW_SHORT, LINK_PREVIEW_TEXT, LINK_PREVIEW_TITLE } from '../../../shared/linkPreview'
import { LINK_NOTICE_LABEL } from '../../../shared/linkView'
import { api, errorText } from '../util'
import { useLinkAgent } from '../linkAgentStore'
import { SettingGroup, SettingRow, Toggle } from './SettingRow'
import { setLinkPanelHidden, useLinkPanelHidden } from '../linkPanelHiddenStore'
import { SHOW_SWITCH_HELP, SHOW_SWITCH_LABEL } from '../../../shared/linkPanelHidden'
import LinkPairPanel from './LinkPairPanel'
import { useLinkLook } from './LinkLookViewer'
import '../linkSetup.css'

export const LINK_PLUS_TITLE = 'Evani.Link and screen share'

// A switch-on goes only from a real click or key press (the Windows box is the lock; this is a courtesy).
const fromOwner = (): boolean => (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive === true

// "Your other PC's screen": each linked PC, whether its screen can be looked at here (it shares it), its "Look at it"
// button and what its full-screen hotkey does now (src/shared/linkSetup.ts otherScreenLine, hotkeyLine).
function OtherScreenRows({ s, running, look }: { s: LinkSetupView; running: boolean; look: ReturnType<typeof useLinkLook> }) {
  const a = api as Partial<typeof api>
  if (!running || !s.peers.length) return null
  return (
    <SettingRow id="evaniLinkOtherScreen" label={OTHER_SCREEN_LABEL} labelFor={false} stack description="">
      <ul className="link-setup-other" data-testid="link-setup-other">
        {s.peers.map((p) => {
          const hk = hotkeyLine(p)
          return (
            <li key={p.h} data-testid="link-setup-other-row" data-sharing={p.sharing ? 'yes' : 'no'}>
              <span className="link-setup-other-text">
                <span data-testid="link-setup-other-line">{otherScreenLine(p)}</span>
                {hk && (
                  <span className="link-setup-sub" data-testid="link-setup-hotkey-line">
                    {hk}
                  </span>
                )}
              </span>
              <button type="button" disabled={!p.sharing || look.busy || !a.linkSetupLook} onClick={() => a.linkSetupLook && void look.open(() => a.linkSetupLook!(p.h))} data-testid="link-setup-look">
                {LOOK_BUTTON}
              </button>
            </li>
          )
        })}
      </ul>
      {look.error && (
        <p className="link-setup-failed" role="alert" data-testid="link-setup-look-failed">
          {look.error}
        </p>
      )}
    </SettingRow>
  )
}

// The setup card's switches, read back from the agent (src/main/linkSetupCore.ts). A window without these requests
// (an older main side, a test page) shows the switches off and greyed. Also used by the drop-down under the sidebar's
// Evani.Link box (LinkQuickPanel.tsx), for its "View Screen Share".
export function useLinkSetup(key: string): { s: LinkSetupView; busy: boolean; run: (fn: () => Promise<LinkSetupView>) => Promise<void>; setNote: (t: string) => void; take: (v: LinkSetupView) => void } {
  const [s, setS] = useState<LinkSetupView>(EMPTY_SETUP_VIEW)
  const [busy, setBusy] = useState(false)
  const a = api as Partial<typeof api>
  useEffect(() => {
    let live = true
    const off = a.onLinkSetup?.((x) => live && setS(x))
    a.linkSetupRead?.().then(
      (x) => live && setS(x),
      () => {}
    )
    return () => {
      live = false
      off?.()
    }
  }, [key])
  const run = async (fn: () => Promise<LinkSetupView>) => {
    setBusy(true)
    try {
      setS(await fn())
    } catch (e) {
      setS((x) => ({ ...x, failed: errorText(e) }))
    } finally {
      setBusy(false)
    }
  }
  return { s, busy, run, setNote: (t) => setS((x) => ({ ...x, note: t, failed: '' })), take: setS }
}

// A Mac: Screen Recording, Accessibility and Local Network, each with its line and an Open button for macOS's own page
// (src/main/linkAgent.ts linkAgent:openMacSettings). macOS decides; Evani.App only reads and opens.
function MacPermissionRows({ mac, onNote }: { mac: MacPermissionState; onNote: (t: string) => void }) {
  const a = api as Partial<typeof api>
  const open = async (key: MacPermissionKey) => {
    if (!a.linkAgentOpenMacSettings) return
    try {
      await a.linkAgentOpenMacSettings(key)
      onNote('System Settings is open. Switch on Evani.App there, then come back: this card reads it again.')
    } catch (e) {
      onNote(errorText(e))
    }
  }
  return (
    <div className="link-setup-fix" data-setting="evaniLinkMac" data-testid="link-mac-permissions">
      <p>
        <b>{MAC_PERMISSIONS_TITLE}</b>
      </p>
      {macPermissionRows(mac).map((r) => (
        <div key={r.key} className="link-setup-status" data-tone={r.ok === true ? 'good' : r.ok === false ? 'alert' : 'off'} data-testid={`link-mac-${r.key}`}>
          <span className="link-setup-dot" data-tone={r.ok === true ? 'good' : r.ok === false ? 'alert' : 'off'} aria-hidden="true" />
          <span>
            <b>{r.title}</b>
            <span className="link-setup-sub">{r.line}</span>
          </span>
          {r.ok !== true && (
            <button type="button" className="link-setup-textbtn" onClick={() => void open(r.key)} data-testid={`link-mac-open-${r.key}`}>
              {r.button}
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

// (projectId: the project on screen; nothing here is per project any more: the sharper picture is link-wide.)
export default function LinkAgentSettings(_props: { projectId?: string }) {
  const { view: v, busy, note, setEnabled, setNote } = useLinkAgent()
  const panelHidden = useLinkPanelHidden() // the small button on the sidebar's box hides it; this card brings it back
  const peersKey = v ? `${v.enabled}:${v.run}:${v.peers.map((p) => `${p.name}=${p.linked}`).join(',')}` : ''
  const setup = useLinkSetup(peersKey)
  const look = useLinkLook()
  // Whether a linked PC shares its screen (and what its hotkey can do) changes on that PC: read again while this card
  // is open, Evani.Link runs and a PC is linked.
  const polling = !!v && v.enabled && v.run === 'running' && v.peers.length > 0
  useEffect(() => {
    const read = (api as Partial<typeof api>).linkSetupRead
    if (!polling || !read) return
    const t = setInterval(() => void read().catch(() => {}), 20_000)
    return () => clearInterval(t)
  }, [polling])
  const [now, setNow] = useState(() => Date.now())
  const [more, setMore] = useState(false)
  const [unlinking, setUnlinking] = useState<string | null>(null) // the row's handle (never a device id)
  const [periphWhy, setPeriphWhy] = useState('') // a click on Allow peripherals that can't take: why, under it
  // A click on Allow peripherals under way: the switch shows where it is going, "Turning on…" with a spinner, and can't
  // be clicked again until the main process answers (owner, 19 Nov 2026: "it didn't indicate to me it was doing anything").
  const [periphGoing, setPeriphGoing] = useState<boolean | null>(null)
  const [periphFailed, setPeriphFailed] = useState('') // what the last click couldn't do, under the switch
  const [cameraBusy, setCameraBusy] = useState(false) // the camera's one-time setup is waiting for Windows' box
  const [cameraNote, setCameraNote] = useState('') // what the camera setup did, under the switch
  const counting = !!v?.peers.some((p) => (p.nextAttemptAt ?? 0) > now)
  useEffect(() => {
    if (!counting) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [counting])

  if (!v || v.run === 'unsupported') {
    return (
      <SettingGroup title={LINK_PLUS_TITLE}>
        <SettingRow id="evaniLink" description={v?.reason || 'Evani.Link isn’t available in this copy of Evani.App.'} labelFor={false} />
      </SettingGroup>
    )
  }
  const s = setup.s
  const st = setupStatus(v, s, now)
  const fix = fixBanner(v)
  const running = v.enabled && v.run === 'running'
  const linkedAny = v.peers.length > 0
  const a = api as Partial<typeof api>

  const allow = async (publicToo = false) => {
    setNote('')
    try {
      const r = await api.linkAgentAllowFirewall(publicToo ? { publicToo: true } : undefined)
      setNote(r.ok ? (publicToo ? 'Done: Windows’ firewall lets Evani.Link through on public networks too, from this local network only.' : 'Done: Windows’ firewall lets Evani.Link through.') : r.message)
    } catch (e) {
      setNote(errorText(e))
    }
  }
  const openNetwork = async () => {
    setNote('')
    try {
      await api.linkAgentOpenNetworkSettings()
      setNote('Windows’ network settings are open: set this network’s type to Private. This card checks again in a moment.')
    } catch (e) {
      setNote(errorText(e))
    }
  }
  // Switching on: only from a click; the main process then shows the Windows box. Switching off: at once.
  const jobs = (on: boolean) => {
    if (on && !fromOwner()) return
    if (a.linkSetupJobs) void setup.run(() => a.linkSetupJobs!(on))
  }

  // Same network only / Over the internet (Evani.Link 0.6.1+ link_scope): usable only once the running agent has it.
  // An older agent: held back with plain words, and nothing is sent. Over the internet only from a click (Windows box).
  const reachInternet = s.reachSupport === 'yes' && s.reach === 'internet'
  const reachUsable = running && s.reachSupport === 'yes' && !!a.linkSetupReach
  const reachHeldWhy = !running ? '' : s.reachSupport === 'update' ? REACH_NEXT_UPDATE : s.reachSupport === 'unknown' ? REACH_CANT_CHECK : ''
  // Over the internet set outside this card: shown in the alert tone, never put back silently; the owner keeps it
  // (Keep it: the Windows box) or chooses Same network only (security review S3).
  const reachOutside = reachInternet && s.reachFrom === 'outside'
  const reachTrial = reachInternet && s.reachFrom === 'trial'
  const keepReach = () => {
    if (!reachUsable || !reachOutside || !fromOwner()) return
    void setup.run(() => a.linkSetupReach!('internet'))
  }
  const reach = (scope: 'local' | 'internet') => {
    if (!reachUsable || scope === (reachInternet ? 'internet' : 'local')) return
    if (scope === 'internet' && !fromOwner()) return
    void setup.run(() => a.linkSetupReach!(scope))
  }

  // Why a switch can't be used now ('' when it can).
  const greyWhy = !running ? NEEDS_POWER : !linkedAny ? NEEDS_LINK : ''
  // Allow peripherals: never greyed out and never silent (the mouse-and-keyboard button's fix): a click that can't take
  // says why under it; switching on only from a real click (the Windows box on this PC is the lock), off at once.
  const pv = s.peripherals ?? EMPTY_SETUP_VIEW.peripherals
  const periphOn = pv.on
  const periphBlock = peripheralsWhy(v) || pv.why
  const periph = (on: boolean) => {
    if (periphGoing !== null) return
    if (on && periphBlock) return setPeriphWhy(periphBlock)
    if (on && !fromOwner()) return
    setPeriphWhy('')
    setPeriphFailed('')
    if (!a.linkSetupPeripherals) return setPeriphWhy(NEEDS_POWER)
    setPeriphGoing(on)
    // The main process answers within its own limit (the Windows box not counted); this is the window's backstop.
    let limit: ReturnType<typeof setTimeout> | null = null
    const late = new Promise<null>((done) => {
      limit = setTimeout(() => done(null), on ? BOX_LIMIT_MS : WINDOW_LIMIT_MS)
    })
    void Promise.race([a.linkSetupPeripherals(on), late])
      .then(
        (r) => {
          if (!r) return setPeriphFailed(NO_ANSWER)
          setup.take({ ...r, failed: '' })
          setPeriphFailed(r.failed)
        },
        (e) => setPeriphFailed(errorText(e))
      )
      .finally(() => {
        if (limit) clearTimeout(limit)
        setPeriphGoing(null)
      })
  }
  // Shown where it is going while a click is under way; then as the main process says it is.
  // Listen to the other PC's microphone here (Evani.Link 0.6.4), only on this click; off at once.
  const listen = async (on: boolean) => {
    if (!a.linkSetupListen) return
    try {
      setup.take(await a.linkSetupListen(on))
    } catch (e) {
      setPeriphFailed(errorText(e))
    }
  }
  // The camera's one-time setup: Windows asks for the administrator's Yes itself.
  const setUpCamera = async () => {
    if (!a.linkAgentSetUpCamera || cameraBusy) return
    setCameraBusy(true)
    setCameraNote('')
    try {
      const r = await a.linkAgentSetUpCamera()
      setCameraNote(r.message)
    } catch (e) {
      setCameraNote(errorText(e))
    } finally {
      setCameraBusy(false)
    }
  }
  const periphShown = periphGoing ?? periphOn
  // The other PCs a change is still on its way to: "Waiting for <name>…" with a spinner (instead of the longer line).
  const periphWaiting = periphGoing === null ? pendingPeers(pv.peers) : []
  const periphLines = periphPeerLines(pv.peers, periphOn).filter((l) => !periphWaiting.some((n) => l === waitingFor(n)))
  const periphDevices = [pv.camera ? 'camera' : '', pv.mic ? 'microphone' : ''].filter(Boolean)
  const jobsOn = s.jobs === 'on'
  const jobsWhy = greyWhy
  const jobsLine = jobsOn ? JOBS_ON_LINE : jobsWhy || (s.jobsOwnerOff ? JOBS_OFF_LINE : JOBS_NONE_LINE)
  const jobsMirror = jobsRefusedLine(s.jobsRefusedBy ?? [])

  // The peers' lines under "Link a PC": dot, name, how it is linked.
  const peerLines = v.peers.map((p) => {
    const sp = s.peers.find((x) => x.name === p.name)
    const away = sp?.place === 'internet' || sp?.place === 'relay' || /internet|relay/.test(p.path ?? '')
    const how = !p.linked ? p.reason || p.text : away ? 'Linked over the internet' : sp?.place === 'home' || /home/.test(p.path ?? '') ? 'Linked, same network' : 'Linked'
    // Over the internet is an alert only when the owner didn't choose it (or the agent can't keep links local).
    return { name: p.name, how, tone: !p.linked ? (p.mismatch ? 'bad' : 'busy') : away && (!reachInternet || reachOutside) ? 'alert' : 'good', mismatch: !!p.mismatch }
  })

  return (
    <SettingGroup title={LINK_PLUS_TITLE}>
      <div className="link-setup" data-testid="link-setup">
        {/* The header: Evani.Link's own power switch, the status line, and a fix only when needed. */}
        <SettingRow
          id="evaniLink"
          label={
            <>
              Evani.Link{' '}
              <span className="set-badge preview" title={LINK_PREVIEW_TITLE} data-testid="link-agent-preview">
                {LINK_PREVIEW_LABEL}
              </span>
            </>
          }
          description={
            <>
              <span className="link-setup-status" data-tone={st.tone} data-testid="link-agent-state">
                <span className="link-setup-dot" data-tone={st.tone} aria-hidden="true" />
                <span>
                  <b>{st.text}</b>
                  {st.lines.map((l) => (
                    <span key={l} className="link-setup-sub">
                      {l}
                    </span>
                  ))}
                  {v.run === 'running' && v.inputNotice && (
                    <span className="link-setup-sub" data-testid="link-agent-notice">
                      {LINK_NOTICE_LABEL}: {v.inputNotice}
                    </span>
                  )}
                </span>
              </span>
              <span className="link-setup-sub" data-testid="link-agent-preview-text">
                {LINK_PREVIEW_SHORT}
              </span>
            </>
          }
        >
          <Toggle id="evaniLink" checked={v.enabled} disabled={busy} onChange={(on) => void setEnabled(on)} />
        </SettingRow>
        <SettingRow id="evaniLinkShowInBar" label={SHOW_SWITCH_LABEL} description={SHOW_SWITCH_HELP}>
          <Toggle id="evaniLinkShowInBar" checked={!panelHidden} onChange={(on) => setLinkPanelHidden(!on)} />
        </SettingRow>
        {fix === 'firewall' && (
          <div className="link-setup-fix" data-setting="evaniLinkFirewall" data-testid="link-setup-fix" data-fix="firewall">
            <p>{FIREWALL_HELP}</p>
            <button type="button" className="primary" disabled={busy} onClick={() => void allow()} data-testid="link-agent-firewall">
              {FIREWALL_BUTTON}
            </button>
          </div>
        )}
        {fix === 'network' && (
          <div className="link-setup-fix" data-setting="evaniLinkNetwork" data-testid="link-setup-fix" data-fix="network">
            <p>
              {publicNetworkLine(blockingNetwork(v))} {NETWORK_SETTINGS_HELP}
            </p>
            <button type="button" className="primary" disabled={busy} onClick={() => void openNetwork()} data-testid="link-agent-network">
              {NETWORK_SETTINGS_BUTTON}
            </button>
            <button type="button" className="link-setup-textbtn" onClick={() => setMore(true)} data-testid="link-setup-other-way">
              Other way
            </button>
          </div>
        )}

        {v.mac && <MacPermissionRows mac={v.mac} onNote={setNote} />}

        {/* 1. Link a PC */}
        <LinkPairPanel enabled={v.enabled} linked={v.peers.map((p) => p.name)} peers={peerLines} onTurnOn={() => void setEnabled(true)} />

        {/* 2. and 3. How your PCs reach each other: one choice. */}
        <SettingRow
          id="evaniLinkReach"
          label={REACH_LABEL}
          labelFor={false}
          stack
          description={running ? '' : NEEDS_POWER}
        >
          <div
            className="link-setup-reach"
            role="radiogroup"
            aria-label={REACH_LABEL}
            data-testid="link-setup-reach"
            data-greyed={reachUsable ? 'no' : 'yes'}
            data-support={s.reachSupport}
            data-reach={reachInternet ? 'internet' : 'local'}
          >
            <label className="link-setup-option" data-checked={reachInternet ? 'no' : 'yes'} data-disabled={running ? 'no' : 'yes'} data-testid="link-setup-reach-local">
              <input type="radio" name="evaniLinkReach" checked={!reachInternet} disabled={!reachUsable || setup.busy} onChange={() => reach('local')} />
              <span>
                <b>{REACH_LOCAL}</b>
                <span>{s.reachEnforced ? REACH_LOCAL_ENFORCED : REACH_LOCAL_LINE}</span>
                {/* Before Evani.Link 0.6.1 the agent can't refuse an internet path; with it, a local that didn't read back. */}
                {running && s.reachSupport !== 'yes' && <span data-testid="link-setup-reach-not-enforced">{REACH_NOT_ENFORCED}</span>}
                {running && s.reachSupport === 'yes' && !reachInternet && !s.reachEnforced && <span data-testid="link-setup-reach-not-in-force">{REACH_NOT_IN_FORCE}</span>}
              </span>
            </label>
            <label
              className="link-setup-option"
              data-checked={reachInternet ? 'yes' : 'no'}
              data-disabled={reachUsable ? 'no' : 'yes'}
              data-testid="link-setup-reach-internet"
              title={reachHeldWhy || undefined}
            >
              <input type="radio" name="evaniLinkReach" checked={reachInternet} disabled={!reachUsable || setup.busy} onChange={() => reach('internet')} />
              <span>
                <b>{REACH_INTERNET}</b>
                <span>{REACH_INTERNET_LINE}</span>
                {reachTrial && <span data-testid="link-setup-reach-trial">{REACH_TRIAL_LINE}</span>}
                {reachHeldWhy && running && <span data-testid="link-setup-reach-held">{reachHeldWhy}</span>}
              </span>
            </label>
          </div>
          {/* REPO-35: over the internet the pointer doesn't cross the edge and files aren't dragged: copy and paste. */}
          {reachOutside && (
            <p className="link-setup-sub link-setup-notice" data-tone="alert" data-testid="link-setup-reach-outside">
              <span>{REACH_OUTSIDE_LINE}</span>{' '}
              <button type="button" className="link-setup-textbtn" disabled={setup.busy} onClick={keepReach} data-testid="link-setup-reach-keep">
                {REACH_KEEP}
              </button>
            </p>
          )}
          {reachInternet && (
            <p className="link-setup-sub link-setup-notice" data-testid="link-setup-internet-notice">
              {INTERNET_COPY_NOTICE}
            </p>
          )}
        </SettingRow>

        {/* 4. Jobs */}
        <div data-greyed={jobsWhy && !jobsOn ? 'yes' : 'no'} data-testid="link-setup-jobs">
          <SettingRow
            id="evaniLinkJobs"
            label={JOBS_LABEL}
            description={
              <>
                <span data-testid="link-setup-jobs-line" data-state={jobsOn ? 'on' : 'off'}>
                  {jobsLine}
                </span>
                {jobsMirror && (
                  <span className="link-setup-sub" data-testid="link-setup-jobs-mirror">
                    {jobsMirror}
                  </span>
                )}
              </>
            }
          >
            <Toggle id="evaniLinkJobs" checked={jobsOn} disabled={setup.busy || !s.jobsOffered || (!!jobsWhy && !jobsOn)} title={(!jobsOn && jobsWhy) || undefined} onChange={jobs} />
          </SettingRow>
        </div>

        {/* 5. Allow peripherals: one switch, both ways, on both PCs. */}
        <div data-greyed={periphBlock && !periphOn ? 'yes' : 'no'} data-testid="link-setup-peripherals">
          <SettingRow
            id="evaniLinkPeripherals"
            label={PERIPHERALS_LABEL}
            description={
              <>
                <span data-testid="link-setup-peripherals-line" data-state={periphOn ? 'on' : 'off'}>
                  {PERIPHERALS_LINE}
                </span>
                {periphGoing !== null && (
                  <span className="link-setup-sub link-setup-going" role="status" data-testid="link-setup-peripherals-going">
                    <span className="spinner" aria-hidden="true" />
                    {turningWords(periphGoing)}
                  </span>
                )}
                {periphWaiting.map((n) => (
                  <span key={`w-${n}`} className="link-setup-sub link-setup-going" role="status" data-testid="link-setup-peripherals-waiting">
                    <span className="spinner" aria-hidden="true" />
                    {waitingForPeer(n)}
                  </span>
                ))}
                {periphFailed && periphGoing === null && (
                  <span className="link-setup-sub" role="alert" data-tone="alert" data-testid="link-setup-peripherals-failed">
                    {periphFailed}
                  </span>
                )}
                {periphOn && periphDevices.length > 0 && (
                  <span className="link-setup-sub" data-testid="link-setup-peripherals-devices">
                    Includes the {periphDevices.join(' and ')}, used only while an app on the other PC uses it.
                  </span>
                )}
                {periphOn && !!pv.micFrom && (
                  <span className="link-setup-sub" data-testid="link-setup-peripherals-mic">
                    <button type="button" className="link-setup-textbtn" disabled={!a.linkSetupListen} onClick={() => void listen(!pv.listening)} data-testid="link-setup-listen" aria-pressed={pv.listening === true}>
                      {pv.listening ? stopListenLabel : listenLabel(pv.micFrom)}
                    </button>
                  </span>
                )}
                {!!pv.micLine && (
                  <span className="link-setup-sub" role="status" data-testid="link-setup-peripherals-mic-line">
                    {pv.micLine}
                  </span>
                )}
                {periphOn && !!pv.cameraSetup && (
                  <span className="link-setup-sub" data-testid="link-setup-peripherals-camera">
                    {pv.cameraSetup}{' '}
                    <button type="button" className="link-setup-textbtn" disabled={cameraBusy || !a.linkAgentSetUpCamera} onClick={() => void setUpCamera()} data-testid="link-setup-camera-setup">
                      {CAMERA_SETUP_BUTTON}
                    </button>
                  </span>
                )}
                {!!cameraNote && (
                  <span className="link-setup-sub" role="status" data-testid="link-setup-camera-note">
                    {cameraNote}
                  </span>
                )}
                {periphLines.map((l) => (
                  <span key={l} className="link-setup-sub" data-testid="link-setup-peripherals-peer">
                    {l}
                  </span>
                ))}
                {periphWhy && periphBlock && (
                  <span className="link-setup-sub" role="status" data-testid="link-setup-peripherals-why">
                    {periphBlock}
                  </span>
                )}
                {pv.notice && (
                  <span className="link-setup-sub" data-testid="link-setup-peripherals-notice">
                    {pv.notice}
                  </span>
                )}
              </>
            }
          >
            <Toggle
              id="evaniLinkPeripherals"
              checked={periphShown}
              disabled={setup.busy || periphGoing !== null}
              title={periphGoing !== null ? turningWords(periphGoing) : !periphOn && periphBlock ? periphBlock : undefined}
              onChange={periph}
            />
          </SettingRow>
        </div>

        {/* The other PC's screen: look at it here, stream it from the Live tab, its full-screen hotkey. */}
        <OtherScreenRows s={s} running={running} look={look} />

        {s.failed && (
          <p className="link-setup-failed" role="alert" data-testid="link-setup-failed">
            {s.failed}
          </p>
        )}
        {s.note && <p className="link-setup-note muted small">{s.note}</p>}
        {note && <p className="link-setup-note muted small">{note}</p>}

        {/* More options: one closed fold. */}
        <div className="link-setup-more">
          <button type="button" className="link-setup-textbtn" aria-expanded={more} onClick={() => setMore(!more)} data-testid="link-setup-more">
            {more ? `Hide ${MORE_OPTIONS.toLowerCase()}` : MORE_OPTIONS}
          </button>
          {more && (
            <div className="link-setup-more-body" data-testid="link-setup-more-body">
              <section>
                <h4>{UNLINK_LABEL}</h4>
                {!s.peers.length && <p className="muted small">{running ? 'No PC is linked.' : NEEDS_POWER}</p>}
                {s.peers.map((p) => (
                  <div className="link-setup-unlink" key={p.h} data-testid="link-setup-unlink-row">
                    {unlinking === p.h ? (
                      <>
                        <span>{unlinkAsk(p.name)}</span>
                        <button
                          type="button"
                          className="danger"
                          disabled={setup.busy}
                          onClick={() => {
                            setUnlinking(null)
                            // only from a real click (security review S1), by the row's handle
                            if (fromOwner() && a.linkSetupUnlink) void setup.run(() => a.linkSetupUnlink!(p.h))
                          }}
                          data-testid="link-setup-unlink-yes"
                        >
                          Unlink
                        </button>
                        <button type="button" onClick={() => setUnlinking(null)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <bdi className="link-setup-peer-name" title={p.name}>
                          {p.name}
                        </bdi>
                        <button type="button" disabled={setup.busy} onClick={() => setUnlinking(p.h)} data-testid="link-setup-unlink">
                          Unlink
                        </button>
                      </>
                    )}
                  </div>
                ))}
              </section>
              <section>
                <h4>Take this PC back</h4>
                <p data-testid="link-setup-release">{RELEASE_LINE}</p>
              </section>
              {publicNetworkBlocks(v) && (
                <section data-testid="link-setup-public">
                  <h4>Public networks</h4>
                  {firewallNetworksLine(v) && <p>{firewallNetworksLine(v)}</p>}
                  <SettingRow id="evaniLinkPublic" description={PUBLIC_ALLOW_WARNING} labelFor={false} stack>
                    <button type="button" disabled={busy} onClick={() => void allow(true)} data-testid="link-agent-public">
                      {PUBLIC_ALLOW_BUTTON}
                    </button>
                  </SettingRow>
                </section>
              )}
              <section>
                <h4>{AGENT_JOBS_LABEL}</h4>
                <p>{AGENT_JOBS_HELP}</p>
                {s.agentJobs ? (
                  <>
                    <p data-testid="link-setup-agent-jobs">{s.agentJobs.text || (s.agentJobs.open ? 'Open to jobs' : 'Closed to jobs')}</p>
                    {s.agentJobs.limits.length > 0 && (
                      <ul>
                        {s.agentJobs.limits.map((l) => (
                          <li key={l}>{l}</li>
                        ))}
                      </ul>
                    )}
                    {s.agentJobs.open && (
                      <button type="button" disabled={setup.busy} onClick={() => a.linkSetupCloseAgentJobs && void setup.run(() => a.linkSetupCloseAgentJobs!())} data-testid="link-setup-agent-jobs-close">
                        {AGENT_JOBS_CLOSE}
                      </button>
                    )}
                  </>
                ) : (
                  <p className="muted small">{running ? 'Not read yet.' : NEEDS_POWER}</p>
                )}
              </section>
              <section>
                <h4>About this preview</h4>
                <p>{LINK_PREVIEW_TEXT}</p>
                <p>
                  Evani.Link links two of your own PCs on the same network: one mouse and keyboard for both. It is part of Evani.App, so each update of
                  Evani.App keeps it up to date. Both PCs need the same version to link, so after updating one PC, update the other one too. Once it is set
                  up, a small Evani.Link switch also shows at the top of the left sidebar: it is this same switch.
                </p>
                {v.tookOver && !v.handCopyGone && <p data-testid="link-agent-took-over">It took over from the Evani.Link you installed by hand: that one is still installed, but no longer starts by itself.</p>}
                <p data-testid="link-agent-hand-copy">{handCopyNote(v)}</p>
                <p>{LINK_NETWORK_NOTE}</p>
                <ul className="link-agent-limits" data-testid="link-agent-limits">
                  {LINK_PREVIEW_LIMITS.map((l) => (
                    <li key={l}>{l}</li>
                  ))}
                </ul>
                {v.version && (
                  <p className="muted small">
                    Evani.Link {v.runningVersion || v.version}
                    {v.device ? ` on ${v.device}` : ''}.
                  </p>
                )}
              </section>
              <div>
                <button type="button" disabled={setup.busy || !running} onClick={() => a.linkSetupRead && void setup.run(() => a.linkSetupRead!())} data-testid="link-setup-check">
                  Check the link again
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      {look.viewer}
    </SettingGroup>
  )
}
