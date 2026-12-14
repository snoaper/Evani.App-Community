// "Send to Evani support" (the popup, ReportPopup.tsx): which failures to
// offer, the text that would be sent, redacted, and sending it when, and only
// when, the person clicks Send. No Electron here: supportReport.ts wires it up
// and tests load it directly.
//
// Redaction, on top of what the stored reports already had (update reports as
// written; crash reports scrubbed when they were kept, crashScrubCore.ts):
//   - the key vault's exact values (secretRedact.ts, passed in as `vault`)
//   - your home folder, in every spelling, becomes C:\Users\<you> (or
//     /Users/<you>), and your Windows user name <you>
//   - keys, tokens, secret-named values and email addresses (scrubKeys)
// The person sees exactly this text under "What will be sent" before sending.
//
// Delivery: `post` (EvaniPlatformClient.sendSupportReport) sends it to the
// Evani server, which emails it to support@evani.app. Evani.App holds no email
// login.

import type { UpdateResult } from '../shared/types'
import { crashItem, offeredKind, sourceKey, SUPPORT_MAX_BYTES, SUPPORT_WORDS, updateItem, type SupportItem, type SupportPreview, type SupportSendResult, type SupportSource } from '../shared/supportReport'
import type { StoredReport } from './crashQueueCore'
import { scrubKeys } from './crashScrubCore'
import { frameText, topFrame } from '../shared/errorContext'

export const SEND_CAP_BYTES = SUPPORT_MAX_BYTES - 8 * 1024 // room under the server's 200 KB
export const PENDING_MAX = 5 // crash and error reports offered at once (the newest)
const HANDLED_KEEP = 200

export interface RedactContext {
  home?: string
  username?: string
  vault?: (text: string) => string
}

export interface SupportMeta {
  app: { version: string; build?: string }
  os: { platform: string; release: string; arch: string }
}

export interface SupportPayload {
  kind: 'update-failed' | 'crash' | 'error'
  title: string
  report: string
  reportId: string
  app: SupportMeta['app']
  os: SupportMeta['os']
}

export interface SupportState {
  since: number // crash reports from before the popup existed aren't offered
  handled: Record<string, 'sent' | 'dismissed'>
}

export interface SupportDeps {
  updateResult: (id: string) => UpdateResult | null
  updateReport: (id: string) => string | null
  crashReports: () => StoredReport[]
  meta: () => SupportMeta
  redact: () => RedactContext
  post: (payload: SupportPayload) => Promise<{ id: string }>
  loadState: () => SupportState | null
  saveState: (s: SupportState) => void
  now: () => number
}

// ---- Redaction ----

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function redactForSupport(input: string, ctx: RedactContext): string {
  let t = typeof input === 'string' ? input : ''
  if (ctx.vault) {
    try {
      t = ctx.vault(t)
    } catch {
      // the patterns below still run
    }
  }
  const home = (ctx.home ?? '').replace(/[\\/]+$/, '')
  const parts = home.split(/[\\/]+/).filter(Boolean)
  if (parts.length >= 2) {
    const name = parts[parts.length - 1]
    const parent = parts.slice(0, -1)
    const lead = home.startsWith('/') ? '/' : ''
    // Back slashes, forward slashes, JSON-escaped back slashes, %-encoded.
    for (const sep of ['\\\\', '\\', '/', '%5C', '%2F']) {
      const from = new RegExp(`${esc(lead ? sep : '')}${parent.map(esc).join(esc(sep))}${esc(sep)}${esc(name)}(?![A-Za-z0-9_-])`, 'gi')
      t = t.replace(from, `${lead ? sep : ''}${parent.join(sep)}${sep}<you>`)
    }
  }
  const names = new Set<string>()
  const user = ctx.username ?? ''
  for (const n of [user, ...user.split(/[+\\@ ]/)]) if (n && n.length >= 3) names.add(n)
  for (const n of [...names].sort((a, b) => b.length - a.length)) t = t.replace(new RegExp(`(?<![A-Za-z0-9])${esc(n)}(?![A-Za-z0-9])`, 'gi'), '<you>')
  return scrubKeys(t)
}

// ---- Fitting under the cap: the start and the end (where the error usually is) ----

// `headShare`: how much of the room goes to the start. Update reports keep
// more of the end (where the failing step is); crash reports keep the start
// (the error and its context come first, the periodic log last).
export function capText(text: string, maxBytes = SEND_CAP_BYTES, headShare = 0.3): { text: string; cut: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, cut: false }
  let head = Math.floor(maxBytes * headShare)
  let tail = Math.floor(maxBytes * (0.95 - headShare))
  for (;;) {
    const gone = text.length - head - tail
    const out = `${text.slice(0, head)}\n\n[… ${gone} characters cut to fit …]\n\n${text.slice(text.length - tail)}`
    if (Buffer.byteLength(out, 'utf8') <= maxBytes) return { text: out, cut: true }
    head = Math.floor(head * 0.9)
    tail = Math.floor(tail * 0.9)
  }
}

