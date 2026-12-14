// A custom tab's page (src/main/customTabs.ts; docs/custom-tabs.md). The tab's own files are
// shown in <iframe sandbox="allow-scripts"> without allow-same-origin, on its own
// vibedeck-artifact://t<random>/ origin with a strict policy: it can't touch this window, its
// storage or the preload, and it has no network unless the user allowed the hosts it lists.
//
// The bridge (v1): the frame posts JSON-RPC 2.0 requests to this window. Only messages from this
// frame's own window are read (e.source), checked (readTabRequest), and passed to the main
// process, which checks every call against the manifest, the user's approval and this project's
// hidden tabs before it answers. The answer goes back to the same frame. The frame is also told
// when the tab is opened or left (evani/visibility).
//
// The approval card is this window's own: only the user's Allow here approves (with the exact
// permissions the card showed). A tab that needs checking or an update shows why instead of loading.
//
// Abilities (src/shared/tabAbilities.ts, TOOL-26): each bridge call says whether the window saw a real click
// on the frame just now (navigator.userActivation: a click inside the frame activates this window too, and a
// frame can't make one up), with the focus inside this tab's frame (so a click elsewhere in the window, such as
// the chat, doesn't count for the tab). That click is what a tab's Go (evani.run.start) needs. The owner's card for a tab starting helpers is drawn here, outside the frame, with
// the tab's usage counter and Turn off; its helpers' events go into the frame (evani.on("agent")). While this page isn't
// mounted for a project where the tab has an open run, a background copy hears them instead (customTabKeepAlive.ts).

import { useEffect, useRef, useState } from 'react'
import type { Project } from '../../../shared/types'
import { STATE_WORDS, customTabKey, isCoreTabView, readTabRequest, rpcError, RPC, tabRequestRefusal, type CustomTabView } from '../../../shared/customTabs'
import { AGENT_EVENT_METHOD, THREAD_METHODS, usageLine, type AbilityAsk, type TabAbilityStatus } from '../../../shared/tabAbilities'
import { api, errorText } from '../util'
import { TAB_ACTION_RAN_EVENT } from '../customTabActionHost'
import { claimTabPage } from '../customTabKeepAlive'
import { changedMessageFor, type TabChangeNotice } from '../../../shared/tabKeepAlive'
import { createEventGate, type EventGate } from '../tabEventGate'
import { LAUNCH_PAD_TAB, LAUNCH_PAD_TOOL } from '../../../shared/launchPad'
import { useTheme } from '../theme'
import { tabFirstContent } from '../tabOpenClock'
import { PAINTED_METHOD } from '../../../shared/customTabs'
import { COMMONS_METHODS, COMMONS_TAB_ID, commonsGoToOf } from '../../../shared/commons'
import { openProjectTab } from '../projectTabOpen'
import '../customTabs.css'

interface Props {
  project: Project
  view: CustomTabView
  visible: boolean
}

// Launch Pad's "Open thread" (src/main/launchPadCore.ts): the main process answered `open` with the
// thread of that area's last job (only after its owner-only checks); open it in Threads as other
// cards do. Nothing else a tab returns is ever acted on.
// A real click on the page just now (the frame's own clicks count: user activation reaches the parent window).
const clickedNow = (frame: HTMLIFrameElement | null): boolean =>
  (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation?.isActive === true && !!frame && document.activeElement === frame && document.hasFocus()

// The page address's host (t<24 hex>) of the frame's own src, or undefined.
const frameHostOf = (url: string): string | undefined => {
  try {
    const host = new URL(url).host.toLowerCase()
    return /^t[0-9a-f]{24}$/.test(host) ? host : undefined
  } catch {
    return undefined
  }
}

function showLaunchPadThread(projectId: string, params: Record<string, unknown>, resp: { result?: unknown } | undefined): void {
  const args = params.arguments as Record<string, unknown> | undefined
  if (params.name !== LAUNCH_PAD_TOOL || args?.op !== 'open') return
  const r = resp?.result as { content?: { text?: unknown }[]; isError?: boolean } | undefined
  if (!r || r.isError) return
  try {
    const agentId = JSON.parse(String(r.content?.[0]?.text ?? ''))?.show?.agentId
    if (typeof agentId === 'string' && /^[\w.:-]{1,200}$/.test(agentId)) window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId, agentId } }))
  } catch {
    // not an answer to act on
  }
}

