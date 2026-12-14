// @ts-check
// Evani.App's helper host: a small background Node process that owns the running helpers' engine processes
// (Claude Code, `codex app-server`) so they keep working while Evani.App restarts or updates
// (docs/helpers-survive-restarts.md).
//
// Design adapted from VS Code's pty host (ptyService.ts, MIT licence, Copyright (c) Microsoft Corporation;
// https://github.com/microsoft/vscode/blob/main/src/vs/platform/terminal/node/ptyService.ts): a separate process
// owns every session; a window attaches and detaches; a session nobody is attached to is "orphaned" and kept on a
// grace timer; a new window lists the sessions, attaches again and gets what it missed replayed; acknowledged events
// mark how far a window got; state is written out so a dead host's sessions can be picked back up. No VS Code code
// is copied: here a session's output is its engine's newline-delimited JSON events, not terminal bytes.
//
// On Windows this runs under the Evani Inference program, the name Task Manager shows (docs/task-manager-names.md).
//
// Self-contained on purpose (Node's own modules only): Evani.App writes this file into its data folder and runs it
// from there with its own copy of Node, so an update can replace Evani.App's files while helpers run.
//
//   node host.mjs --serve --dir <data>/helper-host --version <v>
//
// Local only: a named pipe (Windows) or a Unix socket in a user-only folder, never a network port. Its address and
// a random token are in <dir>/hosts/host-<pid>.json (the user's own data folder); a connection that doesn't say the
// token first is closed. One JSON message per line both ways:
//   app -> host  {t:'hello', token, client}                  then requests {t:'req', id, op, ...} and input {t:'in', sid, d}
//   host -> app  {t:'welcome', host}                          {t:'res', id, ok, ...}; events {t:'ev', sid, s, k, d};
//                {t:'replay-done', sid, s} between what was missed and what is live; {t:'detached', sid, why}
// Ops: list, start, attach, detach, ack, end-input, kill, forget, retire, ping.
// Event kinds (k): 'o' a line the engine wrote on stdout, 'e' a stderr line, 'x' its exit {code, signal}.
//
// Each session's events are appended to <dir>/sessions/<id>/events.jsonl (one JSON event per line, never rewritten)
// and the last few thousand are kept in memory; <dir>/sessions/<id>/session.json says who it is (never its
// environment or arguments: they can carry sign-in tokens), so a dead host's sessions are found and resumed from
// their saved conversations (src/main/helperHostFallback.ts).

import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import http from 'node:http'

export const PROTOCOL = 1
export const ORPHAN_GRACE_MS = 3 * 60 * 60_000 // a running helper nobody has attached to for this long is ended
export const ENDED_KEEP_MS = 24 * 60 * 60_000 // a finished helper's events wait this long for Evani.App to read them
export const IDLE_EXIT_MS = 60_000 // with no sessions and nobody connected, the host exits
export const HELLO_MS = 5_000
const MEMORY_EVENTS = 4000
const MEMORY_CHARS = 4 * 1024 * 1024
const MAX_FRAME = 32 * 1024 * 1024
const KILL_AFTER_MS = 10_000
const REFUSED_WITHIN_MS = 15_000 // a renamed copy ending this soon, with nothing said and not asked to, was refused

const now = () => Date.now()
const safeJson = (line) => {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

/** The answer to a step's check that was waiting when Evani.App restarted, when no window can answer it (the window
 * that took the helper back has no matching check, its check failed, or no window took it back in time): refused, so
 * the step never runs unchecked. */
export const HOOK_DENY_AFTER_RESTART = 'Evani.App restarted while this step waited for its check; run it again'
export const hookDenyAfterRestart = (requestId) => ({
  type: 'control_response',
  response: { subtype: 'success', request_id: requestId, response: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: HOOK_DENY_AFTER_RESTART } } }
})
// After the last re-sent check is answered, how long a new window's initialize still waits in case the engine asks
// another check with the old ids (the step's next hook, a quick next step): that one is re-sent too, not retired.
export const RESEND_SETTLE_MS = 250

// A step's check (a PreToolUse hook question) asked with the old window's callback ids, for the window that took the
// helper back: the same check of its own, by place (the nth hook of the nth PreToolUse matcher). Only when both
// windows' PreToolUse checks are laid out alike (same matchers, same number of hooks each); otherwise null, and the
// check is refused rather than asked of a different one. `from`, `to`: the initialize's hooks.PreToolUse.
export function mapHookCallback(callbackId, from, to) {
  if (!Array.isArray(from) || !Array.isArray(to) || from.length !== to.length) return null
  for (let i = 0; i < from.length; i++) {
    const a = from[i]
    const b = to[i]
    const aIds = Array.isArray(a?.hookCallbackIds) ? a.hookCallbackIds : []
    const bIds = Array.isArray(b?.hookCallbackIds) ? b.hookCallbackIds : []
    if ((a?.matcher ?? null) !== (b?.matcher ?? null) || aIds.length !== bIds.length) return null
  }
  for (let i = 0; i < from.length; i++) {
    const at = from[i].hookCallbackIds.indexOf(callbackId)
    if (at >= 0) return typeof to[i].hookCallbackIds[at] === 'string' ? to[i].hookCallbackIds[at] : null
  }
  return null
}

