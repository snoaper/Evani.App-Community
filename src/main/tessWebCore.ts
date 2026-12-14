// Global EVANI AI on the web: her own session searches and reads web pages
// (Claude Code's WebSearch and WebFetch), checks the weather (one tiny tool that
// only asks Open-Meteo), and, when Settings > Computer & browser > Chrome browser is on, looks at
// sites in Chrome (Claude in Chrome) in a tab of her own.
//
// Only her own session (src/main/tessHome.ts) gets any of this. The voice-only
// fallback and the command summaries (sdkRunner in tessAgent.ts), the project
// orchestrators and every other session keep the tools they had.
//
// Browsing is look-only. A PreToolUse hook (a hook's "deny" holds in every
// permission mode) refuses, in code:
//   - clicks, typing and form-fills on checkout, cart, payment and sign-in pages,
//     and going to those pages at all;
//   - a click whose own summary says it buys, pays, books, signs in or adds to a cart;
//   - typing a card number, an email address or a phone number anywhere;
//   - browser tools beyond looking (JavaScript, uploads, batches...);
//   - more than a few searches and page reads for one request.
// Nothing runs in the background: these tools only run while she answers a request.
//
// No Electron here, so the tests can load it.

import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { TESS_EFFORT, TESS_MODEL, TESS_SERVER, WEATHER_TOOL, tessToolId, type TessToolSpec } from '../shared/tessTools'
import { webSearchOn } from '../shared/webSearch'
import { enforceChoice } from '../shared/modelToggles'
import { CHROME_MATCHER, chromeAction, isChromeTool } from '../shared/chrome'
import { BUILT_IN, tessMcpServer, type ToolResult } from './tessAgent'

// ---- Which tools ----

export const TESS_WEB_TOOLS = ['WebSearch', 'WebFetch'] as const

// The Chrome tools she may use: open and close her own tab, go to a page, look
// at it and find things, and click or type to search and filter (the hook below
// decides where). Everything else (JavaScript, uploads, batches, recordings,
// switching browsers, network logs...) is refused.
export const TESS_CHROME_ACTIONS = new Set(['tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'navigate', 'computer', 'read_page', 'get_page_text', 'find', 'form_input'])

// The most she may do for one request (her prompt asks for about 3 searches and 2 page reads).
export const WEB_LIMITS = { search: 4, fetch: 3, weather: 3, browser: 30 } as const
// Each web step gives the request this much more time (a spoken request's
// limit is only 10 s), up to WEB_MAX_MS from when it started.
export const WEB_HOLD_MS = 60_000
export const WEB_MAX_MS = 5 * 60_000

export type WebKind = 'search' | 'fetch' | 'weather' | 'browser'

export function webKind(tool: string): WebKind | null {
  if (tool === 'WebSearch') return 'search'
  if (tool === 'WebFetch') return 'fetch'
  if (tool === tessToolId(WEATHER_TOOL.name)) return 'weather'
  if (isChromeTool(tool)) return 'browser'
  return null
}

// What the window says while she does it ("Running git status…" for commands).
export const WEB_NOTES: Record<WebKind, string> = {
  search: 'Searching the web…',
  fetch: 'Reading a web page…',
  weather: 'Checking the forecast…',
  browser: 'Looking in Chrome…'
}

// ---- Pages she never acts on ----

// Checkout, cart, payment and sign-in pages, by their address: a path or host
// part such as /checkout, /cart, pay., /login, auth., /signin, /register.
const GUARDED_WORDS =
  'checkout|check-out|cart|basket|payment|payments|pay|billing|purchase|wallet|order-review|place-order|signin|sign-in|sign_in|login|log-in|logon|auth|oauth|sso|signup|sign-up|register|registration|create-account|password'
const GUARDED_URL = new RegExp(`(?:^|[/._?=&#-])(?:${GUARDED_WORDS})(?=$|[/._?=&#-])`, 'i')
const GUARDED_HOSTS = /(^|\.)(paypal\.com|checkout\.stripe\.com|pay\.google\.com|accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|klarna\.com)$/i

export function isGuardedPage(url: unknown): boolean {
  if (typeof url !== 'string' || !url.trim()) return false
  const raw = url.trim()
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`)
    if (GUARDED_HOSTS.test(u.hostname)) return true
    return GUARDED_URL.test(`//${u.hostname}${u.pathname}${u.search}${u.hash}`)
  } catch {
    return GUARDED_URL.test(raw)
  }
}

// A click whose own summary (Claude in Chrome asks for one on every click) says it buys, pays, books or signs in.
const BUYING =
  /\b(buys?|buying|purchas(e|es|ing)|check(s|ing)? ?out|checkout|pays?|paying|place[sd]? (an |the |your |my )?order|orders? (now|it|them|tickets?)|adds? .{0,40}\bto (the |your |my )?(cart|basket|bag)|books? (now|it|them|this|the|tickets?|seats?)|reserves?|subscribes?|signs? (in|up)|logs? ?in|registers?|creates? (an |a )?account|accepts? (the )?(terms|cookies))\b/i

export function looksLikeBuying(summary: unknown): boolean {
  return typeof summary === 'string' && BUYING.test(summary)
}

// ---- Things she never types ----

function luhn(digits: string): boolean {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i])
    if (i % 2 === 1) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return sum % 10 === 0
}

