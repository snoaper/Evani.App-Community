// Interactive banners' "brains", without Electron (the design and its walls: docs/live-interactive-
// banners.md; src/main/liveBannerBrain.ts adds the hidden window; tests/liveBannerSandbox.test.mjs and
// scripts/live-chat-banner-check.mjs run it for real in a hidden browser):
//
//   - a brain session: the brain page (brain.mjs) and its sandboxed frame (sandbox-frame.js, inline,
//     allowed by its hash alone), served by the banner server (liveBannerCore.ts) on 127.0.0.1 under
//     tokens of their own; the frame's policy has no network at all and its Worker runs the banner's
//     code after Evani's prelude (sandbox-worker.js). Chat events go in by a long poll; what the code
//     sends comes back in batches and is checked here, the last word: driven values against the
//     template's own options, words through the profanity filter, sizes capped;
//   - createBannerGame: one running banner: the chat gate and the say queue (liveChatBannerCore.ts)
//     around a brain session, its errors counted (too many, or code that stops answering, stops it);
//   - runBannerTrial: a banner tried before the owner ever sees it: it must start, register its
//     listener and live through the stand-in chat burst without an error, and react to it.

import { createHash, randomBytes } from 'node:crypto'
import type http from 'node:http'
import { sanitizeChat } from '../shared/chatFilter.mjs'
import type { BannerTemplate } from '../shared/liveBanner'
import type { ChatEvent, ChatItem, SayAnswer } from '../shared/liveChatEvents'
import { chatRulesOf, createChatGate, createOpaqueIds, createSayQueue, SAY_LIMITS, standInChatBurst, toBannerEvent, type OpaqueIds } from './liveChatBannerCore'

export interface BrainCode {
  brain: string // brain.mjs
  frame: string // sandbox-frame.js
  worker: string // sandbox-worker.js (one function expression)
  filter: string // src/shared/chatFilter.mjs
}

export type DrivenValues = Record<string, string | number>

const HEX = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/
const plain = (v: string) => v.replace(/[\u0000-\u001f\u007f]+/g, ' ')

// The code's values for the options it drives, as the drawing may use them (anything else dropped).
export function cleanDriven(t: BannerTemplate, raw: unknown): DrivenValues {
  const out: DrivenValues = {}
  if (!raw || typeof raw !== 'object') return out
  const drives = new Set(t.interactive?.drives ?? [])
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const op = drives.has(k) ? t.options?.[k] : undefined
    if (!op) continue
    if (op.type === 'color') {
      if (typeof v === 'string' && HEX.test(v.trim())) out[k] = v.trim()
    } else if (op.type === 'text') {
      if (typeof v === 'string' || typeof v === 'number') out[k] = [...sanitizeChat(plain(String(v)))].slice(0, op.max ?? 80).join('')
    } else {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
      if (Number.isFinite(n)) out[k] = Math.min(op.max ?? Infinity, Math.max(op.min ?? -Infinity, n))
    }
  }
  return out
}

// The Worker's whole source: the prelude, called with the filter and the config, then the code.
export function workerSource(code: BrainCode, t: BannerTemplate, fields: DrivenValues): string {
  const filter = code.filter.replace(/^export\s+(?=const|function)/gm, '')
  const config = JSON.stringify({ drives: t.interactive?.drives ?? [], fields })
  return `;${code.worker.trim()}((function () {\n${filter}\nreturn { sanitizeChat }\n})(), ${config});\n;(function () {\n'use strict';\n${t.interactive?.script ?? ''}\n})();\n`
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('base64')
const jsonInHtml = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

export const HUNG_MS = 6000

// The sandboxed frame's document and the headers it is served with.
// The HTML parser turns every CR LF (and lone CR) into LF before the browser checks an inline script
// against its CSP hash, so the hash must be taken over that text. A Windows checkout (core.autocrlf)
// gives sandbox-frame.js CR LF line endings; hashed as read, the frame's script was refused and no
// banner's code could start.
export const asHtmlParses = (s: string): string => s.replace(/\r\n?/g, '\n')

export function sandboxFrame(code: BrainCode, t: BannerTemplate, fields: DrivenValues, parentOrigin: string): { html: string; headers: Record<string, string> } {
  const runtime = asHtmlParses(code.frame).trim()
  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${sha256(runtime)}'`,
    'worker-src blob:',
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${parentOrigin}`,
    'sandbox allow-scripts'
  ].join('; ')
  const cfg = jsonInHtml({ source: workerSource(code, t, fields), parentOrigin, hungMs: HUNG_MS })
  return {
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Banner code</title></head><body><script type="application/json" id="cfg">${cfg}</script><script>${runtime}</script></body></html>`,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': csp,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-dns-prefetch-control': 'off',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), serial=(), hid=(), bluetooth=(), midi=(), payment=(), clipboard-read=(), clipboard-write=(), screen-wake-lock=(), idle-detection=()'
    }
  }
}