// ---- Engine layers: what the host must understand of each engine's own protocol ----
//
// Claude Code's stream-json (the Agent SDK's transport). A new Evani.App attaches with a new SDK Query, which starts
// with its own `initialize` control request: Claude Code takes it as a re-initialize (it retires the old host's hook
// callbacks and registers the new ones), so it is passed on. What the host keeps track of:
//   - control requests Claude Code sent that no answer has reached yet (a permission, a hook, an Evani.App tool call):
//     sent again to a window that attaches, after its replay, so nothing waits forever for a window that went away;
//   - a step's checks (PreToolUse hook questions: the money block, CEO mode's push and owner-step guards, the computer
//     queue) still waiting when the old window went: asked again of the window that takes the helper back, before its
//     re-initialize reaches Claude Code (which would refuse them: its retired-host answer), so none is lost and none
//     runs unchecked (the third review's N3). Its initialize waits until they are answered;
//   - which control responses answer the attached window's own requests: an earlier window's answers aren't its own;
//   - the conversation's id (system/init), for the fallback.
export class ClaudeLayer {
  constructor() {
    /** @type {Map<string, {seq: number, line: string, hook: boolean, pre: boolean, sent?: string}>} */
    this.pending = new Map()
    /** @type {Set<string>} */
    this.mine = new Set()
    this.resumeId = ''
    // The attached window's initialize, and whether Claude Code has answered it: until then a hook question would carry
    // the old window's callback id, so it isn't passed on (unless it is asked again of this window, below).
    this.initId = ''
    this.ready = false
    // The PreToolUse checks of the window whose initialize Claude Code took last: the callback ids its questions carry.
    /** @type {any[] | null} */
    this.engineHooks = null
    // The attached window's initialize, held while the engine's waiting checks are asked of it, and what the window
    // wrote after it (in order, behind it). Answers to the engine's questions are never held.
    /** @type {{line: string, hooks: any[]} | null} */
    this.held = null
    /** @type {string[]} */
    this.heldAfter = []
    // Lines for the engine that no window wrote: a check refused.
    /** @type {string[]} */
    this.toEngine = []
  }
  newClient() {
    this.mine = new Set()
    this.initId = ''
    this.ready = false
    // A window that went while its initialize was held: dropped with it (its checks will never answer). What it was
    // asked and didn't answer is asked again of the next window.
    this.held = null
    this.heldAfter = []
    for (const p of this.pending.values()) delete p.sent
  }
  /** A line the attached window wrote for the engine. `answered`: it answered a check asked of it again.
   * @returns {{forward: string|null, reply?: string|string[], answered?: boolean}} */
  fromClient(line) {
    if (!line.includes('"control_')) return this.hold(line)
    const m = safeJson(line)
    if (m?.type === 'control_request' && m.request?.subtype === 'initialize' && typeof m.request_id === 'string') return this.initialize(line, m)
    if (m?.type === 'control_response' && typeof m.response?.request_id === 'string') {
      const id = m.response.request_id
      const p = this.pending.get(id)
      this.pending.delete(id)
      if (!p?.sent) return { forward: line }
      // A check asked again that the new window couldn't answer (an error: Claude Code would run the step): refused.
      if (m.response.subtype !== 'success') return { forward: JSON.stringify(hookDenyAfterRestart(id)), answered: true }
      return { forward: line, answered: true }
    }
    if (m?.type === 'control_request' && typeof m.request_id === 'string') this.mine.add(m.request_id)
    else if (m?.type === 'control_cancel_request' && typeof m.request_id === 'string') this.mine.delete(m.request_id)
    return this.hold(line)
  }
  /** @returns {{forward: string|null}} */
  hold(line) {
    if (!this.held) return { forward: line }
    this.heldAfter.push(line)
    return { forward: null }
  }
  /** The attached window's initialize. With no step's check waiting it goes on at once. Otherwise each waiting check is
   * asked of this window (its own check in the same place) and the initialize waits; a check it has nothing to match
   * (its checks are laid out differently, or Evani.App's own never reached this engine) is refused: fail closed. */
  initialize(line, m) {
    this.mine.add(m.request_id)
    if (this.held) return this.hold(line)
    this.initId = m.request_id
    const hooks = Array.isArray(m.request.hooks?.PreToolUse) ? m.request.hooks.PreToolUse : []
    const denies = []
    const asks = []
    for (const [id, p] of this.pending) {
      if (!p.pre) continue
      const sent = this.askAgain(p, hooks)
      if (sent) asks.push(sent)
      else {
        denies.push(JSON.stringify(hookDenyAfterRestart(id)))
        this.pending.delete(id)
      }
    }
    if (!asks.length) {
      this.engineHooks = hooks
      return { forward: [...denies, line].join('\n') }
    }
    this.held = { line, hooks }
    return { forward: denies.length ? denies.join('\n') : null, reply: asks }
  }
  /** A waiting check as the attached window gets it: its own callback id in place of the old one (null: none matches). */
  askAgain(p, to) {
    const m = safeJson(p.line)
    const id = mapHookCallback(m?.request?.callback_id, this.engineHooks, to)
    if (!id) return null
    p.sent = JSON.stringify({ ...m, request: { ...m.request, callback_id: id } })
    return p.sent
  }
  /** Whether a held initialize can go on: no check asked of the new window is still waiting. */
  canRelease() {
    return !!this.held && ![...this.pending.values()].some((p) => p.sent)
  }
  /** The held initialize and what the window wrote after it, for the engine (none while a check waits again). */
  release() {
    if (!this.held || !this.canRelease()) return []
    const lines = [this.held.line, ...this.heldAfter]
    this.engineHooks = this.held.hooks
    this.held = null
    this.heldAfter = []
    return lines
  }
  /** Lines for the engine that no window wrote (a check refused), each taken once. */
  takeForEngine() {
    return this.toEngine.splice(0)
  }
  /** No window took the helper back in time: every step's check still waiting is refused, so its step never runs. */
  refuseWaiting() {
    const out = []
    for (const [id, p] of this.pending) {
      if (!p.pre) continue
      out.push(JSON.stringify(hookDenyAfterRestart(id)))
      this.pending.delete(id)
    }
    return out
  }
  /** A line the engine wrote (already in the log as `seq`). A hook question asked with the old window's ids while the
   * new window's initialize is held is asked of the new window too (or refused, as at its initialize). */
  fromEngine(line, seq) {
    if (line.includes('"control_request"') || line.includes('"control_cancel_request"')) {
      const m = safeJson(line)
      if (m?.type === 'control_request' && typeof m.request_id === 'string') {
        const hook = m.request?.subtype === 'hook_callback'
        const event = hook ? m.request?.input?.hook_event_name : undefined
        const p = { seq, line, hook, pre: hook && (event === undefined || event === 'PreToolUse') }
        this.pending.set(m.request_id, p)
        if (this.held && p.pre && !this.askAgain(p, this.held.hooks)) {
          this.pending.delete(m.request_id)
          this.toEngine.push(JSON.stringify(hookDenyAfterRestart(m.request_id)))
        }
      } else if (m?.type === 'control_cancel_request' && typeof m.request_id === 'string') this.pending.delete(m.request_id)
    } else if (this.initId && line.includes('"control_response"') && line.includes(this.initId)) {
      const m = safeJson(line)
      if (m?.type === 'control_response' && m.response?.request_id === this.initId) this.ready = true
    } else if (!this.resumeId && line.includes('"init"') && line.includes('"session_id"')) {
      const m = safeJson(line)
      if (m?.type === 'system' && m.subtype === 'init' && typeof m.session_id === 'string') this.resumeId = m.session_id
    }
  }
  /** The logged engine line as the attached window gets it (null: not for it): never another window's answers, never
   * a question already answered (a replay must not ask a permission or run a hook twice), and a check asked again with
   * this window's own callback id. */
  deliverLine(line, replay = false) {
    if (!line.includes('"control_')) return line
    const m = safeJson(line)
    if (m?.type === 'control_response') return this.mine.has(String(m.response?.request_id ?? '')) ? line : null
    if (m?.type === 'control_request') {
      const p = this.pending.get(String(m.request_id ?? ''))
      if (!p) return null
      if (!p.hook) return line
      if (replay) return null
      if (p.sent) return p.sent
      return this.ready ? line : null
    }
    if (m?.type === 'control_cancel_request') return null
    return line
  }
  deliver(line, replay = false) {
    return this.deliverLine(line, replay) !== null
  }
  /** Requests still unanswered that a window attaching after `from` would not see in its replay (never a hook's: those
   * are asked again at its initialize, with its own callback ids). */
  stillWaiting(from) {
    return [...this.pending.values()].filter((p) => p.seq <= from && !p.hook).map((p) => p.line)
  }
}

