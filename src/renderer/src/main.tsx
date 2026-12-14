// First, so errors anywhere below are reported.
import { reportUncaught } from './health'
import { createRoot } from 'react-dom/client'
// The safety net's screen checks: answered only when the hidden smoke test asks (smokeProbe.ts).
import { installSmokeProbe } from './smokeProbe'
// Every colour by name, dark and light (made by scripts/theme-colors.mjs).
import './themeColors.css'
import './styles.css'
// Monaco (the code editor) loads the first time a file is opened: components/CodeEditor.tsx.
import App from './App'
import TitleBar from './components/TitleBar'
import ErrorGuard from './components/ErrorGuard'
import SlashLayer from './components/SlashLayer'
// Over the app until this computer is signed in to an Evani account.
import AccountGate from './components/AccountGate'
// The website's "Open in Evani.App": asks before it signs in (above the gate too).
import EvaniLinkAsk from './components/EvaniLinkAsk'
import McpInstallAsk from './components/McpInstallAsk'
// First-time setup on a brand-new Evani.App: update, Evani account, AI accounts, tools, then the tour.
import FirstRun from './components/FirstRun'
// The near-black, centred look (docs/roadmap-transformation.md, Phase 2): after every other style sheet.
import './look.css'
// Sticker Shop (retro), drawn on top of light: only with data-skin='sticker' (theme.ts).
import './titlebar.css'
import './sticker.css'
import { hasFiles } from '../../shared/dropFiles'
import { startTheme } from './theme'
import { startSavePower } from './savePower'
import { startLagWatch, startShellProbe } from './lagWatch'
import { startCustomTabActionHost } from './customTabActionHost'
import { startCustomTabKeepAlive } from './customTabKeepAlive'
import { startLinkMicPlayer } from './linkMicPlayer'
import { startContextTarget } from './contextTarget'
// A pop-out window (a tab's "Open in new window", src/shared/popoutWindows.ts): its own small page.
import { thisPopout } from './popoutStore'
import PopoutApp from './PopoutApp'

// Light or dark before anything is drawn (theme.ts).
startTheme()
startSavePower()
// Long frames go quietly to the health log, never on screen (lagWatch.ts); the shell's UI thread too, behind a debug switch.
startLagWatch()
startShellProbe()
// Agents' calls to custom tabs' actions run in hidden copies of the tabs here (customTabActionHost.ts), and a tab
// with an open run keeps a background copy here while its page isn't mounted (customTabKeepAlive.ts): in the main
// window only, so a pop-out never runs them a second time.
if (!thisPopout) {
  startCustomTabActionHost()
  startCustomTabKeepAlive()
  // The other PC's microphone, when the owner listens to it (Allow peripherals, Evani.Link 0.6.4: linkMicPlayer.ts).
  startLinkMicPlayer((window as unknown as { api?: Parameters<typeof startLinkMicPlayer>[0] }).api)
}
// What a right-click landed on, for the window's right-click menu (contextTarget.ts).
startContextTarget()
// Windows: the page draws the window's top bar (components/TitleBar.tsx). A pop-out has the system's own.
if (window.api.customTitleBar && !thisPopout) document.documentElement.dataset.titlebar = 'custom'

// A file dropped anywhere that isn't a drop target does nothing (never opens the
// file or leaves the app). The targets (useFileDrop) stop the event before this.
for (const type of ['dragover', 'drop'] as const) {
  document.addEventListener(type, (e) => {
    if (!hasFiles(e.dataTransfer?.types)) return
    e.preventDefault()
    if (type === 'dragover' && e.dataTransfer) e.dataTransfer.dropEffect = 'none'
  })
}

installSmokeProbe()
const root = createRoot(document.getElementById('root')!, { onUncaughtError: (error, info) => reportUncaught(error, info) })
if (thisPopout)
  root.render(
    <ErrorGuard area="root">
      <SlashLayer />
      <PopoutApp />
    </ErrorGuard>
  )
else root.render(
  <>
    {/* Outside the guard: the window's own buttons must always work. */}
    <TitleBar />
    {/* The last-resort guard: anything the area guards inside App don't catch. */}
    <ErrorGuard area="root">
      {/* "/" in any message box lists the MCP servers and plugins that are on (components/SlashLayer.tsx). */}
      <SlashLayer />
      <App />
      <FirstRun />
      <AccountGate />
      <EvaniLinkAsk />
      {/* A partner's "Add to Evani.App" MCP link (evani://mcp/install): its one consent card. */}
      <McpInstallAsk />
    </ErrorGuard>
  </>
)
