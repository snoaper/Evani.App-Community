// Safe live builds in the Evani.dev tab (docs/evani-live-builds.md). No Electron
// here (tested in tests/evani-dev-live.test.mjs); src/main/evaniDevShadow.ts runs
// the hidden copy and src/main/evaniDev.ts wires it to the relay and the page.
//
// When the engine says a build is ready, the visible game doesn't take it yet:
// Evani.App loads that build in a hidden copy of the page first and watches it
// start. Only a clean start lets the visible game swap to it in place (the
// engine's own hot swap). A broken one never reaches the visible game.
//
//   gateScript()     the visible page: holds the engine's "build ready" news until
//                    Evani.App releases it, and pins a fresh load to the last good build
//   probeScript()    the hidden copy: no sockets, sound, mouse lock, fullscreen or
//                    keyboard lock; records every failure signal
//   judgeCheck()     the hidden copy's verdict: clean, failed or keep watching
//   createLiveGate() one check at a time; a newer build cancels the one running

import type { RelayNote } from './evaniDevCore'

// ---- Timing and size of the hidden copy ----

export const CHECK = {
  readyQuietMs: 1500, // after the engine says it started: this long with no errors = clean
  plainQuietMs: 4000, // a page without the engine's start signal: this long after its load
  maxMs: 20_000, // at most this long in all (then clean only if nothing went wrong)
  pollMs: 250,
  width: 480, // a small page: the GPU draws a quarter of a 960x540 game for a few seconds
  height: 270
} as const

// ---- What the engine announces (the contract) ----

export interface Pin {
  build: number
  url: string
}

// A build folder on the engine's own server: "/live-pkg/12/" (no "..", no other host).
export function buildUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 200 || !/^\/[A-Za-z0-9._~\-/]*$/.test(raw) || raw.includes('..') || raw.startsWith('//')) return null
  return raw
}

// The engine's /live/status: the newest build it would load ({build, url}), if it says.
export function pinFromStatus(raw: unknown): Pin | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as { build?: unknown; url?: unknown }
  const url = buildUrl(s.url)
  return typeof s.build === 'number' && Number.isInteger(s.build) && s.build > 0 && url ? { build: s.build, url } : null
}

// What a relay note asks to check: a new build, or new page files (the page reloads itself
// for those, keeping your place). Null for anything else.
export type LiveTarget = { kind: 'build'; build: number; url: string | null } | { kind: 'page' }

export function liveTargetOf(note: RelayNote): LiveTarget | null {
  if (note.type !== 'status') return null
  if (note.state === 'built' && note.build !== undefined) return { kind: 'build', build: note.build, url: note.url ?? null }
  if (note.state === 'page_changed') return { kind: 'page' }
  return null
}

// The keys the visible page's gate holds messages under.
export const buildKey = (n: number): string => `build:${n}`
export const PAGE_KEY = 'page'

// ---- One check at a time ----

export type GateAction =
  | { type: 'start'; id: string; pin: Pin | null; build: number | null; keys: string[] }
  | { type: 'cancel'; id: string }
  | { type: 'release'; keys: string[]; approved: Pin | null; build: number | null }
  | { type: 'drop'; keys: string[]; build: number | null; error: string }

export type CheckVerdict = { ok: true; why: 'ready' | 'quiet' | 'timeout' } | { ok: false; error: string }