// `codex app-server`'s JSON-RPC 2.0. A window's request ids are its own (each new runtime counts from 1), so the host
// gives each request an id of its own on the way in and puts the window's back on the answer; answers to an earlier
// window's requests never reach a new one. A new window's `initialize` is answered from the first one's answer (the
// server takes it once), and its `initialized` notification is dropped. Requests the server sent (an approval, a
// question) that no answer has reached yet are sent again to a window that attaches.
export class CodexLayer {
  constructor() {
    this.next = 1
    /** @type {Map<number, {epoch: number, id: any, initialize: boolean}>} */
    this.ours = new Map()
    this.epoch = 0
    /** @type {any} */
    this.initResult = null
    /** @type {Map<string, {seq: number, line: string}>} */
    this.pending = new Map()
    this.resumeId = ''
  }
  newClient() {
    this.epoch++
  }
  /** @returns {{forward: string|null, reply?: string}} */
  fromClient(line) {
    const m = safeJson(line)
    if (!m || typeof m !== 'object') return { forward: line }
    // An answer to a request the server sent.
    if (!('method' in m) && 'id' in m) {
      this.pending.delete(JSON.stringify(m.id))
      return { forward: line }
    }
    if (m.method === 'initialized' && this.initResult) return { forward: null }
    if (!('id' in m)) return { forward: line }
    if (m.method === 'initialize' && this.initResult) return { forward: null, reply: JSON.stringify({ id: m.id, result: this.initResult }) }
    const hostId = this.next++
    this.ours.set(hostId, { epoch: this.epoch, id: m.id, initialize: m.method === 'initialize' })
    return { forward: JSON.stringify({ ...m, id: hostId }) }
  }
  fromEngine(line, seq) {
    const m = safeJson(line)
    if (!m || typeof m !== 'object') return
    if ('method' in m && 'id' in m) this.pending.set(JSON.stringify(m.id), { seq, line })
    else if ('id' in m && typeof m.id === 'number') {
      const o = this.ours.get(m.id)
      if (o?.initialize && m.result !== undefined) this.initResult = m.result
    }
    const tid = m.result?.thread?.id ?? (m.method === 'thread/started' ? m.params?.thread?.id : undefined)
    if (typeof tid === 'string' && tid) this.resumeId = tid
  }
  /** The line as the attached window gets it (null: not its own, or a question already answered). */
  deliverLine(line) {
    const m = safeJson(line)
    if (m && typeof m === 'object' && 'method' in m) return !('id' in m) || this.pending.has(JSON.stringify(m.id)) ? line : null
    if (!m || typeof m !== 'object' || !('id' in m) || typeof m.id !== 'number') return line
    const o = this.ours.get(m.id)
    if (!o || o.epoch !== this.epoch) return null
    return JSON.stringify({ ...m, id: o.id })
  }
  deliver(line) {
    return this.deliverLine(line) !== null
  }
  stillWaiting(from) {
    return [...this.pending.values()].filter((p) => p.seq <= from).map((p) => p.line)
  }
}

// Any other program: lines in, lines out, nothing understood.
export class PlainLayer {
  constructor() {
    this.resumeId = ''
  }
  newClient() {}
  fromClient(line) {
    return { forward: line }
  }
  fromEngine() {}
  deliver() {
    return true
  }
  stillWaiting() {
    return []
  }
}

export function layerFor(engine) {
  if (engine === 'claude') return new ClaudeLayer()
  if (engine === 'codex') return new CodexLayer()
  return new PlainLayer()
}

// ---- The relay: Evani.App's own local addresses, kept stable through a restart ----
//
// A helper's engine is told some of Evani.App's local addresses when it starts: the Codex guard (its hook asks it before
// every step), the Codex tools endpoint, the Evani Cloud model proxy. They change when Evani.App restarts (a new port, new
// per-run tokens). So a hosted helper is given a relay address instead: http://127.0.0.1:<port>/r/<key>, where <key> is
// a random 256-bit value only that helper's environment has (no key, no answer). The relay forwards to where Evani.App
// listens now and swaps each old token for its new one, in the headers and the body. While Evani.App is away (its window
// let go, or its port refuses), a call waits, up to RELAY_WAIT_MS; it is never answered by the relay itself, so a guard
// question is never allowed by default: if nobody answers in time, the caller's own time-out refuses the step.
export const RELAY_WAIT_MS = 30 * 60_000
const RELAY_BODY_MAX = 64 * 1024 * 1024
const RELAY_RETRY_MS = 1_000

