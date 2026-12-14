// Claude in Chrome: Claude Code's browser integration (`claude --chrome`).
// Its tools are MCP tools named mcp__claude-in-chrome__<action>. These helpers
// turn their calls into plain lines ("Opened localhost:5183/test-road.html",
// "Took a screenshot") for the chat, Threads, transcripts and permission
// prompts. Shared by the main process and the UI; its one import is the pure
// siteDomain.ts, so tests can load it directly.
import { siteDomainOf } from './siteDomain.ts'

export const CHROME_SERVER = 'claude-in-chrome'
export const CHROME_PREFIX = 'mcp__claude-in-chrome__'
// Hook matcher for every Chrome tool.
export const CHROME_MATCHER = 'mcp__claude-in-chrome__.*'
// A thread counts as using Chrome while a call runs and for this long after.
export const CHROME_ACTIVE_MS = 30_000

export const isChromeTool = (name: unknown): name is string => typeof name === 'string' && name.startsWith(CHROME_PREFIX)

// "mcp__claude-in-chrome__navigate" -> "navigate"
export const chromeAction = (name: string): string => (isChromeTool(name) ? name.slice(CHROME_PREFIX.length) : name)

// A short name for pills and lists: "Chrome · navigate".
export const chromeToolShort = (name: string): string => `Chrome · ${chromeAction(name).replace(/_mcp$/, '').replace(/_/g, ' ')}`

const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1) + '…' : text)

// A URL as people say it: "localhost:5183/test-road.html", "example.com/docs".
export function siteOf(url: unknown, max = 60): string {
  if (typeof url !== 'string' || !url.trim()) return ''
  const raw = url.trim()
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`)
    if (u.protocol === 'file:') return cut(decodeURIComponent(u.pathname.split('/').pop() || u.pathname), max)
    if (!/^https?:$/.test(u.protocol)) return cut(raw, max)
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '')
    return cut(u.host.replace(/^www\./, '') + path, max)
  } catch {
    return cut(raw, max)
  }
}

// The website as a card names it (ASK-28): its domain ("docs.example.com/x" → "example.com"); a local or IP address, or
// anything without a domain, as its host (hostOf).
export function siteNameOf(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) return ''
  return siteDomainOf(url) ?? hostOf(url)
}

// Just the host, e.g. for "Allow Chrome on localhost:5183?".
export function hostOf(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) return ''
  try {
    const raw = url.trim()
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`)
    return u.protocol === 'file:' ? 'a local file' : u.host.replace(/^www\./, '') || raw
  } catch {
    return url.trim()
  }
}

type TabUrl = (tabId: number) => string | undefined

const quoted = (text: unknown, max = 40) => `'${cut(String(text ?? '').replace(/\s+/g, ' ').trim(), max)}'`

// What a summary like "Opens the Filters menu" says, for "Clicked: opens the Filters menu".
const summary = (t: any) => (typeof t.action_summary === 'string' && t.action_summary.trim() ? cut(t.action_summary.trim(), 70) : '')

function computerLabel(t: any): string {
  const s = summary(t)
  const at = Array.isArray(t.coordinate) ? ` at (${t.coordinate.join(', ')})` : t.ref ? ` on ${t.ref}` : ''
  switch (t.action) {
    case 'screenshot':
      return 'Took a screenshot'
    case 'zoom':
      return 'Zoomed in on part of the page'
    case 'left_click':
      return s ? `Clicked: ${s}` : `Clicked${at}`
    case 'right_click':
      return s ? `Right-clicked: ${s}` : `Right-clicked${at}`
    case 'double_click':
      return s ? `Double-clicked: ${s}` : `Double-clicked${at}`
    case 'triple_click':
      return s ? `Triple-clicked: ${s}` : `Triple-clicked${at}`
    case 'left_click_drag':
      return s ? `Dragged: ${s}` : 'Dragged on the page'
    case 'type':
      return `Typed ${quoted(t.text)}`
    case 'key':
      return `Pressed ${cut(String(t.text ?? 'a key'), 40)}${t.repeat > 1 ? ` ×${t.repeat}` : ''}`
    case 'scroll':
      return `Scrolled ${t.scroll_direction || 'the page'}`
    case 'scroll_to':
      return 'Scrolled to an element'
    case 'wait':
      return typeof t.duration === 'number' ? `Waited ${t.duration}s` : 'Waited a moment'
    case 'hover':
      return s ? `Hovered: ${s}` : `Hovered${at}`
    default:
      return `Browser: ${t.action || 'action'}`
  }
}