// Everything announced since the last verdict is checked together: the newest build (pinned)
// and new page files. A newer announcement cancels the running check and starts one that
// covers it all; a clean check releases it all, a failed one drops it all.
export function createLiveGate(o: { newId: () => string }) {
  let approved: Pin | null = null
  const rejected = new Set<number>()
  let pending: { build: { build: number; url: string | null } | null; page: boolean } = { build: null, page: false }
  let running: string | null = null

  const keys = (): string[] => [...(pending.build ? [buildKey(pending.build.build)] : []), ...(pending.page ? [PAGE_KEY] : [])]

  return {
    get approved(): Pin | null {
      return approved
    },
    get running(): string | null {
      return running
    },
    // What the visible page loaded first (the engine's newest build when the tab opened).
    seed(pin: Pin | null): void {
      if (pin && !approved) approved = pin
    },
    announce(t: LiveTarget): GateAction[] {
      if (t.kind === 'build') {
        if (approved && t.build <= approved.build) return [] // old news
        if (rejected.has(t.build)) return []
        if (pending.build && t.build < pending.build.build) return [] // older than what's being checked
        if (pending.build?.build === t.build && running) return [] // the same news twice
        pending.build = { build: t.build, url: t.url }
      } else {
        if (pending.page && running) return []
        pending.page = true
      }
      const acts: GateAction[] = []
      if (running) acts.push({ type: 'cancel', id: running })
      running = o.newId()
      const b = pending.build
      const pin = b && b.url ? { build: b.build, url: b.url } : approved
      acts.push({ type: 'start', id: running, pin, build: b?.build ?? null, keys: keys() })
      return acts
    },
    verdict(id: string, v: CheckVerdict): GateAction[] {
      if (!running || id !== running) return [] // cancelled: a newer check took over
      running = null
      const k = keys()
      const b = pending.build
      pending = { build: null, page: false }
      if (v.ok) {
        if (b?.url) approved = { build: b.build, url: b.url }
        return [{ type: 'release', keys: k, approved, build: b?.build ?? null }]
      }
      if (b) rejected.add(b.build)
      return [{ type: 'drop', keys: k, build: b?.build ?? null, error: v.error }]
    },
    // The engine went away or moved: forget what was waiting.
    reset(): GateAction[] {
      const acts: GateAction[] = running ? [{ type: 'cancel', id: running }] : []
      running = null
      pending = { build: null, page: false }
      approved = null
      rejected.clear()
      return acts
    }
  }
}

// ---- The hidden copy's report and verdict ----

export interface ProbeSnapshot {
  errors: string[]
  engine: 'none' | 'starting' | 'started' // window.__engine: absent, started false, started true
  engineError: string | null // window.__engine.error
  overlay: string | null // the engine's own error text on the page
  startedAgoMs: number | null
  loadedAgoMs: number | null
  frames: number // animation frames drawn (shows the copy really ran)
}

const text = (x: unknown, n = 600): string | null => (typeof x === 'string' && x.trim() ? x.replace(/\s+/g, ' ').trim().slice(0, n) : null)
const ms = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null)

// The page's report, cleaned (it is a string of JSON from the page: anything else is no report).
export function parseProbe(raw: unknown): ProbeSnapshot | null {
  if (typeof raw !== 'string' || raw.length > 50_000) return null
  let p: Record<string, unknown>
  try {
    p = JSON.parse(raw)
  } catch {
    return null
  }
  if (!p || typeof p !== 'object') return null
  const errors = Array.isArray(p.errors) ? p.errors.map((e) => text(e)).filter((e): e is string => !!e).slice(0, 10) : []
  const engine = p.engine === 'started' || p.engine === 'starting' ? p.engine : 'none'
  return {
    errors,
    engine,
    engineError: text(p.engineError),
    overlay: text(p.overlay),
    startedAgoMs: ms(p.startedAgoMs),
    loadedAgoMs: ms(p.loadedAgoMs),
    frames: typeof p.frames === 'number' && Number.isInteger(p.frames) && p.frames >= 0 ? p.frames : 0
  }
}

// Clean, failed, or null (keep watching). Any failure signal fails at once. The engine's
// start signal plus a quiet moment is clean; a page without that signal is clean once it
// has been loaded and quiet a while; at the end, clean only if nothing went wrong.
export function judgeCheck(s: ProbeSnapshot | null, o: { elapsedMs: number; loadFailed?: string | null; crashed?: boolean }, t: { readyQuietMs: number; plainQuietMs: number; maxMs: number } = CHECK): CheckVerdict | null {
  if (o.crashed) return { ok: false, error: 'The page crashed while the new build started.' }
  if (o.loadFailed) return { ok: false, error: `The page didn’t load (${o.loadFailed}).` }
  if (s) {
    const bad = s.engineError ?? s.errors[0] ?? s.overlay
    if (bad) return { ok: false, error: bad }
    if (s.engine === 'started' && s.startedAgoMs !== null && s.startedAgoMs >= t.readyQuietMs) return { ok: true, why: 'ready' }
    if (s.engine === 'none' && s.loadedAgoMs !== null && s.loadedAgoMs >= t.plainQuietMs) return { ok: true, why: 'quiet' }
  }
  if (o.elapsedMs >= t.maxMs) return s ? { ok: true, why: 'timeout' } : { ok: false, error: 'Evani.App couldn’t check this build: the test copy of the page never answered.' }
  return null
}

