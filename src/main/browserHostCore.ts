// The browser host's pure parts, without Electron (tests load this directly).
//
// Why a host. Every window and view of one Electron app shares one GPU process.
// A heavy page (a WebGPU game compiling its shaders) can keep that process's
// main thread busy for seconds, even a minute (measured: Rescue's pipelines
// spent 85 s in DXC compiles there, one task 30 s), and while it does nothing
// of Evani.App's is drawn: the chat freezes although Evani.App itself is idle.
// So Browser-tab pages run in a second Electron process, the browser host
// (browserHost.ts), which has a GPU process of its own. Its borderless window
// sits exactly over the Browser tab (browserHostClient.ts keeps it there).
//
//   parseHostCommand / parseHostEvent   every message between Evani.App and the
//                     host is checked with zod, both ways
//   hostPlacement     where the host's window goes (screen pixels) and where the
//                     page goes inside it, from Evani.App's window and the tab
//   hostArgs          the host's command line
//   ownProcessWanted  is the Browser tab's page run in the host? (Settings)
//   retryHost         may a crashed host be started again?
//   afterHostExit     a stop counts as a crash unless it was the axe
//   killPlan          the axe: end the page's process or the whole host
//   pageLoadFrom      a page's CPU, memory and graphics load from the metrics

import { z } from 'zod'
import { MAX_IMAGE_BASE64, geometrySchema, markSchema, toViewBounds } from './browserCore'
import { BROWSER_KEY_ACTIONS, MAX_FAVICON, type BrowserCapture, type BrowserPageState, type BrowserUiEvent, type MarkupMode, type PageBox } from '../shared/browser'
import type { BrowserViewport } from '../shared/browserViewport'
import type { PageLoad } from '../shared/browserLoad'
import { LOCK_RELEASE_TRIGGERS, type LockReleaseWhy } from '../shared/realInput'
import { withMutedAudio } from '../shared/hiddenAudio'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

// The host's own command line switch (and how Evani.App's updater tells it apart).
export const HOST_FLAG = '--vibedeck-browser-host'

// ---- The protocol ----

// A page key: "<projectId>~<tabId>" (src/shared/browserTabs.ts), or a bare project id.
const projectId = z.string().regex(/^[A-Za-z0-9_-]{1,100}(~t[0-9]{1,6})?$/)
const requestId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/)
const int = z.number().int().min(-1e6).max(1e6)
const rect = z.object({ x: int, y: int, width: z.number().int().min(1).max(1e5), height: z.number().int().min(1).max(1e5) }).strict()
const url = z.string().max(8192)
const mode = z.enum(['off', 'element', 'area', 'text'])
const viewport = z
  .object({
    device: z.string().max(80),
    width: z.number().finite().optional(),
    height: z.number().finite().optional(),
    orientation: z.enum(['portrait', 'landscape'])
  })
  .strict()

