// Web views: Electron's WebContentsView, BaseWindow, second BrowserWindows,
// their webContents and sessions (bridge/shim/views.cjs), and the app's
// schemes for the main page (bridge/shim/protocol.cjs). Windows' raw WebView2
// work is in wv2.rs; this is the link's side of it.
//
// Owner: the web views worker (DECISIONS.md S8). The contract:
//   PREFIX      the ops this module answers ("view.<name>")
//   plugins()   the Tauri plugins it needs (main.rs calls it on the builder)
//   setup()     runs once in Tauri's setup, before the sidecar starts
//   call()      one call from the sidecar, on the link's apply thread (router.rs)
//
// Ops (args -> value), all on the UI thread unless marked:
//   info                                   -> {version}
//   create {partition, parent, bounds, visible, keepAlive, background, userAgent, preload, fill} -> {id}
//   load {id, url, method?, headers?, body?}       (resolves once started)
//   exec {id, code} / exec-isolated {id, code}     -> the value (promises awaited)
//   capture {id}                           -> PNG bytes
//   bounds {id, bounds} visible {id, visible, keepAlive} raise {id} focus {id} close {id}
//   history {id, action: back|forward|reload|stop}  zoom {id, factor}
//   user-agent {id, value}  background {id, color}  crash {id}  state {id}
//   cdp {id, method, params} -> result     cdp-events {id, names}
//   send {id, channel, args}  ipc-reply {id, rid, ok, value|error}   (to the preload)
//   clear-data {partition}  cookies {partition, action, ...}
//   protocol-respond {rid, status, headers, body}           (any thread)
//   window-create {wid, ...} -> {wid}  window-op {wid, op, value} (apply thread)
//
// Asks (the sidecar decides; no answer refuses): view.navigate (synchronous,
// on the UI thread, as Electron's will-navigate; {main: true, frameChain,
// initiator} for a frame in the main page), view.permission,
// view.new-window, view.download (each from its own thread).
// Notes: view.event {id, name, args}, view.ipc, view.cdp-event,
// view.window-event, view.protocol-request.

#[cfg(not(windows))]
use std::sync::Arc;

use serde_json::Value;
use tauri::{Builder, Wry};
#[cfg(not(windows))]
use tauri::AppHandle;

#[cfg(not(windows))]
use crate::link::Reply;
#[cfg(not(windows))]
use crate::shell::Shell;

pub const PREFIX: &str = "view.";

pub fn plugins(b: Builder<Wry>) -> Builder<Wry> {
    b
}

#[cfg(windows)]
pub use imp::{app_page_added, call, forget_main_environment, main_environment, main_page_added, renew_environment, rescue_views, setup};

/// Evani.App's own extra windows (window.rs create_app_window, "app-<n>": pop-outs) as a view's window: wid
/// APP_WID_BASE + n (bridge/shim/window.cjs AppWindow). window-create's own windows count up from 2, far below.
pub const APP_WID_BASE: u64 = 1_000_000_000_000;

/// The pop-out window's label for a view's window id, if it is one ("app-<n>", n of up to six digits).
pub fn app_label_of_wid(wid: u64) -> Option<String> {
    let n = wid.checked_sub(APP_WID_BASE)?;
    (1..=999_999).contains(&n).then(|| format!("app-{n}"))
}

/// A pop-out window's view id from its label (the inverse of app_label_of_wid).
pub fn wid_of_app_label(label: &str) -> Option<u64> {
    let n: u64 = label.strip_prefix("app-")?.parse().ok()?;
    (1..=999_999).contains(&n).then_some(APP_WID_BASE + n)
}

/// The main window is 0 or 1.
fn same_window(a: u64, b: u64) -> bool {
    a.max(1) == b.max(1)
}

/// Window `closing` is going: does this view (in `window`, made in `home`) go back home instead of closing with
/// it? Only a page that was moved into it from elsewhere (a popped-out Browser tab's): its own pages close with it.
pub fn goes_home(window: u64, home: u64, closing: u64) -> bool {
    same_window(window, closing) && !same_window(home, closing)
}

#[cfg(not(windows))]
pub fn setup(_app: &AppHandle, _shell: &Arc<Shell>) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
pub fn main_page_added(_app: &AppHandle, _shell: &Arc<Shell>) {}

#[cfg(not(windows))]
pub fn rescue_views(_app: &AppHandle, _shell: &Arc<Shell>, _wid: u64) {}

#[cfg(not(windows))]
pub fn app_page_added(_app: &AppHandle, _shell: &Arc<Shell>, _label: &str) {}

/// Only Windows' WebView2 reports its browser ending (native/page.rs).
#[cfg(not(windows))]
pub fn renew_environment(_app: &AppHandle, _shell: &Arc<Shell>, done: impl FnOnce(Result<(), String>) + Send + 'static) {
    done(Err("a new web view environment is only made on Windows".into()));
}

#[cfg(not(windows))]
pub fn call(_app: &AppHandle, _shell: &Arc<Shell>, name: &str, _args: Value, reply: Reply) {
    // macOS and Linux web views are a later stage (DECISIONS.md).
    reply.err(crate::router::not_available(PREFIX, name));
}

/// The guest preloads that exist, and the one thing each may say (S2: guest
/// messages never reach the main allow-list; everything else is refused).
pub fn guest_may(preload: &str, kind: &str, channel: &str) -> bool {
    matches!((preload, kind, channel), ("browserGuest", "send", "vibedeck-browser:event") | ("evaniSiteGuest", "invoke", "evaniSite:bridge"))
}

/// A preload's name as a file name: letters and digits only.
pub fn preload_name(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    (!s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric())).then(|| s.to_string())
}

/// The address a decision is remembered under: no fragment (a document's
/// request never has one).
pub fn decision_key(url: &str) -> String {
    url.split('#').next().unwrap_or("").to_string()
}

/// Matches LINK_BASE in src/main/mail.ts. This local address carries a link event and has no document to load.
#[cfg(any(windows, test))]
fn is_mail_link(url: &str) -> bool {
    url.starts_with("http://127.0.0.1:9/vibedeck-mail-link?u=")
}

/// The app's own load and the navigation that starts from it: the same page,
/// allowing for a trailing slash and the scheme and host's case.
pub fn same_page(a: &str, b: &str) -> bool {
    let n = |u: &str| {
        let u = decision_key(u);
        let u = u.strip_suffix('/').unwrap_or(&u).to_string();
        u.to_ascii_lowercase()
    };
    n(a) == n(b)
}

/// The JS for a guest's preload, in its isolated world: Electron's
/// require('electron') for a sandboxed preload (ipcRenderer, contextBridge),
/// talking to the shell through `__evaniWire` (wv2::isolated_world). `nonce`
/// names the events between this world and the main world's stub.
pub fn preload_script(code: &str, nonce: &str) -> String {
    PRELOAD_WRAPPER.replace("__NONCE__", nonce).replace("/*__CODE__*/", code)
}

/// The main world's half of contextBridge.exposeInMainWorld.
pub fn main_world_stub(nonce: &str) -> String {
    MAIN_WORLD_STUB.replace("__NONCE__", nonce)
}

