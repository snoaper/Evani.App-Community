// The browser_* tools' shapes (browserTool.ts defines them for the agents, browserSites.ts
// runs them): their names, what each takes, how a call becomes one request for the page
// (browserAgentCore.ts parseAgentOp), the screen sizes they may pick, and upload paths
// (inside the project folder only). Claude and Codex agents get the same definitions
// (projectVibedeckTools in orchestrator.ts; codexSharedTools.ts).
// No Electron imports: tests/browserTools.test.mjs runs it in Node.

import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { DEVICE_PRESETS } from '../shared/appStudio'
import { emulatedScreen, type BrowserViewport } from '../shared/browserViewport'

export const BROWSER_TOOL_NAMES = ['browser_page', 'browser_logs', 'browser_act', 'browser_eval', 'browser_emulate', 'browser_monitor'] as const
export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number]
export const BROWSER_TOOL_FULL_NAMES = BROWSER_TOOL_NAMES.map((n) => `mcp__vibedeck__${n}`)

const SITE_RULE =
  'Pages on this computer (localhost, 127.0.0.1, pages Evani.App serves) work straight away. Other websites follow the user’s Settings: either each new site asks the user once per chat (a card) and is refused until they allow it, or sites load unless blocked. ' +
  'Blocked sites are always refused (don’t work around them), and with browser access for the AI turned off every call is refused: tell the user. ' +
  'Passwords and sign-in headers are never shown. Input is synthetic (never the user’s mouse or keyboard).'

export const BROWSER_TOOL_DESCRIPTIONS: Record<BrowserToolName, string> = {
  browser_page:
    'Read the page open in this project’s Browser tab (the user sees the same page). what: "info" (address, title, size), "tree" (the page structure with [ref=N] numbers to use with browser_act; interactive: true for just the controls), "text" (visible text), "find" (lines containing query), "screenshot" (a picture of the visible page). ' +
    SITE_RULE,
  browser_logs:
    'The Browser tab page’s console messages ("console": level, filter) or network requests ("network": filter, failedOnly; id for one request’s headers, body: true for its response body). Collected from the first browser tool call on a page. ' +
    SITE_RULE,
  browser_act:
    'Act on the Browser tab page. action: "go" (url), "back", "forward", "reload"; "click", "hover", "type" (text; clear, submit), "key" (keys like "Enter", "Control+A"), "scroll" (dx, dy, or a target to bring into view), "fill" (fields: [{ref or selector, value}]), "upload" (files: paths inside the project folder), "wait" (waitFor). ' +
    'Target an element with ref (from browser_page tree) or a CSS selector. waitFor: {text | selector (gone) | load | ms, timeoutMs}. ' +
    'Tabs: the Browser tab can hold several pages, one per tab; every browser_* call works on the active tab. "tabs" lists them, "newTab" opens one (url, or blank) and makes it active, "switchTab" (tab: its number from "tabs", 1 = leftmost, or its id) makes one active, "closeTab" (tab; default the active one) closes one. ' +
    SITE_RULE,
  browser_eval: 'Run JavaScript in the Browser tab page and get the result (an expression or statements with return; await works). ' + SITE_RULE,
  browser_emulate:
    'Set the Browser tab page’s screen size: device "fit" (fit the panel, desktop), a phone or tablet id (its viewport, pixel ratio, touch points and mobile user agent), or "custom" with width and height; orientation portrait or landscape. The tab’s size picker follows. The answer says what the page itself now sees (size, pixel ratio, touch points), checked, not assumed. ' +
    SITE_RULE,
  browser_monitor:
    'Turn Monitor on or off for the Browser tab page (frame times, long tasks, memory; the report goes into the project’s .vibedeck/monitor folder). deep: true adds a Deep record. ' + SITE_RULE
}

const ref = z.number().int().positive().describe('A [ref=N] number from browser_page tree')
const selector = z.string().max(500).describe('A CSS selector')
const waitFor = z
  .object({
    text: z.string().max(500).optional(),
    selector: z.string().max(500).optional(),
    gone: z.boolean().optional(),
    load: z.boolean().optional(),
    ms: z.number().optional(),
    timeoutMs: z.number().optional()
  })
  .describe('Wait after acting: until text or a selector shows (or is gone), the page loads, or ms passes')