// ---- The page scripts (run in the page's own world, before its scripts) ----

// The engine's own error text on screen (its overlay or HUD).
export const OVERLAY_PATTERN = /failed to build|error while parsing wgsl|panicked at|RuntimeError: unreachable/i
// console.error lines that mean the build is broken (other console noise doesn't count).
export const CONSOLE_PATTERN = /failed to build|failed to start|error while parsing|wgsl|shader|panicked|validation error|compilation (error|failed)|uncaught|RuntimeError|unreachable/i

const pinJs = (pin: Pin | null): string => (pin ? JSON.stringify({ build: pin.build, url: pin.url }) : 'null')

// /live/status, as the page sees it: never newer than the pinned build.
const statusPinJs = `
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (input, init) {
      const p = nativeFetch.apply(this, arguments);
      let u = null;
      try { u = new URL(typeof input === 'string' ? input : (input && input.url) || String(input), location.href); } catch (e) {}
      if (!u || u.origin !== location.origin || u.pathname !== '/live/status' || !pin) return p;
      return p.then(async (r) => {
        try {
          const j = await r.clone().json();
          if (j && typeof j === 'object' && Number.isInteger(j.build) && j.build > pin.build) {
            j.build = pin.build; j.url = pin.url;
            return new Response(JSON.stringify(j), { status: r.status, statusText: r.statusText, headers: r.headers });
          }
        } catch (e) {}
        return r;
      });
    };
  }`

// The visible page: build news waits until Evani.App has checked it.
export function gateScript(approved: Pin | null): string {
  return `(() => {
  if (window.__evaniLiveGate) return;
  let pin = ${pinJs(approved)};
  ${statusPinJs}
  const held = new Map();
  const passed = new WeakSet();
  let lastSocket = null;
  const NativeWS = window.WebSocket;
  if (typeof NativeWS !== 'function') return;
  const deliver = (ws, data) => {
    const e = new MessageEvent('message', { data });
    passed.add(e);
    ws.dispatchEvent(e);
  };
  const keyOf = (m) => (m.type === 'live_status' && m.state === 'built' && Number.isInteger(m.build) ? 'build:' + m.build : m.type === 'live_status' && m.state === 'page_changed' ? 'page' : null);
  function onMessage(ev) {
    if (passed.has(ev) || typeof ev.data !== 'string' || ev.data.length > 200000 || ev.data.indexOf('"live_') < 0) return;
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    lastSocket = this;
    if (m.type === 'live_hello' && pin && Number.isInteger(m.build) && m.build > pin.build) {
      ev.stopImmediatePropagation();
      deliver(this, JSON.stringify(Object.assign({}, m, { build: pin.build, url: pin.url })));
      return;
    }
    const k = keyOf(m);
    if (!k) return;
    if (k !== 'page' && pin && m.build <= pin.build) return;
    ev.stopImmediatePropagation();
    held.set(k, { ws: this, data: ev.data, build: k === 'page' ? 0 : m.build });
  }
  class WebSocket extends NativeWS {
    constructor(...args) {
      super(...args);
      NativeWS.prototype.addEventListener.call(this, 'message', onMessage);
    }
  }
  window.WebSocket = WebSocket;
  const api = {
    release(keys, approved) {
      if (approved && Number.isInteger(approved.build) && typeof approved.url === 'string') pin = { build: approved.build, url: approved.url };
      const page = keys.indexOf('page') >= 0 ? held.get('page') : null;
      let best = null;
      for (const k of keys) { const h = k !== 'page' ? held.get(k) : null; if (h && (!best || h.build > best.build)) best = h; }
      for (const [k, h] of [...held]) if (keys.indexOf(k) >= 0 || (pin && k !== 'page' && h.build <= pin.build)) held.delete(k);
      if (page) deliver(page.ws, page.data);
      else if (best) deliver(best.ws, best.data);
      return true;
    },
    drop(keys, message) {
      for (const k of keys) held.delete(k);
      if (lastSocket && message) deliver(lastSocket, JSON.stringify({ type: 'live_status', state: 'error', kind: 'check', message: String(message).slice(0, 600) }));
      return true;
    },
    held: () => [...held.keys()]
  };
  Object.defineProperty(window, '__evaniLiveGate', { value: Object.freeze(api), writable: false, configurable: false, enumerable: false });
})();`
}