// A card number, an email address or a phone number in what she'd type. Null: none.
export function sensitiveText(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value)
  for (const m of text.matchAll(/\d(?:[ -]?\d){12,18}/g)) {
    const digits = m[0].replace(/\D/g, '')
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return 'a card number'
  }
  if (/[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/i.test(text)) return 'an email address'
  for (const m of text.matchAll(/\+?\(?\d[\d ().-]{7,}\d/g)) {
    const digits = m[0].replace(/\D/g, '').length
    if (digits >= 9 && digits <= 15) return 'a phone number'
  }
  return null
}

// ---- The guard ----

export type WebVerdict = { allow: true; kind: WebKind | null } | { allow: false; reason: string }

const CLICKS = new Set(['left_click', 'right_click', 'double_click', 'triple_click', 'left_click_drag', 'key', 'type'])

const STOP_AT_LINK =
  'Stop here: give the user the link to this page and tell them to finish it themselves. You never buy, book, pay, sign in or fill in personal details.'

// Tab addresses from a Chrome tool's result: its JSON tab list, or its
// "Tab Context" lines (• tabId 123: "Title" ("https://…")).
export function tabUrlsFrom(response: unknown): Map<number, string> {
  const out = new Map<number, string>()
  const texts: string[] = []
  const collect = (r: unknown): void => {
    if (typeof r === 'string') texts.push(r)
    else if (Array.isArray(r)) r.forEach(collect)
    else if (r && typeof r === 'object') {
      const o = r as any
      if (typeof o.text === 'string') texts.push(o.text)
      if (Array.isArray(o.content)) o.content.forEach(collect)
      if (Array.isArray(o.availableTabs)) texts.push(JSON.stringify({ availableTabs: o.availableTabs }))
    }
  }
  collect(response)
  for (const text of texts) {
    for (const m of text.matchAll(/"tabId"\s*:\s*(\d+)[^{}]*?"url"\s*:\s*"([^"]*)"/g)) out.set(Number(m[1]), m[2])
    for (const m of text.matchAll(/tabId\s+(\d+)\s*:\s*".*?"\s*\("([^"]*)"\)/g)) out.set(Number(m[1]), m[2])
  }
  return out
}

// One per session: the address of each of her tabs (kept across requests) and
// what she has used in the request in progress.
export class TessWebGuard {
  private tabs = new Map<number, string>()
  private used: Record<WebKind, number> = { search: 0, fetch: 0, weather: 0, browser: 0 }

  // A new request: her allowance starts again.
  newRequest(): void {
    this.used = { search: 0, fetch: 0, weather: 0, browser: 0 }
  }

  pageOf(tabId: unknown): string | undefined {
    return typeof tabId === 'number' ? this.tabs.get(tabId) : undefined
  }

  // Before a tool runs: may it?
  check(tool: string, input: unknown): WebVerdict {
    const kind = webKind(tool)
    if (!kind) return { allow: true, kind: null }
    const i: any = input && typeof input === 'object' ? input : {}
    if (kind === 'browser') {
      const action = chromeAction(tool)
      if (!TESS_CHROME_ACTIONS.has(action)) return { allow: false, reason: `You only look at pages in Chrome; ${action} isn't one of your browser tools. Use navigate, read_page, get_page_text or find, or give the user the link.` }
      const page = this.pageOf(i.tabId)
      if (action === 'navigate') {
        const url = String(i.url ?? '')
        if (url !== 'back' && url !== 'forward') {
          if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^https?:/i.test(url)) return { allow: false, reason: 'You only open ordinary web pages (https).' }
          if (isGuardedPage(url)) return { allow: false, reason: `That is a checkout, payment or sign-in page. ${STOP_AT_LINK}` }
        }
      }
      if (action === 'form_input' || (action === 'computer' && CLICKS.has(String(i.action)))) {
        if (isGuardedPage(page)) return { allow: false, reason: `This tab is on a checkout, payment or sign-in page, so you don't click or type there. ${STOP_AT_LINK}` }
        if (looksLikeBuying(i.action_summary)) return { allow: false, reason: `That step would buy, book, pay or sign in. ${STOP_AT_LINK}` }
        const typed = action === 'form_input' ? i.value : String(i.action) === 'type' ? i.text : undefined
        const what = sensitiveText(typed)
        if (what) return { allow: false, reason: `You never type ${what} into a web page. ${STOP_AT_LINK}` }
      }
    }
    if (this.used[kind] >= WEB_LIMITS[kind]) {
      return {
        allow: false,
        reason:
          kind === 'browser'
            ? 'That is enough browsing for one request: answer now with what you found and the links, and say what you could not check.'
            : `That is enough ${kind === 'search' ? 'searches' : kind === 'fetch' ? 'page reads' : 'forecasts'} for one request: answer now with what you have, with its links, and say what you could not check.`
      }
    }
    this.used[kind]++
    return { allow: true, kind }
  }

  // After a Chrome tool: remember where her tabs are now.
  after(tool: string, input: unknown, response: unknown): void {
    if (!isChromeTool(tool)) return
    const i: any = input && typeof input === 'object' ? input : {}
    if (chromeAction(tool) === 'tabs_close_mcp' && typeof i.tabId === 'number') this.tabs.delete(i.tabId)
    if (chromeAction(tool) === 'navigate' && typeof i.tabId === 'number' && typeof i.url === 'string' && !/^(back|forward)$/.test(i.url)) this.tabs.set(i.tabId, i.url)
    for (const [tabId, url] of tabUrlsFrom(response)) this.tabs.set(tabId, url)
    while (this.tabs.size > 40) this.tabs.delete(this.tabs.keys().next().value!)
  }
}

// A hook's answer that refuses the step (it holds in every permission mode).
export const denyStep = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } })

// ---- Her session's options ----

export interface HomeSessionInput {
  system: string
  cwd: string
  resume?: string
  env: Record<string, string>
  tools: readonly TessToolSpec[]
  handle: (name: string, args: Record<string, unknown>) => Promise<ToolResult>
  // Every step goes through this first (PreToolUse), and Chrome steps again after (PostToolUse).
  hook: (input: any) => Promise<object>
  chrome: boolean // Claude in Chrome (Settings > Computer & browser > Chrome browser)
  // Settings > Chat & agents > Allow internet search (on unless false): off takes web search and page reading away.
  webSearch?: boolean
  claudePath?: string
}

// The Agent SDK options for her own session (the prompt stream is added by the caller).
export function homeSessionOptions(o: HomeSessionInput): Options {
  const web = webSearchOn({ webSearch: o.webSearch })
  const webTools = web ? [...TESS_WEB_TOOLS] : []
  const allowed = new Set([...o.tools.map((t) => tessToolId(t.name)), ...webTools])
  const hook = { hooks: [async (input: any) => (await o.hook(input)) as any] }
  // Her usual model and effort, unless one is switched off in Settings > Models (then the nearest that's on).
  const run = enforceChoice(TESS_MODEL, TESS_EFFORT)
  return {
    model: run.model,
    ...(run.effort ? { effort: run.effort } : {}),
    systemPrompt: o.system,
    // Of Claude Code's own tools only web search and page reading; her tools; Chrome if it's on.
    // Nothing from settings files, CLAUDE.md, plugins, skills or other MCP configs.
    // (Approved by canUseTool below, not allowedTools, so every call still passes the hook and the callback.)
    tools: webTools,
    disallowedTools: BUILT_IN.filter((t) => !webTools.includes(t as any)),
    mcpServers: { [TESS_SERVER]: tessMcpServer(o.tools, o.handle) },
    strictMcpConfig: true,
    settingSources: [],
    // Claude Code never compacts her long-lived session on its own while it is idle (idleCompaction, 2.1.302).
    settings: { idleCompaction: false, switchModelsOnFlag: false }, // no silent switch to a model you turned off after a safety-check stop
    skills: [],
    hooks: { PreToolUse: [hook], PostToolUse: [{ matcher: CHROME_MATCHER, ...hook }] },
    canUseTool: async (name, input) =>
      allowed.has(name) || (o.chrome && isChromeTool(name) && TESS_CHROME_ACTIONS.has(chromeAction(name)))
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: 'EVANI AI has no such tool.' },
    cwd: o.cwd,
    ...(o.resume ? { resume: o.resume } : {}),
    env: { ...o.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    extraArgs: o.chrome ? { chrome: null } : { 'no-chrome': null },
    ...(o.claudePath ? { pathToClaudeCodeExecutable: o.claudePath } : {})
  }
}

// ---- The weather (Open-Meteo: free, no key; data CC BY 4.0) ----

export type FetchJson = (url: string) => Promise<any>