export const BROWSER_TOOL_SHAPES = {
  browser_page: {
    what: z.enum(['info', 'tree', 'text', 'find', 'screenshot']),
    interactive: z.boolean().optional(),
    query: z.string().max(500).optional(),
    maxChars: z.number().int().optional()
  },
  browser_logs: {
    kind: z.enum(['console', 'network']),
    level: z.enum(['all', 'error', 'warning', 'info', 'log', 'debug']).optional(),
    filter: z.string().max(500).optional(),
    failedOnly: z.boolean().optional(),
    limit: z.number().int().optional(),
    id: z.string().max(200).optional(),
    body: z.boolean().optional(),
    clear: z.boolean().optional()
  },
  browser_act: {
    action: z.enum(['go', 'back', 'forward', 'reload', 'click', 'hover', 'type', 'key', 'scroll', 'fill', 'upload', 'wait', 'tabs', 'newTab', 'switchTab', 'closeTab']),
    url: z.string().max(2000).optional(),
    tab: z.union([z.number().int().positive(), z.string().max(20)]).optional().describe('switchTab / closeTab: a tab number from "tabs" (1 = leftmost) or its id like "t3"'),
    ref: ref.optional(),
    selector: selector.optional(),
    text: z.string().max(10_000).optional(),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
    keys: z.string().max(200).optional(),
    double: z.boolean().optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    dx: z.number().optional(),
    dy: z.number().optional(),
    fields: z.array(z.object({ ref: ref.optional(), selector: selector.optional(), value: z.union([z.string(), z.boolean()]) })).max(50).optional(),
    files: z.array(z.string().max(1000)).max(20).optional(),
    waitFor: waitFor.optional()
  },
  browser_eval: { code: z.string().max(50_000), timeoutMs: z.number().int().optional() },
  browser_emulate: {
    device: z.string().max(60).describe('"fit", "custom" or a device id'),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    orientation: z.enum(['portrait', 'landscape']).optional()
  },
  browser_monitor: { on: z.boolean(), deep: z.boolean().optional() }
} as const

const defined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

export type Planned =
  | { kind: 'op'; op: Record<string, unknown> } // one request for the page (browserAgent.ts)
  | { kind: 'screenshot' }
  | { kind: 'go'; url: string }
  | { kind: 'history'; action: 'back' | 'forward' | 'reload' }
  | { kind: 'upload'; op: Record<string, unknown>; files: string[] } // paths still to check (resolveUploads)
  | { kind: 'emulate'; viewport: BrowserViewport }
  | { kind: 'monitor'; on: boolean; deep: boolean }
  | { kind: 'tabs' } // the Browser tab's tabs (browser.ts listTabsText)
  | { kind: 'newTab'; url: string | null } // an agent-opened tab: its address is checked first (browserSites.ts)
  | { kind: 'switchTab'; tab: number | string }
  | { kind: 'closeTab'; tab: number | string | null }
  | { error: string }

// A tab named by a helper: a number (1 = leftmost) or an id like "t3"; null if none given.
const tabRef = (v: unknown): number | string | null =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : typeof v === 'string' && v.trim() && v.length <= 20 ? v.trim() : null

