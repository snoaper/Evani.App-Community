// Google as a third AI provider, through Google's own Antigravity CLI (`agy`): the shared rules.
// Pure and Electron-free: the main process (src/main/googleAgy{,Core}.ts) runs the program, the
// window (components/GoogleSetup.tsx) shows these states, and tests/googleAgy*.test.mjs check them.
//
// What Evani.App does with agy (the owner's picks, 10 Dec 2026; docs/google-gemini.md):
//   - finds it (the PATH, or Google's installer folder %LOCALAPPDATA%\agy\bin), shows its version;
//   - installs it with Google's own installer, only after the person's own click;
//   - starts agy's own browser sign-in (`agy acp --login`): the person signs in with their own
//     Google account; Evani.App never reads, copies or stores agy's sign-in (SAFE-53);
//   - checks it with `agy --version`, `agy models` and `agy usage --json`, in plain words.
// Every run closes stdin and has a time limit, and an empty answer with exit code 0 is an error
// (agy issue #76 on Windows: piped output once came back empty, an idle stdin once hung it).

export type AgyPhase =
  | 'checking' // looking for it / running the health check
  | 'missing' // not on this computer: Install offered
  | 'installing' // Google's installer is running
  | 'signing-in' // agy's own sign-in is open in the browser
  | 'signed-out' // installed, sign-in needed
  | 'limit' // signed in, but the plan's limit is reached until a reset
  | 'ready' // signed in and answering
  | 'failed' // something went wrong: `error` says what

export interface AgyUsageWindow {
  label: string // "5-hour", "Weekly", or the name agy gave it
  percent: number // 0-100 used
  resetsAt?: string // ISO time
  model?: string // when agy gives one window per model
}

export interface AgyUsage {
  at: number
  windows: AgyUsageWindow[]
  plan?: string // "Google AI Pro", when agy says
  blocked?: string // plain words: a limit is reached until a reset
  reason?: string // plain words: the usage couldn't be read
  // The plan's own "use extra AI credits" setting (Google AI Pro and Ultra: Never or Always), as agy reports it.
  // Unset: agy didn't say. A Gemini helper starts only when it reads 'off' (review 4 H1, SAFE-53).
  extraCredits?: 'on' | 'off'
}

// One reported value of the extra-credits setting: Always (or on) spends without asking; Never (or off) doesn't.
// `named`: the key itself names the setting (…Setting, …Mode, …Policy, …Enabled, use…): only then do false, "none" and
// "no" read as Never; under a bare key ("aiCredits") they could be a balance, so they read as unread (review 5 L2).
export function agyCreditSetting(v: unknown, named = true): 'on' | 'off' | undefined {
  if (v === true) return 'on'
  if (v === false) return named ? 'off' : undefined
  if (typeof v !== 'string') return undefined
  const t = v.trim().toLowerCase().replace(/[\s_-]+/g, ' ')
  if (/^(?:never|off|disabled?|ask|ask first|prompt)$/.test(t)) return 'off'
  if (/^(?:none|no|false)$/.test(t)) return named ? 'off' : undefined
  if (/^(?:always|on|enabled?|auto(?:matic)?|yes|true|allow)$/.test(t)) return 'on'
  return undefined
}
const NAMES_SETTING = /setting|mode|policy|preference|enabled|^(?:use|allow|enable|auto)/i
const CREDIT_LIKE = /credit|overage/i
const BALANCE_LIKE = /balance|remaining|available|left|used|count|amount|total|granted|limit|quota/i
// Other ways of paying past the plan (review 7 R6, review 6 N5): a key naming top-up, overflow, pay-as-you-go, metered
// use, billing or spending counts as unread only when its value reads on (always, true, on, enabled, auto), so a harmless
// `billingTier: "free"` never blocks a start while `autoTopUp: true` does.
// Review 8 S2 added recharge, refill, reload, paid use, on-demand, usage-based and extra usage ("paid" only with
// use, usage, requests or access: a bare `paid: true` or `isPaid` can just say the plan is a paid one).
const SPEND_LIKE = /top[-_ ]?up|overflow|pay[-_ ]?as[-_ ]?you[-_ ]?go|metered|billing|spend|recharge|refill|reload|paid[-_ ]?(?:use|usage|requests?|access)|on[-_ ]?demand|usage[-_ ]?based|extra[-_ ]?usage/i
// A setting reported as an object: every one of these fields is read (review 8 S2: not only the first one set).
const SETTING_FIELDS = ['value', 'mode', 'setting', 'policy', 'enabled'] as const
const settingValues = (o: Record<string, unknown>): unknown[] => SETTING_FIELDS.filter((f) => o[f] !== undefined).map((f) => o[f])