const command = z.discriminatedUnion('type', [
  // First: where the pages' storage is (the Browser tab's session, so your
  // logins carry over), Evani.App's window (to sit above it) and test mode.
  z.object({ type: z.literal('init'), partitionPath: z.string().min(3).max(1000), owner: z.string().regex(/^window:\d+:\d+$/), headless: z.boolean() }).strict(),
  z.object({ type: z.literal('navigate'), projectId, url }).strict(),
  z.object({ type: z.literal('go'), projectId, action: z.enum(['back', 'forward', 'reload', 'stop']) }).strict(),
  z.object({ type: z.literal('mode'), projectId, mode }).strict(),
  z.object({ type: z.literal('marks'), projectId, ids: z.array(z.string().max(40)).max(500) }).strict(),
  z.object({ type: z.literal('reveal'), projectId, id: z.string().max(40) }).strict(),
  z.object({ type: z.literal('viewport'), projectId, viewport }).strict(),
  z.object({ type: z.literal('capture'), projectId, requestId }).strict(),
  z.object({ type: z.literal('close'), projectId }).strict(),
  // Which project's page shows, where the host's window goes (screen pixels)
  // and where the page goes inside it; null window: hide it.
  z.object({ type: z.literal('place'), projectId: projectId.nullable(), window: rect.nullable(), view: rect.nullable() }).strict(),
  // Evani.App's window came to the front: sit above it again.
  z.object({ type: z.literal('raise') }).strict(),
  z.object({ type: z.literal('metrics'), requestId }).strict(),
  // The axe: end the page's process now (it answers 'killed').
  z.object({ type: z.literal('kill'), projectId, requestId }).strict(),
  // How heavy a page is (it answers 'load').
  z.object({ type: z.literal('load'), projectId, requestId }).strict(),
  // Monitor: start or stop watching the page (deep: a Deep record too), writing into root.
  z.object({ type: z.literal('monitor'), projectId, on: z.boolean(), deep: z.boolean(), root: z.string().min(3).max(1000) }).strict(),
  // "Free my mouse": every page lets go of its mouse and keyboard lock.
  z.object({ type: z.literal('freeMouse'), why: z.enum(LOCK_RELEASE_TRIGGERS) }).strict(),
  // A browser_* tool request on the page (checked again by browserAgentCore.ts parseAgentOp); it answers 'agentDone'.
  z.object({ type: z.literal('agent'), projectId, requestId, op: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ type: z.literal('quit') }).strict()
])

export type HostCommand =
  | { type: 'init'; partitionPath: string; owner: string; headless: boolean }
  | { type: 'navigate'; projectId: string; url: string }
  | { type: 'go'; projectId: string; action: 'back' | 'forward' | 'reload' | 'stop' }
  | { type: 'mode'; projectId: string; mode: MarkupMode }
  | { type: 'marks'; projectId: string; ids: string[] }
  | { type: 'reveal'; projectId: string; id: string }
  | { type: 'viewport'; projectId: string; viewport: BrowserViewport }
  | { type: 'capture'; projectId: string; requestId: string }
  | { type: 'close'; projectId: string }
  | { type: 'place'; projectId: string | null; window: Rect | null; view: Rect | null }
  | { type: 'raise' }
  | { type: 'metrics'; requestId: string }
  | { type: 'kill'; projectId: string; requestId: string }
  | { type: 'load'; projectId: string; requestId: string }
  | { type: 'monitor'; projectId: string; on: boolean; deep: boolean; root: string }
  | { type: 'freeMouse'; why: LockReleaseWhy }
  | { type: 'agent'; projectId: string; requestId: string; op: Record<string, unknown> }
  | { type: 'quit' }

const pageState = z
  .object({
    url,
    title: z.string().max(4000),
    loading: z.boolean(),
    canGoBack: z.boolean(),
    canGoForward: z.boolean(),
    security: z.enum(['secure', 'insecure', 'local', 'none']),
    error: z.string().max(2000).optional(),
    crashed: z.boolean().optional(),
    killed: z.boolean().optional(),
    favicon: z.string().max(MAX_FAVICON).regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/).optional()
  })
  .strict()

const monitorStatus = z
  .object({
    state: z.enum(['starting', 'on', 'saving', 'saved', 'failed']),
    fps: z.number().finite().min(0).max(10000).nullable().optional(),
    errors: z.number().int().min(0).optional(),
    warnings: z.number().int().min(0).optional(),
    deep: z.enum(['recording', 'saving', 'saved', 'failed']).nullable().optional(),
    deepSeconds: z.number().int().min(0).max(100000).optional(),
    name: z.string().max(80).optional(),
    folder: z.string().max(1000).optional(),
    text: z.string().max(2000).optional()
  })
  .strict()

const uiEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('mark'), mark: markSchema }).strict(),
  z.object({ type: z.literal('escape') }).strict(),
  z.object({ type: z.literal('leave'), url }).strict(),
  z.object({ type: z.literal('cleared') }).strict(),
  z.object({ type: z.literal('blocked'), text: z.string().max(2000) }).strict(),
  z.object({ type: z.literal('download'), name: z.string().max(400), file: z.string().max(1000).optional(), done: z.boolean(), ok: z.boolean() }).strict(),
  z.object({ type: z.literal('key'), action: z.enum(BROWSER_KEY_ACTIONS) }).strict(),
  // The page opened a window: browser.ts opens it as a new tab ('' : a blank one).
  z.object({ type: z.literal('newTab'), url }).strict(),
  z.object({ type: z.literal('monitor'), status: monitorStatus }).strict(),
  z.object({ type: z.literal('lock'), on: z.boolean(), why: z.enum([...LOCK_RELEASE_TRIGGERS, 'page']) }).strict(),
  // A login you submitted: browser.ts hands it to passwordVault.ts (never to the window).
  z.object({ type: z.literal('login'), origin: z.string().max(2100), username: z.string().max(500), password: z.string().min(1).max(1000) }).strict()
])

const capture = z
  .object({
    png: z.string().max(MAX_IMAGE_BASE64).regex(/^[A-Za-z0-9+/]*=*$/),
    width: z.number().int().min(0).max(1e5),
    height: z.number().int().min(0).max(1e5),
    geometry: geometrySchema.nullable()
  })
  .strict()

const metric = z.object({ pid: z.number().int(), type: z.string().max(40), cpu: z.number().finite(), mb: z.number().finite() }).strict()
const load = z
  .object({ cpu: z.number().finite().min(0), mb: z.number().finite().min(0), gpuCpu: z.number().finite().min(0).nullable(), gpuMb: z.number().finite().min(0).nullable() })
  .strict()

const event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), pid: z.number().int().positive() }).strict(),
  z.object({ type: z.literal('state'), projectId, page: pageState }).strict(),
  z.object({ type: z.literal('ui'), projectId, event: uiEvent }).strict(),
  z.object({ type: z.literal('captured'), requestId, capture: capture.nullable() }).strict(),
  z.object({ type: z.literal('fullscreen'), projectId, on: z.boolean() }).strict(),
  // The keyboard should go to Evani.App's window (your note, the address bar);
  // the host has already stepped back so it can.
  z.object({ type: z.literal('focusWindow') }).strict(),
  // Alt+F4 in the page: close Evani.App's window as it would have.
  z.object({ type: z.literal('closeWindow') }).strict(),
  z.object({ type: z.literal('downloaded'), file: z.string().min(1).max(1000) }).strict(),
  z.object({ type: z.literal('metrics'), requestId, metrics: z.array(metric).max(100) }).strict(),
  z.object({ type: z.literal('killed'), requestId }).strict(),
  z.object({ type: z.literal('load'), requestId, load: load.nullable() }).strict(),
  z.object({ type: z.literal('agentDone'), requestId, result: z.object({ text: z.string().max(200_000), isError: z.boolean().optional() }).strict() }).strict(),
  z.object({ type: z.literal('log'), text: z.string().max(4000) }).strict()
])

export type HostEvent =
  | { type: 'ready'; pid: number }
  | { type: 'state'; projectId: string; page: BrowserPageState }
  | { type: 'ui'; projectId: string; event: BrowserUiEvent }
  | { type: 'captured'; requestId: string; capture: BrowserCapture | null }
  | { type: 'fullscreen'; projectId: string; on: boolean }
  | { type: 'focusWindow' }
  | { type: 'closeWindow' }
  | { type: 'downloaded'; file: string }
  | { type: 'metrics'; requestId: string; metrics: { pid: number; type: string; cpu: number; mb: number }[] }
  | { type: 'killed'; requestId: string }
  | { type: 'load'; requestId: string; load: PageLoad | null }
  | { type: 'agentDone'; requestId: string; result: { text: string; isError?: boolean } }
  | { type: 'log'; text: string }

// A message from Evani.App to the host, checked, or null to drop it.
export function parseHostCommand(raw: unknown): HostCommand | null {
  const parsed = command.safeParse(raw)
  return parsed.success ? (parsed.data as HostCommand) : null
}