// The hidden copy: muted, no sockets, no mouse lock, fullscreen, keyboard lock or dialogs;
// every failure signal written down for Evani.App to read (window.__evaniLiveCheck()).
export function probeScript(pin: Pin | null): string {
  return `(() => {
  if (window.__evaniLiveCheck) return;
  let pin = ${pinJs(pin)};
  ${statusPinJs}
  const OVERLAY = ${OVERLAY_PATTERN.toString()};
  const CONSOLE = ${CONSOLE_PATTERN.toString()};
  const S = { errors: [], engine: 'none', engineError: null, overlay: null, startedAt: null, loadedAt: null, frames: 0 };
  const cut = (x) => String(x == null ? '' : x).replace(/\\s+/g, ' ').trim().slice(0, 600);
  const add = (what) => { const t = cut(what); if (t && S.errors.length < 10 && S.errors.indexOf(t) < 0) S.errors.push(t); };
  const say = (x) => { if (x && typeof x === 'object' && typeof x.message === 'string') return x.message || String(x); if (typeof x === 'string') return x; try { return JSON.stringify(x); } catch (e) { return String(x); } };
  const quiet = () => Promise.resolve();
  try {
    Element.prototype.requestPointerLock = quiet;
    Element.prototype.requestFullscreen = quiet;
    if (navigator.keyboard) navigator.keyboard.lock = quiet;
    window.alert = () => {}; window.confirm = () => false; window.prompt = () => null; window.print = () => {};
  } catch (e) {}
  // No sound.
  try {
    for (const name of ['AudioContext', 'webkitAudioContext']) {
      const AC = window[name];
      if (typeof AC !== 'function') continue;
      AC.prototype.resume = quiet;
      window[name] = class extends AC { constructor(...a) { super(...a); try { AC.prototype.suspend.call(this); } catch (e) {} } };
    }
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { this.muted = true; return play.apply(this, arguments); };
  } catch (e) {}
  // No sockets: the hidden copy never talks to the engine's relay (no chat, no commands, no second page).
  class WebSocket extends EventTarget {
    constructor(url) { super(); this.url = String(url); this.readyState = 0; this.protocol = ''; this.extensions = ''; this.bufferedAmount = 0; this.binaryType = 'blob'; this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null; }
    send() {}
    close() { this.readyState = 3; }
  }
  WebSocket.CONNECTING = 0; WebSocket.OPEN = 1; WebSocket.CLOSING = 2; WebSocket.CLOSED = 3;
  window.WebSocket = WebSocket;
  // Failure signals.
  addEventListener('error', (e) => { if (e instanceof ErrorEvent) add(e.message || say(e.error)); }, true);
  addEventListener('unhandledrejection', (e) => add('Unhandled: ' + say(e.reason && e.reason.message ? e.reason.message : e.reason)));
  const ce = console.error;
  console.error = function () { const t = Array.prototype.map.call(arguments, say).join(' '); if (CONSOLE.test(t)) add(t); return ce.apply(this, arguments); };
  try {
    const A = window.GPUAdapter && GPUAdapter.prototype;
    if (A && A.requestDevice) {
      const rd = A.requestDevice;
      A.requestDevice = function () {
        return rd.apply(this, arguments).then((d) => {
          try {
            d.addEventListener('uncapturederror', (e) => add('WebGPU: ' + (e.error && e.error.message ? e.error.message : 'error')));
            if (d.lost && d.lost.then) d.lost.then((i) => { if (i && i.reason !== 'destroyed') add('WebGPU device lost: ' + (i.message || '')); });
          } catch (e) {}
          return d;
        });
      };
    }
    const D = window.GPUDevice && GPUDevice.prototype;
    if (D && D.createShaderModule) {
      const cs = D.createShaderModule;
      D.createShaderModule = function (desc) {
        const m = cs.apply(this, arguments);
        try {
          if (m && m.getCompilationInfo) m.getCompilationInfo().then((info) => {
            for (const msg of (info && info.messages) || []) if (msg.type === 'error') add('WGSL' + (desc && desc.label ? ' (' + desc.label + ')' : '') + ': ' + msg.message + (msg.lineNum ? ' at ' + msg.lineNum + ':' + msg.linePos : ''));
          }, () => {});
        } catch (e) {}
        return m;
      };
    }
  } catch (e) {}
  for (const C of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!C) continue;
    const p = C.prototype, cs = p.compileShader, lp = p.linkProgram;
    p.compileShader = function (sh) { cs.call(this, sh); try { if (!this.isContextLost() && !this.getShaderParameter(sh, this.COMPILE_STATUS)) add('WebGL shader: ' + this.getShaderInfoLog(sh)); } catch (e) {} };
    p.linkProgram = function (pr) { lp.call(this, pr); try { if (!this.isContextLost() && !this.getProgramParameter(pr, this.LINK_STATUS)) add('WebGL program: ' + this.getProgramInfoLog(pr)); } catch (e) {} };
  }
  // The engine's own signals: window.__engine = { started, error }, and its error text on screen.
  const tick = () => {
    const e = window.__engine;
    if (e && typeof e === 'object') {
      S.engine = e.started === true ? 'started' : 'starting';
      if (e.error && !S.engineError) S.engineError = cut(say(e.error));
      if (e.started === true && S.startedAt === null) S.startedAt = performance.now();
    }
    if (!S.overlay && document.body) {
      const t = (document.body.innerText || '').slice(0, 20000);
      const m = OVERLAY.exec(t);
      if (m) { const line = t.split('\\n').find((l) => OVERLAY.test(l)); S.overlay = cut(line || m[0]); }
    }
  };
  setInterval(tick, 200);
  const frame = () => { S.frames++; requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
  addEventListener('load', () => { S.loadedAt = performance.now(); });
  Object.defineProperty(window, '__evaniLiveCheck', {
    value: () => {
      tick();
      const now = performance.now();
      return JSON.stringify({ errors: S.errors, engine: S.engine, engineError: S.engineError, overlay: S.overlay, startedAgoMs: S.startedAt === null ? null : now - S.startedAt, loadedAgoMs: S.loadedAt === null ? null : now - S.loadedAt, frames: S.frames });
    },
    writable: false, configurable: false, enumerable: false
  });
})();`
}