// The setting, read from every key of the whole answer (no depth or list cap; a huge answer is unread). Any "on", any
// credit-looking key it can't read, or two answers that disagree: on or unread (fail closed). Only a clear Never is off.
export function agyCreditsOf(doc: unknown): 'on' | 'off' | undefined {
  const seen = new Set<'on' | 'off' | 'unread'>()
  let nodes = 0
  const stack: [string, unknown][] = [['', doc]]
  while (stack.length) {
    if (++nodes > 200_000) return undefined
    const [key, v] = stack.pop()!
    if (key && CREDIT_LIKE.test(key)) {
      const known = CREDIT_SETTING_KEY.test(key)
      const isObj = !!v && typeof v === 'object' && !Array.isArray(v)
      if (typeof v === 'number' && BALANCE_LIKE.test(key)) {
        // A balance or a count, not the setting.
      } else if (!known) seen.add('unread')
      else {
        // Every field of an object setting counts: any on is on, any it can't read is unread, none at all is unread.
        const vals = isObj ? settingValues(v as Record<string, unknown>) : [v]
        if (!vals.length) seen.add('unread')
        for (const val of vals) seen.add(agyCreditSetting(val, NAMES_SETTING.test(key) || isObj) ?? 'unread')
      }
    } else if (key && SPEND_LIKE.test(key)) {
      const isObj = !!v && typeof v === 'object' && !Array.isArray(v)
      const vals = isObj ? settingValues(v as Record<string, unknown>) : [v]
      if (vals.some((val) => agyCreditSetting(val, false) === 'on')) seen.add('unread')
    }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) stack.push([Array.isArray(v) ? key : k, x])
  }
  if (seen.has('on')) return 'on'
  if (seen.has('unread') || !seen.has('off')) return undefined
  return 'off'
}
const CREDIT_SETTING_KEY = /^(?:(?:use|allow|enable|auto)[-_ ]?)?(?:extra|additional|ai|overage)[-_ ]?credits?(?:[-_ ]?(?:setting|mode|policy|use|usage|enabled|preference))?$|^overage(?:[-_ ]?(?:setting|mode|policy|enabled))?$|^(?:credit|credits)[-_ ]?(?:setting|mode|policy|preference|usage)$/i

export interface AgyModel {
  id: string
  name: string
}

export interface AgyStatus {
  phase: AgyPhase
  version?: string
  path?: string
  models?: AgyModel[]
  usage?: AgyUsage
  line?: string // installing or signing in: the latest plain line
  loginUrl?: string // signing in: Google's own sign-in page, when agy printed one (accounts.google.com only)
  startedAt?: number
  error?: string // failed: plain words
  checkedAt?: number
}

// ---- Words ----

export const GOOGLE_NAME = 'Google'
export const AGY_NAME = 'Antigravity CLI'
export const AGY_HOST = 'antigravity.google'

const when = (iso: string | undefined, now: number): string => {
  if (!iso) return 'the reset'
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return 'the reset'
  const d = new Date(t)
  const sameDay = new Date(now).toDateString() === d.toDateString()
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return sameDay ? hm : `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${hm}`
}

// The one-line result people see: "Google ready", "Sign in needed", "Limit reached until 14:05".
export function agyHeadline(s: AgyStatus | null | undefined, now = Date.now()): string {
  if (!s) return 'Not checked yet'
  switch (s.phase) {
    case 'checking':
      return 'Checking Google…'
    case 'missing':
      return 'Not installed'
    case 'installing':
      return 'Installing Google’s tool…'
    case 'signing-in':
      return 'Waiting for you to sign in…'
    case 'signed-out':
      return 'Sign in needed'
    case 'limit': {
      const w = s.usage?.windows.filter((x) => x.percent >= 100).sort((a, b) => Date.parse(b.resetsAt ?? '') - Date.parse(a.resetsAt ?? ''))[0]
      return `Limit reached until ${when(w?.resetsAt, now)}`
    }
    case 'ready':
      return 'Google ready'
    case 'failed':
      return 'Something went wrong'
  }
}

// ---- Reading what agy prints ----

export interface AgyRun {
  code: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
}

export type AgyProblem = 'timeout' | 'empty' | 'auth' | 'limit' | 'paid-credit' | 'failed'