export class Relay {
  constructor(o = {}) {
    this.waitMs = o.waitMs ?? RELAY_WAIT_MS
    /** @type {Map<string, {key: string, target: string | null, tokens: Map<string, {orig: string, cur: string}>, owner: any, wake: Set<() => void>}>} */
    this.routes = new Map()
    /** @type {http.Server | null} */
    this.server = null
    this.port = 0
  }
  async listen() {
    if (this.server) return this.port
    this.server = http.createServer((req, res) => void this.handle(req, res))
    await new Promise((resolve, reject) => {
      this.server?.once('error', reject)
      this.server?.listen(0, '127.0.0.1', () => resolve(undefined))
    })
    const a = this.server.address()
    this.port = typeof a === 'object' && a ? a.port : 0
    return this.port
  }
  url(key) {
    return `http://127.0.0.1:${this.port}/r/${key}`
  }
  /** A new route: `target` where Evani.App listens now (an origin, maybe with a path), `tokens` {name: value} as they are now. */
  add(target, tokens, owner) {
    const key = crypto.randomBytes(32).toString('hex')
    this.routes.set(key, { key, target: cleanTarget(target), tokens: new Map(Object.entries(tokens ?? {}).map(([n, v]) => [n, { orig: String(v), cur: String(v) }])), owner, wake: new Set() })
    return key
  }
  /** Evani.App listens somewhere new (after a restart): its address and its tokens now, by the same names. */
  set(key, target, tokens, owner) {
    const r = this.routes.get(key)
    if (!r) throw new Error('No such relay.')
    r.target = cleanTarget(target)
    for (const [n, v] of Object.entries(tokens ?? {})) {
      const t = r.tokens.get(n)
      if (t) t.cur = String(v)
    }
    if (owner) r.owner = owner
    for (const w of r.wake) w()
    r.wake.clear()
  }
  /** The window that set it has gone: calls wait for the next one (its old port may be anyone's now). */
  park(owner) {
    for (const r of this.routes.values()) if (r.owner === owner) r.target = null
  }
  drop(key) {
    const r = this.routes.get(key)
    if (!r) return
    this.routes.delete(key)
    for (const w of r.wake) w()
  }
  swap(r, s) {
    for (const t of r.tokens.values()) if (t.orig !== t.cur && t.orig) s = s.split(t.orig).join(t.cur)
    return s
  }
  async handle(req, res) {
    const m = /^\/r\/([0-9a-f]{64})(\/[^?]*)?(\?.*)?$/.exec(req.url ?? '')
    const r = m ? this.routes.get(m[1]) : undefined
    if (!r) {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    let size = 0
    try {
      for await (const c of req) {
        size += c.length
        if (size > RELAY_BODY_MAX) {
          res.writeHead(413).end()
          return
        }
        chunks.push(c)
      }
    } catch {
      return
    }
    const body = Buffer.concat(chunks)
    const until = Date.now() + this.waitMs
    for (;;) {
      // The hook can time out while parked. Never forward a stale check into the new window.
      if (res.destroyed) return
      if (!this.routes.has(r.key)) {
        res.writeHead(410).end()
        return
      }
      if (r.target) {
        const out = await this.forward(r, req, res, m?.[2] ?? '', m?.[3] ?? '', body)
        if (out === 'done') return
        // Refused: Evani.App is restarting. Its next window sets the route again.
        if (r.target && out === 'refused') r.target = null
      }
      const left = until - Date.now()
      if (left <= 0) {
        res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Evani.App is restarting; try again.' }))
        return
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, Math.min(left, r.target ? RELAY_RETRY_MS : left))
        r.wake.add(() => {
          clearTimeout(t)
          resolve(undefined)
        })
      })
    }
  }
  forward(r, req, res, rest, query, body) {
    return new Promise((resolve) => {
      let target
      try {
        target = new URL(r.target ?? '')
      } catch {
        resolve('refused')
        return
      }
      const headers = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (k === 'host' || k === 'content-length' || k === 'connection' || v === undefined) continue
        headers[k] = Array.isArray(v) ? v.map((x) => this.swap(r, x)) : this.swap(r, v)
      }
      const sent = body.length ? Buffer.from(this.swap(r, body.toString('latin1')), 'latin1') : body
      headers['content-length'] = String(sent.length)
      const path = `${target.pathname.replace(/\/$/, '')}${rest}` || '/'
      const up = http.request({ host: '127.0.0.1', port: target.port, method: req.method, path: `${path}${query}`, headers }, (ur) => {
        res.writeHead(ur.statusCode ?? 502, ur.headers)
        ur.pipe(res)
        ur.on('end', () => resolve('done'))
        ur.on('error', () => resolve('done'))
      })
      up.on('error', (e) => {
        if (res.headersSent) {
          res.destroy()
          resolve('done')
        } else resolve(/ECONNREFUSED|ECONNRESET|EPIPE/.test(String(e?.code ?? e?.message)) ? 'refused' : 'refused')
      })
      res.once('close', () => {
        if (!res.writableEnded) up.destroy()
      })
      up.end(sent)
    })
  }
  close() {
    this.server?.close()
    for (const r of this.routes.values()) for (const w of r.wake) w()
  }
}

// Only Evani.App's own local addresses are relayed.
function cleanTarget(target) {
  if (target == null || target === '') return null
  const u = new URL(String(target))
  if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost')) throw new Error('A relay only reaches Evani.App on this PC (http://127.0.0.1).')
  return `${u.origin}${u.pathname.replace(/\/$/, '')}`
}

// ---- A line splitter for a stream ----
function lines(stream, onLine, overflow = () => stream.destroy(), limit = MAX_FRAME * 2) {
  let buf = ''
  let stopped = false
  const tooLarge = () => {
    stopped = true
    buf = ''
    overflow()
  }
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    if (stopped) return
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      if (i > limit) return tooLarge()
      const line = buf.slice(0, i).replace(/\r$/, '')
      buf = buf.slice(i + 1)
      if (line) onLine(line)
    }
    if (buf.length > limit) tooLarge()
  })
  stream.on('end', () => {
    if (buf) onLine(buf)
    buf = ''
  })
}

/**
 * How an engine (Claude Code, `codex app-server`) is started. Outside Windows it leads its own process group
 * (`detached` = setsid), so Stop's `kill(-pid)` reaches it and every command it started; without that the group
 * id isn't the engine's pid and only the engine itself would end. Windows is left as it was (taskkill /T ends the
 * tree; `detached` there would open a console window). The priority cap is inherited from the host, unaffected.
 * @param {{cwd?: string, env?: any}} spec
 * @param {string} [platform]
 */
export function engineSpawnOptions(spec, platform = process.platform) {
  const o = { cwd: spec.cwd || undefined, env: spec.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false }
  return platform === 'win32' ? o : { ...o, detached: true }
}

/**
 * An engine (a helper's Claude Code or Codex) runs below normal, and so does everything it starts (Windows passes the
 * priority on): helpers' work gives way to what the owner is doing. The process owner's sweep lets it use idle main
 * cores (rust-shell/procown/src/qos.rs, SAFE-31). `setPriority` is for tests.
 * @param {{pid?: number} | null | undefined} child
 */
export function lowerEngine(child, setPriority = os.setPriority) {
  if (!child?.pid) return false
  try {
    setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    return true
  } catch {
    // Gone already, or not allowed: it runs at normal priority.
    return false
  }
}