// ---- The text for each kind ----

function updateText(r: UpdateResult | null, id: string, report: string | null, headline: string): string {
  const outcome = !r ? 'failed' : r.interrupted ? 'stopped part-way' : r.live ? 'window update failed (no work paused)' : r.changed === false ? 'failed, nothing was changed' : 'failed and was rolled back'
  const lines = [
    `What: ${headline}`,
    `Update: ${outcome}`,
    ...(r?.step ? [`Step: ${r.step}`] : []),
    ...(r?.reason ? [`Reason: ${r.reason}`] : []),
    ...(r?.previous ? [`Previous build: ${r.previous}`] : []),
    `Time: ${r?.time ?? 'unknown'}`,
    `Update id: ${id}`,
    '',
    '---- Update report ----',
    '',
    report?.trim() ? report : '(No report file was written for this update.)'
  ]
  return lines.join('\n')
}

// The lines a developer reads first: what failed, where in the code, what was
// on screen and which build (to pick the source maps kept for it).
export function crashSummaryLines(r: StoredReport['report']): string[] {
  const err = r.error ? `${r.error.name ? `${r.error.name}: ` : ''}${r.error.message.split('\n')[0].slice(0, 200)}` : r.process ? `${r.process.type ?? 'process'} ${r.process.reason ?? ''}`.trim() : ''
  const where = r.where ?? topFrame(r.error?.stack)
  const v = r.window?.view
  const view = v ? [v.tab ? `tab ${v.tab}` : '', v.dialogs?.length ? `dialog ${v.dialogs.join(', ')}` : '', v.popovers?.length ? `popover ${v.popovers.join(', ')}` : '', r.window?.guard ? `guard ${r.window.guard.area}${r.window.guard.name ? `/${r.window.guard.name}` : ''}` : ''].filter(Boolean).join('; ') : ''
  const lastCrumb = r.window?.breadcrumbs?.length ? r.window.breadcrumbs[r.window.breadcrumbs.length - 1] : ''
  const a = r.app
  const build = `${a.version}${a.build ? ` (${a.build}${a.dirty ? '+changes' : ''})` : ''}${a.install ? `, ${a.install}` : ''}${a.shell ? `, ${a.shell}` : ''}`
  return [
    ...(err ? [`Error: ${err}`] : []),
    ...(r.crash?.plain ? [`What happened: ${r.crash.plain}`] : []),
    ...(where ? [`Where: ${frameText(where)}`] : []),
    // A crash file that says where (since 0.4.1): the crashing instruction and its first callers.
    ...(r.crash?.where?.frames?.length ? [`Crashed at: ${r.crash.where.frames.slice(0, 3).join(' < ')}${r.crash.where.address ? ` (reaching for ${r.crash.where.address})` : ''}`] : []),
    ...(r.crash?.trail?.length ? [`Just before: ${r.crash.trail.slice(-3).join(' | ')}`] : []),
    ...(view ? [`On screen: ${view}`] : []),
    ...(lastCrumb ? [`Last action: ${lastCrumb}`] : []),
    `Build: ${build} on ${r.os.platform} ${r.os.arch}`
  ]
}

function crashText(rec: StoredReport, headline: string): string {
  const r = rec.report
  const { installId: _install, ...rest } = r // a random id made on this computer: not needed by the team
  return [
    `What: ${headline}`,
    `Kind: ${r.kind}${r.count > 1 ? ` (${r.count} times)` : ''}`,
    `Time: ${new Date(r.time).toISOString()}`,
    ...crashSummaryLines(r),
    '',
    '---- Report ----',
    '',
    JSON.stringify(rest, null, 1)
  ].join('\n')
}

// The email's subject line: the headline and the error's first line.
export function crashTitle(rec: StoredReport, headline: string): string {
  // A stuck-task report's first line repeats its headline ("Stuck task could not be repaired: <task>").
  const m = rec.report.error?.message?.split('\n')[0]?.trim().replace(/^Stuck task could not be repaired:\s*/, '')
  return (m ? `${headline}: ${m}` : headline).slice(0, 140)
}

// ---- The service ----