const strip = (s: string) => String(s ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')

// What went wrong with a run, or null when it answered. Empty output with exit 0 counts as a
// problem (agy issue #76), never as success.
export function agyProblem(r: AgyRun): AgyProblem | null {
  const all = strip(`${r.stdout}\n${r.stderr}`)
  if (r.timedOut) return 'timeout'
  if (/authentication required|not (?:signed|logged) in|please (?:sign|log) in|unauthenticated|login required|no credentials/i.test(all)) return 'auth'
  if (/(buy|purchase|add|top[- ]?up|use) (?:(?:more|extra|ai|google) )*credits|paid credits?|credit purchase/i.test(all) && r.code !== 0) return 'paid-credit'
  if (/\b429\b|RESOURCE_EXHAUSTED|quota (?:exceeded|exhausted|reached)|rate.?limit(?:ed| reached| exceeded)|usage limit (?:reached|exceeded)|out of quota/i.test(all) && r.code !== 0) return 'limit'
  if (r.code !== 0) return 'failed'
  if (!strip(r.stdout).trim()) return 'empty'
  return null
}

// Plain words for a problem.
export function agyProblemWords(p: AgyProblem, what: string): string {
  switch (p) {
    case 'timeout':
      return `Google’s tool didn’t answer in time while ${what}. Press Check again.`
    case 'empty':
      return `Google’s tool gave an empty answer while ${what}. Update it (it fixes this on Windows), then press Check again.`
    case 'auth':
      return 'Sign in with your Google account first.'
    case 'limit':
      return 'Your Google plan’s limit is reached for now. It refreshes on its own; Evani.App never buys more.'
    case 'paid-credit':
      return 'Google offered to use paid credits. Evani.App never spends money, so it said no. Your plan refreshes on its own.'
    case 'failed':
      return `Google’s tool stopped with an error while ${what}. Press Check again.`
  }
}

// "agy 1.5.27", "1.5.27 (abc123)": the version number, or null.
export function parseAgyVersion(out: string): string | null {
  const m = strip(out).match(/\b(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/)
  return m ? m[1] : null
}

const MODEL_ID = /^[A-Za-z0-9][\w.:/-]{1,80}$/

// `agy models`: JSON (a list, or { models: [...] }) or one model per line ("id  description",
// "* id (default)", a table with a header). Unknown shapes give an empty list, never junk.
export function parseAgyModels(out: string): AgyModel[] {
  const text = strip(out).trim()
  const seen = new Map<string, AgyModel>()
  const add = (id: unknown, name?: unknown) => {
    if (typeof id !== 'string') return
    const i = id.trim()
    if (!MODEL_ID.test(i) || seen.has(i)) return
    const n = typeof name === 'string' && name.trim() && name.length <= 120 ? name.trim() : i
    seen.set(i, { id: i, name: n })
  }
  try {
    const j = JSON.parse(text)
    const list = Array.isArray(j) ? j : Array.isArray(j?.models) ? j.models : Array.isArray(j?.data) ? j.data : []
    for (const m of list) {
      if (typeof m === 'string') add(m)
      else if (m && typeof m === 'object') add(m.id ?? m.name ?? m.model, m.displayName ?? m.display_name ?? m.title ?? m.name)
    }
    return [...seen.values()].slice(0, 100)
  } catch {
    // Plain lines.
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^[\s*>•✓✔-]+/, '').trim()
    if (!line || /^(models?|available models|id|name)\b[:\s]*$/i.test(line) || /^[-=\s|]+$/.test(line)) continue
    if (/^(id|model)\s{2,}/i.test(line)) continue // a table header
    const [first, ...rest] = line.split(/\s{2,}|\t|\s+[-–—]\s+|\s+\(/)
    if (!first || !/[a-z]/i.test(first) || /\s/.test(first.trim())) continue
    const desc = rest.join(' ').replace(/\)\s*$/, '').trim()
    add(first, desc && !/^(default|current)$/i.test(desc) ? `${first} (${desc})`.slice(0, 120) : first)
  }
  return [...seen.values()].slice(0, 100)
}

const num = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && /^\s*[+-]?\d+(?:\.\d+)?\s*%?\s*$/.test(v)) return Number(v.replace('%', ''))
  return undefined
}

const isoOf = (v: unknown): string | undefined => {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const ms = v < 100_000_000_000 ? v * 1000 : v
    return ms <= 8.64e15 ? new Date(ms).toISOString() : undefined
  }
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v)
    return Number.isFinite(t) ? new Date(t).toISOString() : undefined
  }
  return undefined
}

