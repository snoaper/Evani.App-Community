// What the window knew when an error happened, for crash and error reports
// (renderer health.ts collects it; main crashReport.ts checks it and
// crashQueueCore.ts puts it in the report, scrubbed). Plain data and
// duck-typed DOM, so tests load it without a browser.
//
// Privacy by construction: nothing here reads text off the page. Labels come
// only from developer-written attributes (data-test, data-tour, id, role, the
// tag and class names), squeezed to [A-Za-z0-9_-] and cut short, with long
// numbers and ids blurred; so a chat line, file path, email or key can't get
// through even before the report's scrubbing runs.

export const BREADCRUMB_MAX = 30
export const BREADCRUMB_LABEL_MAX = 100
const PART_MAX = 40
const STACK_LINES = 25
const STACK_CHARS = 3000

// ---- Safe labels ----

// One developer-written name, made safe: allowed characters only, long digit
// runs and hex/uuid-ish runs blurred to '#', short.
export function safeName(v: unknown, max = PART_MAX): string {
  if (typeof v !== 'string') return ''
  return v
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/[0-9a-f]{8,}/gi, '#')
    .replace(/\d{4,}/g, '#')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, max)
}

// A free-form label (a breadcrumb, a view name): words made of safe names.
export function safeLabel(v: unknown, max = BREADCRUMB_LABEL_MAX): string {
  if (typeof v !== 'string') return ''
  return v
    .split(/\s+/)
    .map((w) => {
      const m = /^([a-z]+)=(.*)$/i.exec(w)
      return m ? `${safeName(m[1], 20)}=${safeName(m[2])}` : w.replace(/[^A-Za-z0-9_.:+[\]=#-]/g, '').slice(0, PART_MAX)
    })
    .filter(Boolean)
    .join(' ')
    .slice(0, max)
}

interface ElementLike {
  tagName?: unknown
  id?: unknown
  className?: unknown
  getAttribute?: (name: string) => string | null
  parentElement?: unknown
}

const attr = (el: ElementLike, name: string): string => {
  try {
    return typeof el.getAttribute === 'function' ? el.getAttribute(name) || '' : ''
  } catch {
    return ''
  }
}

// What an element is, by its developer-written names only: the nearest of it
// and its 4 ancestors with a data-test, data-tour, id or role, else its own
// tag and first class. Never its text, value, title or aria-label (those can
// hold what someone wrote or a thread's name). Not an element: ''.
export function describeTarget(target: unknown): string {
  let el = target as ElementLike | null
  if (!el || typeof el !== 'object' || typeof el.tagName !== 'string') return typeof target === 'object' && target && 'document' in (target as object) ? 'window' : ''
  const own = el
  for (let i = 0; i < 5 && el && typeof el.tagName === 'string'; i++) {
    const tag = safeName(String(el.tagName).toLowerCase(), 12)
    for (const name of ['data-test', 'data-tour', 'id', 'role']) {
      const v = name === 'id' ? (typeof el.id === 'string' ? el.id : '') : attr(el, name)
      const s = safeName(v)
      if (s) return `${tag}[${name === 'id' ? 'id' : name.replace(/^data-/, '')}=${s}]`
    }
    el = (el.parentElement as ElementLike | null) ?? null
  }
  const cls = typeof own.className === 'string' ? safeName(own.className.trim().split(/\s+/)[0] ?? '') : ''
  return `${safeName(String(own.tagName).toLowerCase(), 12)}${cls ? `.${cls}` : ''}`
}

// ---- Breadcrumbs: the last few things that happened, oldest first ----

export interface Breadcrumbs {
  add(label: string, now?: number): void
  // "-3.2s click button[test=account-chip]", newest last, times relative to `now`.
  list(now?: number): string[]
  size(): number
}

export function createBreadcrumbs(max = BREADCRUMB_MAX): Breadcrumbs {
  const items: { t: number; label: string }[] = []
  return {
    add(label, now = Date.now()) {
      const l = safeLabel(label)
      if (!l) return
      const last = items[items.length - 1]
      if (last && last.label === l && now - last.t < 1000) {
        last.t = now // the same thing again at once (a double click, key repeat): one crumb
        return
      }
      items.push({ t: now, label: l })
      while (items.length > max) items.shift()
    },
    list(now = Date.now()) {
      return items.map((c) => `${((c.t - now) / 1000).toFixed(1)}s ${c.label}`)
    },
    size: () => items.length
  }
}

// ---- The window's context, as sent over IPC ----

export interface WindowErrorContext {
  componentStack?: string // React's component stack (an error boundary or onUncaughtError)
  guard?: { area: string; name?: string } // the error guard that caught it
  view?: { tab?: string; dialogs?: string[]; popovers?: string[]; focus?: string; hidden?: boolean; focused?: boolean }
  breadcrumbs?: string[]
  window?: { width?: number; height?: number; dpr?: number; locale?: string; online?: boolean }
  memory?: { usedMB?: number; limitMB?: number }
  cause?: { name?: string; message: string }[] // the error's `cause` chain (messages are scrubbed in the report)
}

const num = (v: unknown, max = 1e7): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v * 100) / 100 : undefined)
const list = (v: unknown, n: number, each: (x: unknown) => string): string[] | undefined => {
  if (!Array.isArray(v)) return undefined
  const out = v.slice(-n).map(each).filter(Boolean)
  return out.length ? out : undefined
}