const PRELOAD_WRAPPER: &str = r#"(() => {
  const wire = globalThis.__evaniWire
  const N = '__NONCE__'
  const doc = document
  const post = (m) => {
    try { wire(JSON.stringify(m)) } catch (e) { console.error('[preload]', e) }
  }
  const listeners = new Map()
  const pending = new Map()
  let nextRid = 0
  const add = (channel, fn, once) => {
    if (typeof fn !== 'function') return
    channel = String(channel)
    if (!listeners.has(channel)) listeners.set(channel, new Set())
    listeners.get(channel).add({ fn, once })
  }
  const ipcRenderer = {
    send: (channel, ...args) => post({ t: 'send', channel: String(channel), args }),
    invoke: (channel, ...args) =>
      new Promise((resolve, reject) => {
        const rid = ++nextRid
        pending.set(rid, { resolve, reject })
        post({ t: 'invoke', channel: String(channel), args, rid })
      }),
    sendSync: () => {
      throw new Error('ipcRenderer.sendSync is not available here')
    },
    sendToHost: () => {},
    postMessage: () => {},
    on(channel, fn) { add(channel, fn, false); return ipcRenderer },
    once(channel, fn) { add(channel, fn, true); return ipcRenderer },
    addListener(channel, fn) { add(channel, fn, false); return ipcRenderer },
    off(channel, fn) {
      const set = listeners.get(String(channel))
      if (set) for (const l of [...set]) if (l.fn === fn) set.delete(l)
      return ipcRenderer
    },
    removeListener(channel, fn) { return ipcRenderer.off(channel, fn) },
    removeAllListeners(channel) {
      if (channel === undefined) listeners.clear()
      else listeners.delete(String(channel))
      return ipcRenderer
    },
    listenerCount: (channel) => listeners.get(String(channel))?.size ?? 0
  }
  Object.defineProperty(globalThis, '__evaniGuestEmit', {
    value: (channel, json) => {
      let args
      try { args = JSON.parse(json) } catch { return }
      if (!Array.isArray(args)) args = [args]
      const set = listeners.get(String(channel))
      if (!set) return
      for (const l of [...set]) {
        if (l.once) set.delete(l)
        try { l.fn({ sender: ipcRenderer, senderId: 0, ports: [] }, ...args) } catch (e) { console.error('[preload]', e) }
      }
    }
  })
  Object.defineProperty(globalThis, '__evaniGuestReply', {
    value: (rid, ok, json) => {
      const p = pending.get(rid)
      if (!p) return
      pending.delete(rid)
      let v
      try { v = JSON.parse(json) } catch { v = undefined }
      if (ok) p.resolve(v)
      else p.reject(new Error(typeof v === 'string' ? v : 'refused'))
    }
  })

  // contextBridge.exposeInMainWorld: the API stays here; the main world's stub
  // gets its shape and calls back by name and key (CustomEvents on document).
  const exposed = new Map()
  const fire = (m) => {
    try { doc.dispatchEvent(new CustomEvent('evani-m-' + N, { detail: JSON.stringify(m) })) } catch (e) { console.error('[preload]', e) }
  }
  const describe = (name, api) => {
    const fns = []
    const values = {}
    const walk = (o, at, depth) => {
      if (typeof o === 'function') return void fns.push(at)
      if (o === null || typeof o !== 'object' || Array.isArray(o) || depth > 4) return void (values[at] = o)
      for (const k of Object.keys(o)) walk(o[k], at ? at + '.' + k : k, depth + 1)
    }
    walk(api, '', 0)
    return { t: 'expose', name, fns, values }
  }
  const lookup = (api, key) => {
    if (!key) return api
    let o = api
    for (const k of key.split('.')) {
      if (o === null || (typeof o !== 'object' && typeof o !== 'function') || !Object.prototype.hasOwnProperty.call(o, k)) return undefined
      o = o[k]
    }
    return o
  }
  const contextBridge = {
    exposeInMainWorld(name, api) {
      name = String(name)
      if (exposed.has(name)) throw new Error('Cannot bind an API on top of an existing property on the window object')
      exposed.set(name, api)
      fire(describe(name, api))
    },
    exposeInIsolatedWorld() {}
  }
  doc.addEventListener('evani-x-' + N, (e) => {
    let m
    try { m = JSON.parse(e.detail) } catch { return }
    if (!m || typeof m !== 'object') return
    if (m.t === 'hello') {
      for (const [name, api] of exposed) fire(describe(name, api))
      return
    }
    if (m.t !== 'call' || !exposed.has(m.name)) return
    const shape = describe(m.name, exposed.get(m.name))
    const fn = shape.fns.includes(m.key) ? lookup(exposed.get(m.name), m.key) : undefined
    const cid = m.cid
    if (typeof fn !== 'function') return fire({ t: 'reply', cid, ok: false, error: 'no such function' })
    Promise.resolve()
      .then(() => fn(...(Array.isArray(m.args) ? m.args : [])))
      .then(
        (value) => fire({ t: 'reply', cid, ok: true, value: value === undefined ? null : value }),
        (err) => fire({ t: 'reply', cid, ok: false, error: String(err?.message ?? err) })
      )
  })

  const electron = {
    ipcRenderer,
    contextBridge,
    webFrame: { setZoomFactor() {}, getZoomFactor: () => 1, setVisualZoomLevelLimits() {} },
    webUtils: { getPathForFile: () => '' }
  }
  const module = { exports: {} }
  const require = (n) => {
    if (n === 'electron' || n === 'electron/renderer') return electron
    throw new Error("Cannot find module '" + n + "'")
  }
  const process = { env: {}, platform: 'win32', versions: {}, type: 'renderer', contextIsolated: true, sandboxed: true }
  ;(function (require, module, exports, process, __filename, __dirname) {
/*__CODE__*/
  })(require, module, module.exports, process, '', '')
})()
"#;

const MAIN_WORLD_STUB: &str = r#"(() => {
  if (window !== window.top) return
  const N = '__NONCE__'
  const d = document
  const dispatch = EventTarget.prototype.dispatchEvent
  const listen = EventTarget.prototype.addEventListener
  const CE = CustomEvent
  const parse = JSON.parse
  const stringify = JSON.stringify
  const define = Object.defineProperty
  const freeze = Object.freeze
  const entries = Object.entries
  const P = Promise
  const pending = new Map()
  const pset = Map.prototype.set
  const pget = Map.prototype.get
  const pdel = Map.prototype.delete
  let next = 0
  const fire = (m) => dispatch.call(d, new CE('evani-x-' + N, { detail: stringify(m) }))
  const deepFreeze = (o) => {
    if (o && typeof o === 'object') {
      for (const k of Object.keys(o)) deepFreeze(o[k])
      freeze(o)
    }
    return o
  }
  const put = (root, key, v) => {
    const parts = key.split('.')
    let o = root
    for (let i = 0; i < parts.length - 1; i++) {
      if (!o[parts[i]] || typeof o[parts[i]] !== 'object') o[parts[i]] = {}
      o = o[parts[i]]
    }
    o[parts[parts.length - 1]] = v
  }
  const build = (m) => {
    const call = (key) =>
      function (...args) {
        return new P((res, rej) => {
          const cid = ++next
          pset.call(pending, cid, [res, rej])
          fire({ t: 'call', name: m.name, key, args, cid })
        })
      }
    const fns = Array.isArray(m.fns) ? m.fns : []
    const root = fns.includes('') ? call('') : {}
    for (const [k, v] of entries(m.values || {})) if (k) put(root, k, v)
    for (const k of fns) if (k) put(root, k, call(k))
    try {
      define(window, m.name, { value: deepFreeze(root), enumerable: true, configurable: false, writable: false })
    } catch {}
  }
  listen.call(d, 'evani-m-' + N, (e) => {
    let m
    try { m = parse(e.detail) } catch { return }
    if (!m || typeof m !== 'object') return
    if (m.t === 'expose' && typeof m.name === 'string' && !(m.name in window)) build(m)
    else if (m.t === 'reply') {
      const p = pget.call(pending, m.cid)
      if (!p) return
      pdel.call(pending, m.cid)
      if (m.ok) p[0](m.value)
      else p[1](new Error(String(m.error)))
    }
  })
  fire({ t: 'hello' })
})()
"#;

#[cfg(windows)]
mod imp {
    use std::collections::{HashMap, HashSet};
    use std::hash::{BuildHasher, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, LazyLock, Mutex, OnceLock};
    use std::time::{Duration, Instant};

    use serde_json::{json, Value};
    use tauri::{AppHandle, Manager, WindowEvent};

    use super::{decision_key, guest_may, main_world_stub, preload_name, preload_script, same_page};
    use crate::link::{self, Reply, Waited};
    use crate::shell::Shell;
    use crate::window::{self, MAIN};
    use crate::wv2::{self, Download, EnvSpec, GuestSpec, Hooks, ICoreWebView2, ICoreWebView2Environment, Later, NewWindow, Response};
    use crate::offscreen;

    /// will-navigate is synchronous in Electron: the page waits this long at most.
    const NAV_ASK: Duration = Duration::from_secs(3);
    const ASK: Duration = Duration::from_secs(10);
    /// A popup's answer includes making its window and page.
    const POPUP_ASK: Duration = Duration::from_secs(15);
    const DECISION_TTL: Duration = Duration::from_secs(10);
    const PROTOCOL_TTL: Duration = Duration::from_secs(60);
    /// A guest message bigger than this is dropped.
    const MAX_MESSAGE: usize = 1 << 20;

    // ---- Frame decisions that never hold the UI thread (10 Dec 2026) ----
    // The owner's window froze for seconds while switching screens: every frame that
    // started loading (a custom tab, an in-chat viewer, mail, a Browser tab page's
    // frames) made the UI thread wait for the sidecar's answer, up to NAV_ASK, and the
    // sidecar is often busy for seconds while helpers work. Now an http(s) frame goes on
    // at once and its document's request waits for the answer (wv2.rs holds it, a
    // refusal answers 204 so the frame keeps its document, as a cancel does); another
    // frame waits NAV_UI_BUDGET at most. A main frame's own navigation still asks as before.

    /// The most the UI thread waits for a frame's answer that has no document
    /// request to hold (an app-scheme, data or blob frame).
    const NAV_UI_BUDGET: Duration = Duration::from_millis(25);
    /// A frame's answer that comes later: waited for this long on a worker thread
    /// (then refused, as an unanswered ask always was).
    const NAV_LATE: Duration = Duration::from_secs(10);

    fn is_http(url: &str) -> bool {
        url.split(':').next().is_some_and(|s| s.eq_ignore_ascii_case("http") || s.eq_ignore_ascii_case("https"))
    }

    enum Soon {
        Now(bool),
        Later(link::PendingAsk),
    }

    /// view.navigate, waiting at most `budget` on this (the UI) thread.
    fn navigate_soon(shell: &Shell, args: Value, budget: Duration) -> Soon {
        let Some(p) = shell.link.ask_start("view.navigate", args) else { return Soon::Now(false) };
        match shell.link.ask_wait(&p, budget) {
            Waited::Answer(v) => {
                shell.link.ask_end(p);
                Soon::Now(v["allow"] == json!(true))
            }
            Waited::Gone => {
                shell.link.ask_end(p);
                Soon::Now(false)
            }
            Waited::Pending => Soon::Later(p),
        }
    }