// One line describing a Chrome tool call (before its result is in).
// `tabUrl` looks up a tab's address, so actions on a tab can say which site.
export function describeChromeTool(name: string, input: unknown, tabUrl?: TabUrl): string {
  const t: any = input && typeof input === 'object' ? input : {}
  const action = chromeAction(name)
  const site = typeof t.tabId === 'number' && tabUrl ? siteOf(tabUrl(t.tabId), 40) : ''
  const on = (label: string) => (site ? `${label} · ${site}` : label)
  switch (action) {
    case 'navigate':
      if (t.url === 'back') return on('Went back')
      if (t.url === 'forward') return on('Went forward')
      return `Opened ${siteOf(t.url) || 'a page'}`
    case 'computer':
      return on(computerLabel(t))
    case 'read_page':
      return on(t.filter === 'interactive' ? 'Read the page (buttons, links, fields)' : 'Read the page')
    case 'get_page_text':
      return on('Read the page text')
    case 'find':
      return on(`Looked for ${quoted(t.query)}`)
    case 'form_input':
      return on(summary(t) ? `Filled in: ${summary(t)}` : 'Filled in a form field')
    case 'javascript_tool':
      return on('Ran JavaScript on the page')
    case 'read_console_messages':
      return on(t.onlyErrors ? 'Read console errors' : 'Read the console')
    case 'read_network_requests':
      return on('Read network requests')
    case 'tabs_context_mcp':
      return 'Checked the browser tabs'
    case 'tabs_create_mcp':
      return 'Opened a new tab'
    case 'tabs_close_mcp':
      return site ? `Closed the tab · ${site}` : 'Closed a tab'
    case 'gif_creator':
      return t.action === 'start_recording'
        ? 'Started recording a GIF'
        : t.action === 'stop_recording'
          ? 'Stopped recording the GIF'
          : t.action === 'export'
            ? 'Saved the GIF recording'
            : 'Cleared the GIF recording'
    case 'browser_batch': {
      const actions = Array.isArray(t.actions) ? t.actions : []
      const parts = actions.slice(0, 3).map((a: any) => describeChromeTool(CHROME_PREFIX + String(a?.name ?? ''), a?.input))
      const more = actions.length > 3 ? ` +${actions.length - 3} more` : ''
      return actions.length ? `${actions.length} browser steps: ${parts.join(' → ')}${more}` : 'Ran browser steps'
    }
    case 'resize_window':
      return 'Resized the browser window'
    case 'list_connected_browsers':
      return 'Listed connected browsers'
    case 'select_browser':
    case 'switch_browser':
      return 'Switched browser'
    case 'file_upload':
    case 'upload_image':
      return on('Uploaded a file to the page')
    case 'shortcuts_list':
      return 'Listed browser shortcuts'
    case 'shortcuts_execute':
      return 'Ran a browser shortcut'
    default:
      return on(`Chrome: ${action.replace(/_/g, ' ')}`)
  }
}

// Text of a tool result (API content blocks, MCP content, or a string).
export function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b: any) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n')
}

export const NOT_CONNECTED = /browser extension is not connected|no (chrome )?browsers? (are |is )?connected|not connected in this session/i

// A better line once the result is in, e.g. "Read console (3 errors)", or
// undefined to keep the first one.
export function describeChromeResult(name: string, input: unknown, content: unknown, label: string): string | undefined {
  const text = resultText(content)
  if (NOT_CONNECTED.test(text)) return `${label} (browser not connected)`
  const t: any = input && typeof input === 'object' ? input : {}
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
  switch (chromeAction(name)) {
    case 'read_console_messages': {
      if (!text.trim() || /no (console )?messages/i.test(text)) return label.replace(/^Read (the )?console( errors)?/, 'Read console (nothing logged)')
      const lines = text.split(/\r?\n/).filter((l) => l.trim())
      const errors = lines.filter((l) => /\b(error|exception|uncaught)\b/i.test(l)).length
      const base = errors ? `Read console (${plural(errors, 'error')})` : `Read console (${plural(lines.length, 'message')}, no errors)`
      return label.replace(/^Read (the )?console( errors)?/, base)
    }
    case 'read_network_requests': {
      const requests = (text.match(/\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g) || []).length
      const failed = (text.match(/\b(4\d\d|5\d\d)\b|\bfailed\b/gi) || []).length
      if (!requests) return undefined
      return label.replace(/^Read network requests/, `Read network requests (${plural(requests, 'request')}${failed ? `, ${failed} failed` : ''})`)
    }
    case 'find': {
      const refs = new Set(text.match(/\bref_\d+\b/g) || []).size
      return refs ? `${label} (${plural(refs, 'match', 'matches')})` : /no (matching )?elements|not found|0 matches/i.test(text) ? `${label} (not found)` : undefined
    }
    case 'tabs_context_mcp': {
      const tabs = (text.match(/"tabId"\s*:/g) || []).length
      return tabs ? `Checked the browser tabs (${plural(tabs, 'tab')})` : undefined
    }
    default:
      return undefined
  }
}

// ---- Who is driving Chrome ----

// The minimum the UI needs of a driver to say who's active (see ChromeDriver in types.ts).
export interface DriverLike {
  key: string
  lastAt: number
  running: number
}

export const isActiveDriver = (d: DriverLike, now = Date.now()) => d.running > 0 || now - d.lastAt < CHROME_ACTIVE_MS

// Drivers using Chrome right now, most recent first.
export function activeDrivers<T extends DriverLike>(drivers: T[], now = Date.now()): T[] {
  return drivers.filter((d) => isActiveDriver(d, now)).sort((a, b) => b.lastAt - a.lastAt)
}