// ---- A brain session ----

export interface BrainDeps {
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  template: BannerTemplate // checked, interactive
  fields(): DrivenValues // the owner's option values
  store(): Record<string, unknown>
  drives(): DrivenValues // the driven values now (a restarted brain picks up from them)
  onDrive(values: DrivenValues): void // checked and gathered (at most ~15 a second)
  onSay(text: string): Promise<SayAnswer>
  onStore(data: Record<string, unknown>): void
  onRound(): void
  onReady(info: { listeners: { onWidgetLoad: number; onEventReceived: number } }): void
  onReport(kind: 'error' | 'log' | 'hung', detail: string): void
}

const LONG_POLL_MS = 20_000
const QUEUE_MAX = 300
const PER_ANSWER = 50
const DRIVE_EVERY_MS = 66
const STORE_MAX = 16 * 1024
const OUT_MAX = 256 * 1024

type Waiter = { res: http.ServerResponse; after: number; timer: unknown }

export function createBrainSession(token: string, frameToken: string, code: BrainCode, d: BrainDeps) {
  let seq = 0
  const queue: { seq: number; ev: ChatEvent }[] = []
  let waiter: Waiter | null = null
  let initSent = false
  let fieldsChanged = false
  let pending: DrivenValues | null = null
  let driveTimer: unknown = null
  let lastDrive = 0
  let closed = false
  let dropped = 0
  const counts = { events: 0, drives: 0, says: 0, errors: 0 }

  const send = (res: http.ServerResponse, body: unknown, status = 200) => {
    if (res.writableEnded) return
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  function answerWaiter(): void {
    const w = waiter
    if (!w) return
    const list = queue.filter((x) => x.seq > w.after).slice(0, PER_ANSWER)
    if (!list.length && initSent && !fieldsChanged && !closed) return
    waiter = null
    d.clearTimer(w.timer)
    const upTo = list.length ? list[list.length - 1].seq : w.after
    const body: Record<string, unknown> = { seq: upTo, list: list.map((x) => x.ev) }
    if (!initSent) {
      initSent = true
      body.init = { fields: d.fields(), store: d.store(), drives: d.drives() }
    }
    if (fieldsChanged) {
      fieldsChanged = false
      body.fields = d.fields()
    }
    if (closed) body.gone = true
    // what has been handed over is gone from the queue
    while (queue.length && queue[0].seq <= upTo) queue.shift()
    send(w.res, body)
  }

  function flushDrive(): void {
    driveTimer = null
    if (!pending) return
    const v = pending
    pending = null
    lastDrive = d.now()
    counts.drives++
    d.onDrive(v)
  }

  async function out(batch: unknown): Promise<{ said: { id: number; answer: SayAnswer }[] }> {
    const said: { id: number; answer: SayAnswer }[] = []
    if (!Array.isArray(batch)) return { said }
    const waits: Promise<void>[] = []
    for (const m of batch.slice(0, 100)) {
      if (!m || typeof m !== 'object') continue
      const t = (m as { t?: unknown }).t
      if (t === 'set') {
        const v = cleanDriven(d.template, (m as { values?: unknown }).values)
        if (!Object.keys(v).length) continue
        pending = { ...(pending ?? {}), ...v }
        if (!driveTimer) driveTimer = d.setTimer(flushDrive, Math.max(0, lastDrive + DRIVE_EVERY_MS - d.now()))
      } else if (t === 'say') {
        const id = Number((m as { id?: unknown }).id) | 0
        counts.says++
        waits.push(d.onSay(String((m as { text?: unknown }).text ?? '').slice(0, 500)).then((answer) => void said.push({ id, answer })))
      } else if (t === 'store') {
        const data = (m as { data?: unknown }).data
        if (data && typeof data === 'object' && !Array.isArray(data) && JSON.stringify(data).length <= STORE_MAX) d.onStore(data as Record<string, unknown>)
      } else if (t === 'round') d.onRound()
      else if (t === 'ready') {
        const l = (m as { listeners?: Record<string, unknown> }).listeners ?? {}
        d.onReady({ listeners: { onWidgetLoad: Number(l.onWidgetLoad) | 0, onEventReceived: Number(l.onEventReceived) | 0 } })
      } else if (t === 'report') {
        const kind = (m as { kind?: unknown }).kind
        const detail = String((m as { detail?: unknown }).detail ?? '').slice(0, 500)
        if (kind === 'error') counts.errors++
        d.onReport(kind === 'error' ? 'error' : kind === 'hung' ? 'hung' : 'log', detail)
      }
    }
    // say() answers wait for the queue (at most its 30 s); the rest of the batch is already applied
    await Promise.all(waits)
    return { said }
  }

  return {
    token,
    frameToken,
    // Chat events for the code (already through the gate). The oldest go when too many wait.
    push(list: ChatEvent[]): void {
      if (closed) return
      for (const ev of list) {
        queue.push({ seq: ++seq, ev })
        counts.events++
      }
      while (queue.length > QUEUE_MAX) {
        queue.shift()
        dropped++
      }
      answerWaiter()
    },
    // A deleted or banned viewer's events still waiting are taken out.
    unqueue(test: (ev: ChatEvent) => boolean): void {
      for (let i = queue.length - 1; i >= 0; i--) if (test(queue[i].ev)) queue.splice(i, 1)
    },
    fieldsChanged(): void {
      fieldsChanged = true
      answerWaiter()
    },
    page(): string {
      const cfg = jsonInHtml({ frame: `/s/${frameToken}/frame.html` })
      return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Evani.App banner brain</title></head><body><script type="application/json" id="cfg">${cfg}</script><script type="module" src="brain.mjs"></script></body></html>`
    },
    pageCsp: (port: number) => `default-src 'none'; script-src 'self'; connect-src 'self'; frame-src http://127.0.0.1:${port}/s/${frameToken}/frame.html; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`,
    frame: (port: number) => sandboxFrame(code, d.template, d.fields(), `http://127.0.0.1:${port}`),
    handle(req: http.IncomingMessage, res: http.ServerResponse, route: string, q: URLSearchParams, body: Buffer | null): boolean {
      if (route === 'brain.mjs' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        res.end(code.brain)
        return true
      }
      if (route === 'events' && req.method === 'GET') {
        const after = Math.max(0, Number(q.get('after')) || 0)
        if (waiter) {
          d.clearTimer(waiter.timer)
          send(waiter.res, { seq: waiter.after, list: [] })
        }
        const w: Waiter = { res, after, timer: null }
        w.timer = d.setTimer(() => {
          if (waiter === w) waiter = null
          send(res, { seq: after, list: [] })
        }, LONG_POLL_MS)
        waiter = w
        res.on('close', () => {
          if (waiter === w) {
            waiter = null
            d.clearTimer(w.timer)
          }
        })
        answerWaiter()
        return true
      }
      if (route === 'out' && req.method === 'POST') {
        if ((body?.length ?? 0) > OUT_MAX) {
          send(res, { said: [] }, 413)
          return true
        }
        let batch: unknown = null
        try {
          batch = JSON.parse(String(body ?? '[]'))
        } catch {
          batch = null
        }
        void out(batch).then((a) => send(res, a), () => send(res, { said: [] }))
        return true
      }
      return false
    },
    stats: () => ({ ...counts, dropped, waiting: queue.length }),
    close(): void {
      closed = true
      if (driveTimer) d.clearTimer(driveTimer)
      driveTimer = null
      pending = null
      if (waiter) {
        d.clearTimer(waiter.timer)
        send(waiter.res, { seq, list: [], gone: true })
        waiter = null
      }
      queue.length = 0
    }
  }
}
export type BrainSession = ReturnType<typeof createBrainSession>

export const newBrainTokens = (): [string, string] => [randomBytes(16).toString('hex'), randomBytes(16).toString('hex')]

// ---- One running interactive banner ----

export interface BrainHost {
  addBrain(make: (token: string, frameToken: string) => BrainSession): BrainSession
  removeBrain(b: BrainSession): void
  brainUrl(b: BrainSession): string
  frameUrl(b: BrainSession): string
}

export interface GameDeps {
  host: BrainHost
  code: BrainCode
  template: BannerTemplate
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  ids?: OpaqueIds
  clock?: () => number // the chat rules' clock (the trial runs on the stand-in chat's own times)
  fields(): DrivenValues
  store(): Record<string, unknown>
  initialDriven?: DrivenValues // a restarted game carries on from these
  saveStore?(data: Record<string, unknown>): void
  allowedToSay(): { ok: true } | { ok: false; why: string }
  post(text: string): Promise<void>
  onDrive?(values: DrivenValues): void // the whole driven state
  onNotice?(text: string): void // words to show on the banner (say() off or held back)
  onPosted?(text: string): void
  onStop?(why: string): void // it stopped itself (errors, an endless loop)
  onLog?(line: string): void
}

export const ERRORS_PER_MINUTE = 30

export function createBannerGame(g: GameDeps) {
  const ids = g.ids ?? createOpaqueIds()
  const rules = chatRulesOf(g.template)
  const gate = createChatGate(rules, { now: g.clock ?? g.now })
  let driven: DrivenValues = cleanDriven(g.template, g.initialDriven ?? {})
  const allErrors: string[] = []
  let readyInfo: { listeners: { onWidgetLoad: number; onEventReceived: number } } | null = null
  const readyWaiters: ((ok: boolean) => void)[] = []
  const errors: { at: number; detail: string }[] = []
  let stopped: string | null = null
  const say = createSayQueue({
    now: g.now,
    setTimer: g.setTimer,
    clearTimer: g.clearTimer,
    allowed: () => (g.template.interactive?.say ? g.allowedToSay() : { ok: false, why: 'This banner doesn’t post in chat.' }),
    post: g.post,
    onPosted: (text) => {
      gate.posted(text)
      g.onPosted?.(text)
    }
  })
  const stop = (why: string) => {
    if (stopped) return
    stopped = why
    say.stop()
    g.host.removeBrain(brain)
    for (const w of readyWaiters.splice(0)) w(false)
    g.onStop?.(why)
  }
  const brain = g.host.addBrain((token, frameToken) =>
    createBrainSession(token, frameToken, g.code, {
      now: g.now,
      setTimer: g.setTimer,
      clearTimer: g.clearTimer,
      template: g.template,
      fields: g.fields,
      store: g.store,
      drives: () => driven,
      onDrive: (v) => {
        driven = { ...driven, ...v }
        g.onDrive?.(driven)
      },
      onSay: async (text) => {
        const a = await say.say(text)
        if (a.shown) g.onNotice?.(sanitizeChat(text))
        return a
      },
      onStore: (data) => g.saveStore?.(data),
      onRound: () => gate.newRound(),
      onReady: (info) => {
        readyInfo = info
        for (const w of readyWaiters.splice(0)) w(true)
      },
      onReport: (kind, detail) => {
        if (kind === 'log') return g.onLog?.(detail)
        if (kind === 'hung') return stop(detail)
        const now = g.now()
        errors.push({ at: now, detail })
        while (errors.length && now - errors[0].at > 60_000) errors.shift()
        if (allErrors.length < 50) allErrors.push(detail)
        g.onLog?.(`error: ${detail}`)
        if (errors.length > ERRORS_PER_MINUTE) stop(`The banner’s game kept failing (${errors.length} errors in a minute), so it was stopped. The last one: ${detail.slice(0, 160)}`)
      }
    })
  )
  return {
    url: () => g.host.brainUrl(brain),
    frameUrl: () => g.host.frameUrl(brain),
    // Chat from the platform: made into banner events, through the gate, into the code.
    chat(items: ChatItem[]): ChatEvent[] {
      if (stopped) return []
      const passed: ChatEvent[] = []
      for (const item of items) {
        const r = gate.decide(toBannerEvent(item, ids, rules.maxChars))
        if (!r.ev) continue
        if (r.ev.type === 'delete' && r.ev.targetId) brain.unqueue((x) => x.id === r.ev!.targetId)
        if (r.ev.type === 'ban') brain.unqueue((x) => x.userId === r.ev!.userId && x.type !== 'ban')
        passed.push(r.ev)
      }
      if (passed.length) brain.push(passed)
      return passed
    },
    fieldsChanged: () => brain.fieldsChanged(),
    ready(ms: number): Promise<boolean> {
      if (readyInfo) return Promise.resolve(true)
      if (stopped) return Promise.resolve(false)
      return new Promise((ok) => {
        const t = g.setTimer(() => ok(false), ms)
        readyWaiters.push((v) => {
          g.clearTimer(t)
          ok(v)
        })
      })
    },
    readyInfo: () => readyInfo,
    driven: () => driven,
    errors: () => allErrors.slice(),
    stopped: () => stopped,
    stop: (why = 'Stopped.') => stop(why),
    newStream: () => say.newStream(),
    stats: () => ({ ...brain.stats(), ...gate.stats(), say: say.stats() })
  }
}
export type BannerGame = ReturnType<typeof createBannerGame>

// ---- The owner's switches ----

// The code's fingerprint: the posting switch belongs to this code only (new code starts with it off).
export const scriptFingerprint = (t: Pick<BannerTemplate, 'interactive'>): string => createHash('sha256').update(`${t.interactive?.say ? 'say' : 'quiet'}\n${t.interactive?.script ?? ''}`, 'utf8').digest('hex').slice(0, 32)

// Is posting in chat switched on for this banner's code? (The banner must ask for it, and the owner
// must have switched it on for this very code.) Being live is checked where the post goes out.
export function postingSwitchedOn(prefs: { chatPost: Record<string, { on: boolean; code: string }> }, t: Pick<BannerTemplate, 'id' | 'interactive'>): boolean {
  const p = prefs.chatPost[t.id]
  return !!t.interactive?.say && !!p?.on && p.code === scriptFingerprint(t)
}

// The owner's option values the code may read (evani.fields): every option but the ones it drives.
export function ownerFields(t: BannerTemplate, values: Record<string, string | number>): DrivenValues {
  const drives = new Set(t.interactive?.drives ?? [])
  const out: DrivenValues = {}
  for (const [k, v] of Object.entries(values)) if (!drives.has(k) && Object.prototype.hasOwnProperty.call(t.options ?? {}, k)) out[k] = v
  return out
}

// ---- A banner's game for as long as it is on show ----
//
// One createBannerGame at a time, in a brain window opened by `open`. When that window crashes, a new
// game takes over in a new window (after a short wait; at most RESTARTS_MAX times, then it stops with
// a note): it carries on from the driven values, keeps the same viewer ids, and shares one post
// budget, so a crash never resets the say() limits. The same message is never handed over twice.

export const RESTARTS_MAX = 3

export interface RunnerDeps extends Omit<GameDeps, 'onStop' | 'initialDriven' | 'ids' | 'clock'> {
  open(urls: { brain: string; frame: string }, onGone: () => void): { close(): void }
  onStop?(why: string): void
  onChange?(): void // running, stopped or posted changed (the panel's view)
}

export interface RunnerStatus {
  running: boolean
  stopped: string | null // why it stopped (null: it hasn't)
  restarts: number
  posted: number // this stream
  lastPost: string | null
  errors: number
}

export function createBannerRunner(r: RunnerDeps) {
  const ids = createOpaqueIds()
  const seen = new Set<string>()
  const seenOrder: string[] = []
  let restarts = 0
  let stopped: string | null = null
  let restartTimer: unknown = null
  let game: BannerGame | null = null
  let view: { close(): void } | null = null
  let driven: DrivenValues = {}
  let posted = 0
  let lastPostAt = -Infinity
  let lastPost: string | null = null

  const closeView = () => {
    const v = view
    view = null
    try {
      v?.close()
    } catch {
      // gone already
    }
  }

  const allowedToSay = (): { ok: true } | { ok: false; why: string } => {
    if (posted >= SAY_LIMITS.perStream) return { ok: false, why: `Held back: a banner posts at most ${SAY_LIMITS.perStream} times a stream.` }
    if (r.now() - lastPostAt < SAY_LIMITS.gapMs) return { ok: false, why: 'Held back: the banner asked to post too often.' }
    return r.allowedToSay()
  }

  function begin(): void {
    if (stopped) return
    let mine: BannerGame | null = null
    mine = createBannerGame({
      host: r.host,
      code: r.code,
      template: r.template,
      now: r.now,
      setTimer: r.setTimer,
      clearTimer: r.clearTimer,
      ids,
      fields: r.fields,
      store: r.store,
      initialDriven: driven,
      saveStore: r.saveStore,
      allowedToSay,
      post: async (text) => {
        posted++
        lastPostAt = r.now()
        await r.post(text)
      },
      onDrive: (v) => {
        if (game !== mine) return
        driven = { ...v }
        r.onDrive?.(driven)
      },
      onNotice: (text) => game === mine && r.onNotice?.(text),
      onPosted: (text) => {
        lastPost = text
        r.onPosted?.(text)
        r.onChange?.()
      },
      onStop: (why) => {
        // only the game in charge stopping by itself ends the run (a replaced one is quiet)
        if (game !== mine) return
        end(why)
      },
      onLog: r.onLog
    })
    game = mine
    const g = mine
    view = r.open({ brain: g.url(), frame: g.frameUrl() }, () => {
      if (game !== g || stopped) return
      restart()
    })
    r.onChange?.()
  }

  function restart(): void {
    if (stopped || restartTimer) return
    restarts++
    const old = game
    game = null
    closeView()
    old?.stop('Its window was started again.')
    if (restarts > RESTARTS_MAX) return end(`The banner’s game crashed ${restarts} times, so it was stopped.`)
    r.onLog?.(`the brain window crashed; starting it again (${restarts} of ${RESTARTS_MAX})`)
    restartTimer = r.setTimer(() => {
      restartTimer = null
      begin()
    }, Math.min(8000, 500 * 2 ** restarts))
    r.onChange?.()
  }

  function end(why: string): void {
    if (stopped) return
    stopped = why
    if (restartTimer) r.clearTimer(restartTimer)
    restartTimer = null
    const g = game
    game = null
    g?.stop(why)
    closeView()
    r.onStop?.(why)
    r.onChange?.()
  }

  begin()

  return {
    template: r.template,
    // Chat from the platform (the same message once only); what passed the gate.
    chat(items: ChatItem[]): ChatEvent[] {
      if (stopped || !game) return []
      const fresh: ChatItem[] = []
      for (const it of items) {
        const k = `${it.type}:${it.id}`
        if (seen.has(k)) continue
        seen.add(k)
        seenOrder.push(k)
        if (seenOrder.length > 2000) seen.delete(seenOrder.shift() as string)
        fresh.push(it)
      }
      return fresh.length ? game.chat(fresh) : []
    },
    fieldsChanged: () => game?.fieldsChanged(),
    driven: () => driven,
    // The kill switch: the code stops at once (its window closes), nothing waiting is posted.
    stop: (why = 'Stopped.') => end(why),
    newStream(): void {
      posted = 0
      lastPost = null
      lastPostAt = -Infinity
      game?.newStream()
    },
    restartForTest: () => restart(),
    game: () => game,
    status: (): RunnerStatus => ({ running: !!game && !stopped, stopped, restarts, posted, lastPost, errors: game?.errors().length ?? 0 })
  }
}
export type BannerRunner = ReturnType<typeof createBannerRunner>

// ---- The trial ----

export interface TrialResult {
  ok: boolean
  problems: string[] // plain words, for the AI that fixes it
  drives: DrivenValues // the banner's values after the burst (its preview shows them)
  listeners: { onWidgetLoad: number; onEventReceived: number } | null
  delivered: number
  errors: string[]
  notices: string[]
}

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms))