// A tool call, as what to do. The page request itself is checked again by parseAgentOp.
export function planCall(name: string, raw: unknown): Planned {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>
  switch (name) {
    case 'browser_page':
      if (a.what === 'screenshot') return { kind: 'screenshot' }
      if (a.what === 'info') return { kind: 'op', op: { op: 'info' } }
      if (a.what === 'tree') return { kind: 'op', op: defined({ op: 'tree', interactive: a.interactive, maxChars: a.maxChars }) }
      if (a.what === 'text') return { kind: 'op', op: defined({ op: 'text', maxChars: a.maxChars }) }
      if (a.what === 'find') return typeof a.query === 'string' && a.query ? { kind: 'op', op: { op: 'find', query: a.query } } : { error: 'Say what to find (query).' }
      return { error: 'what must be info, tree, text, find or screenshot.' }
    case 'browser_logs':
      if (a.kind === 'console') return { kind: 'op', op: defined({ op: 'logs', level: a.level, filter: a.filter, limit: a.limit, clear: a.clear }) }
      if (a.kind === 'network') return { kind: 'op', op: defined({ op: 'network', filter: a.filter, failedOnly: a.failedOnly, limit: a.limit, id: a.id, body: a.body, clear: a.clear }) }
      return { error: 'kind must be console or network.' }
    case 'browser_act': {
      const target = defined({ ref: a.ref, selector: a.selector })
      switch (a.action) {
        case 'go':
          return typeof a.url === 'string' && a.url.trim() ? { kind: 'go', url: a.url.trim() } : { error: 'Say which address to open (url).' }
        case 'back':
        case 'forward':
        case 'reload':
          return { kind: 'history', action: a.action }
        case 'click':
          return { kind: 'op', op: defined({ op: 'click', ...target, double: a.double, button: a.button, waitFor: a.waitFor }) }
        case 'hover':
          return { kind: 'op', op: { op: 'hover', ...target } }
        case 'type':
          return { kind: 'op', op: defined({ op: 'type', ...target, text: typeof a.text === 'string' ? a.text : '', clear: a.clear, submit: a.submit, waitFor: a.waitFor }) }
        case 'key':
          return { kind: 'op', op: defined({ op: 'key', keys: a.keys, ...target, waitFor: a.waitFor }) }
        case 'scroll':
          return { kind: 'op', op: defined({ op: 'scroll', ...target, dx: a.dx, dy: a.dy }) }
        case 'fill':
          return { kind: 'op', op: defined({ op: 'fill', fields: a.fields, waitFor: a.waitFor }) }
        case 'upload':
          return Array.isArray(a.files) && a.files.length ? { kind: 'upload', op: { op: 'upload', ...target }, files: a.files.map(String) } : { error: 'Say which files to choose (files: paths inside the project folder).' }
        case 'wait':
          return a.waitFor ? { kind: 'op', op: { op: 'wait', waitFor: a.waitFor } } : { error: 'Say what to wait for (waitFor).' }
        case 'tabs':
          return { kind: 'tabs' }
        case 'newTab':
          return { kind: 'newTab', url: typeof a.url === 'string' && a.url.trim() ? a.url.trim() : null }
        case 'switchTab':
          return tabRef(a.tab) !== null ? { kind: 'switchTab', tab: tabRef(a.tab)! } : { error: 'Say which tab (tab: its number from action "tabs", or its id).' }
        case 'closeTab':
          return { kind: 'closeTab', tab: tabRef(a.tab) }
      }
      return { error: 'Unknown action.' }
    }
    case 'browser_eval':
      return typeof a.code === 'string' && a.code.trim() ? { kind: 'op', op: defined({ op: 'eval', code: a.code, timeoutMs: a.timeoutMs }) } : { error: 'Give the code to run.' }
    case 'browser_emulate': {
      const v = viewportFor(a)
      return 'error' in v ? v : { kind: 'emulate', viewport: v }
    }
    case 'browser_monitor':
      return typeof a.on === 'boolean' ? { kind: 'monitor', on: a.on, deep: a.deep === true } : { error: 'Say on: true or on: false.' }
  }
  return { error: 'Unknown browser tool.' }
}

// The devices a helper may pick (the Browser tab's own list).
export const deviceIds = () => DEVICE_PRESETS.map((d) => d.id)
export const deviceList = () => DEVICE_PRESETS.map((d) => `${d.id} (${d.kind}, ${d.width}×${d.height})`).join(', ')

export function viewportFor(a: Record<string, any>): BrowserViewport | { error: string } {
  const orientation = a.orientation === 'landscape' ? 'landscape' : 'portrait'
  const device = String(a.device ?? '').trim()
  if (device === 'fit') return { device: 'fit', orientation: 'portrait' }
  if (device === 'custom') {
    const ok = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 200 && n <= 4000
    if (!ok(a.width) || !ok(a.height)) return { error: 'A custom size needs width and height between 200 and 4000.' }
    return { device: 'custom', width: Math.round(a.width), height: Math.round(a.height), orientation }
  }
  if (deviceIds().includes(device)) return { device, orientation }
  return { error: `Unknown device "${device}". Use "fit", "custom" (width, height) or one of: ${deviceList()}.` }
}

// Files for a file field: inside the project folder only (after following links), existing files.
export function resolveUploads(projectRoot: string, files: readonly string[], fsImpl: Pick<typeof fs, 'realpathSync' | 'statSync'> = fs): { files: string[] } | { error: string } {
  let root: string
  try {
    root = fsImpl.realpathSync(projectRoot)
  } catch {
    return { error: 'The project folder isn’t there.' }
  }
  const out: string[] = []
  for (const f of files) {
    const abs = path.resolve(root, f)
    let real: string
    try {
      real = fsImpl.realpathSync(abs)
    } catch {
      return { error: `There is no file "${f}" in the project folder.` }
    }
    const rel = path.relative(root, real)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { error: `"${f}" is outside the project folder. Only files inside it can be uploaded.` }
    if (!fsImpl.statSync(real).isFile()) return { error: `"${f}" isn’t a file.` }
    out.push(real)
  }
  return { files: out }
}