// evani.threads.open(agentId) (TOOL-26): the main process answered `show` only for one of this tab's own helpers, from the
// owner's click in this visible tab; switch this window to Threads and open that helper's chat, as other cards do.
function showTabHelperThread(projectId: string, resp: { result?: unknown } | undefined): void {
  const agentId = (resp?.result as { show?: { agentId?: unknown } } | undefined)?.show?.agentId
  if (typeof agentId === 'string' && /^[\w.:-]{1,200}$/.test(agentId)) window.dispatchEvent(new CustomEvent('vibedeck:show-thread', { detail: { projectId, agentId } }))
}

export default function CustomTabPage({ project, view, visible }: Props) {
  const [url, setUrl] = useState<string | null>(null)
  // Its frame has drawn its first content (the bridge's evani/painted, or its load): until then "Loading…" stays over it,
  // never a blank panel.
  const [painted, setPainted] = useState(false)
  const [openProblem, setOpenProblem] = useState('') // why it couldn't open (instead of a spinner for ever)
  const [round, setRound] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notNow, setNotNow] = useState(false)
  const [abilities, setAbilities] = useState<TabAbilityStatus | null>(null)
  const [abilityAsks, setAbilityAsks] = useState<AbilityAsk[]>([])
  const [clock, setClock] = useState(() => Date.now())
  const frame = useRef<HTMLIFrameElement>(null)
  const gate = useRef<EventGate | null>(null) // gives this frame its helpers' events once it is ready (tabEventGate.ts)
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const theme = useTheme() // dark or light, as the window shows it
  const themeRef = useRef(theme)
  themeRef.current = theme
  const ready = view.state === 'ready'
  const framePainted = () => {
    setPainted(true)
    tabFirstContent(project.id, view.key, 'frame')
  }
  const core = isCoreTabView(view) // Evani.commons: part of Evani.App, not a custom tab (shared/customTabs.ts isCoreTabView)

  // Its address (again on Reload, when what it may reach changes: the policy is set when it loads, and when its files changed:
  // a tab update that kept the run loads the new version here at once, with no click; src/shared/tabKeepAlive.ts).
  useEffect(() => {
    let alive = true
    setUrl(null)
    setPainted(false)
    setOpenProblem('')
    if (!ready) return
    api
      .openCustomTab(view.id)
      .then((r) => {
        if (!alive) return
        if (r.ok && r.url) setUrl(r.url)
        else setOpenProblem(r.view?.reason || 'This tab couldn’t open.')
      })
      .catch((e) => alive && setOpenProblem(errorText(e) || 'This tab couldn’t open.'))
    return () => {
      alive = false
    }
  }, [view.id, ready, view.approval, view.approvalKey, view.filesKey, round])

  // The bridge: requests from this frame only, answered to this frame only.
  useEffect(() => {
    if (!url) return
    const eventGate = createEventGate(project.id, view.id)
    gate.current = eventGate
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow
      if (!win || e.source !== win) return
      // Its first paint (a notice, no answer): the loading cover goes and the timing log hears it.
      if (e.data && typeof e.data === 'object' && e.data.jsonrpc === '2.0' && e.data.method === PAINTED_METHOD && e.data.id === undefined) {
        framePainted()
        return
      }
      const req = readTabRequest(e.data)
      if (req) eventGate.seen(req.method)
      if (!req) {
        const id = e.data && typeof e.data === 'object' && (typeof e.data.id === 'string' || typeof e.data.id === 'number') ? e.data.id : null
        if (e.data && typeof e.data === 'object' && e.data.jsonrpc === '2.0' && id !== null) win.postMessage(rpcError(id, RPC.invalidRequest, tabRequestRefusal(e.data)), '*')
        return
      }
      // frame: the address this window loaded the page from, so the main process can check what that page was served
      // (Launch Pad's release Start counts only on the page Evani.App ships, customTabsCore.ts pinnedNow).
      const gesture = visibleRef.current && clickedNow(frame.current)
      api
        .customTabCall({ projectId: project.id, tabId: view.id, visible: visibleRef.current, theme: themeRef.current, gesture, frame: frameHostOf(url) }, e.data)
        .catch((err) => rpcError(req.id, RPC.internal, errorText(err)))
        .then((resp) => {
          // Still the same frame (not reloaded or closed meanwhile).
          if (frame.current?.contentWindow === win) win.postMessage(resp, '*')
          if (view.id === LAUNCH_PAD_TAB) showLaunchPadThread(project.id, req.params, resp)
          if (req.method === THREAD_METHODS.open) showTabHelperThread(project.id, resp)
          // Evani.commons' Add column on an item another project works on: that project's Evani.commons tab, where its column
          // is shown (the owner, 28 Nov 2026; Bible REPO-43). Only for the owner's own click in this visible core tab.
          if (gesture && view.id === COMMONS_TAB_ID && isCoreTabView(view) && req.method === COMMONS_METHODS.flowCmd) {
            const to = commonsGoToOf((resp as { result?: unknown } | undefined)?.result, project.id)
            if (to) void openProjectTab(to, customTabKey(COMMONS_TAB_ID)).catch(() => undefined)
          }
        })
    }
    window.addEventListener('message', onMessage)
    return () => {
      window.removeEventListener('message', onMessage)
      eventGate.reset()
      if (gate.current === eventGate) gate.current = null
    }
  }, [url, project.id, view.id])

  // While this page is mounted, it is the tab's one copy for this project: a background copy kept for an open run
  // (customTabKeepAlive.ts) steps aside, and comes back when this page goes (another project, the tab closed).
  useEffect(() => claimTabPage(view.id, project.id), [view.id, project.id])

  // Opened or left: the tab is told (evani.on("visibility")).
  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ jsonrpc: '2.0', method: 'evani/visibility', params: { visible } }, '*')
  }, [visible])

  // The window switched between dark and light: the tab is told (evani.on("theme")).
  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ jsonrpc: '2.0', method: 'evani/theme', params: { theme } }, '*')
  }, [theme])

  // An agent's action or read ran in a hidden copy of this tab: the tab is told, so it can redraw what
  // changed (evani.on("changed"); customTabActionHost.ts).
  useEffect(() => {
    const onRan = (e: Event) => {
      const msg = changedMessageFor((e as CustomEvent<TabChangeNotice>).detail, view.id, project.id)
      if (msg) frame.current?.contentWindow?.postMessage(msg, '*')
    }
    window.addEventListener(TAB_ACTION_RAN_EVENT, onRan)
    return () => window.removeEventListener(TAB_ACTION_RAN_EVENT, onRan)
  }, [view.id, project.id])

  // Its helpers' events go into its frame (evani.on("agent")); only this project's, only this tab's.
  useEffect(() => {
    if (!window.api?.onCustomTabAgentEvent) return
    return api.onCustomTabAgentEvent((e) => {
      if (e?.projectId === project.id && e.tabId === view.id) gate.current?.deliver(e.event, () => frame.current?.contentWindow?.postMessage({ jsonrpc: '2.0', method: AGENT_EVENT_METHOD, params: e.event }, '*'))
    })
  }, [project.id, view.id])

  // Its abilities: what it may do, what is left, and the owner's card when one waits (read again when they change).
  useEffect(() => {
    if (!ready || !window.api?.customTabAbilities) return
    let alive = true
    const load = () =>
      void api
        .customTabAbilities(view.id, project.id)
        .then((r) => {
          if (!alive) return
          setAbilities(r?.status?.declared?.length ? r.status : null)
          setAbilityAsks((Array.isArray(r?.asks) ? r.asks : []).filter((a) => a.projectId === project.id))
        })
        .catch(() => {})
    load()
    const offs = [
      api.onCustomTabAbilitiesChanged((tabId) => tabId === view.id && load()),
      api.onCustomTabAbilityAsk((a) => a?.tabId === view.id && a.projectId === project.id && setAbilityAsks((l) => [...l.filter((x) => x.id !== a.id), a])),
      api.onCustomTabAbilityAskClosed((id) => setAbilityAsks((l) => l.filter((x) => x.id !== id)))
    ]
    const tick = setInterval(() => setClock(Date.now()), 30_000)
    return () => {
      alive = false
      clearInterval(tick)
      offs.forEach((off) => off?.())
    }
  }, [ready, view.id, project.id, view.approvalKey])

  const usage = abilities ? usageLine(abilities, clock) : ''

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const asks = (
    <ul className="ctab-asks">
      {view.asks.tools.map((t) => (
        <li key={t.name}>{t.words.charAt(0).toUpperCase() + t.words.slice(1)}</li>
      ))}
      {view.asks.network.length > 0 && <li>Connect to {view.asks.network.join(', ')}</li>}
    </ul>
  )

  return (
    <div className="ctab" data-test="custom-tab" data-tab={view.id} data-core={core ? '1' : undefined}>
      <div className="ctab-head">
        <span className="ctab-name">{view.name}</span>
        {view.version && <span className="muted small">v{view.version}</span>}
        {!core && (
          <span className="ctab-badge" data-test="custom-tab-badge" title="A tab you or your AI made. It runs locked down and can only use what you allow.">
            Custom tab
          </span>
        )}
        <span className="ctab-spacer" />
        {ready && view.approval === 'needed' && notNow && (
          <button className="small" data-test="custom-tab-allow-again" onClick={() => setNotNow(false)} title="Show what this tab asks for again">
            Allow access…
          </button>
        )}
        {/* A core tab's access ships with Evani.App (customTabsCore.ts scanBuiltin): there is nothing of yours to turn off. */}
        {ready && !core && view.approval === 'approved' && (
          <button className="link-button small" disabled={busy} onClick={() => void act(() => api.revokeCustomTab(view.id))} title="The tab keeps working, but can’t use Evani.App features until you allow it again">
            Turn off this tab’s Evani features
          </button>
        )}
        {/* A core Go tab (Evani.commons, TOOL-30): its Go is the owner's word, so no Allow / Turn off, counter or helpers switch. */}
        {ready && !core && view.agents && (
          <span className="ctab-agents" data-test="custom-tab-agents" data-state={view.agents}>
            <span
              className="ctab-agents-label"
              title={`${view.agents === 'approved' ? 'Agents can use this tab' : 'Agents can’t use this tab'}: whether AI agents may use what this tab offers them, with no card. Only something that costs money asks you. Helpers this tab started always may.`}
            >
              {view.agents === 'approved' ? 'Agents can use this tab' : 'Agents can’t use this tab'}
            </span>
            {view.agents === 'approved' ? (
              <button
                className="link-button small"
                disabled={busy}
                data-test="custom-tab-agents-off"
                onClick={() => void act(() => api.revokeCustomTabAgents(view.id))}
                title="Agents can no longer use this tab’s actions until you allow it again"
              >
                Turn off
              </button>
            ) : (
              <button
                className="link-button small"
                disabled={busy || !view.agentsKey}
                data-test="custom-tab-agents-allow"
                onClick={() => void act(() => api.allowCustomTabAgents(view.id, view.agentsKey ?? ''))}
                title="Let AI agents use what this tab offers them again. Only something that costs money asks you."
              >
                Allow
              </button>
            )}
          </span>
        )}
        {ready && !core && usage && (
          <span className="ctab-usage" data-test="custom-tab-usage" title={`What this tab’s helpers used of what you allowed: ${usage}`}>
            {usage}
          </span>
        )}
        {ready && !core && (abilities?.agents?.granted || abilities?.images?.granted || abilities?.run?.open) && (
          <button
            className="link-button small"
            disabled={busy}
            data-test="custom-tab-abilities-off"
            onClick={() => void act(() => api.revokeCustomTabAbilities(view.id))}
            title="The tab can’t start or wake helpers or make pictures until you allow it again. Helpers already working carry on in Threads."
          >
            {abilities?.run?.open || (abilities?.agents?.granted && abilities?.images?.granted) ? 'Turn off helpers and pictures' : abilities?.images?.granted ? 'Turn off pictures' : 'Turn off helpers'}
          </button>
        )}
        {ready && (
          <button className="small" onClick={() => setRound((n) => n + 1)} title="Load the tab again">
            Reload
          </button>
        )}
      </div>
      {ready && view.approval === 'needed' && !notNow && (
        <div className="ctab-card" role="dialog" aria-label={`${view.name} asks for access`} data-test="custom-tab-approval">
          <div className="ctab-card-title">The {view.name} tab asks to:</div>
          {asks}
          <div className="muted small">Only in projects where the tab is shown. You can turn it off again here.</div>
          <div className="ctab-card-actions">
            <button className="primary" disabled={busy} data-test="custom-tab-allow" onClick={() => void act(() => api.approveCustomTab(view.id, view.approvalKey ?? ''))}>
              Allow
            </button>
            <button disabled={busy} onClick={() => setNotNow(true)}>
              Not now
            </button>
          </div>
        </div>
      )}
      {ready &&
        abilityAsks.map((a) => (
          <div key={a.id} className="ctab-card" role="dialog" aria-label={a.title} data-test="custom-tab-ability-ask" data-why={a.why}>
            <div className="ctab-card-title">{a.title}</div>
            <ul className="ctab-asks">
              {a.lines.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
            <div className="ctab-card-actions">
              <button className="primary" disabled={busy} data-test="custom-tab-ability-allow" onClick={() => void act(() => api.answerCustomTabAbility(a.id, true))}>
                {a.allowLabel}
              </button>
              <button disabled={busy} data-test="custom-tab-ability-decline" onClick={() => void act(() => api.answerCustomTabAbility(a.id, false))}>
                {a.declineLabel}
              </button>
            </div>
          </div>
        ))}
      {error && <div className="error-line ctab-error">{error}</div>}
      {ready ? (
        openProblem ? (
          <div className="ctab-state" data-test="custom-tab-open-failed">
            <div>{openProblem}</div>
            <button onClick={() => setRound((n) => n + 1)}>Try again</button>
          </div>
        ) : url ? (
          // allow="clipboard-write": its own Copy may write your clipboard (never read it); the bridge also copies and
          // saves through Evani.App (evani.clipboard, evani.files.save; tabCopySaveCore.ts), from a click on it.
          <div className="ctab-body">
            <iframe key={url} ref={frame} className="ctab-frame" src={url} title={view.name} sandbox="allow-scripts" allow="clipboard-write" referrerPolicy="no-referrer" data-test="custom-tab-frame" onLoad={framePainted} />
            {!painted && (
              <div className="ctab-state ctab-cover" data-test="custom-tab-loading" aria-live="polite">
                <span className="spinner" /> Loading {view.name}…
              </div>
            )}
          </div>
        ) : (
          <div className="ctab-state">
            <span className="spinner" /> Loading {view.name}…
          </div>
        )
      ) : (
        <div className="ctab-state ctab-flag" data-test="custom-tab-flag" data-state={view.state}>
          <div className="ctab-flag-title">{STATE_WORDS[view.state]}</div>
          <div>{view.reason}</div>
          {view.state === 'needs-check' && (
            <button
              disabled={busy}
              data-test="custom-tab-recheck"
              onClick={() =>
                void act(async () => {
                  // The same compulsory check as an install; its report and Install wait in Settings › Tabs.
                  await api.recheckCustomTab(view.id, project.id)
                  window.dispatchEvent(new CustomEvent('vibedeck:open-settings', { detail: { tab: 'tabs', setting: 'customTabs' } }))
                })
              }
              title="Its files changed outside Evani.App. Evani.App checks it with AI first, and you confirm after reading the report."
            >
              Check with AI
            </button>
          )}
          <div className="muted small">{core ? `${view.name} is part of Evani.App: updating Evani.App brings it back.` : `You can ask the AI: “check my ${view.name} custom tab”.`}</div>
        </div>
      )}
    </div>
  )
}