// Read in the hidden copy's own world.
export const READ_PROBE = `typeof window.__evaniLiveCheck === 'function' ? window.__evaniLiveCheck() : null`

// The visible page's gate, from Evani.App.
export const releaseCall = (keys: string[], approved: Pin | null): string => `window.__evaniLiveGate ? window.__evaniLiveGate.release(${JSON.stringify(keys)}, ${pinJs(approved)}) : false`
export const dropCall = (keys: string[], message: string): string => `window.__evaniLiveGate ? window.__evaniLiveGate.drop(${JSON.stringify(keys)}, ${JSON.stringify(message)}) : false`

// ---- Words for the toolbar ----

export const checkingNote = (build: number | null): string => (build !== null ? `Checking build ${build} in a hidden copy before it goes in…` : 'Checking the changed page in a hidden copy before it goes in…')
export const passedNote = (build: number | null): string => (build !== null ? `Build ${build} passed the check: swapping it in.` : 'The changed page passed the check: loading it (your place is kept).')
export const failedText = (build: number | null, error: string): string => `${build !== null ? `Build ${build}` : 'The changed page'} failed when it started: ${error}`.slice(0, 600)
export const pageDropText = (build: number | null, error: string): string => `${build !== null ? `Build ${build}` : 'The page change'} didn’t pass Evani.App’s check, so the game keeps running the last good build: ${error}`