    /// The rest of a view.navigate ask, on a worker thread: refused without an answer in NAV_LATE.
    fn navigate_finish(shell: &Shell, p: link::PendingAsk) -> bool {
        let w = shell.link.ask_wait(&p, NAV_LATE);
        let kind = p.kind.clone();
        shell.link.ask_end(p);
        match w {
            Waited::Answer(v) => v["allow"] == json!(true),
            _ => {
                if shell.link.is_up() {
                    eprintln!("[shell] ask '{kind}' had no answer in {} ms", NAV_LATE.as_millis());
                }
                false
            }
        }
    }

    /// Guest document requests waiting for a frame's answer on its way, by (guest, decision key).
    static INFLIGHT: LazyLock<Mutex<HashMap<(u64, String), Vec<Later<bool>>>>> = LazyLock::new(Default::default);

    /// A guest frame's answer came (from any thread): remembered, and the requests waiting for it go on or are refused.
    fn settle_late(id: u64, key: String, allow: bool, by_request: bool) {
        remember(id, key.clone(), allow, by_request);
        let waiting = INFLIGHT.lock().unwrap().remove(&(id, key)).unwrap_or_default();
        for w in waiting {
            w.answer(allow);
        }
    }

    /// Waits for a guest frame's ask on a worker thread (its document's requests join it meanwhile).
    fn finish_late(shell: &Arc<Shell>, id: u64, key: String, p: link::PendingAsk, by_request: bool) {
        INFLIGHT.lock().unwrap().entry((id, key.clone())).or_default();
        let sh = shell.clone();
        std::thread::spawn(move || {
            let allow = navigate_finish(&sh, p);
            settle_late(id, key, allow, by_request);
        });
    }

    /// The environment, as Tauri carries it too: made and used on the UI
    /// thread; only handed through other threads.
    struct SendEnv(ICoreWebView2Environment);
    unsafe impl Send for SendEnv {}
    unsafe impl Sync for SendEnv {}

    static ENV: Mutex<Option<SendEnv>> = Mutex::new(None);
    static SHELL: OnceLock<Arc<Shell>> = OnceLock::new();
    static NEXT_RID: AtomicU64 = AtomicU64::new(1);
    /// The main page's scheme requests waiting for protocol.handle's answer.
    static PENDING: LazyLock<Mutex<HashMap<u64, (Instant, Later<Response>)>>> = LazyLock::new(Default::default);

    enum Expect {
        Url(String),
        /// back, forward, reload: whatever the next main-frame navigation is.
        Any,
    }

    struct Decision {
        at: Instant,
        allow: bool,
        /// Asked for the document's request, before its frame's navigation event.
        by_request: bool,
    }

    struct View {
        /// Its window: 1 (or 0) the main window, a pop-out's (APP_WID_BASE + n), else a window-create wid.
        window: u64,
        /// The window it was made in: where it goes back to if it was moved and its new window closes.
        home: u64,
        preload: Option<String>,
        /// Tracks its window's size (a BrowserWindow's own page).
        fill: bool,
        expect: Option<(Instant, Expect)>,
        decisions: HashMap<String, Decision>,
        cdp_events: HashSet<String>,
    }

    static VIEWS: LazyLock<Mutex<HashMap<u64, View>>> = LazyLock::new(Default::default);
    /// Refused guest channels, logged once each.
    static REFUSED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

    /// The main page's environment: its data folder, arguments and the app's schemes.
    fn env_spec(shell: &Shell) -> EnvSpec {
        EnvSpec { data_dir: shell.cfg.profile.join("WebView2"), browser_args: window::browser_args(&shell.cfg), schemes: wv2::app_schemes() }
    }

    pub fn setup(app: &AppHandle, shell: &Arc<Shell>) -> Result<(), String> {
        let _ = SHELL.set(shell.clone());
        let h = app.clone();
        wv2::init(Arc::new(move |t: wv2::Task| {
            let _ = h.run_on_main_thread(t);
        }));
        let spec = env_spec(shell);
        match wv2::environment_now(&spec) {
            Ok(env) => *ENV.lock().unwrap() = Some(SendEnv(env)),
            // The main window still works (Tauri makes its own); web views and the app's schemes don't.
            Err(e) => eprintln!("[shell] WebView2's environment didn't start ({e}): no web views or app schemes"),
        }
        std::thread::spawn(reap_protocol_requests);
        Ok(())
    }

    /// For window.rs: the main page joins our environment (one browser process,
    /// the app's schemes registered).
    pub fn main_environment() -> Option<ICoreWebView2Environment> {
        ENV.lock().unwrap().as_ref().map(|e| e.0.clone())
    }

    /// On quit (wv2.rs release_on_quit): our hold on the environment goes, so its browser can shut down.
    pub fn forget_main_environment() {
        *ENV.lock().unwrap() = None;
    }

    /// Tries at a new environment after WebView2 itself ended, a second apart
    /// (the old browser process may still be going).
    const RENEW_TRIES: u32 = 3;
    const RENEW_GAP: Duration = Duration::from_secs(1);

    type Renewed = Box<dyn FnOnce(Result<(), String>) + Send>;

    /// visible.rs, on the main thread, after the main page's WebView2 browser
    /// process ended: the dead environment is forgotten and a new one made on
    /// the same data folder (a new browser process), for the rebuilt page
    /// (window.rs rebuild) and new web views. `done` runs on the main thread,
    /// from the event loop (never inside WebView2's own callback).
    pub fn renew_environment(app: &AppHandle, shell: &Arc<Shell>, done: impl FnOnce(Result<(), String>) + Send + 'static) {
        *ENV.lock().unwrap() = None;
        wv2::forget_environment(&env_spec(shell).data_dir);
        try_environment(app.clone(), shell.clone(), 1, Box::new(done));
    }

    fn try_environment(app: AppHandle, shell: Arc<Shell>, n: u32, done: Renewed) {
        let spec = env_spec(&shell);
        wv2::environment(&spec, move |r| {
            // Through the event loop: from a thread, as run_on_main_thread runs a task at once on the main thread.
            let later = |app: AppHandle, wait: Duration, task: Box<dyn FnOnce() + Send>| {
                let _ = std::thread::Builder::new().name("webview-renew".into()).spawn(move || {
                    std::thread::sleep(wait);
                    let _ = app.run_on_main_thread(task);
                });
            };
            match r {
                Ok(env) => {
                    *ENV.lock().unwrap() = Some(SendEnv(env));
                    crate::visible::log(&format!("a new WebView2 environment started (try {n})"));
                    later(app, Duration::ZERO, Box::new(move || done(Ok(()))));
                }
                Err(e) if n < RENEW_TRIES => {
                    crate::visible::log(&format!("a new WebView2 environment didn't start (try {n}: {e}): trying again"));
                    let a = app.clone();
                    later(app, RENEW_GAP, Box::new(move || try_environment(a, shell, n + 1, done)));
                }
                Err(e) => done(Err(format!("WebView2 didn't start again in {n} tries: {e}"))),
            }
        });
    }

    /// For window.rs, once the main page exists: its vibedeck-asset,
    /// vibedeck-artifact and mailimg requests go to protocol.cjs, and its
    /// frames are guarded (wv2::guard_frames: asked as the main window's
    /// will-frame-navigate, never on the page's own origin, no chrome.webview).
    pub fn main_page_added(app: &AppHandle, shell: &Arc<Shell>) {
        page_added(app, shell, MAIN)
    }

    /// One of Evani.App's extra windows (window.rs create_app_window): its page gets the app's schemes and the
    /// same frame guard as the main page.
    pub fn app_page_added(app: &AppHandle, shell: &Arc<Shell>, label: &str) {
        page_added(app, shell, label)
    }

    fn page_added(app: &AppHandle, shell: &Arc<Shell>, label: &str) {
        let Some(wv) = app.get_webview(label) else { return };
        let sh = shell.clone();
        let main = label == MAIN;
        let r = wv.with_webview(move |p| {
            // Closed on quit, so WebView2 shuts down cleanly (wv2.rs release_on_quit).
            if main {
                wv2::remember_main_controller(p.controller());
            }
            let r = (|| -> Result<(), String> {
                let ours = main_environment().ok_or("no environment of ours")?;
                let env = p.environment();
                if env != ours {
                    return Err("the main page isn't in our environment".into());
                }
                let core = unsafe { p.controller().CoreWebView2() }.map_err(|e| e.to_string())?;
                let sh2 = sh.clone();
                wv2::serve_schemes(&core, &env, &[wv2::ASSET, wv2::ARTIFACT, wv2::MAILIMG], move |req, later| protocol_request(&sh, req, later))?;
                wv2::guard_frames(&core, &env, main_frame_hooks(&sh2))
            })();
            if let Err(e) = r {
                eprintln!("[shell] the app's schemes aren't served on the main page: {e}");
            }
        });
        if let Err(e) = r {
            eprintln!("[shell] the app's schemes: {e}");
        }
    }