// "5h", "FIVE_HOUR", "weekly", 300 (minutes): a person's label.
export function agyWindowLabel(raw: unknown, mins?: number): string {
  const m = mins !== undefined ? mins : undefined
  if (m === 10080) return 'Weekly'
  if (m === 300) return '5-hour'
  if (m === 1440) return 'Daily'
  const s = typeof raw === 'string' ? raw.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[_-]+/g, ' ').trim() : ''
  if (!s) return m && m >= 60 && m % 60 === 0 ? `${m / 60}-hour` : 'Limit'
  if (/week|7 ?d/.test(s)) return 'Weekly'
  if (/^(5 ?h|five hour|5 hour|5 hours|5hr)/.test(s) || /\b5 ?h(our)?s?\b|five hour/.test(s)) return '5-hour'
  if (/day|24 ?h/.test(s)) return 'Daily'
  return s.length <= 30 ? s.charAt(0).toUpperCase() + s.slice(1) : 'Limit'
}

// One usage entry, whatever its field names: a fraction or percent used (or left), a reset time.
function windowOf(o: Record<string, unknown>): AgyUsageWindow | null {
  let used = num(o.usedPercent ?? o.used_percent ?? o.percentUsed ?? o.percent_used ?? o.usagePercent ?? o.usage_percent)
  if (used === undefined) {
    const left = num(o.remainingPercent ?? o.remaining_percent ?? o.percentRemaining ?? o.percent_remaining)
    if (left !== undefined) used = 100 - left
  }
  if (used === undefined) {
    const frac = num(o.remainingFraction ?? o.remaining_fraction)
    if (frac !== undefined) used = 100 - frac * 100
  }
  if (used === undefined) {
    const frac = num(o.usedFraction ?? o.used_fraction)
    if (frac !== undefined) used = frac * 100
  }
  if (used === undefined) {
    const u = num(o.used ?? o.consumed)
    const l = num(o.limit ?? o.max ?? o.quota ?? o.total)
    const r = num(o.remaining ?? o.left)
    if (l !== undefined && l > 0 && u !== undefined) used = (u / l) * 100
    else if (l !== undefined && l > 0 && r !== undefined) used = 100 - (r / l) * 100
  }
  if (used === undefined || !Number.isFinite(used)) return null
  const mins = num(o.windowMinutes ?? o.window_minutes ?? o.windowDurationMins ?? o.periodMinutes)
  const label = agyWindowLabel(o.window ?? o.period ?? o.label ?? o.name ?? o.type ?? o.kind ?? o.bucket, mins)
  const resetsAt = isoOf(o.resetsAt ?? o.resets_at ?? o.resetTime ?? o.reset_time ?? o.resetAt ?? o.reset_at ?? o.refreshTime ?? o.nextReset)
  const model = typeof o.model === 'string' && MODEL_ID.test(o.model) ? o.model : typeof o.modelId === 'string' && MODEL_ID.test(o.modelId) ? o.modelId : undefined
  return { label, percent: Math.round(Math.max(0, Math.min(100, used)) * 10) / 10, ...(resetsAt ? { resetsAt } : {}), ...(model ? { model } : {}) }
}

const PLAN_NAMES: Record<string, string> = { free: 'Google (free)', plus: 'Google AI Plus', ai_plus: 'Google AI Plus', pro: 'Google AI Pro', ai_pro: 'Google AI Pro', ultra: 'Google AI Ultra', ai_ultra: 'Google AI Ultra' }