// How long go/back/forward/reload wait for the page to load before answering (browserSites.ts).
export const LOAD_WAIT_MS = 20_000

// The most one browser_* step may spend on the page itself (reading it, acting on it, a script,
// a picture), after its site was allowed: the page's own waits and scripts are capped at 30 s,
// so a step still going after this is stuck (a frozen page, a lost connection). It ends with a
// clear error instead of hanging its agent (and Restart & update's pause) for hours.
// The wait for your OK on a new site isn't counted: that has its own limit (browserSiteCore.ts).
export const BROWSER_STEP_LIMIT_MS = 60_000

export const stepTimedOutText = (ms: number) =>
  `The page didn’t answer within ${Math.round(ms / 1000)} seconds, so this browser step was stopped. ` +
  'The page may be busy or stuck: try again once, take a screenshot (browser_page what "screenshot") or reload it (browser_act action "reload"). ' +
  'If it keeps happening, carry on without the Browser tab and say so in your report.'
export const STEP_CANCELLED_TEXT = 'This browser step was cancelled (its agent stopped).'

// `work` with a time limit, ended early if `signal` aborts (the agent was stopped). Whatever the
// page does later is ignored: the step has its answer, and nothing is left waiting on it.
export function withStepLimit<T>(work: Promise<T>, o: { ms?: number; signal?: AbortSignal; timedOut: () => T; cancelled: () => T }): Promise<T> {
  const ms = o.ms ?? BROWSER_STEP_LIMIT_MS
  if (o.signal?.aborted) {
    work.catch(() => {})
    return Promise.resolve(o.cancelled())
  }
  return new Promise<T>((resolve, reject) => {
    let done = false
    const end = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const timer = setTimeout(() => end(() => resolve(o.timedOut())), ms)
    const onAbort = () => end(() => resolve(o.cancelled()))
    o.signal?.addEventListener('abort', onAbort, { once: true })
    work.then(
      (v) => end(() => resolve(v)),
      (e) => end(() => reject(e))
    )
  })
}

// What the page itself reports after browser_emulate (innerWidth, devicePixelRatio, maxTouchPoints), read with
// EMULATION_PROBE. Ivy & Soot, 5 Dec 2026: "browser_emulate accepts a phone preset while the page keeps desktop
// dimensions and maxTouchPoints 0" (the size was only applied after the page's next navigation: browserPages.ts).
export const EMULATION_PROBE = 'JSON.stringify({w:innerWidth,h:innerHeight,dpr:devicePixelRatio,touch:navigator.maxTouchPoints})'
export interface PageSees { w: number; h: number; dpr: number; touch: number }
export function parsePageSees(text: string): PageSees | null {
  const m = /\{[^{}]*\}/.exec(String(text).replace(/\\"/g, '"'))
  if (!m) return null
  try {
    const o = JSON.parse(m[0])
    return [o.w, o.h, o.dpr, o.touch].every((n) => typeof n === 'number') ? { w: o.w, h: o.h, dpr: o.dpr, touch: o.touch } : null
  } catch {
    return null
  }
}
// Whether the page sees the size asked for: a device's width, height, pixel ratio and touch; a custom size's width and
// height (desktop, no touch); "fit to panel" anything. Within a pixel (rounding).
export function emulationApplied(v: BrowserViewport, seen: PageSees): { size: boolean; touch: boolean } {
  const s = emulatedScreen(v)
  if (!s) return { size: true, touch: true }
  const size = Math.abs(seen.w - s.width) <= 1 && Math.abs(seen.h - s.height) <= 1 && (s.kind === 'custom' || Math.abs(seen.dpr - s.dpr) < 0.01)
  return { size, touch: s.mobile ? seen.touch > 0 : true }
}
export const pageSeesText = (seen: PageSees): string => `The page now sees ${seen.w}×${seen.h} at ${seen.dpr}× with ${seen.touch} touch point${seen.touch === 1 ? '' : 's'}.`