// A message from the host to Evani.App, checked, or null to drop it.
export function parseHostEvent(raw: unknown): HostEvent | null {
  const parsed = event.safeParse(raw)
  return parsed.success ? (parsed.data as HostEvent) : null
}

// ---- Keeping the host's window over the Browser tab ----

const round = (r: Rect): Rect => {
  const x = Math.round(r.x)
  const y = Math.round(r.y)
  return { x, y, width: Math.round(r.x + r.width) - x, height: Math.round(r.y + r.height) - y }
}

function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return right - x >= 2 && bottom - y >= 2 ? { x, y, width: right - x, height: bottom - y } : null
}

// Where the host's window goes, in screen pixels (Electron's DIPs, like
// getContentBounds), and where the page goes inside it; null: hidden.
//   visible     Evani.App's window is on screen (shown, not minimised)
//   content     its content area on screen
//   wanted      the tab's placeholder, CSS pixels in the window (null: hidden:
//               another tab, or something of Evani.App's on top of it)
//   zoom        the window's zoom factor (CSS pixels -> window pixels)
//   fullscreen  the page is full screen: it fills Evani.App's window
//   hasPage     the shown project has a page open
// The window never reaches outside Evani.App's content area: the part of the
// page outside it is cut off (the page keeps its size inside the window).
export function hostPlacement(o: {
  visible: boolean
  content: Rect
  wanted: PageBox | null
  zoom: number
  fullscreen: boolean
  hasPage: boolean
}): { window: Rect; view: Rect } | null {
  if (!o.visible || !o.hasPage) return null
  const c = round(o.content)
  if (c.width < 2 || c.height < 2) return null
  const inWindow = o.fullscreen ? { x: 0, y: 0, width: c.width, height: c.height } : o.wanted ? toViewBounds(o.wanted, o.zoom) : null
  if (!inWindow) return null
  const page = { x: c.x + inWindow.x, y: c.y + inWindow.y, width: inWindow.width, height: inWindow.height }
  const window = intersect(page, c)
  if (!window) return null
  return { window, view: { x: page.x - window.x, y: page.y - window.y, width: page.width, height: page.height } }
}

export const samePlacement = (a: { window: Rect; view: Rect } | null, b: { window: Rect; view: Rect } | null): boolean =>
  JSON.stringify(a) === JSON.stringify(b)

// Does a window at `r` touch any display? (Test instances must never put one there.)
export const touchesDisplay = (r: Rect, displays: Rect[]): boolean =>
  displays.some((d) => r.x < d.x + d.width && r.x + r.width > d.x && r.y < d.y + d.height && r.y + r.height > d.y)

// ---- Starting the host ----

// Switches of Evani.App's own command line the host gets too (the features it
// was started with, and keeping hidden windows drawing or frames uncapped: test instances).
const FORWARDED = [/^--(enable|disable)-features=/, /^--disable-renderer-backgrounding$/, /^--disable-backgrounding-occluded-windows$/, /^--force-device-scale-factor=/, /^--disable-frame-rate-limit$/, /^--disable-gpu-vsync$/]

// The host's command line: its script, its flag, its own profile folder (its
// GPU cache and such; the pages' storage is the Browser tab's, see 'init') and
// the forwarded switches. A debugging port only when a test asks for one. A
// test instance's host makes no sound on the speakers (`mute`: --mute-audio,
// shared/hiddenAudio.ts); its pages' audio still runs.
export function hostArgs(o: { script: string; profileDir: string; argv: string[]; debugPort?: string | null; mute?: boolean }): string[] {
  const port = o.debugPort && /^\d{2,5}$/.test(o.debugPort) ? [`--remote-debugging-port=${o.debugPort}`] : []
  const args = [o.script, HOST_FLAG, `--user-data-dir=${o.profileDir}`, ...o.argv.filter((a) => FORWARDED.some((re) => re.test(a))), ...port]
  return o.mute ? withMutedAudio(args) : args
}