// `agy usage --json`, whatever its exact shape (the docs don't print one): every object in it that
// carries a used/left figure becomes a window; a plan or tier name is kept. Only plain numbers,
// labels, times and the plan are kept: never an email, an account id or a token.
export function parseAgyUsage(raw: unknown, now: number): AgyUsage {
  let j: unknown = raw
  if (typeof raw === 'string') {
    try {
      j = JSON.parse(strip(raw).trim())
    } catch {
      return { at: now, windows: [], reason: 'Google’s tool didn’t report usage in a form Evani.App can read.' }
    }
  }
  const windows: AgyUsageWindow[] = []
  let plan: string | undefined
  const walk = (v: unknown, depth: number, key = ''): void => {
    if (depth > 6 || !v || typeof v !== 'object') return
    if (Array.isArray(v)) {
      for (const x of v.slice(0, 50)) walk(x, depth + 1, key)
      return
    }
    const o = v as Record<string, unknown>
    const p = o.plan ?? o.tier ?? o.subscription ?? o.planName
    if (!plan && typeof p === 'string' && /^[\w .-]{1,40}$/.test(p)) plan = PLAN_NAMES[p.toLowerCase().replace(/[\s-]+/g, '_')] ?? p
    const w = windowOf(key && !o.window && !o.period && !o.label && !o.name ? { ...o, window: key } : o)
    if (w) {
      windows.push(w)
      return
    }
    for (const [k, x] of Object.entries(o)) walk(x, depth + 1, k)
  }
  walk(j, 0)
  const order = (w: AgyUsageWindow) => (w.label === '5-hour' ? 0 : w.label === 'Daily' ? 1 : w.label === 'Weekly' ? 2 : 3)
  windows.sort((a, b) => order(a) - order(b))
  const full = windows.filter((w) => w.percent >= 100)
  const out: AgyUsage = { at: now, windows: windows.slice(0, 20) }
  if (plan) out.plan = plan
  const extraCredits = agyCreditsOf(j)
  if (extraCredits) out.extraCredits = extraCredits
  if (full.length) out.blocked = `Your Google plan’s ${full[0].label.toLowerCase()} limit is reached.`
  if (!windows.length) out.reason = 'Google’s tool didn’t report any limits.'
  return out
}

// Health check: the three answers in, one status out.
export function agyHealth(f: {
  path: string
  version: AgyRun
  models: AgyRun
  usage: AgyRun
  now: number
}): AgyStatus {
  const base = { path: f.path, checkedAt: f.now }
  const vp = agyProblem(f.version)
  const version = vp ? null : parseAgyVersion(f.version.stdout)
  if (!version) return { ...base, phase: 'failed', error: vp ? agyProblemWords(vp, 'checking its version') : 'Google’s tool is on this computer but didn’t say its version. Press Check again.' }
  const up = agyProblem(f.usage)
  const mp = agyProblem(f.models)
  if (up === 'auth' || mp === 'auth') return { ...base, phase: 'signed-out', version }
  const models = mp ? [] : parseAgyModels(f.models.stdout)
  if (up === 'limit' || mp === 'limit') return { ...base, phase: 'limit', version, models, usage: { at: f.now, windows: [], blocked: agyProblemWords('limit', '') } }
  if (up === 'paid-credit' || mp === 'paid-credit') return { ...base, phase: 'limit', version, models, error: agyProblemWords('paid-credit', '') }
  if (up) return { ...base, phase: 'failed', version, models, error: agyProblemWords(up, 'reading your limits') }
  const usage = parseAgyUsage(f.usage.stdout, f.now)
  if (mp) return { ...base, phase: 'failed', version, usage, error: agyProblemWords(mp, 'listing models') }
  if (usage.blocked) return { ...base, phase: 'limit', version, models, usage }
  return { ...base, phase: 'ready', version, models, usage }
}

// ---- The usage panel (AI Usage & Capacity, GoogleUsage in GoogleSetup.tsx) ----

export interface AgyUsageView {
  show: boolean // only once Google's tool is on this computer
  headline: string // "Google ready", "Limit reached until 14:05", "Sign in needed"
  limits: { label: string; percent: number; resetsAt: string; model?: string }[] // the plan's windows, shortest first
  plan?: string
  note?: string // plain words: why there are no bars, or what was refused
}

// What the usage panel shows for Google: the plan's 5-hour and weekly windows from `agy usage --json`.
export function agyUsageView(s: AgyStatus | null | undefined, now = Date.now()): AgyUsageView {
  if (!s || s.phase === 'missing') return { show: false, headline: agyHeadline(s, now), limits: [] }
  const limits = (s.usage?.windows ?? []).map((w) => ({ label: w.label, percent: w.percent, resetsAt: w.resetsAt ?? '', ...(w.model ? { model: w.model } : {}) }))
  const note =
    s.phase === 'signed-out' ? 'Sign in to Google to see its limits.' : s.error ? s.error : s.usage?.reason ? s.usage.reason : !limits.length && (s.phase === 'ready' || s.phase === 'limit') ? 'Google didn’t report its limits this time.' : undefined
  return { show: true, headline: agyHeadline(s, now), limits, ...(s.usage?.plan ? { plan: s.usage.plan } : {}), ...(note ? { note } : {}) }
}