const WMO: Record<number, string> = {
  0: 'clear sky',
  1: 'mainly clear',
  2: 'partly cloudy',
  3: 'overcast',
  45: 'fog',
  48: 'freezing fog',
  51: 'light drizzle',
  53: 'drizzle',
  55: 'heavy drizzle',
  56: 'light freezing drizzle',
  57: 'freezing drizzle',
  61: 'light rain',
  63: 'rain',
  65: 'heavy rain',
  66: 'light freezing rain',
  67: 'freezing rain',
  71: 'light snow',
  73: 'snow',
  75: 'heavy snow',
  77: 'snow grains',
  80: 'light showers',
  81: 'showers',
  82: 'heavy showers',
  85: 'light snow showers',
  86: 'snow showers',
  95: 'thunderstorms',
  96: 'thunderstorms with hail',
  99: 'thunderstorms with heavy hail'
}
export const weatherWords = (code: unknown): string => WMO[Number(code)] ?? 'mixed weather'

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const dayName = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`)
  return Number.isNaN(d.getTime()) ? date : `${DAYS[d.getUTCDay()]} ${date}`
}
const num = (v: unknown, digits = 0) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '?')

export const OPEN_METEO_CREDIT = 'Weather data by Open-Meteo.com (CC BY 4.0)'
export const OPEN_METEO_LINK = 'https://open-meteo.com/'

export function geocodeUrl(place: string, country?: string): string {
  const q = new URLSearchParams({ name: place, count: '1', language: 'en', format: 'json' })
  if (country && /^[a-z]{2}$/i.test(country)) q.set('countryCode', country.toUpperCase())
  return `https://geocoding-api.open-meteo.com/v1/search?${q}`
}

export function forecastUrl(latitude: number, longitude: number, days: number): string {
  const q = new URLSearchParams({
    latitude: latitude.toFixed(4),
    longitude: longitude.toFixed(4),
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,wind_speed_10m_max',
    timezone: 'auto',
    forecast_days: String(days)
  })
  return `https://api.open-meteo.com/v1/forecast?${q}`
}

// get_weather: find the place, then its daily forecast, as a few plain lines.
export async function weatherForecast(args: Record<string, unknown>, fetchJson: FetchJson): Promise<ToolResult> {
  const place = String(args.place ?? '').trim().slice(0, 100)
  if (!place) return { text: 'Say which town or city.', isError: true }
  const country = typeof args.country === 'string' ? args.country.trim() : undefined
  const days = Math.min(16, Math.max(1, Math.round(Number(args.days) || 7)))
  try {
    // A region or "Town, Country" may not be found as written: try its first part too.
    const names = [place, place.split(',')[0].trim()].filter((n, i, all) => n && all.indexOf(n) === i)
    let hit: any = null
    for (const name of names) {
      const found = await fetchJson(geocodeUrl(name, country))
      hit = Array.isArray(found?.results) ? found.results[0] : null
      if (hit) break
    }
    if (!hit || typeof hit.latitude !== 'number' || typeof hit.longitude !== 'number') {
      return { text: `Open-Meteo doesn't know a place called "${place}". Try the nearest town or city.`, isError: true }
    }
    const f = await fetchJson(forecastUrl(hit.latitude, hit.longitude, days))
    const d = f?.daily
    if (!d || !Array.isArray(d.time)) return { text: 'Open-Meteo sent no forecast for that place just now.', isError: true }
    const where = [hit.name, hit.admin1, hit.country].filter((x) => typeof x === 'string' && x).join(', ')
    const unit = f.daily_units ?? {}
    const lines = d.time.map((date: string, k: number) => {
      const rainChance = d.precipitation_probability_max?.[k]
      const rain = d.precipitation_sum?.[k]
      return (
        `- ${dayName(date)}: ${weatherWords(d.weather_code?.[k])}, ${num(d.temperature_2m_min?.[k])} to ${num(d.temperature_2m_max?.[k])} ${unit.temperature_2m_max ?? '°C'}` +
        (typeof rainChance === 'number' ? `, ${rainChance}% chance of rain` : '') +
        (typeof rain === 'number' && rain > 0 ? ` (${num(rain, 1)} ${unit.precipitation_sum ?? 'mm'})` : '') +
        (typeof d.wind_speed_10m_max?.[k] === 'number' ? `, wind up to ${num(d.wind_speed_10m_max[k])} ${unit.wind_speed_10m_max ?? 'km/h'}` : '')
      )
    })
    return {
      text: [
        `Forecast for ${where} (local time zone ${f.timezone ?? 'unknown'}):`,
        ...lines,
        `Source: ${OPEN_METEO_LINK} (${OPEN_METEO_CREDIT}). Credit it like that in your Sources list.`
      ].join('\n')
    }
  } catch (e) {
    return { text: `I couldn't reach Open-Meteo: ${(e as Error)?.message || String(e)}`, isError: true }
  }
}

// The real fetch, with a time limit (main process).
export function fetchJsonWith(fetchFn: typeof fetch, timeoutMs = 8000): FetchJson {
  return async (url) => {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } })
    if (!res.ok) throw new Error(`Open-Meteo answered ${res.status}`)
    return res.json()
  }
}