// The Browser tab's pages run in the host unless you turned it off (Settings >
// Computer & browser). Only on Windows for now: that's where the window
// placement has been measured and checked. In the Rust shell (EVANI_SHELL=1)
// there's no Electron to start a host with: its own web views show the pages.
export function ownProcessWanted(setting: boolean | undefined, platform: string, env: Record<string, string | undefined> = process.env): boolean {
  if (env.EVANI_SHELL === '1') return false
  return setting !== false && platform === 'win32'
}

// A host that stopped is started again when a page next needs it, unless it
// stopped 3 times in 2 minutes: then pages run inside Evani.App for the rest of
// this run (they may freeze it while heavy, but they work).
export const HOST_RETRY_WINDOW_MS = 120_000
export const HOST_MAX_CRASHES = 3
export function retryHost(crashes: number[], now: number): boolean {
  return crashes.filter((t) => now - t < HOST_RETRY_WINDOW_MS).length < HOST_MAX_CRASHES
}

// The host stopped. A deliberate stop (you used the axe) is not a crash: it
// never counts towards falling back to running pages inside Evani.App.
export function afterHostExit(o: { crashes: number[]; now: number; deliberate: boolean }): { crashes: number[]; retry: boolean } {
  const crashes = o.deliberate ? o.crashes : [...o.crashes, o.now].filter((t) => o.now - t < HOST_RETRY_WINDOW_MS)
  return { crashes, retry: retryHost(crashes, o.now) }
}

// ---- The axe (Kill page) ----
//
// How to stop a page now, in the browser host:
//   'host'      end the whole host process (its GPU process goes with it): when
//               no other project's page is in it (nothing else is lost, and it
//               frees the host's graphics memory too), or when its GPU process
//               is the one working flat out (ending the page alone might not
//               free it), or the host stopped answering (stuck)
//   'renderer'  end just the page's own process; if the host doesn't confirm
//               within KILL_ANSWER_MS (its main thread is stuck), the host goes
export const KILL_ANSWER_MS = 1000
export const GPU_HOG_CPU = 60
export function killPlan(o: { otherPages: number; gpuCpu: number | null; stuck?: boolean }): 'host' | 'renderer' {
  if (o.otherPages <= 0 || o.stuck) return 'host'
  if ((o.gpuCpu ?? 0) >= GPU_HOG_CPU) return 'host'
  return 'renderer'
}

// A page's heaviness from the host's processes (app.getAppMetrics): its own
// renderer (by process id) and the GPU process. CPU in % of one core: on
// Windows Electron gives % of the whole machine (one busy core on 16 reads
// 6%), so cpuScale is the number of cores there (cpuScale()).
export function pageLoadFrom(metrics: { pid: number; type: string; cpu: number; mb: number }[], rendererPid: number | null, scale = 1): PageLoad | null {
  const own = rendererPid ? metrics.find((m) => m.pid === rendererPid) : undefined
  if (!own) return null
  const gpu = metrics.find((m) => m.type === 'GPU')
  const core = (cpu: number) => Math.round(cpu * scale * 10) / 10
  return { cpu: core(own.cpu), mb: own.mb, gpuCpu: gpu ? core(gpu.cpu) : null, gpuMb: gpu ? gpu.mb : null }
}

export const cpuScale = (platform: string, cores: number): number => (platform === 'win32' ? Math.max(1, cores) : 1)

// A file the host says it downloaded: only one in your Downloads folder is ever
// shown in Explorer (paths compared case-insensitively on Windows).
export function inFolder(file: string, folder: string, sep = '\\'): boolean {
  const norm = (p: string) => p.replace(/[\\/]+/g, sep).replace(new RegExp(`\\${sep}+$`), '').toLowerCase()
  const f = norm(file)
  const d = norm(folder)
  return f.startsWith(d + sep) && !f.slice(d.length + 1).split(sep).some((part) => part === '..' || part === '.' || part === '')
}