/**
 * Ends an engine and everything it started. Windows: taskkill /T /F. Elsewhere: SIGTERM to the engine's whole
 * process group (`-pid`), falling back to the engine alone if the group can't be signalled.
 * `io` is for tests: {platform, spawn, kill}.
 * @param {number} pid
 * @param {{kill: (sig?: any) => any} | null | undefined} child
 * @param {{platform?: string, spawn?: any, kill?: (pid: number, sig: any) => void}} [io]
 */
export function killEngineTree(pid, child, io = {}) {
  const platform = io.platform ?? process.platform
  if (platform === 'win32') {
    // The whole tree (Claude Code's own commands too), as Stop does.
    // The host is a standalone script (it can't import killTree.ts), so it keeps killTree.ts's rule itself:
    // taskkill can hang, so after KILL_TIMEOUT_MS a taskkill that is still running is ended too.
    try {
      const k = (io.spawn ?? spawn)('taskkill', ['/PID', String(Math.trunc(pid)), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      const timer = setTimeout(() => {
        try {
          k?.kill?.()
        } catch {
          // Gone.
        }
      }, io.timeoutMs ?? 8000)
      timer.unref?.()
      k?.once?.('exit', () => clearTimeout(timer))
      k?.on?.('error', () => clearTimeout(timer))
    } catch {
      child?.kill()
    }
    return
  }
  try {
    ;(io.kill ?? ((p, sig) => process.kill(p, sig)))(-pid, 'SIGTERM')
  } catch {
    child?.kill('SIGTERM')
  }
}

// How often a helper's acknowledged-event count is saved at most (HostSession.ack).
export const ACK_SAVE_MS = 5_000

// ---- One helper's session ----
export class HostSession {
  /**
   * @param {{dir: string, record: any, layer?: any, onChange?: () => void}} o
   */
  constructor(o) {
    this.dir = o.dir
    this.id = o.record.id
    this.engine = o.record.engine
    this.meta = o.record.meta ?? {}
    this.cwd = o.record.cwd ?? ''
    this.startedAt = o.record.startedAt ?? now()
    this.layer = o.layer ?? layerFor(this.engine)
    this.onChange = o.onChange ?? (() => {})
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null
    this.pid = 0
    this.state = 'starting'
    /** @type {{code: number|null, signal: string|null} | null} */
    this.exit = null
    this.endedAt = 0
    this.seq = 0
    this.acked = 0
    // Kept only for this process's lifetime. Delivery/ack by itself says nothing about a guard check.
    this.checkedEvents = new Map()
    /** @type {any[]} */
    this.memory = []
    this.memoryChars = 0
    /** @type {any} */
    this.client = null // the attached window's connection
    this.replaying = false
    this.orphanedAt = now()
    this.inputEnded = false
    this.logFn = o.log
    this.spec = null
    this.spawnedAt = 0
    this.hasSpoken = false
    this.stopping = false
    /** @type {string | null} */
    this.refused = null // the renamed copy this helper fell back from
    /** @type {string[] | null} */
    this.sentSoFar = [] // what it was sent before its first words, in case it has to start again
    fs.mkdirSync(this.folder, { recursive: true })
    this.log = fs.openSync(path.join(this.folder, 'events.jsonl'), 'a')
  }
  get folder() {
    return path.join(this.dir, 'sessions', this.id)
  }
  record() {
    return {
      id: this.id,
      engine: this.engine,
      meta: this.meta,
      cwd: this.cwd,
      pid: this.pid,
      hostPid: process.pid,
      state: this.state,
      startedAt: this.startedAt,
      endedAt: this.endedAt || undefined,
      exit: this.exit ?? undefined,
      seq: this.seq,
      acked: this.acked,
      resumeId: this.layer.resumeId || this.meta.resumeId || undefined,
      attached: !!this.client
    }
  }
  save() {
    this.writeRecord()
    this.onChange()
  }
  writeRecord() {
    clearTimeout(this.ackSave)
    this.ackSave = undefined
    const file = path.join(this.folder, 'session.json')
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.record()))
      fs.renameSync(`${file}.tmp`, file)
    } catch {
      // The folder went (forgotten); nothing to keep.
    }
  }
  /**
   * Starts the engine. `spec`: {command, fallback?, args, cwd, env}. `fallback` is the same program under its own name,
   * for when `command` is its renamed copy (inferenceCopiesCore.ts) and Windows or antivirus refuses that: at the start,
   * or by ending it at once with nothing said. What it was sent so far is sent again; a helper never stops for this.
   */
  spawn(spec) {
    this.spec = spec
    this.spawnedAt = now()
    let child = spawn(spec.command, spec.args ?? [], { ...engineSpawnOptions(spec), windowsHide: true })
    if (!child.pid && spec.fallback) {
      // Starting a program is synchronous: no pid means it never ran. Its error event still comes, and is not news.
      child.on('error', () => {})
      this.spec = { ...spec, command: spec.fallback, fallback: undefined }
      this.refused = spec.command
      this.note(`${this.id}: ${spec.command} couldn't start, so it runs under its own name`)
      child = spawn(spec.fallback, spec.args ?? [], { ...engineSpawnOptions(spec), windowsHide: true })
    }
    lowerEngine(child)
    this.wire(child)
    this.state = 'running'
    this.save()
    return this.pid
  }
  wire(child) {
    this.child = child
    this.pid = child.pid ?? 0
    child.stdin?.on('error', () => {})
    const overflow = () => {
      if (this.child !== child || this.stopping) return
      this.spoke()
      this.event('e', 'A helper output line exceeded the memory limit. Stopping this helper.')
      this.kill()
    }
    if (child.stdout) lines(child.stdout, (l) => {
      if (this.child === child) this.spoke()
      this.event('o', l)
    }, overflow, MAX_FRAME)
    if (child.stderr) lines(child.stderr, (l) => this.event('e', l), overflow, MAX_FRAME)
    child.on('error', (e) => {
      if (this.state === 'exited' || this.child !== child) return
      this.event('e', `could not start: ${e.message}`)
      this.ended(null, null)
    })
    child.on('close', (code, signal) => {
      if (this.child !== child) return
      if (this.refusedAtStart(code, signal)) return this.startAgainUnderOwnName()
      this.ended(code, signal)
    })
  }
  /** Its first words: it runs, so what it was sent needn't be kept, and a copy it fell back from is marked as refused. */
  spoke() {
    if (this.hasSpoken) return
    this.hasSpoken = true
    this.sentSoFar = null
    if (this.refused) {
      try {
        fs.writeFileSync(path.join(path.dirname(this.refused), 'refused'), `${new Date().toISOString()}\n`)
      } catch {
        // Its folder has gone: nothing to mark.
      }
    }
  }
  refusedAtStart(code, signal) {
    return !!this.spec?.fallback && !this.hasSpoken && !this.stopping && (code !== 0 || !!signal) && now() - this.spawnedAt < REFUSED_WITHIN_MS
  }
  startAgainUnderOwnName() {
    const spec = this.spec
    this.refused = spec.command
    this.spec = { ...spec, command: spec.fallback, fallback: undefined }
    this.note(`${this.id}: ${spec.command} ended at once, so it runs under its own name`)
    const child = spawn(spec.fallback, spec.args ?? [], { ...engineSpawnOptions(spec), windowsHide: true })
    lowerEngine(child)
    this.wire(child)
    for (const line of this.sentSoFar ?? []) child.stdin?.write(`${line}\n`)
    if (this.inputEnded) child.stdin?.end()
    this.event('p', this.pid)
    this.save()
  }
  note(line) {
    try {
      this.logFn?.(line)
    } catch {
      // Only a log line.
    }
  }
  ended(code, signal) {
    if (this.state === 'exited') return
    this.state = 'exited'
    this.exit = { code: code ?? null, signal: signal ?? null }
    this.endedAt = now()
    this.event('x', this.exit)
    this.save()
  }
  event(k, d) {
    const ev = { s: ++this.seq, t: now(), k, d }
    if (k === 'o') {
      this.layer.fromEngine(d, ev.s)
      for (const line of this.layer.takeForEngine?.() ?? []) this.toEngine(line)
    }
    try {
      fs.writeSync(this.log, `${JSON.stringify(ev)}\n`)
    } catch {
      // A full disk: the event still goes to the window and stays in memory.
    }
    this.memory.push(ev)
    this.memoryChars += typeof d === 'string' ? d.length : 0
    while (this.memory.length > MEMORY_EVENTS || (this.memoryChars > MEMORY_CHARS && this.memory.length > 1)) {
      const old = this.memory.shift()
      if (typeof old.d === 'string') this.memoryChars -= old.d.length
    }
    if (this.client && !this.replaying) this.send(ev)
  }
  send(ev) {
    if (!this.client) return
    if (ev.k === 'o') {
      const line = this.layer.deliverLine ? this.layer.deliverLine(ev.d, this.replaying) : this.layer.deliver(ev.d, this.replaying) ? ev.d : null
      if (line === null) return
      const checked = this.replaying && this.checkedEvents.get(ev.s)
      this.client.send({ t: 'ev', sid: this.id, s: ev.s, k: ev.k, d: line, ...(checked ? { checked } : {}) })
      return
    }
    this.client.send({ t: 'ev', sid: this.id, s: ev.s, k: ev.k, d: ev.d })
  }
  /** Every event after `from` (memory, else the file). */
  *eventsAfter(from) {
    const first = this.memory[0]?.s ?? this.seq + 1
    // Keep only the current frame while catching up. Hand off to the in-memory tail
    // by sequence number, including events that could not be flushed to disk.
    let through = from
    if (from + 1 < first) {
      const fd = fs.openSync(path.join(this.folder, 'events.jsonl'), 'r')
      try {
        const block = Buffer.allocUnsafe(128 * 1024)
        const decoder = new StringDecoder('utf8')
        let carry = ''
        while (through + 1 < first) {
          const length = fs.readSync(fd, block, 0, block.length, null)
          if (!length) break
          const lines = (carry + decoder.write(block.subarray(0, length))).split('\n')
          carry = lines.pop()
          if (carry.length > MAX_FRAME * 2) throw Error('Oversized saved helper event.')
          for (const line of lines) {
            const event = safeJson(line)
            if (!event || event.s <= through || event.s >= first) continue
            if (event.s !== through + 1) throw Error('Missing saved helper event.')
            through = event.s
            yield event
          }
        }
      } finally {
        fs.closeSync(fd)
      }
      if (through + 1 < first) throw Error('Incomplete helper history. Check the original session before continuing.')
    }
    for (const event of this.memory) if (event.s > through) yield event
  }
  /** A window attaches: what it missed after `from`, the marker, then live. */
  attach(client, from) {
    if (this.client && this.client !== client) this.client.send({ t: 'detached', sid: this.id, why: 'Another Evani.App window attached to this helper.' })
    this.client = client
    this.orphanedAt = 0
    this.layer.newClient()
    const start = from === 'acked' || typeof from !== 'number' ? this.acked : Math.max(0, from)
    this.replaying = true
    try {
      for (const ev of this.eventsAfter(start)) this.send(ev)
    } catch (error) {
      this.replaying = false
      this.detach(client)
      throw error
    }
    // Questions the engine asked that no answer has reached (the window that saw them went away before answering).
    for (const line of this.layer.stillWaiting(start)) client.send({ t: 'ev', sid: this.id, s: 0, k: 'o', d: line })
    this.replaying = false
    client.send({ t: 'replay-done', sid: this.id, s: this.seq })
    this.save()
    return { from: start, seq: this.seq }
  }
  detach(client) {
    if (this.client !== client) return
    this.client = null
    this.orphanedAt = now()
    this.save()
  }
  input(line) {
    // It finished while no window was attached: a new SDK session's initialize is answered here, so it reads the
    // replayed end (its report) without waiting for a process that has gone.
    if (this.state === 'exited' && this.engine === 'claude' && line.includes('"initialize"')) {
      const m = safeJson(line)
      if (m?.type === 'control_request' && m.request?.subtype === 'initialize' && this.client) this.client.send({ t: 'ev', sid: this.id, s: 0, k: 'o', d: JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } }) })
      return
    }
    if (!this.child?.stdin || this.inputEnded || this.state !== 'running') return
    const r = this.layer.fromClient(line)
    if (r.reply && this.client) for (const d of [r.reply].flat()) this.client.send({ t: 'ev', sid: this.id, s: 0, k: 'o', d })
    if (r.forward !== null) this.toEngine(r.forward)
    // The last check asked again is answered: the held initialize goes on once the engine has had a moment to ask
    // another with the old ids (asked again too). Each answer starts the wait again.
    if (r.answered) this.releaseSoon()
  }
  toEngine(text) {
    if (!this.child?.stdin) return
    if (this.sentSoFar && this.spec?.fallback) this.sentSoFar.push(text)
    this.child.stdin.write(`${text}\n`)
  }
  releaseSoon() {
    clearTimeout(this.releaseTimer)
    if (!this.layer.canRelease?.()) return
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = undefined
      if (this.inputEnded || this.state !== 'running') return
      for (const line of this.layer.release()) this.toEngine(line)
    }, RESEND_SETTLE_MS)
    this.releaseTimer.unref?.()
  }
  /** Nobody took it back in time (its orphan time ran out): each step's check still waiting is refused, so no step
   * runs unchecked as it ends (never allowed by default). */
  refuseWaitingChecks() {
    if (this.state !== 'running' || this.inputEnded) return
    for (const line of this.layer.refuseWaiting?.() ?? []) this.toEngine(line)
  }
  endInput() {
    this.inputEnded = true
    try {
      this.child?.stdin?.end()
    } catch {
      // Already closed.
    }
  }
  kill() {
    const pid = this.pid
    if (!pid || this.state !== 'running') return false
    this.stopping = true
    killEngineTree(pid, this.child)
    return true
  }
  // The window acknowledges every event it reads, often many a second. Saving the record on each one rewrote
  // session.json (and its .tmp) hundreds of times a minute per busy helper, and Windows Defender scanned every
  // rewrite (Defender load, 2026-11-09). The count is kept at once in memory (what replays read) and saved at most
  // every ACK_SAVE_MS; any other save, the session closing, or a finished helper's end being read writes it straight away.
  ack(seq) {
    if (typeof seq === 'number' && seq > this.acked) {
      this.acked = Math.min(seq, this.seq)
      // A finished helper's end, read: saved at once (after a restart, an unread end is delivered again).
      if (this.state === 'exited') return this.save()
      this.onChange()
      if (!this.ackSave) {
        this.ackSave = setTimeout(() => this.save(), ACK_SAVE_MS)
        this.ackSave.unref?.()
      }
    }
  }
  close(flush = true) {
    clearTimeout(this.releaseTimer)
    if (this.ackSave) {
      if (flush) this.writeRecord()
      else clearTimeout(this.ackSave)
      this.ackSave = undefined
    }
    try {
      fs.closeSync(this.log)
    } catch {
      // Closed already.
    }
  }
}