    /// The shell's own origin (and Tauri's IPC host): never a frame in the
    /// main page, so the top document is the only own-origin caller of the
    /// bridge (bridge.rs).
    pub(crate) fn own_origin(url: &str) -> bool {
        match tauri::Url::parse(url) {
            Ok(u) => crate::assets::is_own(&u) || (matches!(u.scheme(), "http" | "https") && u.host_str().is_some_and(|h| h.eq_ignore_ascii_case("ipc.localhost") || h.ends_with(".evani.localhost") || h.ends_with(".ipc.localhost"))),
            Err(_) => false,
        }
    }

    /// The main page's frames: asked as the main window's will-frame-navigate
    /// (window.cjs _decideNavigation), with the frame's chain. Never holding
    /// the UI thread on a busy sidecar: see NAV_UI_BUDGET.
    fn main_frame_hooks(shell: &Arc<Shell>) -> wv2::FrameHooks {
        let sh = shell.clone();
        wv2::FrameHooks {
            forbidden: Arc::new(own_origin),
            navigate: Arc::new(move |info: &Value| -> Option<bool> {
                let mut a = info.clone();
                a["main"] = json!(true);
                a["kind"] = json!("will-frame-navigate");
                let url = info["url"].as_str().unwrap_or("").to_string();
                if super::is_mail_link(&url) {
                    // Cancel before WebView2 starts a deferred document request. Let the sidecar still notify
                    // Mail asynchronously so the existing link approval is offered when it answers.
                    let sh = sh.clone();
                    std::thread::spawn(move || {
                        if let Soon::Later(pending) = navigate_soon(&sh, a, Duration::ZERO) {
                            let _ = navigate_finish(&sh, pending);
                        }
                    });
                    return Some(false);
                }
                let shown = |u: &str| u.chars().take(160).collect::<String>();
                let budget = if is_http(&url) { Duration::ZERO } else { NAV_UI_BUDGET };
                match navigate_soon(&sh, a, budget) {
                    Soon::Now(allow) => {
                        if !allow {
                            eprintln!("[shell] main page: a frame's navigation was refused: {}", shown(&url));
                        }
                        Some(allow)
                    }
                    Soon::Later(p) => {
                        let sh = sh.clone();
                        std::thread::spawn(move || {
                            let allow = navigate_finish(&sh, p);
                            if !allow {
                                eprintln!("[shell] main page: a frame's navigation was refused (answered late): {}", shown(&url));
                            }
                            wv2::post(Box::new(move || wv2::main_frame_decided(&url, allow)));
                        });
                        None
                    }
                }
            }),
            note: Arc::new(|_name: &str, v: Value| {
                eprintln!("[shell] main page: a frame was refused ({}): {}", v["why"].as_str().unwrap_or(""), v["url"].as_str().unwrap_or("").chars().take(160).collect::<String>());
            }),
        }
    }

    fn protocol_request(shell: &Arc<Shell>, req: wv2::Request, later: Later<Response>) {
        if !shell.link.is_up() {
            return later.answer(Response::text(503, "Evani.App is starting"));
        }
        let rid = NEXT_RID.fetch_add(1, Ordering::Relaxed);
        PENDING.lock().unwrap().insert(rid, (Instant::now(), later));
        let headers: Vec<Value> = req.headers.iter().map(|(k, v)| json!([k, v])).collect();
        let body = if req.body.is_empty() { Value::Null } else { link::bytes(&req.body) };
        shell.note("view.protocol-request", json!({ "rid": rid, "url": req.url, "method": req.method, "headers": headers, "body": body }));
    }

    fn protocol_respond(a: &Value) -> Result<Value, String> {
        let rid = a["rid"].as_u64().ok_or("no rid")?;
        let (_, later) = PENDING.lock().unwrap().remove(&rid).ok_or("no such request (answered, or too late)")?;
        let headers = a["headers"].as_array().map(|h| h.iter().filter_map(|p| Some((p[0].as_str()?.to_string(), p[1].as_str()?.to_string()))).collect()).unwrap_or_default();
        let body = match &a["body"] {
            Value::String(s) => s.as_bytes().to_vec(),
            v => link::bytes_of(v).unwrap_or_default(),
        };
        let status = a["status"].as_u64().filter(|s| (100..=599).contains(s)).unwrap_or(200) as u16;
        later.answer(Response { status, headers, body });
        Ok(Value::Null)
    }

    /// Unanswered scheme requests end with a 500 (the Later's fallback).
    fn reap_protocol_requests() {
        loop {
            std::thread::sleep(Duration::from_secs(5));
            let old: Vec<(Instant, Later<Response>)> = {
                let mut p = PENDING.lock().unwrap();
                let ids: Vec<u64> = p.iter().filter(|(_, (t, _))| t.elapsed() > PROTOCOL_TTL).map(|(id, _)| *id).collect();
                ids.into_iter().filter_map(|id| p.remove(&id)).collect()
            };
            if !old.is_empty() {
                eprintln!("[shell] {} scheme requests had no answer in {} s", old.len(), PROTOCOL_TTL.as_secs());
            }
        }
    }

    // ---- Calls ----

    pub fn call(app: &AppHandle, shell: &Arc<Shell>, name: &str, args: Value, reply: Reply) {
        match name {
            "protocol-respond" => reply.done(protocol_respond(&args)),
            // Tauri makes and drives windows from here (as window.rs does).
            "window-create" => reply.done(window_create(app, shell, &args)),
            "window-op" => reply.done(window_op(app, shell, &args)),
            _ => {
                if ENV.lock().unwrap().is_none() {
                    return reply.err("Web views need WebView2, which didn't start.");
                }
                let (app, shell, name) = (app.clone(), shell.clone(), name.to_string());
                // Never wait here: the UI thread answers when it can (a handler
                // that waits on the sidecar would wait on itself).
                wv2::post(Box::new(move || on_ui(&app, &shell, &name, args, reply)));
            }
        }
    }

    fn id_of(a: &Value) -> Result<u64, String> {
        let id = a["id"].as_u64().ok_or("no view id")?;
        if wv2::guest(id).is_none() {
            return Err(format!("no view {id} (closed?)"));
        }
        Ok(id)
    }

    fn webview_of(a: &Value) -> Result<(u64, ICoreWebView2), String> {
        let id = id_of(a)?;
        Ok((id, wv2::guest(id).ok_or("no such view")?.webview))
    }

    fn window_of(app: &AppHandle, wid: u64) -> Option<tauri::Window> {
        if wid <= 1 {
            app.get_window(MAIN)
        } else if let Some(label) = super::app_label_of_wid(wid) {
            app.get_window(&label)
        } else {
            app.get_window(&format!("w{wid}"))
        }
    }

    /// move {id, parent}: the page into window `parent` (views.cjs, a view added to another window's
    /// contentView: the Browser tab shown in a pop-out, and back). The same page, live (wv2::reparent).
    fn move_view(app: &AppHandle, a: &Value) -> Result<Value, String> {
        let id = id_of(a)?;
        let wid = a["parent"].as_u64().ok_or("no window")?;
        let win = window_of(app, wid).ok_or_else(|| format!("no window {wid}"))?;
        let parent = win.hwnd().map_err(|e| e.to_string())?;
        wv2::reparent(id, parent.0 as isize)?;
        if let Some(v) = VIEWS.lock().unwrap().get_mut(&id) {
            v.window = wid;
        }
        Ok(Value::Null)
    }

    /// Window `wid` is closing: the pages moved into it (goes_home) go back to the window they were made in, or
    /// the main window if that's gone, hidden (a parked page stays parked, so a helper's page keeps running),
    /// instead of closing with it; the shim hears where each went (view.moved). On the main thread, before the
    /// window is destroyed (its child windows, and the pages in them, go with it).
    pub fn rescue_views(app: &AppHandle, shell: &Arc<Shell>, wid: u64) {
        let movers: Vec<(u64, u64)> = VIEWS.lock().unwrap().iter().filter(|(_, v)| super::goes_home(v.window, v.home, wid)).map(|(id, v)| (*id, v.home)).collect();
        for (id, home) in movers {
            let (to, win) = match window_of(app, home) {
                Some(w) => (home, w),
                None => match app.get_window(MAIN) {
                    Some(w) => (1, w),
                    None => continue,
                },
            };
            let Ok(parent) = win.hwnd() else { continue };
            if !wv2::is_parked(id) {
                let _ = wv2::set_visible(id, false, false);
            }
            match wv2::reparent(id, parent.0 as isize) {
                Ok(()) => {
                    if let Some(v) = VIEWS.lock().unwrap().get_mut(&id) {
                        v.window = to;
                    }
                    shell.note("view.moved", json!({ "id": id, "wid": to }));
                }
                Err(e) => eprintln!("[shell] a page couldn't go back from a closing window ({e}): it closes with it"),
            }
        }
    }

    fn scale_of(app: &AppHandle, view: u64) -> f64 {
        let wid = VIEWS.lock().unwrap().get(&view).map(|v| v.window).unwrap_or(1);
        window_of(app, wid).and_then(|w| w.scale_factor().ok()).unwrap_or(1.0)
    }

    /// Electron's DIP bounds as pixels.
    fn px(b: &Value, scale: f64) -> (i32, i32, i32, i32) {
        let n = |k: &str| (b[k].as_f64().unwrap_or(0.0) * scale).round() as i32;
        (n("x"), n("y"), n("width").max(0), n("height").max(0))
    }