// open(url): show the brain page somewhere hidden (a hidden window, a hidden browser's tab); close()
// ends it. The trial never posts: say() is off for it.
export async function runBannerTrial(o: { host: BrainHost; code: BrainCode; template: BannerTemplate; open(url: string, frameUrl: string): Promise<{ close(): void | Promise<void> }>; startMs?: number; settleMs?: number; burst?: ChatItem[] }): Promise<TrialResult> {
  const t = o.template
  const fields: DrivenValues = {}
  for (const [k, op] of Object.entries(t.options ?? {})) if (!(t.interactive?.drives ?? []).includes(k)) fields[k] = op.default
  let clockAt = 0
  let drivesAfterChat = 0
  let chatStarted = false
  const notices: string[] = []
  const errors: string[] = []
  const timers = { now: () => Date.now(), setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimer: (x: unknown) => clearTimeout(x as NodeJS.Timeout) }
  const game = createBannerGame({
    ...timers,
    host: o.host,
    code: o.code,
    template: t,
    clock: () => clockAt,
    fields: () => fields,
    store: () => ({}),
    allowedToSay: () => ({ ok: false, why: 'A trial never posts.' }),
    post: async () => {
      throw new Error('A trial never posts.')
    },
    onDrive: () => {
      if (chatStarted) drivesAfterChat++
    },
    onNotice: (text) => void notices.push(text),
    onLog: (line) => {
      if (line.startsWith('error: ')) errors.push(line.slice(7))
    }
  })
  let view: { close(): void | Promise<void> } | null = null
  const problems: string[] = []
  let delivered = 0
  try {
    view = await o.open(game.url(), game.frameUrl())
    const ready = await game.ready(o.startMs ?? 10_000)
    const info = game.readyInfo()
    if (!ready || !info) problems.push(`The code didn’t start in the sandbox${errors.length ? `: ${errors[0]}` : game.stopped() ? `: ${game.stopped()}` : ' (it never finished loading).'}`)
    else if (info.listeners.onEventReceived < 1) problems.push('The code never registered addEventListener("onEventReceived", …), so chat can’t reach it.')
    if (ready && !game.stopped()) {
      chatStarted = true
      const burst = o.burst ?? standInChatBurst({ commands: t.interactive?.chat?.modCommands })
      for (let i = 0; i < burst.length; i += 8) {
        for (const item of burst.slice(i, i + 8)) {
          clockAt = item.ts
          delivered += game.chat([item]).length
        }
        await sleep(60)
      }
      await sleep(o.settleMs ?? 1500)
      if (game.stopped()) problems.push(game.stopped() as string)
      if (!problems.length && drivesAfterChat === 0) problems.push('The banner didn’t change at all when the stand-in chat came in: call evani.set(…) from your onEventReceived listener when a guess, vote or answer arrives.')
    }
    for (const e of errors.slice(0, 4)) problems.push(`The code failed while running: ${e}`)
  } finally {
    game.stop('The trial is over.')
    try {
      await view?.close()
    } catch {
      // gone
    }
  }
  return { ok: problems.length === 0, problems: [...new Set(problems)].slice(0, 6), drives: game.driven(), listeners: game.readyInfo()?.listeners ?? null, delivered, errors, notices }
}