// ---- The host ----
export class Host {
  /**
   * @param {{dir: string, version: string, token?: string, endpoint?: string, orphanGraceMs?: number, endedKeepMs?: number, idleExitMs?: number, exit?: (code: number) => void, log?: (line: string) => void}} o
   */
  constructor(o) {
    this.dir = o.dir
    this.version = o.version
    this.token = o.token ?? crypto.randomBytes(32).toString('hex')
    this.endpoint = o.endpoint ?? defaultEndpoint(o.dir)
    this.orphanGraceMs = o.orphanGraceMs ?? ORPHAN_GRACE_MS
    this.endedKeepMs = o.endedKeepMs ?? ENDED_KEEP_MS
    this.idleExitMs = o.idleExitMs ?? IDLE_EXIT_MS
    this.exitFn = o.exit ?? ((code) => process.exit(code))
    this.logFn = o.log ?? (() => {})
    /** @type {Map<string, HostSession>} */
    this.sessions = new Map()
    /** @type {Set<any>} */
    this.clients = new Set()
    this.retiring = false
    this.startedAt = now()
    this.idleSince = now()
    /** @type {net.Server | null} */
    this.server = null
    this.timer = null
    this.stopped = false
    this.relay = new Relay({ waitMs: o.relayWaitMs })
  }
  get hostFile() {
    return path.join(this.dir, 'hosts', `host-${process.pid}.json`)
  }
  info() {
    return { pid: process.pid, version: this.version, protocol: PROTOCOL, endpoint: this.endpoint, startedAt: this.startedAt, retiring: this.retiring }
  }
  writeHostFile() {
    fs.mkdirSync(path.dirname(this.hostFile), { recursive: true })
    const tmp = `${this.hostFile}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ ...this.info(), token: this.token }), { mode: 0o600 })
    fs.renameSync(tmp, this.hostFile)
  }
  async listen() {
    if (process.platform !== 'win32') {
      fs.mkdirSync(path.dirname(this.endpoint), { recursive: true, mode: 0o700 })
      try {
        fs.unlinkSync(this.endpoint)
      } catch {
        // None left over.
      }
    }
    this.server = net.createServer((socket) => this.connection(socket))
    await new Promise((resolve, reject) => {
      this.server?.once('error', reject)
      this.server?.listen(this.endpoint, () => resolve(undefined))
    })
    if (process.platform !== 'win32') fs.chmodSync(this.endpoint, 0o600)
    this.writeHostFile()
    this.timer = setInterval(() => this.tick(), 30_000)
    this.timer.unref?.()
  }
  connection(socket) {
    let authed = false
    const client = {
      socket,
      send: (m) => {
        if (!socket.destroyed) socket.write(`${JSON.stringify(m)}\n`)
      }
    }
    const hello = setTimeout(() => socket.destroy(), HELLO_MS)
    socket.on('error', () => {})
    socket.on('close', () => {
      clearTimeout(hello)
      if (!authed) return
      this.clients.delete(client)
      for (const s of this.sessions.values()) s.detach(client)
      this.relay.park(client)
      this.idleSince = now()
    })
    lines(socket, (line) => {
      const m = safeJson(line)
      if (!authed) {
        if (m?.t !== 'hello' || !tokenMatches(m.token, this.token)) {
          this.logFn('refused a connection without the token')
          socket.destroy()
          return
        }
        authed = true
        clearTimeout(hello)
        this.clients.add(client)
        client.send({ t: 'welcome', host: this.info() })
        return
      }
      if (m?.t === 'in') return void this.sessions.get(String(m.sid))?.input(String(m.d ?? ''))
      if (m?.t === 'req') {
        void this.request(client, m).then(
          (out) => client.send({ t: 'res', id: m.id, ok: true, ...out }),
          (e) => client.send({ t: 'res', id: m.id, ok: false, error: e instanceof Error ? e.message : String(e) })
        )
      }
    })
  }
  async request(client, m) {
    const s = m.sid ? this.sessions.get(String(m.sid)) : undefined
    const need = () => {
      if (!s) throw new Error(`No helper ${m.sid} on this host.`)
      return s
    }
    switch (m.op) {
      case 'ping':
        return { host: this.info() }
      case 'list':
        return { sessions: [...this.sessions.values()].map((x) => x.record()) }
      case 'start': {
        if (this.retiring) throw new Error('This helper host is being replaced by a newer one.')
        const spec = m.session ?? {}
        const id = String(spec.id ?? '')
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error('A helper id is letters, digits, - and _ only.')
        if (this.sessions.has(id)) throw new Error(`Helper ${id} is already on this host.`)
        if (typeof spec.command !== 'string' || !spec.command) throw new Error('No program to start.')
        const session = new HostSession({ dir: this.dir, record: { id, engine: String(spec.engine ?? 'plain'), meta: spec.meta ?? {}, cwd: spec.cwd ?? '' }, onChange: () => this.changed(), log: (l) => this.logFn(l) })
        this.sessions.set(id, session)
        session.attach(client, 0)
        const pid = session.spawn({ command: spec.command, ...(typeof spec.fallback === 'string' && spec.fallback ? { fallback: spec.fallback } : {}), args: Array.isArray(spec.args) ? spec.args.map(String) : [], cwd: spec.cwd, env: spec.env })
        this.logFn(`started ${id} (${session.engine}) as ${pid}`)
        return { pid, sid: id }
      }
      case 'attach': {
        // Hand-back, taking back: logged per helper (tests/helperHandBackLog.test.mjs reads these lines).
        const x = need()
        const r = x.attach(client, m.from)
        this.logFn(`hand-back: ${x.id} taken back by an Evani.App window (state ${x.state}, replayed from event ${r.from} to ${r.seq})`)
        return r
      }
      case 'detach': {
        const x = need()
        const was = x.client === client
        x.detach(client)
        this.logFn(`hand-over: ${x.id} let go by its Evani.App window (${was ? 'now running on the host alone, state ' + x.state : 'it was not attached to this window'}; acknowledged to event ${x.acked})`)
        return {}
      }
      case 'ack':
        need().ack(m.seq)
        return {}
      case 'guard-checked': {
        const x = need()
        if (x.client !== client || x.meta.engine !== 'codex' || !Number.isSafeInteger(m.seq) || m.seq <= 0 || m.seq > x.seq ||
            typeof m.digest !== 'string' || !/^[a-f0-9]{64}$/.test(m.digest)) throw new Error('Invalid worker check.')
        if (!x.checkedEvents.has(m.seq)) x.checkedEvents.set(m.seq, m.digest)
        return {}
      }
      case 'end-input':
        need().endInput()
        return {}
      case 'kill':
        return { killed: need().kill() }
      case 'forget': {
        const x = need()
        if (x.state === 'running') throw new Error('It is still running; stop it first.')
        this.forget(x)
        return {}
      }
      case 'relay-add': {
        if (this.retiring) throw new Error('This helper host is being replaced by a newer one.')
        await this.relay.listen()
        const key = this.relay.add(m.target, m.tokens, client)
        return { key, url: this.relay.url(key) }
      }
      case 'relay-set':
        if (m.sid && (!m.key || need().meta.relays?.guard !== m.key)) throw new Error('Wrong worker guard relay.')
        this.relay.set(String(m.key), m.target, m.tokens, client)
        // The relay can release a waiting request before attach. Those new events need this window's checks.
        return m.sid ? { priorThrough: need().seq } : {}
      case 'relay-drop':
        this.relay.drop(String(m.key))
        return {}
      case 'retire':
        this.retiring = true
        this.writeHostFile()
        this.changed()
        return {}
      default:
        throw new Error(`Unknown request ${m.op}.`)
    }
  }
  forget(s) {
    this.sessions.delete(s.id)
    s.close(false) // its folder goes next: nothing to save
    try {
      fs.rmSync(s.folder, { recursive: true, force: true })
    } catch {
      // Removed later by Evani.App's tidy-up.
    }
    this.changed()
  }
  changed() {
    if (this.sessions.size || this.clients.size) this.idleSince = now()
    if (this.retiring && ![...this.sessions.values()].some((s) => s.state === 'running') && !this.unread()) this.stop(0)
  }
  // Finished helpers whose end no window has read yet.
  unread() {
    return [...this.sessions.values()].some((s) => s.state === 'exited' && s.acked < s.seq)
  }
  tick(at = now()) {
    for (const s of [...this.sessions.values()]) {
      if (s.state === 'running' && !s.client && s.orphanedAt && at - s.orphanedAt > this.orphanGraceMs) {
        this.logFn(`${s.id}: no Evani.App window for ${Math.round(this.orphanGraceMs / 60_000)} min; ending it (its conversation is saved)`)
        s.refuseWaitingChecks()
        s.endInput()
        setTimeout(() => s.kill(), KILL_AFTER_MS).unref?.()
      }
      if (s.state === 'exited' && !s.client && ((s.acked >= s.seq && at - s.endedAt > 60_000) || at - s.endedAt > this.endedKeepMs)) this.forget(s)
    }
    if (!this.sessions.size && !this.clients.size && at - this.idleSince > this.idleExitMs) this.stop(0)
  }
  // The host ends: its helpers end with it (as they would with its process); their saved records let the next Evani.App
  // carry them on from their saved conversations.
  stop(code) {
    if (this.stopped) return
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    try {
      fs.unlinkSync(this.hostFile)
    } catch {
      // Gone already.
    }
    this.server?.close()
    this.relay.close()
    for (const c of this.clients) c.socket.destroy()
    for (const s of this.sessions.values()) {
      s.kill()
      s.close()
    }
    this.exitFn(code)
  }
}

export function tokenMatches(given, token) {
  if (typeof given !== 'string' || given.length !== token.length) return false
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))
}

export function defaultEndpoint(dir) {
  const tag = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  if (process.platform === 'win32') return `\\\\.\\pipe\\evani-helper-host-${tag}`
  // Socket paths are short on macOS (about 100 bytes): a user-only folder under the temp folder.
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u'
  return path.join(os.tmpdir(), `evani-hh-${uid}`, `${tag}.sock`)
}

function arg(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const dir = arg('--dir')
  if (!dir) throw new Error('--dir is required')
  // The host itself stays at normal priority: it is Evani.App's own (it carries every helper's messages), and on a
  // processor with small cores a below-normal program without a window is penned onto them (SAFE-31). Each engine it
  // starts is lowered instead (lowerEngine), so the helpers and all they start still give way to the owner.
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
  const logFile = path.join(dir, 'logs', `host-${process.pid}.log`)
  const log = (line) => {
    try {
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`)
    } catch {
      // No log: carry on.
    }
  }
  const host = new Host({ dir, version: arg('--version') ?? 'dev', log })
  process.on('uncaughtException', (e) => log(`uncaught: ${e?.stack ?? e}`))
  process.on('SIGTERM', () => host.stop(0))
  await host.listen()
  log(`listening (version ${host.version}, protocol ${PROTOCOL})`)
}

if (process.argv.includes('--serve')) main().catch((e) => {
  console.error(e)
  process.exit(1)
})