    fn on_ui(app: &AppHandle, shell: &Arc<Shell>, name: &str, a: Value, reply: Reply) {
        match name {
            "info" => {
                let v = main_environment().map(|e| wv2::browser_version(&e)).unwrap_or_default();
                reply.ok(json!({ "version": v }))
            }
            "create" => create(app, shell, a, reply),
            "load" => reply.done(load(&a)),
            "exec" => match webview_of(&a) {
                Ok((_, wv)) => wv2::evaluate(&wv, a["code"].as_str().unwrap_or(""), None, move |r| reply.done(r)),
                Err(e) => reply.err(e),
            },
            "exec-isolated" => match webview_of(&a) {
                Ok((_, wv)) => exec_isolated(wv, a["code"].as_str().unwrap_or("").to_string(), reply),
                Err(e) => reply.err(e),
            },
            "capture" => match webview_of(&a) {
                Ok((_, wv)) => wv2::capture_png(&wv, move |r| reply.done(r.map(|png| link::bytes(&png)))),
                Err(e) => reply.err(e),
            },
            "bounds" => reply.done(id_of(&a).and_then(|id| {
                let scale = scale_of(app, id);
                wv2::set_bounds(id, px(&a["bounds"], scale)).map(|_| Value::Null)
            })),
            // keepAlive (backgroundThrottling: false): hidden, the page is parked off the window and keeps running.
            "visible" => reply.done(id_of(&a).and_then(|id| wv2::set_visible(id, a["visible"].as_bool() != Some(false), a["keepAlive"].as_bool() == Some(true)).map(|_| Value::Null))),
            "raise" => reply.done(id_of(&a).and_then(|id| wv2::raise(id).map(|_| Value::Null))),
            "move" => reply.done(move_view(app, &a)),
            "focus" => reply.done(id_of(&a).and_then(|id| {
                // A test page never takes the keyboard (CLAUDE.md).
                if shell.cfg.offscreen || shell.cfg.headless {
                    return Ok(Value::Null);
                }
                wv2::focus(id).map(|_| Value::Null)
            })),
            "close" => {
                if let Some(id) = a["id"].as_u64() {
                    close_view(id);
                }
                reply.ok(Value::Null)
            }
            "history" => reply.done(id_of(&a).and_then(|id| {
                let action = a["action"].as_str().unwrap_or("");
                if action != "stop" {
                    expect(id, Expect::Any);
                }
                wv2::history(id, action).map(|_| Value::Null)
            })),
            "zoom" => reply.done(id_of(&a).and_then(|id| wv2::set_zoom(id, a["factor"].as_f64().unwrap_or(1.0)).map(|_| Value::Null))),
            "user-agent" => reply.done(id_of(&a).and_then(|id| wv2::set_user_agent(id, a["value"].as_str().unwrap_or("")).map(|_| Value::Null))),
            // webContents.setAudioMuted: hidden pages make no sound (shared/hiddenAudio.ts).
            "muted" => reply.done(id_of(&a).and_then(|id| wv2::set_muted(id, a["muted"].as_bool() != Some(false)).map(|_| Value::Null))),
            "background" => reply.done(id_of(&a).and_then(|id| match a["color"].as_str().and_then(window::color_of) {
                Some(c) => wv2::set_background(id, (c.0, c.1, c.2, c.3)).map(|_| Value::Null),
                None => Ok(Value::Null),
            })),
            "crash" => match webview_of(&a) {
                Ok((_, wv)) => wv2::cdp(&wv, "Page.crash", &json!({}), move |_| reply.ok(Value::Null)),
                Err(e) => reply.err(e),
            },
            "state" => reply.done(id_of(&a).and_then(|id| wv2::state(id).ok_or_else(|| "no such view".to_string()))),
            "cdp" => match webview_of(&a) {
                Ok((id, wv)) => {
                    let method = a["method"].as_str().unwrap_or("").to_string();
                    let has_preload = VIEWS.lock().unwrap().get(&id).map(|v| v.preload.is_some()).unwrap_or(false);
                    // The preload's world follows Page events: the page domain stays on.
                    if has_preload && method == "Page.disable" {
                        return reply.ok(json!({}));
                    }
                    let params = if a["params"].is_object() { a["params"].clone() } else { json!({}) };
                    wv2::cdp(&wv, &method, &params, move |r| reply.done(r))
                }
                Err(e) => reply.err(e),
            },
            // webContents.getOSProcessId: the process that renders the page (Monitor's memory figures).
            "process" => match webview_of(&a) {
                Ok((_, wv)) => wv2::page_process(&wv, move |r| reply.done(r.map(|pid| json!({ "pid": pid })))),
                Err(e) => reply.err(e),
            },
            "cdp-events" => reply.done(webview_of(&a).and_then(|(id, wv)| cdp_events(shell, id, &wv, &a["names"]))),
            "send" => match id_of(&a) {
                Ok(id) => {
                    let ch = a["channel"].as_str().unwrap_or("");
                    let args = if a["args"].is_array() { a["args"].clone() } else { json!([]) };
                    let expr = format!("globalThis.__evaniGuestEmit({}, {})", js(ch), js(&args.to_string()));
                    wv2::send_to_world(id, &expr, move |r| reply.done(r.map(|_| Value::Null)))
                }
                Err(e) => reply.err(e),
            },
            "ipc-reply" => match id_of(&a) {
                Ok(id) => {
                    let ok = a["ok"].as_bool() == Some(true);
                    let v = if ok { a["value"].clone() } else { json!(a["error"].as_str().unwrap_or("refused")) };
                    let expr = format!("globalThis.__evaniGuestReply({}, {}, {})", a["rid"].as_u64().unwrap_or(0), ok, js(&v.to_string()));
                    wv2::send_to_world(id, &expr, move |r| reply.done(r.map(|_| Value::Null)))
                }
                Err(e) => reply.err(e),
            },
            "clear-data" => {
                let partition = a["partition"].as_str().unwrap_or("").to_string();
                on_profile(app, &partition, move |r| match r {
                    Ok((wv, temp)) => wv2::clear_data(&wv, move |r| {
                        if let Some(t) = temp {
                            wv2::close(t);
                        }
                        reply.done(r.map(|_| Value::Null))
                    }),
                    Err(e) => reply.err(e),
                })
            }
            "cookies" => {
                let partition = a["partition"].as_str().unwrap_or("").to_string();
                on_profile(app, &partition, move |r| match r {
                    Ok((wv, temp)) => cookies(&wv, &a, move |r| {
                        if let Some(t) = temp {
                            wv2::close(t);
                        }
                        reply.done(r)
                    }),
                    Err(e) => reply.err(e),
                })
            }
            other => reply.err(crate::router::not_available(super::PREFIX, other)),
        }
    }

    fn js(s: &str) -> String {
        serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
    }

    fn random_hex() -> String {
        // SipHash with the process's random keys: unguessable by a page.
        let rs = std::collections::hash_map::RandomState::new();
        (0..2u64)
            .map(|i| {
                let mut h = rs.build_hasher();
                h.write_u64(i);
                h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
                format!("{:016x}", h.finish())
            })
            .collect()
    }

    // ---- Views ----

    fn create(app: &AppHandle, shell: &Arc<Shell>, a: Value, reply: Reply) {
        let wid = a["parent"].as_u64().unwrap_or(1);
        let Some(win) = window_of(app, wid) else { return reply.err(format!("no window {wid}")) };
        let (Some(env), Ok(hwnd)) = (main_environment(), win.hwnd()) else { return reply.err("the window isn't ready") };
        let scale = win.scale_factor().unwrap_or(1.0);
        let fill = a["fill"].as_bool() == Some(true);
        let bounds = if fill {
            let s = win.inner_size().map(|s| (s.width as i32, s.height as i32)).unwrap_or((0, 0));
            (0, 0, s.0, s.1)
        } else {
            px(&a["bounds"], scale)
        };
        let preload = match &a["preload"] {
            Value::Null => None,
            v => match preload_name(v) {
                Some(n) => Some(n),
                None => return reply.err("a preload is named by letters and digits only"),
            },
        };
        let spec = GuestSpec {
            partition: a["partition"].as_str().unwrap_or("").to_string(),
            bounds,
            visible: a["visible"].as_bool() != Some(false),
            keep_alive: a["keepAlive"].as_bool() == Some(true),
            user_agent: a["userAgent"].as_str().filter(|s| !s.is_empty()).map(String::from),
        };
        let cell = Arc::new(AtomicU64::new(0));
        let hooks = hooks_for(shell, cell.clone());
        let sh = shell.clone();
        wv2::create_guest(hwnd.0 as isize, &env, spec, hooks, move |r| {
            let id = match r {
                Ok(id) => id,
                Err(e) => return reply.err(e),
            };
            cell.store(id, Ordering::SeqCst);
            VIEWS.lock().unwrap().insert(id, View { window: wid, home: wid, preload: preload.clone(), fill, expect: None, decisions: HashMap::new(), cdp_events: HashSet::new() });
            if let Some(c) = a["background"].as_str().and_then(window::color_of) {
                let _ = wv2::set_background(id, (c.0, c.1, c.2, c.3));
            }
            match preload {
                None => reply.ok(json!({ "id": id })),
                Some(name) => install_preload(&sh, id, &name.clone(), move |r| match r {
                    Ok(()) => reply.ok(json!({ "id": id })),
                    Err(e) => {
                        close_view(id);
                        reply.err(format!("the preload {name} didn't start: {e}"))
                    }
                }),
            }
        });
    }