// A component stack: "at Name (file:line:col)" lines, short. Only component
// names and bundle positions; scrubbed again as text in the report.
export function cleanComponentStack(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  const lines = v
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, STACK_LINES)
  return lines.join('\n').slice(0, STACK_CHARS) || undefined
}

// The `cause` chain of an error (up to `depth` links), name and message only.
export function causeChain(error: unknown, depth = 3): WindowErrorContext['cause'] {
  const out: { name?: string; message: string }[] = []
  let e = (error as { cause?: unknown } | null)?.cause
  const seen = new Set<unknown>()
  while (e !== undefined && e !== null && out.length < depth && !seen.has(e)) {
    seen.add(e)
    if (e instanceof Error || (typeof e === 'object' && 'message' in (e as object))) {
      const o = e as { name?: unknown; message?: unknown }
      out.push({ ...(typeof o.name === 'string' ? { name: o.name.slice(0, 60) } : {}), message: String(o.message ?? '').slice(0, 300) })
    } else out.push({ message: String(e).slice(0, 300) })
    e = (e as { cause?: unknown } | null)?.cause
  }
  return out.length ? out : undefined
}

// What main accepts from the window (untrusted input): known fields only,
// bounded, every label re-made safe. Anything else: undefined.
export function cleanContext(raw: unknown): WindowErrorContext | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, any>
  const out: WindowErrorContext = {}
  const cs = cleanComponentStack(r.componentStack)
  if (cs) out.componentStack = cs
  if (r.guard && typeof r.guard === 'object' && safeName(r.guard.area)) out.guard = { area: safeName(r.guard.area, 20), ...(safeName(r.guard.name) ? { name: safeName(r.guard.name) } : {}) }
  if (r.view && typeof r.view === 'object') {
    const v = r.view
    const view: NonNullable<WindowErrorContext['view']> = {}
    if (safeLabel(v.tab, 60)) view.tab = safeLabel(v.tab, 60)
    const d = list(v.dialogs, 5, (x) => safeLabel(x, 60))
    if (d) view.dialogs = d
    const p = list(v.popovers, 5, (x) => safeLabel(x, 60))
    if (p) view.popovers = p
    if (safeLabel(v.focus, 60)) view.focus = safeLabel(v.focus, 60)
    if (typeof v.hidden === 'boolean') view.hidden = v.hidden
    if (typeof v.focused === 'boolean') view.focused = v.focused
    if (Object.keys(view).length) out.view = view
  }
  const crumbs = list(r.breadcrumbs, BREADCRUMB_MAX, (x) => safeLabel(x))
  if (crumbs) out.breadcrumbs = crumbs
  if (r.window && typeof r.window === 'object') {
    const w = r.window
    const win: NonNullable<WindowErrorContext['window']> = {}
    for (const k of ['width', 'height', 'dpr'] as const) if (num(w[k], 100_000) !== undefined) win[k] = num(w[k], 100_000)
    if (typeof w.locale === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(w.locale)) win.locale = w.locale
    if (typeof w.online === 'boolean') win.online = w.online
    if (Object.keys(win).length) out.window = win
  }
  if (r.memory && typeof r.memory === 'object') {
    const m: NonNullable<WindowErrorContext['memory']> = {}
    if (num(r.memory.usedMB) !== undefined) m.usedMB = num(r.memory.usedMB)
    if (num(r.memory.limitMB) !== undefined) m.limitMB = num(r.memory.limitMB)
    if (Object.keys(m).length) out.memory = m
  }
  if (Array.isArray(r.cause)) {
    const c = r.cause
      .slice(0, 3)
      .filter((x: unknown) => x && typeof x === 'object')
      .map((x: { name?: unknown; message?: unknown }) => ({ ...(typeof x.name === 'string' ? { name: safeName(x.name, 60) } : {}), message: String(x.message ?? '').slice(0, 300) }))
    if (c.length) out.cause = c
  }
  return Object.keys(out).length ? out : undefined
}

// ---- Where in the code: the first stack frame ----

export interface StackFrame {
  fn?: string
  file: string // the bundle file's name (no folder): index-C1FVEUC6.js
  line: number
  col: number
}

// The first frame of a V8 ("at fn (url:1:2)", "at url:1:2") or JavaScriptCore
// / Firefox ("fn@url:1:2") stack that points at a script file.
export function topFrame(stack: unknown): StackFrame | undefined {
  if (typeof stack !== 'string') return undefined
  for (const raw of stack.split('\n')) {
    const l = raw.trim()
    const v8 = /^at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?$/.exec(l)
    const jsc = v8 ? null : /^([^@\s]*)@(.+?):(\d+):(\d+)$/.exec(l)
    const m = v8 ?? jsc
    if (!m) continue
    const file = m[2].split(/[\\/]/).pop() ?? ''
    if (!/\.(?:m|c)?js$/i.test(file.split('?')[0])) continue
    return { ...(m[1] ? { fn: m[1].slice(0, 80) } : {}), file: file.split('?')[0].slice(0, 80), line: Number(m[3]), col: Number(m[4]) }
  }
  return undefined
}

export const frameText = (f: StackFrame | undefined): string => (f ? `${f.fn ? `${f.fn} ` : ''}${f.file}:${f.line}:${f.col}` : '')