export function createSupportService(d: SupportDeps) {
  let state: SupportState | null = null
  const st = (): SupportState => {
    if (state) return state
    const saved = d.loadState()
    if (saved && typeof saved.since === 'number' && saved.handled && typeof saved.handled === 'object') state = { since: saved.since, handled: { ...saved.handled } }
    else {
      state = { since: d.now(), handled: {} }
      d.saveState(state)
    }
    return state
  }
  const mark = (key: string, outcome: 'sent' | 'dismissed') => {
    const s = st()
    const entries = Object.entries({ ...s.handled, [key]: outcome }).slice(-HANDLED_KEEP)
    state = { since: s.since, handled: Object.fromEntries(entries) }
    d.saveState(state)
  }
  const inFlight = new Set<string>()

  const findCrash = (id: string) => d.crashReports().find((r) => r.report.id === id && offeredKind(r.report.kind)) ?? null

  // The item and its full text (not yet redacted), or null when it's gone.
  function build(source: SupportSource): { item: SupportItem; raw: string; kind: SupportPayload['kind']; title?: string } | null {
    if (source.kind === 'update') {
      const r = d.updateResult(source.id)
      let report: string | null = null
      try {
        report = d.updateReport(source.id)
      } catch {
        report = null
      }
      if (!r && report === null) return null
      const item = r ? updateItem(r) : updateItem({ id: source.id, result: 'failed', time: new Date(d.now()).toISOString() })
      return { item, raw: updateText(r, source.id, report, item.headline), kind: 'update-failed' }
    }
    const rec = findCrash(source.id)
    if (!rec) return null
    const item = crashItem(rec.report)
    const crashy = rec.report.kind === 'native-crash' || rec.report.kind.endsWith('-gone')
    return { item, raw: crashText(rec, item.headline), kind: crashy ? 'crash' : 'error', title: crashTitle(rec, item.headline) }
  }

  function textFor(source: SupportSource): { text: string; cut: boolean; item: SupportItem; kind: SupportPayload['kind']; title: string } | null {
    const b = build(source)
    if (!b) return null
    const ctx = d.redact()
    const { text, cut } = capText(redactForSupport(b.raw, ctx), SEND_CAP_BYTES, source.kind === 'crash' ? 0.85 : 0.3)
    return { text, cut, item: b.item, kind: b.kind, title: b.title ? redactForSupport(b.title, ctx) : b.item.headline }
  }

  return {
    // Crash and error reports the popup should offer (oldest first): new since
    // the popup existed, not answered yet, the newest PENDING_MAX.
    pending(): SupportItem[] {
      const s = st()
      return d
        .crashReports()
        .filter((r) => offeredKind(r.report.kind) && r.report.time >= s.since && !s.handled[sourceKey({ kind: 'crash', id: r.report.id })])
        .sort((a, b) => a.report.time - b.report.time)
        .slice(-PENDING_MAX)
        .map((r) => crashItem(r.report))
    },

    preview(source: SupportSource): SupportPreview | null {
      const t = textFor(source)
      return t ? { text: t.text, bytes: Buffer.byteLength(t.text, 'utf8'), cut: t.cut } : null
    },

    // The one place anything is sent: the popup's Send (or Try again).
    async send(source: SupportSource): Promise<SupportSendResult> {
      const key = sourceKey(source)
      if (inFlight.has(key)) return { ok: false, error: 'This report is already being sent.', retry: false }
      const t = textFor(source)
      if (!t) return { ok: false, error: 'That report isn’t here any more.', retry: false }
      inFlight.add(key)
      try {
        const meta = d.meta()
        const r = await d.post({ kind: t.kind, title: t.title, report: t.text, reportId: source.id, app: meta.app, os: meta.os })
        if (source.kind === 'crash') mark(key, 'sent')
        return { ok: true, id: String(r?.id ?? '') }
      } catch (e) {
        return sendError(e)
      } finally {
        inFlight.delete(key)
      }
    },

    // Not now (or Close after sending): crash reports aren't offered again.
    done(source: SupportSource, outcome: 'sent' | 'dismissed'): void {
      if (source.kind === 'crash') mark(sourceKey(source), outcome)
    }
  }
}

export type SupportService = ReturnType<typeof createSupportService>

// A plain answer for each way sending can fail.
export function sendError(e: unknown): SupportSendResult & { ok: false } {
  const code = (e as { code?: unknown })?.code
  if (code === 'unreachable') return { ok: false, error: `${SUPPORT_WORDS.failed} Evani.App can’t reach the Evani server right now.`, retry: true }
  if (code === 'rate-limited') return { ok: false, error: `${SUPPORT_WORDS.failed} Too many reports were sent from this computer for now.`, retry: true }
  if (code === 'too-large') return { ok: false, error: 'Couldn’t send: the report is too big.', retry: false }
  return { ok: false, error: SUPPORT_WORDS.failed, retry: true }
}