    fn close_view(id: u64) {
        VIEWS.lock().unwrap().remove(&id);
        wv2::close(id);
    }

    fn expect(id: u64, e: Expect) {
        if let Some(v) = VIEWS.lock().unwrap().get_mut(&id) {
            if let Expect::Url(u) = &e {
                v.decisions.insert(decision_key(u), Decision { at: Instant::now(), allow: true, by_request: false });
            }
            v.expect = Some((Instant::now(), e));
        }
    }

    fn load(a: &Value) -> Result<Value, String> {
        let id = id_of(a)?;
        let g = wv2::guest(id).ok_or("no such view")?;
        let url = a["url"].as_str().ok_or("no url")?;
        expect(id, Expect::Url(url.to_string()));
        let headers: Vec<(String, String)> = match &a["headers"] {
            Value::Object(m) => m.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect(),
            Value::String(s) => s.lines().filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))).filter(|(k, _)| !k.is_empty()).collect(),
            _ => Vec::new(),
        };
        let body = match &a["body"] {
            Value::Null => None,
            Value::String(s) => Some(s.as_bytes().to_vec()),
            v => link::bytes_of(v),
        };
        let method = a["method"].as_str().unwrap_or(if body.is_some() { "POST" } else { "GET" });
        if headers.is_empty() && body.is_none() && method == "GET" {
            wv2::navigate(&g.webview, url)?;
        } else {
            wv2::navigate_with(&g.webview, &g.env, url, method, &headers, body.as_deref())?;
        }
        Ok(Value::Null)
    }

    fn exec_isolated(wv: ICoreWebView2, code: String, reply: Reply) {
        let w2 = wv.clone();
        wv2::cdp(&wv, "Page.getFrameTree", &json!({}), move |r| {
            let Some(frame) = r.ok().and_then(|v| v["frameTree"]["frame"]["id"].as_str().map(String::from)) else { return reply.err("the page has no frame yet") };
            let w3 = w2.clone();
            wv2::cdp(&w2, "Page.createIsolatedWorld", &json!({ "frameId": frame, "worldName": "evani-exec" }), move |r| match r.ok().and_then(|v| v["executionContextId"].as_i64()) {
                Some(ctx) => wv2::evaluate(&w3, &code, Some(ctx), move |r| reply.done(r)),
                None => reply.err("couldn't make the isolated world"),
            });
        });
    }

    fn cdp_events(shell: &Arc<Shell>, id: u64, wv: &ICoreWebView2, names: &Value) -> Result<Value, String> {
        let mut rx = Vec::new();
        for name in names.as_array().map(|n| n.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>()).unwrap_or_default() {
            let fresh = VIEWS.lock().unwrap().get_mut(&id).map(|v| v.cdp_events.insert(name.to_string())).unwrap_or(false);
            if !fresh {
                continue;
            }
            let (sh, method) = (shell.clone(), name.to_string());
            rx.push(wv2::cdp_on(wv, name, move |params| sh.note("view.cdp-event", json!({ "id": id, "method": method, "params": params })))?);
        }
        wv2::keep(id, rx);
        Ok(Value::Null)
    }

    // ---- What a guest asks and tells ----

    fn recall(id: u64, key: &str, by_request_only: bool) -> Option<bool> {
        let mut views = VIEWS.lock().unwrap();
        let v = views.get_mut(&id)?;
        v.decisions.retain(|_, d| d.at.elapsed() < DECISION_TTL);
        let d = v.decisions.get(key)?;
        if by_request_only && !d.by_request {
            return None;
        }
        let allow = d.allow;
        if by_request_only {
            // Used once: the frame's navigation event that follows its request.
            v.decisions.remove(key);
        }
        Some(allow)
    }

    fn remember(id: u64, key: String, allow: bool, by_request: bool) {
        if let Some(v) = VIEWS.lock().unwrap().get_mut(&id) {
            v.decisions.insert(key, Decision { at: Instant::now(), allow, by_request });
        }
    }

    /// The app's own load (or back, forward, reload) starting: no ask, as in Electron.
    fn take_expected(id: u64, url: &str) -> bool {
        let mut views = VIEWS.lock().unwrap();
        let Some(v) = views.get_mut(&id) else { return false };
        let ok = match &v.expect {
            Some((at, _)) if at.elapsed() > DECISION_TTL => false,
            Some((_, Expect::Any)) => true,
            Some((_, Expect::Url(u))) => same_page(u, url),
            None => false,
        };
        if ok {
            v.expect = None;
        }
        ok
    }

    fn ask_navigate(shell: &Arc<Shell>, id: u64, kind: &str, info: &Value) -> bool {
        let mut a = info.clone();
        a["id"] = json!(id);
        a["kind"] = json!(kind);
        shell.ask("view.navigate", a, NAV_ASK).map(|v| v["allow"] == json!(true)).unwrap_or(false)
    }

    fn hooks_for(shell: &Arc<Shell>, cell: Arc<AtomicU64>) -> Hooks {
        let id = {
            let c = cell.clone();
            move || c.load(Ordering::SeqCst)
        };
        let note = {
            let (sh, id) = (shell.clone(), id.clone());
            Arc::new(move |name: &str, mut args: Value| {
                let id = id();
                if matches!(name, "did-navigate" | "did-navigate-in-page" | "did-finish-load" | "did-fail-load") {
                    if let Some(s) = wv2::state(id) {
                        for k in ["canGoBack", "canGoForward", "title"] {
                            args[k] = s[k].clone();
                        }
                    }
                }
                sh.note("view.event", json!({ "id": id, "name": name, "args": args }));
            })
        };
        let navigate = {
            let (sh, id) = (shell.clone(), id.clone());
            Arc::new(move |kind: &str, info: &Value| -> Option<bool> {
                let id = id();
                let url = info["url"].as_str().unwrap_or("");
                let key = decision_key(url);
                let main = kind != "will-frame-navigate";
                if main && info["isRedirect"] != json!(true) && take_expected(id, url) {
                    remember(id, key, true, false);
                    return Some(true);
                }
                // A frame whose request came first was asked about then.
                if !main {
                    if let Some(allow) = recall(id, &key, true) {
                        remember(id, key, allow, false);
                        return Some(allow);
                    }
                }
                // An http(s) frame: asked without holding the UI thread. It goes on, and
                // its document's request waits for the answer (document_later).
                if !main && is_http(url) {
                    if INFLIGHT.lock().unwrap().contains_key(&(id, key.clone())) {
                        return None;
                    }
                    let mut a = info.clone();
                    a["id"] = json!(id);
                    a["kind"] = json!(kind);
                    return match navigate_soon(&sh, a, Duration::ZERO) {
                        Soon::Now(allow) => {
                            remember(id, key, allow, false);
                            Some(allow)
                        }
                        Soon::Later(p) => {
                            finish_late(&sh, id, key, p, false);
                            None
                        }
                    };
                }
                let allow = ask_navigate(&sh, id, kind, info);
                remember(id, key, allow, false);
                Some(allow)
            })
        };
        // A document's request: answered now only when already decided; otherwise
        // document_later, so the UI thread never waits for the sidecar here.
        let document = {
            let id = id.clone();
            Arc::new(move |url: &str| -> Option<bool> { recall(id(), &decision_key(url), false) })
        };
        let document_later = {
            let (sh, id) = (shell.clone(), id.clone());
            Arc::new(move |url: &str, later: Later<bool>| {
                let id = id();
                let key = decision_key(url);
                {
                    let mut inflight = INFLIGHT.lock().unwrap();
                    // Its frame's ask is on its way: the request waits for that answer.
                    if let Some(w) = inflight.get_mut(&(id, key.clone())) {
                        w.push(later);
                        return;
                    }
                    if let Some(allow) = recall(id, &key, false) {
                        drop(inflight);
                        return later.answer(allow);
                    }
                    inflight.insert((id, key.clone()), vec![later]);
                }
                // A frame's request ahead of its navigation event: asked now, answered on a worker thread.
                let a = json!({ "id": id, "kind": "will-frame-navigate", "url": url, "isMainFrame": false, "isRedirect": false, "isUserInitiated": false });
                match sh.link.ask_start("view.navigate", a) {
                    Some(p) => finish_late(&sh, id, key, p, true),
                    None => settle_late(id, key, false, true),
                }
            })
        };
        let permission = {
            let (sh, id) = (shell.clone(), id.clone());
            Arc::new(move |mut info: Value, later: Later<bool>| {
                info["id"] = json!(id());
                let sh = sh.clone();
                std::thread::spawn(move || {
                    let allow = sh.ask("view.permission", info, ASK).map(|v| v["allow"] == json!(true)).unwrap_or(false);
                    later.answer(allow)
                });
            })
        };
        let new_window = {
            let (sh, id) = (shell.clone(), id.clone());
            Arc::new(move |mut info: Value, later: Later<NewWindow>| {
                info["id"] = json!(id());
                let sh = sh.clone();
                std::thread::spawn(move || {
                    let v = sh.ask("view.new-window", info, POPUP_ASK).unwrap_or(Value::Null);
                    match (v["action"].as_str(), v["guest"].as_u64()) {
                        (Some("allow"), Some(g)) => later.answer(NewWindow::Guest(g)),
                        _ => later.answer(NewWindow::Deny),
                    }
                });
            })
        };
        let download = {
            let (sh, id) = (shell.clone(), id.clone());
            Arc::new(move |mut info: Value, later: Later<Download>| {
                info["id"] = json!(id());
                let sh = sh.clone();
                std::thread::spawn(move || {
                    let v = sh.ask("view.download", info, ASK).unwrap_or(Value::Null);
                    match (v["action"].as_str(), v["path"].as_str()) {
                        (Some("save"), Some(p)) if !p.is_empty() => later.answer(Download::SaveTo(p.into())),
                        _ => later.answer(Download::Cancel),
                    }
                });
            })
        };
        Hooks { note, navigate, document, document_later, permission, new_window, download }
    }

    // ---- Guest preloads (isolated world; untrusted messages) ----

    fn install_preload(shell: &Arc<Shell>, id: u64, name: &str, done: impl FnOnce(Result<(), String>) + 'static) {
        let file = shell.cfg.build.join("preload").join(format!("{name}.js"));
        let code = match std::fs::read_to_string(&file) {
            Ok(c) => c,
            Err(e) => return done(Err(format!("{}: {e}", file.display()))),
        };
        let Some(g) = wv2::guest(id) else { return done(Err("no such view".into())) };
        let nonce = random_hex();
        let script = preload_script(&code, &nonce);
        let (sh, name) = (shell.clone(), name.to_string());
        // The main world's half first (exposeInMainWorld), top frame only.
        wv2::cdp(&g.webview, "Page.addScriptToEvaluateOnNewDocument", &json!({ "source": main_world_stub(&nonce), "runImmediately": true }), move |r| {
            if let Err(e) = r {
                return done(Err(e));
            }
            wv2::guest_preload(id, "evani-preload", "__evaniWire", &script, move |m| guest_message(&sh, id, &name, m), done);
        });
    }

    fn refuse_once(name: &str, what: &str) {
        let key = format!("{name} {what}");
        if REFUSED.lock().unwrap().insert(key) {
            eprintln!("[shell] the {name} preload may not use {what}: refused (logged once)");
        }
    }

    fn guest_message(shell: &Arc<Shell>, id: u64, name: &str, text: String) {
        if text.len() > MAX_MESSAGE {
            return refuse_once(name, "a message over 1 MB");
        }
        let Ok(m) = serde_json::from_str::<Value>(&text) else { return };
        let (kind, channel) = (m["t"].as_str().unwrap_or(""), m["channel"].as_str().unwrap_or(""));
        if !guest_may(name, kind, channel) {
            refuse_once(name, &format!("{kind} '{channel}'"));
            if kind == "invoke" {
                if let Some(rid) = m["rid"].as_u64() {
                    let expr = format!("globalThis.__evaniGuestReply({rid}, false, {})", js(&json!("refused").to_string()));
                    wv2::send_to_world(id, &expr, |_| {});
                }
            }
            return;
        }
        let url = wv2::state(id).map(|s| s["url"].clone()).unwrap_or(Value::Null);
        let args = if m["args"].is_array() { m["args"].clone() } else { json!([]) };
        shell.note("view.ipc", json!({ "id": id, "kind": kind, "channel": channel, "args": args, "rid": m["rid"], "url": url }));
    }

    // ---- Sessions' data ----

    /// A page in `partition`'s profile: one that exists, else a hidden 1x1 one
    /// for the moment (closed by the caller: the Option).
    fn on_profile(app: &AppHandle, partition: &str, f: impl FnOnce(Result<(ICoreWebView2, Option<u64>), String>) + 'static) {
        let want = wv2::profile_of(partition);
        if let Some(g) = wv2::guest_ids().into_iter().filter_map(wv2::guest).find(|g| g.profile == want) {
            return f(Ok((g.webview, None)));
        }
        let (Some(win), Some(env)) = (app.get_window(MAIN), main_environment()) else { return f(Err("no window yet".into())) };
        let Ok(hwnd) = win.hwnd() else { return f(Err("no window yet".into())) };
        let spec = GuestSpec { partition: partition.to_string(), bounds: (0, 0, 1, 1), visible: false, keep_alive: false, user_agent: None };
        let hooks = Hooks { navigate: Arc::new(|_, _| Some(false)), document: Arc::new(|_| Some(false)), document_later: Arc::new(|_, later| later.answer(false)), ..Hooks::default() };
        wv2::create_guest(hwnd.0 as isize, &env, spec, hooks, move |r| match r.and_then(|id| wv2::guest(id).map(|g| (g.webview, Some(id))).ok_or_else(|| "no page".to_string())) {
            Ok(x) => f(Ok(x)),
            Err(e) => f(Err(e)),
        });
    }

    /// session.cookies: get {filter}, set {details}, remove {url, name}.
    fn cookies(wv: &ICoreWebView2, a: &Value, done: impl FnOnce(Result<Value, String>) + 'static) {
        match a["action"].as_str().unwrap_or("") {
            "get" => {
                let f = a["filter"].clone();
                let params = match f["url"].as_str() {
                    Some(u) => json!({ "urls": [u] }),
                    None => json!({}),
                };
                let method = if params.get("urls").is_some() { "Network.getCookies" } else { "Network.getAllCookies" };
                wv2::cdp(wv, method, &params, move |r| {
                    done(r.map(|v| {
                        let list = v["cookies"].as_array().cloned().unwrap_or_default();
                        let keep = |c: &Value| ["name", "domain", "path"].iter().all(|k| f[*k].is_null() || f[*k] == c[*k]);
                        Value::Array(
                            list.into_iter()
                                .filter(keep)
                                .map(|c| json!({ "name": c["name"], "value": c["value"], "domain": c["domain"], "path": c["path"], "secure": c["secure"], "httpOnly": c["httpOnly"], "session": c["session"], "expirationDate": c["expires"], "sameSite": c["sameSite"] }))
                                .collect(),
                        )
                    }))
                })
            }
            "set" => {
                let d = &a["details"];
                let mut p = json!({ "url": d["url"], "name": d["name"].as_str().unwrap_or(""), "value": d["value"].as_str().unwrap_or("") });
                for (from, to) in [("domain", "domain"), ("path", "path"), ("secure", "secure"), ("httpOnly", "httpOnly"), ("expirationDate", "expires")] {
                    if !d[from].is_null() {
                        p[to] = d[from].clone();
                    }
                }
                if let Some(s) = d["sameSite"].as_str() {
                    let s = match s {
                        "strict" => "Strict",
                        "lax" => "Lax",
                        "no_restriction" => "None",
                        _ => "",
                    };
                    if !s.is_empty() {
                        p["sameSite"] = json!(s);
                    }
                }
                wv2::cdp(wv, "Network.setCookie", &p, move |r| {
                    done(r.and_then(|v| if v["success"] == json!(false) { Err("the cookie was refused".into()) } else { Ok(Value::Null) }))
                })
            }
            "remove" => wv2::cdp(wv, "Network.deleteCookies", &json!({ "url": a["url"], "name": a["name"] }), move |r| done(r.map(|_| Value::Null))),
            "clear" => wv2::cdp(wv, "Network.clearBrowserCookies", &json!({}), move |r| done(r.map(|_| Value::Null))),
            other => done(Err(format!("no cookies action {other:?}"))),
        }
    }

    // ---- Windows after the main one ----

    fn window_create(app: &AppHandle, shell: &Arc<Shell>, a: &Value) -> Result<Value, String> {
        let wid = a["wid"].as_u64().filter(|w| *w >= 2).ok_or("a window id from 2")?;
        let label = format!("w{wid}");
        if app.get_window(&label).is_some() {
            return Err(format!("window {wid} exists"));
        }
        let num = |k: &str, d: f64| a[k].as_f64().unwrap_or(d);
        let mut b = tauri::window::WindowBuilder::new(app, &label)
            .title(a["title"].as_str().unwrap_or("Evani.App"))
            .inner_size(num("width", 800.0), num("height", 600.0))
            .resizable(a["resizable"].as_bool() != Some(false))
            .visible(false);
        if a["minWidth"].is_number() || a["minHeight"].is_number() {
            b = b.min_inner_size(num("minWidth", 0.0), num("minHeight", 0.0));
        }
        if let (Some(x), Some(y)) = (a["x"].as_f64(), a["y"].as_f64()) {
            b = b.position(x, y);
        } else {
            b = b.center();
        }
        if let Some(c) = a["background"].as_str().and_then(window::color_of) {
            b = b.background_color(c);
        }
        if let Some(p) = a["parent"].as_u64().and_then(|p| window_of(app, p)) {
            b = b.parent(&p).map_err(|e| e.to_string())?;
        }
        if shell.cfg.offscreen {
            b = b.skip_taskbar(true).focused(false).focusable(false);
        }
        let w = b.build().map_err(|e| format!("couldn't make the window: {e}"))?;
        let sh = shell.clone();
        let w2 = w.clone();
        w.on_window_event(move |e| {
            let name = match e {
                WindowEvent::Focused(true) => "focus",
                WindowEvent::Focused(false) => "blur",
                WindowEvent::Resized(size) => {
                    let (wd, ht) = (size.width as i32, size.height as i32);
                    wv2::post(Box::new(move || {
                        let fill: Vec<u64> = VIEWS.lock().unwrap().iter().filter(|(_, v)| v.window == wid && v.fill).map(|(id, _)| *id).collect();
                        for id in fill {
                            let _ = wv2::set_bounds(id, (0, 0, wd, ht));
                        }
                    }));
                    "resize"
                }
                WindowEvent::Moved(_) => "move",
                WindowEvent::CloseRequested { .. } => {
                    // Pages moved into it go back before it goes (rescue_views).
                    rescue_views(w2.app_handle(), &sh, wid);
                    "close"
                }
                WindowEvent::Destroyed => {
                    wv2::post(Box::new(move || {
                        let mine: Vec<u64> = VIEWS.lock().unwrap().iter().filter(|(_, v)| v.window == wid).map(|(id, _)| *id).collect();
                        for id in mine {
                            close_view(id);
                        }
                    }));
                    "closed"
                }
                _ => return,
            };
            sh.note("view.window-event", json!({ "wid": wid, "name": name, "bounds": bounds_of(&w2) }));
        });
        if shell.cfg.offscreen {
            // Drawn (for captures) but never on a screen, never focused (CLAUDE.md).
            if let Err(e) = offscreen::place(&w) {
                let _ = w.destroy();
                return Err(e);
            }
        } else if a["show"].as_bool() != Some(false) && !shell.cfg.headless {
            let _ = w.show();
        }
        Ok(json!({ "wid": wid, "bounds": bounds_of(&w) }))
    }

    /// Electron's getBounds: the window's outer bounds in DIP.
    fn bounds_of(w: &tauri::Window) -> Value {
        let s = w.scale_factor().unwrap_or(1.0);
        let (p, z) = (w.outer_position().unwrap_or_default(), w.outer_size().unwrap_or_default());
        let c = w.inner_size().unwrap_or_default();
        json!({
            "x": (p.x as f64 / s).round(), "y": (p.y as f64 / s).round(),
            "width": (z.width as f64 / s).round(), "height": (z.height as f64 / s).round(),
            "contentWidth": (c.width as f64 / s).round(), "contentHeight": (c.height as f64 / s).round(),
        })
    }

    fn window_op(app: &AppHandle, shell: &Arc<Shell>, a: &Value) -> Result<Value, String> {
        let wid = a["wid"].as_u64().ok_or("no window id")?;
        if wid <= 1 {
            return Err("the main window is window.cjs's".into());
        }
        let Some(w) = window_of(app, wid) else { return Ok(Value::Null) };
        let op = a["op"].as_str().unwrap_or("");
        let test = shell.cfg.offscreen;
        // A test window stays where it is: never on a screen, never focused, kept drawing.
        if test && matches!(op, "show" | "show-inactive" | "focus" | "restore" | "maximize" | "hide" | "minimize") {
            return Ok(json!({ "bounds": bounds_of(&w) }));
        }
        let r = match op {
            "show" | "show-inactive" if shell.cfg.headless => Ok(()),
            "show" | "show-inactive" => w.show(),
            "hide" => w.hide(),
            "focus" => w.set_focus(),
            "close" => w.close(),
            "destroy" => w.destroy(),
            "minimize" => w.minimize(),
            "maximize" => w.maximize(),
            "restore" => w.unminimize(),
            "title" => w.set_title(a["value"].as_str().unwrap_or("")),
            "background" => match a["value"].as_str().and_then(window::color_of) {
                Some(c) => w.set_background_color(Some(c)),
                None => Ok(()),
            },
            "bounds" => {
                let b = &a["value"];
                let mut r = Ok(());
                if let (Some(wd), Some(ht)) = (b["width"].as_f64(), b["height"].as_f64()) {
                    r = w.set_size(tauri::LogicalSize::new(wd, ht));
                }
                if let (false, Some(x), Some(y)) = (test, b["x"].as_f64(), b["y"].as_f64()) {
                    r = r.and_then(|_| w.set_position(tauri::LogicalPosition::new(x, y)));
                }
                r
            }
            "content-size" => {
                let b = &a["value"];
                w.set_size(tauri::LogicalSize::new(b["width"].as_f64().unwrap_or(800.0), b["height"].as_f64().unwrap_or(600.0)))
            }
            other => return Err(format!("no window op {other:?}")),
        };
        r.map_err(|e| e.to_string())?;
        Ok(json!({ "bounds": bounds_of(&w) }))
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn mail_link_is_the_reserved_address_only() {
        assert!(super::is_mail_link("http://127.0.0.1:9/vibedeck-mail-link?u=https%3A%2F%2Fexample.test"));
        assert!(!super::is_mail_link("http://127.0.0.1:90/vibedeck-mail-link?u=x"));
        assert!(!super::is_mail_link("https://example.test/vibedeck-mail-link?u=x"));
        assert!(!super::is_mail_link("http://127.0.0.1:9/vibedeck-mail-link?other=x&u=y"));
    }
    use super::*;

    #[test]
    fn pop_out_windows_have_view_ids_of_their_own() {
        // A pop-out ("app-<n>") as a view's window, and back.
        assert_eq!(app_label_of_wid(APP_WID_BASE + 2).as_deref(), Some("app-2"));
        assert_eq!(app_label_of_wid(APP_WID_BASE + 999_999).as_deref(), Some("app-999999"));
        assert_eq!(wid_of_app_label("app-2"), Some(APP_WID_BASE + 2));
        assert_eq!(wid_of_app_label("app-123456").and_then(app_label_of_wid).as_deref(), Some("app-123456"));
        // Never the main window or window-create's own windows, nothing out of range.
        for wid in [0, 1, 2, 3, 1000, APP_WID_BASE, APP_WID_BASE + 1_000_000] {
            assert_eq!(app_label_of_wid(wid), None, "{wid}");
        }
        for bad in ["main", "app-", "app-0", "app-x", "app-1234567", "w2", ""] {
            assert_eq!(wid_of_app_label(bad), None, "{bad}");
        }
    }

    #[test]
    fn only_moved_pages_go_back_when_their_window_closes() {
        let pop = APP_WID_BASE + 2;
        // The Browser tab's page, made in the main window, shown in a pop-out: it goes back.
        assert!(goes_home(pop, 1, pop));
        assert!(goes_home(pop, 0, pop));
        // A pop-out's own pages, and pages in other windows, don't.
        assert!(!goes_home(pop, pop, pop));
        assert!(!goes_home(1, 1, pop));
        assert!(!goes_home(5, 5, 5));
        assert!(!goes_home(APP_WID_BASE + 3, 1, pop));
        // A page moved into a window-create window goes back too; the main window closing moves nothing.
        assert!(goes_home(5, 1, 5));
        assert!(!goes_home(1, 1, 1));
        assert!(!goes_home(0, 1, 1));
    }

    #[test]
    fn guests_say_only_their_one_thing() {
        assert!(guest_may("browserGuest", "send", "vibedeck-browser:event"));
        assert!(guest_may("evaniSiteGuest", "invoke", "evaniSite:bridge"));
        for (p, k, c) in [
            ("browserGuest", "invoke", "vibedeck-browser:event"),
            ("browserGuest", "send", "vibedeck:settings:set"),
            ("evaniSiteGuest", "send", "evaniSite:bridge"),
            ("evaniSiteGuest", "invoke", "vibedeck-browser:event"),
            ("index", "invoke", "evaniSite:bridge"),
            ("other", "send", "vibedeck-browser:event"),
        ] {
            assert!(!guest_may(p, k, c), "{p} {k} {c}");
        }
    }

    #[test]
    fn preload_names_are_plain() {
        assert_eq!(preload_name(&Value::from("browserGuest")).as_deref(), Some("browserGuest"));
        for bad in ["../index", "a/b", "", "x.js", "a b"] {
            assert!(preload_name(&Value::from(bad)).is_none(), "{bad}");
        }
        assert!(preload_name(&Value::from(3)).is_none());
    }

    #[test]
    fn decisions_and_own_loads_match_loosely() {
        assert_eq!(decision_key("https://a.example/p?q=1#frag"), "https://a.example/p?q=1");
        assert!(same_page("https://Example.com", "https://example.com/"));
        assert!(same_page("http://127.0.0.1:5000/x#a", "http://127.0.0.1:5000/x"));
        assert!(!same_page("https://example.com/a", "https://example.com/b"));
    }

    #[test]
    fn the_preload_runs_inside_its_wrapper() {
        let s = preload_script("ipcRenderer.send('x')", "abc123");
        assert!(s.contains("ipcRenderer.send('x')") && s.contains("'abc123'") && !s.contains("__NONCE__") && !s.contains("/*__CODE__*/"));
        // Code that mentions the placeholders is left alone.
        let s = preload_script("const a = '__NONCE__'", "n1");
        assert!(s.contains("const a = '__NONCE__'"));
        let m = main_world_stub("n1");
        assert!(m.contains("'n1'") && m.contains("window !== window.top"));
    }
}
