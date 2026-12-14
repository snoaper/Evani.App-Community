// Raw WebView2 for every page that isn't the main page (stage 2, B1): the
// Browser tab, App Studio panes, the website view, the X and usage-reset
// windows. Self-contained: plain closures in, no link code here.
//
// Why raw: Tauri gives each webview it makes __TAURI_INTERNALS__ and every app
// protocol, and doesn't pass on WebView2 profiles, the context menu setting or
// browser keys. So guests are controllers made here, each in a child window
// of a Tauri window, in the main page's environment (one browser process).
// A partition is a WebView2 profile in that environment.
//
// The environment is made here too and given to Tauri (with_environment), so
// the app's schemes are real schemes, registered when it is made:
// vibedeck-asset://<token>/, vibedeck-artifact://v<id>/ and mailimg://.
//
// Threads: everything here runs on the UI thread. An answer that comes later
// (from the sidecar) goes through a Later, which posts back to the UI thread;
// a Later dropped unanswered gives its safe default (deny, cancel, 500).

#![allow(dead_code)] // phase 2 wires these to the link

use std::any::Any;
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{
    take_pwstr, AcceleratorKeyPressedEventHandler, AddScriptToExecuteOnDocumentCreatedCompletedHandler, CallDevToolsProtocolMethodCompletedHandler,
    FrameChildFrameCreatedEventHandler, FrameContentLoadingEventHandler, FrameCreatedEventHandler, FrameDestroyedEventHandler,
    FrameNavigationCompletedEventHandler, FrameNavigationStartingEventHandler, FramePermissionRequestedEventHandler, CapturePreviewCompletedHandler, GetProcessExtendedInfosCompletedHandler,
    ClearBrowsingDataCompletedHandler, ContainsFullScreenElementChangedEventHandler, ContextMenuRequestedEventHandler, DOMContentLoadedEventHandler, HistoryChangedEventHandler, CoreWebView2CustomSchemeRegistration, CoreWebView2EnvironmentOptions,
    CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler, DevToolsProtocolEventReceivedEventHandler,
    DocumentTitleChangedEventHandler, DownloadStartingEventHandler, ExecuteScriptCompletedHandler, LaunchingExternalUriSchemeEventHandler,
    NavigationCompletedEventHandler, NavigationStartingEventHandler, NewWindowRequestedEventHandler, PermissionRequestedEventHandler,
    ProcessFailedEventHandler, ScriptDialogOpeningEventHandler, SourceChangedEventHandler, StateChangedEventHandler, WebResourceRequestedEventHandler, WindowCloseRequestedEventHandler,
};
use windows::core::{w, Interface, BOOL, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::System::Com::{CoInitializeEx, IStream, COINIT_APARTMENTTHREADED, STREAM_SEEK_SET};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, SetFocus, VK_CONTROL, VK_MENU, VK_SHIFT};
use windows::Win32::UI::Shell::SHCreateMemStream;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetParent, GetWindow, RegisterClassExW, SetParent, SetWindowPos, ShowWindow, CS_HREDRAW, CS_VREDRAW, GW_CHILD,
    HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOWNA, WINDOW_EX_STYLE, WM_SETFOCUS,
    WNDCLASSEXW, WS_CHILD, WS_CLIPCHILDREN, WS_VISIBLE,
};

pub use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2Controller, ICoreWebView2Environment};

// ---- Posting to the UI thread, and answers that come later ----

pub type Task = Box<dyn FnOnce() + Send>;
/// Runs a task on the UI thread (Tauri: app.run_on_main_thread).
pub type Post = Arc<dyn Fn(Task) + Send + Sync>;

static POST: Mutex<Option<Post>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);

/// Once, at start: how to reach the UI thread.
pub fn init(post: Post) {
    *POST.lock().unwrap() = Some(post);
}

pub fn post(task: Task) {
    let p = POST.lock().unwrap().clone();
    match p {
        Some(p) => p(task),
        None => eprintln!("[wv2] no UI thread to post to"),
    }
}

fn next_id() -> u64 {
    NEXT.fetch_add(1, Ordering::Relaxed)
}

type Waiting = Box<dyn FnOnce(Box<dyn Any>)>;

thread_local! {
    // What the UI thread does with an answer when it comes (deferrals, COM objects: not Send).
    static WAITING: RefCell<HashMap<u64, Waiting>> = RefCell::new(HashMap::new());
}

/// An answer the UI thread is waiting for. Answer it from any thread; dropped
/// unanswered, it gives its fallback.
pub struct Later<T: Send + 'static> {
    id: u64,
    fallback: Option<T>,
}

impl<T: Send + 'static> Later<T> {
    /// On the UI thread: `then` runs there with the answer.
    fn new(fallback: T, then: impl FnOnce(T) + 'static) -> Self {
        let id = next_id();
        let f: Waiting = Box::new(move |v: Box<dyn Any>| {
            if let Ok(v) = v.downcast::<T>() {
                then(*v)
            }
        });
        WAITING.with(|w| w.borrow_mut().insert(id, f));
        Later { id, fallback: Some(fallback) }
    }

    pub fn answer(mut self, value: T) {
        self.fallback = None;
        settle(self.id, value);
    }
}

impl<T: Send + 'static> Drop for Later<T> {
    fn drop(&mut self) {
        if let Some(v) = self.fallback.take() {
            settle(self.id, v);
        }
    }
}

fn settle<T: Send + 'static>(id: u64, value: T) {
    post(Box::new(move || {
        let f = WAITING.with(|w| w.borrow_mut().remove(&id));
        if let Some(f) = f {
            f(Box::new(value));
        }
    }));
}

/// A callback that runs at most once, shared by a COM handler and the error path.
struct Once1<A>(Rc<RefCell<Option<Box<dyn FnOnce(A)>>>>);

impl<A> Clone for Once1<A> {
    fn clone(&self) -> Self {
        Once1(self.0.clone())
    }
}

impl<A> Once1<A> {
    fn new(f: impl FnOnce(A) + 'static) -> Self {
        Once1(Rc::new(RefCell::new(Some(Box::new(f)))))
    }
    fn call(&self, a: A) {
        let f = self.0.borrow_mut().take();
        if let Some(f) = f {
            f(a)
        }
    }
}

fn err(e: windows::core::Error) -> String {
    format!("{e}")
}

unsafe fn pw(f: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>) -> String {
    let mut p = PWSTR::null();
    match f(&mut p) {
        Ok(()) => take_pwstr(p),
        Err(_) => String::new(),
    }
}

unsafe fn flag(f: impl FnOnce(*mut BOOL) -> windows::core::Result<()>) -> bool {
    let mut b = BOOL::default();
    f(&mut b).is_ok() && b.as_bool()
}

/// What WebView2 says about a process that failed: its kind
/// (COREWEBVIEW2_PROCESS_FAILED_KIND), and where the runtime has them its
/// reason (COREWEBVIEW2_PROCESS_FAILED_REASON) and exit code. Every WebView2 in
/// the environment hears about the same GPU or utility process (crash report
/// 5f70ea0c, 14 Nov 2026): bridge/shim/processGone.cjs reports it once.
pub fn failure_facts(args: Option<&ICoreWebView2ProcessFailedEventArgs>) -> Value {
    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
    let mut out = json!({});
    if let Some(a) = args {
        unsafe {
            let _ = a.ProcessFailedKind(&mut kind);
            if let Ok(a2) = a.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
                if a2.Reason(&mut reason).is_ok() {
                    out["reason"] = json!(reason.0);
                }
                let mut code = 0i32;
                if a2.ExitCode(&mut code).is_ok() {
                    out["exitCode"] = json!(code);
                }
            }
        }
    }
    out["kind"] = json!(kind.0);
    out
}

// ---- Schemes and the environment ----

pub const ASSET: &str = "vibedeck-asset";
pub const ARTIFACT: &str = "vibedeck-artifact";
pub const MAILIMG: &str = "mailimg";
/// The main page's origin (assets.rs: http://evani.localhost on Windows).
pub const MAIN_ORIGIN: &str = "http://evani.localhost";

#[derive(Clone, Debug)]
pub struct Scheme {
    pub name: &'static str,
    /// Origins that may request it with an Origin header (fetch). Pictures and
    /// frames send none.
    pub origins: Vec<String>,
}

/// Electron's registerSchemesAsPrivileged (assetProtocol.ts): standard (with a
/// host) and secure. Only the main page may fetch them.
pub fn app_schemes() -> Vec<Scheme> {
    vec![
        Scheme { name: ASSET, origins: vec![MAIN_ORIGIN.into()] },
        Scheme { name: ARTIFACT, origins: vec![] },
        Scheme { name: MAILIMG, origins: vec![MAIN_ORIGIN.into()] },
    ]
}

pub struct EnvSpec {
    pub data_dir: PathBuf,
    /// The whole argument line (Tauri ignores its own when given an environment).
    pub browser_args: String,
    pub schemes: Vec<Scheme>,
}

thread_local! {
    // WebView2 refuses different options for one data folder: one environment each.
    static ENVS: RefCell<HashMap<PathBuf, ICoreWebView2Environment>> = RefCell::new(HashMap::new());
}

pub fn environment_of(data_dir: &Path) -> Option<ICoreWebView2Environment> {
    ENVS.with(|e| e.borrow().get(data_dir).cloned())
}

/// Its browser process ended (guests.rs renew_environment): the next
/// environment() for the folder makes a new one.
pub fn forget_environment(data_dir: &Path) {
    ENVS.with(|e| e.borrow_mut().remove(data_dir));
}

/// The environment for a data folder: made once, then shared.
pub fn environment(spec: &EnvSpec, done: impl FnOnce(Result<ICoreWebView2Environment, String>) + 'static) {
    if let Some(env) = environment_of(&spec.data_dir) {
        return done(Ok(env));
    }
    // WebView2 needs COM on the UI thread; Tauri may not have started it yet
    // (before its first window). A second call is harmless.
    let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let done = Once1::new(done);
    let d = done.clone();
    let dir = spec.data_dir.clone();
    let options = CoreWebView2EnvironmentOptions::default();
    unsafe {
        options.set_additional_browser_arguments(spec.browser_args.clone());
        let regs = spec
            .schemes
            .iter()
            .map(|s| {
                let r = CoreWebView2CustomSchemeRegistration::new(s.name.to_string());
                r.set_treat_as_secure(true);
                r.set_has_authority_component(true);
                r.set_allowed_origins(s.origins.clone());
                Some(ICoreWebView2CustomSchemeRegistration::from(r))
            })
            .collect();
        options.set_scheme_registrations(regs);
    }
    let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |hr, env| {
        let r = hr.map_err(err).and_then(|_| env.ok_or_else(|| "no environment".to_string()));
        if let Ok(env) = &r {
            ENVS.with(|e| e.borrow_mut().insert(dir, env.clone()));
        }
        d.call(r);
        Ok(())
    }));
    let started = unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &HSTRING::from(spec.data_dir.as_path()), &ICoreWebView2EnvironmentOptions::from(options), &handler) };
    if let Err(e) = started {
        done.call(Err(err(e)));
    }
}

/// The WebView2 runtime's version ("140.0.3485.54").
pub fn browser_version(env: &ICoreWebView2Environment) -> String {
    unsafe { pw(|p| env.BrowserVersionString(p)) }
}

/// The same, waiting (pumps messages): for start-up, before the window exists.
pub fn environment_now(spec: &EnvSpec) -> Result<ICoreWebView2Environment, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    environment(spec, move |r| {
        let _ = tx.send(r);
    });
    webview2_com::wait_with_pump(rx).map_err(|e| e.to_string())?
}

// ---- Partitions as profiles ----

#[derive(Clone, Debug, PartialEq)]
pub struct Profile {
    /// Empty: the environment's default profile (the main page's).
    pub name: String,
    pub in_private: bool,
}

fn fnv32(s: &str) -> u32 {
    s.bytes().fold(0x811c9dc5u32, |h, b| (h ^ b as u32).wrapping_mul(0x01000193))
}

/// An Electron partition as a WebView2 profile: "persist:x" is kept on disk,
/// any other name lives in memory (InPrivate), "" is the default session.
/// Profile names take few characters, at most 64, and ignore case, so a name
/// that had to change gets a hash of the original.
pub fn profile_of(partition: &str) -> Profile {
    if partition.is_empty() {
        return Profile { name: String::new(), in_private: false };
    }
    let (persist, raw) = match partition.strip_prefix("persist:") {
        Some(r) => (true, r),
        None => (false, partition),
    };
    let mut clean: String = raw.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c.to_ascii_lowercase() } else { '_' }).collect();
    let changed = clean != raw || clean.len() > 40;
    clean.truncate(40);
    let mut name = format!("{}-{clean}", if persist { "p" } else { "m" });
    if changed {
        name.push_str(&format!("~{:08x}", fnv32(raw)));
    }
    Profile { name, in_private: !persist }
}

// ---- The app's schemes, answered from Rust ----

pub struct Request {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn text(status: u16, text: &str) -> Self {
        Response { status, headers: vec![("content-type".into(), "text/plain; charset=utf-8".into())], body: text.as_bytes().to_vec() }
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        416 => "Range Not Satisfiable",
        500 => "Internal Server Error",
        _ => "",
    }
}

fn read_stream(s: &IStream) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut buf = [0u8; 16384];
    loop {
        let mut n = 0u32;
        unsafe { s.Read(buf.as_mut_ptr() as *mut _, buf.len() as u32, Some(&mut n)) }.ok().map_err(err)?;
        if n == 0 {
            break;
        }
        out.extend_from_slice(&buf[..n as usize]);
    }
    Ok(out)
}

unsafe fn request_of(req: &ICoreWebView2WebResourceRequest) -> Request {
    let mut headers = Vec::new();
    if let Ok(it) = req.Headers().and_then(|h| h.GetIterator()) {
        let mut more = BOOL::default();
        let _ = it.HasCurrentHeader(&mut more);
        while more.as_bool() {
            let (mut k, mut v) = (PWSTR::null(), PWSTR::null());
            if it.GetCurrentHeader(&mut k, &mut v).is_ok() {
                headers.push((take_pwstr(k), take_pwstr(v)));
            }
            if it.MoveNext(&mut more).is_err() {
                break;
            }
        }
    }
    let body = req.Content().ok().and_then(|s| read_stream(&s).ok()).unwrap_or_default();
    Request { method: pw(|p| req.Method(p)), url: pw(|p| req.Uri(p)), headers, body }
}

unsafe fn response_of(env: &ICoreWebView2Environment, r: &Response) -> windows::core::Result<ICoreWebView2WebResourceResponse> {
    let headers: String = r.headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
    let stream = if r.body.is_empty() { None } else { SHCreateMemStream(Some(r.body.as_slice())) };
    env.CreateWebResourceResponse(stream.as_ref(), r.status as i32, &HSTRING::from(reason(r.status)), &HSTRING::from(headers))
}

unsafe fn add_filter(webview: &ICoreWebView2, pattern: &str) -> windows::core::Result<()> {
    let p = HSTRING::from(pattern);
    match webview.cast::<ICoreWebView2_22>() {
        // Also frames and workers of other origins (WebView2Feedback #1114).
        Ok(w22) => w22.AddWebResourceRequestedFilterWithRequestSourceKinds(&p, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL),
        Err(_) => webview.AddWebResourceRequestedFilter(&p, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL),
    }
}

fn scheme_of(url: &str) -> String {
    url.split(':').next().unwrap_or("").to_ascii_lowercase()
}

/// Answers `schemes` for one webview (the main page; Electron's
/// protocol.handle). Each request waits for its Later; the UI thread doesn't.
pub fn serve_schemes(webview: &ICoreWebView2, env: &ICoreWebView2Environment, schemes: &[&str], handler: impl Fn(Request, Later<Response>) + 'static) -> Result<(), String> {
    let names: Vec<String> = schemes.iter().map(|s| s.to_ascii_lowercase()).collect();
    let env = env.clone();
    unsafe {
        for s in &names {
            add_filter(webview, &format!("{s}:*")).map_err(err)?;
        }
        let mut token = 0i64;
        webview
            .add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let req = args.Request()?;
                    // Tauri's own handler on this webview answers http://evani.localhost:
                    // leave its requests (and their bodies) alone.
                    if !names.contains(&scheme_of(&pw(|p| req.Uri(p)))) {
                        return Ok(());
                    }
                    let request = request_of(&req);
                    let deferral = args.GetDeferral()?;
                    let env = env.clone();
                    let later = Later::new(Response::text(500, "no answer"), move |r: Response| {
                        if let Ok(resp) = response_of(&env, &r) {
                            let _ = args.SetResponse(&resp);
                        }
                        let _ = deferral.Complete();
                    });
                    handler(request, later);
                    Ok(())
                })),
                &mut token,
            )
            .map_err(err)?;
    }
    Ok(())
}

// ---- Scripts in every document ----

/// Takes window.chrome.webview away (WebView2's postMessage route, which
/// Tauri's IPC falls back on). `frames_only`: not in the top document (the
/// main page keeps its own; its frames lose it).
pub fn no_webview_script(frames_only: bool) -> String {
    let skip = if frames_only { "if (window.top === window.self) return;" } else { "" };
    format!(
        "(() => {{ {skip} const c = window.chrome; if (!c || !('webview' in c)) return;\n\
         try {{ delete c.webview }} catch (e) {{}}\n\
         if (!('webview' in c)) return;\n\
         try {{ Object.defineProperty(c, 'webview', {{ value: undefined, writable: false, configurable: false }}) }} catch (e) {{}}\n\
         if (c.webview === undefined) return;\n\
         try {{ const o = {{}}; for (const k of Object.getOwnPropertyNames(c)) if (k !== 'webview') {{ try {{ o[k] = c[k] }} catch (e) {{}} }}\n\
           Object.defineProperty(window, 'chrome', {{ value: o, writable: false, configurable: false, enumerable: true }}) }} catch (e) {{}}\n\
         }})()"
    )
}

/// A script for every new document, top and frames (AddScriptToExecuteOnDocumentCreated).
pub fn add_document_script(webview: &ICoreWebView2, js: &str) -> Result<(), String> {
    let handler = AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(|_, _| Ok(())));
    unsafe { webview.AddScriptToExecuteOnDocumentCreated(&HSTRING::from(js), &handler) }.map_err(err)
}

// ---- The main page's frames (Electron's will-frame-navigate on the main window) ----
//
// Each frame is watched from its creation (nested ones too, where WebView2
// has ICoreWebView2Frame7), so its address and parents are known when it
// navigates: the ask gets the frame's chain, as Electron's event.frame gives
// it (the artifact viewer's rule needs it). A frame's document request can go
// out before its navigation event (phase 1's finding): such a request waits
// for the decision (or is refused after FRAME_REQUEST_WAIT).

#[derive(Clone)]
pub struct FrameHooks {
    /// Never in a frame, refused without asking: the page's own origin.
    pub forbidden: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    /// A frame's navigation {url, isMainFrame: false, isRedirect,
    /// isUserInitiated, frameChain: the frame's address then its parents' up
    /// to the top, initiator: the initiating document's chain or null}: allow?
    /// None: not known yet (the sidecar is busy). The navigation goes on, an
    /// http(s) document's request waits for the answer, and the answer comes
    /// later through main_frame_decided. The UI thread never waits for the
    /// sidecar (10 Dec 2026: a busy sidecar froze the whole window for up to
    /// 3 s each time a custom tab, viewer or mail frame started loading).
    pub navigate: Arc<dyn Fn(&Value) -> Option<bool> + Send + Sync>,
    /// frame-refused {url, why}.
    pub note: Arc<dyn Fn(&str, Value) + Send + Sync>,
}

const FRAME_DECISION_TTL: std::time::Duration = std::time::Duration::from_secs(10);
const FRAME_REQUEST_WAIT: std::time::Duration = std::time::Duration::from_secs(2);
/// A frame whose answer comes later (FrameHooks::navigate None): its request
/// waits for it this long at most, then is refused (the answer's own wait,
/// guests.rs NAV_LATE, is shorter).
const FRAME_DECIDING_MAX: std::time::Duration = std::time::Duration::from_secs(15);

struct FrameNode {
    url: String,
    parent: Option<u64>,
}

struct WaitingRequest {
    key: String,
    url: String,
    at: std::time::Instant,
    args: ICoreWebView2WebResourceRequestedEventArgs,
    deferral: ICoreWebView2Deferral,
}

#[derive(Default)]
struct Frames {
    next: u64,
    hooks: Option<FrameHooks>,
    env: Option<ICoreWebView2Environment>,
    nodes: HashMap<u64, FrameNode>,
    /// Allowed navigations not yet committed: (frame, navigation id) -> address.
    pending: HashMap<(u64, u64), String>,
    /// Decisions not yet used by their document request (each used once):
    /// when, allow, and whether it came late (a late refusal answers 204, so the
    /// frame keeps its document, as a cancelled navigation does).
    decisions: HashMap<String, (std::time::Instant, bool, bool)>,
    /// Addresses whose navigation went on before its answer came (by doc_key).
    deciding: HashMap<String, std::time::Instant>,
    /// Document requests that came before their frame's navigation event.
    waiting: Vec<WaitingRequest>,
    warned_nested: bool,
}

impl Frames {
    fn chain_of(&self, id: u64, top: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut cur = Some(id);
        while let Some(c) = cur {
            let Some(n) = self.nodes.get(&c) else { break };
            out.push(n.url.clone());
            cur = n.parent;
            if out.len() > 24 {
                break;
            }
        }
        out.push(top.to_string());
        out
    }

    /// The initiating document, from the Referer (absent under no-referrer,
    /// as the app's frames and artifacts set): the page itself, a watched
    /// frame showing it, or a frame of the top's.
    fn initiator(&self, referer: &str, top: &str, forbidden: &dyn Fn(&str) -> bool) -> Option<Vec<String>> {
        if referer.is_empty() {
            return None;
        }
        if forbidden(referer) {
            return Some(vec![top.to_string()]);
        }
        if let Some((id, _)) = self.nodes.iter().find(|(_, n)| n.url == referer) {
            return Some(self.chain_of(*id, top));
        }
        Some(vec![referer.to_string(), top.to_string()])
    }
}

thread_local! {
    static FRAMES: RefCell<Frames> = RefCell::new(Frames::default());
}

fn doc_key(url: &str) -> String {
    url.split('#').next().unwrap_or("").to_string()
}

unsafe fn request_header(args: &ICoreWebView2NavigationStartingEventArgs, name: &str) -> String {
    let Ok(h) = args.RequestHeaders() else { return String::new() };
    let n = HSTRING::from(name);
    if !flag(|b| h.Contains(&n, b)) {
        return String::new();
    }
    pw(|p| h.GetHeader(&n, p))
}

/// The refusal a document request gets: 403, or for a refusal that came after
/// its navigation had started, an empty 204 (a navigation answered 204 leaves
/// the frame's current document where it is, as a cancelled one does).
pub(crate) fn refusal(late: bool) -> Response {
    if late {
        Response { status: 204, headers: Vec::new(), body: Vec::new() }
    } else {
        Response::text(403, "not allowed")
    }
}

unsafe fn refuse_request(args: &ICoreWebView2WebResourceRequestedEventArgs, late: bool) {
    let env = FRAMES.with(|f| f.borrow().env.clone());
    if let Some(env) = env {
        if let Ok(r) = response_of(&env, &refusal(late)) {
            let _ = args.SetResponse(&r);
        }
    }
}

/// A frame's navigation was decided: the requests waiting for it go on (or
/// get 403); with none waiting, the decision waits for its request.
unsafe fn frame_decided(url: &str, allow: bool) {
    frame_decided_as(url, allow, false)
}

unsafe fn frame_decided_as(url: &str, allow: bool, late: bool) {
    if !matches!(scheme_of(url).as_str(), "http" | "https") {
        return;
    }
    let key = doc_key(url);
    let waiting: Vec<WaitingRequest> = FRAMES.with(|f| {
        let mut f = f.borrow_mut();
        let (mine, rest): (Vec<_>, Vec<_>) = f.waiting.drain(..).partition(|w| w.key == key);
        f.waiting = rest;
        if mine.is_empty() {
            f.decisions.retain(|_, d| d.0.elapsed() < FRAME_DECISION_TTL);
            f.decisions.insert(key.clone(), (std::time::Instant::now(), allow, late));
        }
        mine
    });
    for w in waiting {
        if !allow {
            refuse_request(&w.args, late);
        }
        let _ = w.deferral.Complete();
    }
}

/// On the UI thread: the answer for a main-page frame whose navigation went on
/// before it came (FrameHooks::navigate None). Its document's request, waiting
/// or still to come, goes on, or gets 204 so the frame keeps what it showed.
pub fn main_frame_decided(url: &str, allow: bool) {
    let key = doc_key(url);
    let note = FRAMES.with(|f| {
        let mut f = f.borrow_mut();
        f.deciding.remove(&key);
        f.hooks.as_ref().map(|h| h.note.clone())
    });
    if !allow {
        if let Some(n) = &note {
            let why = if matches!(scheme_of(url).as_str(), "http" | "https") { "its navigation was refused" } else { "its navigation was refused after it had started (the answer came late)" };
            n("frame-refused", json!({ "url": url, "why": why }));
        }
    }
    unsafe { frame_decided_as(url, allow, true) }
}

/// Requests still waiting after FRAME_REQUEST_WAIT: refused (one whose answer
/// is on its way, FrameHooks::navigate None, waits up to FRAME_DECIDING_MAX).
fn expire_waiting() {
    let old: Vec<WaitingRequest> = FRAMES.with(|f| {
        let mut f = f.borrow_mut();
        f.deciding.retain(|_, at| at.elapsed() < FRAME_DECIDING_MAX);
        let deciding = std::mem::take(&mut f.deciding);
        let (old, rest): (Vec<_>, Vec<_>) = f.waiting.drain(..).partition(|w| w.at.elapsed() >= FRAME_REQUEST_WAIT && !deciding.contains_key(&w.key));
        f.deciding = deciding;
        f.waiting = rest;
        old
    });
    let note = FRAMES.with(|f| f.borrow().hooks.as_ref().map(|h| h.note.clone()));
    for w in old {
        unsafe {
            refuse_request(&w.args, false);
            let _ = w.deferral.Complete();
        }
        if let Some(n) = &note {
            n("frame-refused", json!({ "url": w.url, "why": "no navigation decision in time" }));
        }
    }
}

unsafe fn frame_navigation(top: &ICoreWebView2, id: u64, args: &ICoreWebView2NavigationStartingEventArgs) -> windows::core::Result<()> {
    let Some(h) = FRAMES.with(|f| f.borrow().hooks.clone()) else { return Ok(()) };
    let mut info = nav_info(args, false);
    let url = info["url"].as_str().unwrap_or("").to_string();
    let mut nav = 0u64;
    let _ = args.NavigationId(&mut nav);
    if (h.forbidden)(&url) {
        args.SetCancel(true)?;
        (h.note)("frame-refused", json!({ "url": url, "why": "the page's own origin" }));
        frame_decided(&url, false);
        return Ok(());
    }
    let referer = request_header(args, "Referer");
    let top_url = pw(|p| top.Source(p));
    let (chain, initiator) = FRAMES.with(|f| {
        let f = f.borrow();
        (f.chain_of(id, &top_url), f.initiator(&referer, &top_url, &*h.forbidden))
    });
    info["frameChain"] = json!(chain);
    info["initiator"] = json!(initiator);
    // As Electron's will-frame-navigate (no borrow held), but never waiting on
    // a busy sidecar: None goes on, and an http(s) frame is decided at its
    // document's request (main_frame_decided).
    let Some(allow) = (h.navigate)(&info) else {
        let http = matches!(scheme_of(&url).as_str(), "http" | "https");
        FRAMES.with(|f| {
            let mut f = f.borrow_mut();
            f.pending.insert((id, nav), url.clone());
            if http {
                f.deciding.insert(doc_key(&url), std::time::Instant::now());
            }
        });
        if http {
            std::thread::spawn(|| {
                std::thread::sleep(FRAME_DECIDING_MAX + std::time::Duration::from_millis(50));
                post(Box::new(expire_waiting));
            });
        }
        return Ok(());
    };
    if !allow {
        args.SetCancel(true)?;
    } else {
        FRAMES.with(|f| f.borrow_mut().pending.insert((id, nav), url.clone()));
    }
    frame_decided(&url, allow);
    Ok(())
}

unsafe fn watch_frame(top: &ICoreWebView2, frame: ICoreWebView2Frame, parent: Option<u64>) {
    let id = FRAMES.with(|f| {
        let mut f = f.borrow_mut();
        f.next += 1;
        let id = f.next;
        f.nodes.insert(id, FrameNode { url: String::new(), parent });
        id
    });
    let mut t = 0i64;
    let Ok(f2) = frame.cast::<ICoreWebView2Frame2>() else {
        eprintln!("[shell] a frame in the main page can't be watched (WebView2 too old)");
        return;
    };
    let top2 = top.clone();
    let _ = f2.add_NavigationStarting(
        &FrameNavigationStartingEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            frame_navigation(&top2, id, &args)
        })),
        &mut t,
    );
    // Committed (before the document's scripts run): the frame's address now.
    let _ = f2.add_ContentLoading(
        &FrameContentLoadingEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut nav = 0u64;
            let _ = args.NavigationId(&mut nav);
            let error = flag(|b| args.IsErrorPage(b));
            FRAMES.with(|f| {
                let mut f = f.borrow_mut();
                if let Some(url) = f.pending.remove(&(id, nav)) {
                    if !error {
                        if let Some(n) = f.nodes.get_mut(&id) {
                            n.url = url;
                        }
                    }
                }
            });
            Ok(())
        })),
        &mut t,
    );
    let _ = f2.add_NavigationCompleted(
        &FrameNavigationCompletedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut nav = 0u64;
            let _ = args.NavigationId(&mut nav);
            FRAMES.with(|f| f.borrow_mut().pending.remove(&(id, nav)));
            Ok(())
        })),
        &mut t,
    );
    let _ = frame.add_Destroyed(
        &FrameDestroyedEventHandler::create(Box::new(move |_, _| {
            FRAMES.with(|f| {
                let mut f = f.borrow_mut();
                f.nodes.remove(&id);
                f.pending.retain(|k, _| k.0 != id);
            });
            Ok(())
        })),
        &mut t,
    );
    match frame.cast::<ICoreWebView2Frame7>() {
        Ok(f7) => {
            let top3 = top.clone();
            let _ = f7.add_FrameCreated(
                &FrameChildFrameCreatedEventHandler::create(Box::new(move |_, args| {
                    if let Some(child) = args.and_then(|a| a.Frame().ok()) {
                        watch_frame(&top3, child, Some(id));
                    }
                    Ok(())
                })),
                &mut t,
            );
        }
        Err(_) => {
            let first = FRAMES.with(|f| !std::mem::replace(&mut f.borrow_mut().warned_nested, true));
            if first {
                eprintln!("[shell] frames inside the main page's frames aren't watched (WebView2 has no ICoreWebView2Frame7): only their own-origin check applies");
            }
        }
    }
}

/// The main page's frames: every navigation asked with its frame chain, the
/// page's own origin never in a frame, chrome.webview gone from frames, and
/// frame documents' requests held to the same decisions. Once, for the main page.
pub fn guard_frames(webview: &ICoreWebView2, env: &ICoreWebView2Environment, hooks: FrameHooks) -> Result<(), String> {
    FRAMES.with(|f| {
        let mut f = f.borrow_mut();
        f.hooks = Some(hooks.clone());
        f.env = Some(env.clone());
    });
    add_document_script(webview, &no_webview_script(true))?;
    decide_script_dialogs(webview)?;
    unsafe {
        let mut t = 0i64;
        // Every frame at any depth (watched or not): never the page's own origin.
        let hk = hooks.clone();
        webview
            .add_FrameNavigationStarting(
                &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let url = pw(|p| args.Uri(p));
                    if (hk.forbidden)(&url) {
                        args.SetCancel(true)?;
                        (hk.note)("frame-refused", json!({ "url": url, "why": "the page's own origin" }));
                    }
                    Ok(())
                })),
                &mut t,
            )
            .map_err(err)?;
        let w4: ICoreWebView2_4 = webview.cast().map_err(err)?;
        let top = webview.clone();
        w4.add_FrameCreated(
            &FrameCreatedEventHandler::create(Box::new(move |_, args| {
                if let Some(f) = args.and_then(|a| a.Frame().ok()) {
                    watch_frame(&top, f, None);
                }
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;
        // Frame documents (pages only; their service workers' fetches are theirs).
        let any = HSTRING::from("*");
        match webview.cast::<ICoreWebView2_22>() {
            Ok(w22) => w22.AddWebResourceRequestedFilterWithRequestSourceKinds(&any, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_DOCUMENT),
            Err(_) => webview.AddWebResourceRequestedFilter(&any, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT),
        }
        .map_err(err)?;
        let hk = hooks.clone();
        webview
            .add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut context = COREWEBVIEW2_WEB_RESOURCE_CONTEXT::default();
                    let _ = args.ResourceContext(&mut context);
                    if context != COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT {
                        return Ok(());
                    }
                    let url = pw(|p| args.Request()?.Uri(p));
                    // The page's own (Tauri answers; own-origin frames are cancelled
                    // at their navigation) and the app's schemes (protocol.cjs; a
                    // frame's navigation there is decided at its event): not here.
                    if !matches!(scheme_of(&url).as_str(), "http" | "https") || (hk.forbidden)(&url) {
                        return Ok(());
                    }
                    let key = doc_key(&url);
                    let decided = FRAMES.with(|f| {
                        let mut f = f.borrow_mut();
                        f.decisions.retain(|_, d| d.0.elapsed() < FRAME_DECISION_TTL);
                        f.decisions.remove(&key).map(|d| (d.1, d.2))
                    });
                    match decided {
                        Some((true, _)) => {}
                        Some((false, late)) => {
                            refuse_request(&args, late);
                            // A late refusal was noted when it came (main_frame_decided).
                            if !late {
                                (hk.note)("frame-refused", json!({ "url": url, "why": "its navigation was refused" }));
                            }
                        }
                        None => {
                            let deferral = args.GetDeferral()?;
                            FRAMES.with(|f| f.borrow_mut().waiting.push(WaitingRequest { key, url, at: std::time::Instant::now(), args, deferral }));
                            std::thread::spawn(|| {
                                std::thread::sleep(FRAME_REQUEST_WAIT + std::time::Duration::from_millis(50));
                                post(Box::new(expire_waiting));
                            });
                        }
                    }
                    Ok(())
                })),
                &mut t,
            )
            .map_err(err)?;
    }
    Ok(())
}

// ---- Script dialogs on the main page: decided here, never WebView2's own box ----
// 9 Dec 2026: the whole main window was blocked, every click a ding. The page was reloaded or navigated while a frame
// in it (one of the owner's own pages shown unsandboxed: App Studio, a page preview, a design or a live scene) had a
// beforeunload handler that asked to stay, so WebView2 opened its "Leave site? Changes you made may not be saved."
// box. It opened where nobody could see it and, being modal, disabled the main window. Evani.App's own page never asks
// that (it keeps nothing unsaved in the page). Now WebView2's own boxes are off for the page and its windows:
//   - "Leave site?": the page leaves (the reload or navigation goes on), with a line in the shell log naming the frame;
//   - alert and confirm (Evani.App's own "Remove this account?" questions): a box of ours that is always on top and in
//     front, never hidden behind or under a hidden window, shown after the event (its deferral), as WebView2's sample does;
//   - prompt: none (the page gets null; Evani.App's page never uses it).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DialogChoice {
    Leave,
    Tell,
    Ask,
    Nothing,
}

pub fn script_dialog_choice(kind: COREWEBVIEW2_SCRIPT_DIALOG_KIND) -> DialogChoice {
    if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_BEFOREUNLOAD {
        DialogChoice::Leave
    } else if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_ALERT {
        DialogChoice::Tell
    } else if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_CONFIRM {
        DialogChoice::Ask
    } else {
        DialogChoice::Nothing
    }
}

thread_local! {
    static DIALOGS: RefCell<Vec<(ICoreWebView2ScriptDialogOpeningEventArgs, ICoreWebView2Deferral, bool)>> = const { RefCell::new(Vec::new()) };
}

fn show_waiting_dialogs() {
    use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDOK, MB_ICONINFORMATION, MB_OK, MB_OKCANCEL, MB_SETFOREGROUND, MB_TASKMODAL, MB_TOPMOST};
    loop {
        let Some((args, deferral, ask)) = DIALOGS.with(|d| {
            let mut d = d.borrow_mut();
            (!d.is_empty()).then(|| d.remove(0))
        }) else {
            break;
        };
        unsafe {
            let text = HSTRING::from(pw(|p| args.Message(p)));
            let style = (if ask { MB_OKCANCEL } else { MB_OK }) | MB_ICONINFORMATION | MB_TOPMOST | MB_SETFOREGROUND | MB_TASKMODAL;
            let answer = MessageBoxW(None, &text, w!("Evani.App"), style);
            if !ask || answer == IDOK {
                let _ = args.Accept();
            }
            let _ = deferral.Complete();
        }
    }
}

pub fn decide_script_dialogs(webview: &ICoreWebView2) -> Result<(), String> {
    unsafe {
        webview.Settings().map_err(err)?.SetAreDefaultScriptDialogsEnabled(false).map_err(err)?;
        let mut t = 0i64;
        webview
            .add_ScriptDialogOpening(
                &ScriptDialogOpeningEventHandler::create(Box::new(|_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut kind = COREWEBVIEW2_SCRIPT_DIALOG_KIND::default();
                    args.Kind(&mut kind)?;
                    let from = pw(|p| args.Uri(p)).chars().take(160).collect::<String>();
                    match script_dialog_choice(kind) {
                        DialogChoice::Leave => {
                            eprintln!("[shell] main page: a frame asked \"Leave site?\" as the page unloaded; it leaves, no box: {from}");
                            args.Accept()?;
                        }
                        DialogChoice::Nothing => eprintln!("[shell] main page: a prompt() got no box: {from}"),
                        choice => {
                            let deferral = args.GetDeferral()?;
                            DIALOGS.with(|d| d.borrow_mut().push((args, deferral, choice == DialogChoice::Ask)));
                            post(Box::new(show_waiting_dialogs));
                        }
                    }
                    Ok(())
                })),
                &mut t,
            )
            .map_err(err)?;
    }
    Ok(())
}

// ---- Calls on any webview (guests, and the main page through with_webview) ----

pub fn navigate(webview: &ICoreWebView2, url: &str) -> Result<(), String> {
    unsafe { webview.Navigate(&HSTRING::from(url)) }.map_err(err)
}

/// Electron's loadURL with postData and extraHeaders.
pub fn navigate_with(webview: &ICoreWebView2, env: &ICoreWebView2Environment, url: &str, method: &str, headers: &[(String, String)], body: Option<&[u8]>) -> Result<(), String> {
    let lines: String = headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
    unsafe {
        let env2: ICoreWebView2Environment2 = env.cast().map_err(err)?;
        let stream = body.and_then(|b| SHCreateMemStream(Some(b)));
        let req = env2.CreateWebResourceRequest(&HSTRING::from(url), &HSTRING::from(method), stream.as_ref(), &HSTRING::from(lines)).map_err(err)?;
        let w2: ICoreWebView2_2 = webview.cast().map_err(err)?;
        w2.NavigateWithWebResourceRequest(&req).map_err(err)
    }
}

/// ExecuteScript: the result as JSON text (no promise waiting).
pub fn execute_script(webview: &ICoreWebView2, js: &str, done: impl FnOnce(Result<String, String>) + 'static) {
    let done = Once1::new(done);
    let d = done.clone();
    let handler = ExecuteScriptCompletedHandler::create(Box::new(move |hr, json| {
        d.call(hr.map(|_| json).map_err(err));
        Ok(())
    }));
    if let Err(e) = unsafe { webview.ExecuteScript(&HSTRING::from(js), &handler) } {
        done.call(Err(err(e)));
    }
}

/// A DevTools protocol call (no debugging port).
pub fn cdp(webview: &ICoreWebView2, method: &str, params: &Value, done: impl FnOnce(Result<Value, String>) + 'static) {
    let done = Once1::new(done);
    let d = done.clone();
    let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json| {
        d.call(match hr {
            Ok(()) => serde_json::from_str(&json).map_err(|e| e.to_string()),
            Err(e) => Err(if json.is_empty() { err(e) } else { json }),
        });
        Ok(())
    }));
    if let Err(e) = unsafe { webview.CallDevToolsProtocolMethod(&HSTRING::from(method), &HSTRING::from(params.to_string()), &handler) } {
        done.call(Err(err(e)));
    }
}

/// Which process runs a page's main frame: the one process in the list that
/// lists the frame. `(process id, frame ids it runs)`; the first match wins.
pub fn process_of_frame(frame: u32, procs: &[(i32, Vec<u32>)]) -> Option<i32> {
    procs.iter().find(|(pid, frames)| *pid > 0 && frames.contains(&frame)).map(|(pid, _)| *pid)
}

/// The operating-system process that renders this webview's page (its main
/// frame), for Monitor's memory figures. Needs a WebView2 runtime that knows
/// frame ids and process infos; an older one answers with an error and the
/// caller reports the memory as unknown.
pub fn page_process(webview: &ICoreWebView2, done: impl FnOnce(Result<i32, String>) + 'static) {
    let done = Once1::new(done);
    let started = (|| -> Result<(), String> {
        let frame = unsafe {
            let w20 = webview.cast::<ICoreWebView2_20>().map_err(|_| "this WebView2 runtime can't say which frame is the page".to_string())?;
            let mut id = 0u32;
            w20.FrameId(&mut id).map_err(err)?;
            id
        };
        let env = unsafe { webview.cast::<ICoreWebView2_2>().map_err(err)?.Environment().map_err(err)? };
        let env13 = env.cast::<ICoreWebView2Environment13>().map_err(|_| "this WebView2 runtime can't list its processes".to_string())?;
        let d = done.clone();
        let handler = GetProcessExtendedInfosCompletedHandler::create(Box::new(move |hr, list| {
            d.call(hr.map_err(err).and_then(|_| list.ok_or_else(|| "no process list".to_string())).and_then(|list| unsafe {
                let mut n = 0u32;
                list.Count(&mut n).map_err(err)?;
                let mut procs: Vec<(i32, Vec<u32>)> = Vec::new();
                for i in 0..n {
                    let Ok(info) = list.GetValueAtIndex(i) else { continue };
                    let mut pid = 0i32;
                    if info.ProcessInfo().and_then(|p| p.ProcessId(&mut pid)).is_err() {
                        continue;
                    }
                    let mut frames = Vec::new();
                    if let Ok(infos) = info.AssociatedFrameInfos() {
                        if let Ok(it) = infos.GetIterator() {
                            let mut has = BOOL(0);
                            while it.HasCurrent(&mut has).is_ok() && has.as_bool() {
                                if let Ok(f) = it.GetCurrent().and_then(|f| f.cast::<ICoreWebView2FrameInfo2>()) {
                                    let mut fid = 0u32;
                                    if f.FrameId(&mut fid).is_ok() {
                                        frames.push(fid);
                                    }
                                }
                                let mut more = BOOL(0);
                                if it.MoveNext(&mut more).is_err() || !more.as_bool() {
                                    break;
                                }
                            }
                        }
                    }
                    procs.push((pid, frames));
                }
                process_of_frame(frame, &procs).ok_or_else(|| "no process lists this page's frame".to_string())
            }));
            Ok(())
        }));
        unsafe { env13.GetProcessExtendedInfos(&handler).map_err(err) }
    })();
    if let Err(e) = started {
        done.call(Err(e));
    }
}

/// DevTools protocol events. Keep the receiver as long as you want them.
pub fn cdp_on(webview: &ICoreWebView2, event: &str, f: impl Fn(Value) + 'static) -> Result<ICoreWebView2DevToolsProtocolEventReceiver, String> {
    cdp_on_view(webview, event, move |_, v| f(v))
}

/// The same, with the webview that sent it (so handlers needn't hold it).
fn cdp_on_view(webview: &ICoreWebView2, event: &str, f: impl Fn(&ICoreWebView2, Value) + 'static) -> Result<ICoreWebView2DevToolsProtocolEventReceiver, String> {
    unsafe {
        let rx = webview.GetDevToolsProtocolEventReceiver(&HSTRING::from(event)).map_err(err)?;
        let mut token = 0i64;
        rx.add_DevToolsProtocolEventReceived(
            &DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |sender, args| {
                if let (Some(wv), Some(args)) = (sender, args) {
                    if let Ok(v) = serde_json::from_str(&pw(|p| args.ParameterObjectAsJson(p))) {
                        f(&wv, v);
                    }
                }
                Ok(())
            })),
            &mut token,
        )
        .map_err(err)?;
        Ok(rx)
    }
}

/// Electron's executeJavaScript(code, userGesture): promises are awaited, the
/// value comes back as JSON. `context`: an isolated world's context id.
pub fn evaluate(webview: &ICoreWebView2, expr: &str, context: Option<i64>, done: impl FnOnce(Result<Value, String>) + 'static) {
    let mut p = json!({ "expression": expr, "awaitPromise": true, "returnByValue": true, "userGesture": true });
    if let Some(c) = context {
        p["contextId"] = json!(c);
    }
    cdp(webview, "Runtime.evaluate", &p, move |r| {
        done(r.and_then(|v| match v.get("exceptionDetails") {
            Some(x) => Err(x["exception"]["description"].as_str().or(x["text"].as_str()).unwrap_or("script error").to_string()),
            None => Ok(v["result"]["value"].clone()),
        }))
    });
}

/// capturePage: what the page shows now, as PNG bytes.
pub fn capture_png(webview: &ICoreWebView2, done: impl FnOnce(Result<Vec<u8>, String>) + 'static) {
    let Some(stream) = (unsafe { SHCreateMemStream(None) }) else { return done(Err("no memory stream".into())) };
    let done = Once1::new(done);
    let d = done.clone();
    let s2 = stream.clone();
    let handler = CapturePreviewCompletedHandler::create(Box::new(move |hr| {
        d.call(hr.map_err(err).and_then(|_| {
            unsafe { s2.Seek(0, STREAM_SEEK_SET, None) }.map_err(err)?;
            read_stream(&s2)
        }));
        Ok(())
    }));
    if let Err(e) = unsafe { webview.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler) } {
        done.call(Err(err(e)));
    }
}

/// A preload in an isolated world (Electron's contextIsolation), main frame
/// only: the page's scripts can't see its globals. It sends text to Rust with
/// `binding(text)`; Rust talks back with evaluate() in the world's context.
///
/// No Runtime.enable (pages can detect it, and bot checks do), so a binding
/// added by world name never reaches a new document. Instead, for every new
/// document (Page.frameNavigated, main frame), Page.createIsolatedWorld gives
/// the context of the world the script already runs in, and the binding goes
/// on by context id. Until then the world keeps its messages; nothing is lost.
/// `on_context` gets each document's context id. Keep the receivers; `done`
/// once it is installed.
pub fn isolated_world(
    webview: &ICoreWebView2,
    world: &str,
    binding: &str,
    script: &str,
    on_context: impl Fn(i64) + 'static,
    on_message: impl Fn(i64, String) + 'static,
    done: impl FnOnce(Result<Vec<ICoreWebView2DevToolsProtocolEventReceiver>, String>) + 'static,
) {
    let wire = format!("{binding}Wire");
    let flush = format!("{binding}Flush");
    let js = |s: &str| serde_json::to_string(s).unwrap_or_default();
    // A page can't stop this: the world's own globals, set before its script.
    let source = format!(
        "if (globalThis === globalThis.top) {{\n(() => {{\n  const q = [];\n  const flush = () => {{ const f = globalThis[{w}]; if (typeof f !== 'function') return false; while (q.length) f(q.shift()); return true; }};\n  Object.defineProperty(globalThis, {b}, {{ value: (m) => {{ q.push(String(m)); flush(); }} }});\n  Object.defineProperty(globalThis, {f}, {{ value: flush }});\n}})();\n{script}\n}}",
        w = js(&wire),
        b = js(binding),
        f = js(&flush),
    );
    let on_context: Rc<dyn Fn(i64)> = Rc::new(on_context);
    let attach = {
        let (world, wire, flush, on_context) = (world.to_string(), wire.clone(), flush.clone(), on_context.clone());
        Rc::new(move |wv: &ICoreWebView2, frame: String| {
            let (wv2, wire, flush, on_context) = (wv.clone(), wire.clone(), flush.clone(), on_context.clone());
            cdp(wv, "Page.createIsolatedWorld", &json!({ "frameId": frame, "worldName": world }), move |r| {
                let Some(ctx) = r.ok().and_then(|v| v["executionContextId"].as_i64()) else { return };
                let wv3 = wv2.clone();
                cdp(&wv2, "Runtime.addBinding", &json!({ "name": wire, "executionContextId": ctx }), move |r| {
                    if r.is_ok() {
                        on_context(ctx);
                        evaluate(&wv3, &format!("globalThis[{}]()", serde_json::to_string(&flush).unwrap_or_default()), Some(ctx), |_| {});
                    }
                });
            });
        })
    };
    let a2 = attach.clone();
    let navigated = match cdp_on_view(webview, "Page.frameNavigated", move |wv, v| {
        if v["frame"]["parentId"].is_null() {
            if let Some(id) = v["frame"]["id"].as_str() {
                a2(wv, id.to_string());
            }
        }
    }) {
        Ok(rx) => rx,
        Err(e) => return done(Err(e)),
    };
    let called = match cdp_on(webview, "Runtime.bindingCalled", move |v| {
        if v["name"].as_str() == Some(wire.as_str()) {
            on_message(v["executionContextId"].as_i64().unwrap_or(0), v["payload"].as_str().unwrap_or("").to_string());
        }
    }) {
        Ok(rx) => rx,
        Err(e) => return done(Err(e)),
    };
    let wv = webview.clone();
    let world = world.to_string();
    cdp(webview, "Page.enable", &json!({}), move |r| {
        if let Err(e) = r {
            return done(Err(e));
        }
        let wv2 = wv.clone();
        let add = json!({ "source": source, "worldName": world, "runImmediately": true });
        cdp(&wv, "Page.addScriptToEvaluateOnNewDocument", &add, move |r| {
            if let Err(e) = r {
                return done(Err(e));
            }
            // The document there now: its frameNavigated has been and gone.
            let wv3 = wv2.clone();
            cdp(&wv2, "Page.getFrameTree", &json!({}), move |r| {
                if let Some(id) = r.ok().and_then(|v| v["frameTree"]["frame"]["id"].as_str().map(String::from)) {
                    attach(&wv3, id);
                }
                done(Ok(vec![navigated, called]))
            });
        });
    });
}

pub fn clear_data(webview: &ICoreWebView2, done: impl FnOnce(Result<(), String>) + 'static) {
    let done = Once1::new(done);
    let d = done.clone();
    let r = unsafe {
        webview.cast::<ICoreWebView2_13>().and_then(|w| w.Profile()).and_then(|p| p.cast::<ICoreWebView2Profile2>()).and_then(|p| {
            p.ClearBrowsingDataAll(&ClearBrowsingDataCompletedHandler::create(Box::new(move |hr| {
                d.call(hr.map_err(err));
                Ok(())
            })))
        })
    };
    if let Err(e) = r {
        done.call(Err(err(e)));
    }
}

// ---- Guests ----

pub enum NewWindow {
    Deny,
    /// A guest made for it in the opener's profile and not yet navigated.
    Guest(u64),
}

pub enum Download {
    Cancel,
    SaveTo(PathBuf),
}

type Ask<T> = Arc<dyn Fn(Value, Later<T>) + Send + Sync>;

/// What a guest asks and tells. Called on the UI thread.
#[derive(Clone)]
pub struct Hooks {
    /// Events: did-start-navigation, did-navigate(-in-page), did-finish-load,
    /// did-fail-load, page-title-updated, context-menu, accelerator,
    /// external-scheme-refused, render-process-gone, close-requested,
    /// download-updated, download-done, blocked-request, blocked-navigation.
    pub note: Arc<dyn Fn(&str, Value) + Send + Sync>,
    /// will-navigate, will-redirect (main frame), will-frame-navigate: allow?
    /// None (an http(s) frame only): the answer comes later; the frame's
    /// navigation goes on and its document's request waits (document_later).
    pub navigate: Arc<dyn Fn(&str, &Value) -> Option<bool> + Send + Sync>,
    /// A document's request (any frame), which can come before its frame's
    /// navigation event or after that was cancelled: may it go out? Refused
    /// ones answer 403. None: not known yet, see document_later.
    pub document: Arc<dyn Fn(&str) -> Option<bool> + Send + Sync>,
    /// A document's request `document` couldn't answer yet: answer `later`
    /// (from any thread) once known. It waits meanwhile; the UI thread doesn't.
    pub document_later: Arc<dyn Fn(&str, Later<bool>) + Send + Sync>,
    pub permission: Ask<bool>,
    pub new_window: Ask<NewWindow>,
    pub download: Ask<Download>,
}

/// Pages a guest may show (browserCore's check): web pages and about:blank.
pub fn page_allowed(url: &str) -> bool {
    matches!(scheme_of(url).as_str(), "http" | "https") || url == "about:blank"
}

/// Never in a guest, whatever a hook says: the shell's own address and the app's schemes.
pub fn shell_only(url: &str) -> bool {
    let s = scheme_of(url);
    if [ASSET, ARTIFACT, MAILIMG, "file"].contains(&s.as_str()) {
        return true;
    }
    let host = url.split("://").nth(1).unwrap_or("").split(['/', '?', '#']).next().unwrap_or("");
    let host = host.rsplit('@').next().unwrap_or("").split(':').next().unwrap_or("").to_ascii_lowercase();
    matches!(s.as_str(), "http" | "https") && (host == "evani.localhost" || host.ends_with(".evani.localhost"))
}

impl Default for Hooks {
    fn default() -> Self {
        Hooks {
            note: Arc::new(|_, _| {}),
            navigate: Arc::new(|q, info| Some(q == "will-frame-navigate" || page_allowed(info["url"].as_str().unwrap_or("")))),
            document: Arc::new(|_| Some(true)),
            document_later: Arc::new(|_, later| later.answer(true)),
            permission: Arc::new(|_, _| {}),
            new_window: Arc::new(|_, _| {}),
            download: Arc::new(|_, _| {}),
        }
    }
}

pub struct GuestSpec {
    /// Electron's partition ("persist:x", "x" or "").
    pub partition: String,
    /// x, y, width, height in physical pixels of the parent's client area.
    pub bounds: (i32, i32, i32, i32),
    pub visible: bool,
    /// Electron's backgroundThrottling: false. Hidden, the page is parked (see parked_at)
    /// instead of hidden, so it keeps running: timers, animation frames, answers.
    pub keep_alive: bool,
    pub user_agent: Option<String>,
}

/// Where a parked page sits: left of the parent's client area at its own size,
/// clipped away by the window, never seen or hit, while WebView2 still counts it
/// as visible (IsVisible stays true), so the page isn't throttled or paused.
/// The Evani.dev tab's game uses it (src/shared/evaniDevHidden.ts); its build
/// check copy sits there the same way (src/main/evaniDevShadow.ts).
fn parked_at((_, y, w, _): (i32, i32, i32, i32)) -> (i32, i32) {
    (-(w.max(1) + 400), y)
}

#[derive(Clone)]
pub struct GuestRef {
    pub webview: ICoreWebView2,
    pub controller: ICoreWebView2Controller,
    pub env: ICoreWebView2Environment,
    pub container: isize,
    pub profile: Profile,
}

struct Guest {
    r: GuestRef,
    /// The isolated world's context in the current document.
    world: Option<i64>,
    keep: Vec<ICoreWebView2DevToolsProtocolEventReceiver>,
    /// The bounds asked for last (where it shows), and whether it's parked now (parked_at).
    bounds: (i32, i32, i32, i32),
    parked: bool,
}

thread_local! {
    static GUESTS: RefCell<HashMap<u64, Guest>> = RefCell::new(HashMap::new());
}

pub fn guest(id: u64) -> Option<GuestRef> {
    GUESTS.with(|g| g.borrow().get(&id).map(|g| g.r.clone()))
}

pub fn guest_ids() -> Vec<u64> {
    GUESTS.with(|g| g.borrow().keys().copied().collect())
}

fn hwnd(h: isize) -> HWND {
    HWND(h as *mut _)
}

unsafe extern "system" fn container_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if msg == WM_SETFOCUS {
        // Focus goes on to the page (as wry does).
        if let Ok(child) = GetWindow(hwnd, GW_CHILD) {
            let _ = SetFocus(Some(child));
        }
    }
    DefWindowProcW(hwnd, msg, wp, lp)
}

unsafe fn make_container(parent: HWND, (x, y, w, h): (i32, i32, i32, i32), visible: bool) -> Result<HWND, String> {
    let class = w!("EVANI_GUEST");
    let inst = GetModuleHandleW(PCWSTR::null()).map_err(err)?;
    let wc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        style: CS_HREDRAW | CS_VREDRAW,
        lpfnWndProc: Some(container_proc),
        hInstance: inst.into(),
        lpszClassName: class,
        ..Default::default()
    };
    RegisterClassExW(&wc); // fails harmlessly once registered
    let mut style = WS_CHILD | WS_CLIPCHILDREN;
    if visible {
        style |= WS_VISIBLE;
    }
    let hwnd = CreateWindowExW(WINDOW_EX_STYLE::default(), class, PCWSTR::null(), style, x, y, w, h, Some(parent), None, Some(inst.into()), None).map_err(err)?;
    let _ = SetWindowPos(hwnd, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER);
    Ok(hwnd)
}

/// A guest page in a child window of `parent` (a Tauri window's HWND), in
/// `env` (the main page's environment), its partition as a profile. It isn't
/// navigated, so it can still be a popup's target (NewWindow::Guest).
pub fn create_guest(parent: isize, env: &ICoreWebView2Environment, spec: GuestSpec, hooks: Hooks, done: impl FnOnce(Result<u64, String>) + 'static) {
    let done = Once1::new(done);
    // Made hidden but kept alive: parked from the start (shown, off the window).
    let parked = !spec.visible && spec.keep_alive;
    let place = if parked {
        let (x, y) = parked_at(spec.bounds);
        (x, y, spec.bounds.2, spec.bounds.3)
    } else {
        spec.bounds
    };
    let container = match unsafe { make_container(hwnd(parent), place, spec.visible || parked) } {
        Ok(h) => h,
        Err(e) => return done.call(Err(e)),
    };
    let profile = profile_of(&spec.partition);
    let (env2, d, prof) = (env.clone(), done.clone(), profile.clone());
    let handler = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |hr, controller| {
        let r = hr.map_err(err).and_then(|_| controller.ok_or_else(|| "no controller".to_string())).and_then(|c| unsafe { setup_guest(container, c, env2, prof, &spec, hooks) });
        if r.is_err() {
            let _ = unsafe { DestroyWindow(container) };
        }
        d.call(r);
        Ok(())
    }));
    let started = unsafe {
        env.cast::<ICoreWebView2Environment10>().and_then(|env10| {
            let opts = env10.CreateCoreWebView2ControllerOptions()?;
            if !profile.name.is_empty() {
                opts.SetProfileName(&HSTRING::from(&profile.name))?;
            }
            opts.SetIsInPrivateModeEnabled(profile.in_private)?;
            env10.CreateCoreWebView2ControllerWithOptions(container, &opts, &handler)
        })
    };
    if let Err(e) = started {
        let _ = unsafe { DestroyWindow(container) };
        done.call(Err(err(e)));
    }
}

unsafe fn lock_down(webview: &ICoreWebView2, user_agent: Option<&str>) -> windows::core::Result<()> {
    let s = webview.Settings()?;
    s.SetIsStatusBarEnabled(false)?;
    s.SetIsZoomControlEnabled(false)?;
    s.SetAreHostObjectsAllowed(false)?;
    // No window.chrome.webview: guests talk only through their preload.
    s.SetIsWebMessageEnabled(false)?;
    s.SetAreDevToolsEnabled(false)?;
    // Kept on: the menu is suppressed per request and forwarded (ContextMenuRequested).
    s.SetAreDefaultContextMenusEnabled(true)?;
    if let (Some(ua), Ok(s2)) = (user_agent, s.cast::<ICoreWebView2Settings2>()) {
        s2.SetUserAgent(&HSTRING::from(ua))?;
    }
    if let Ok(s3) = s.cast::<ICoreWebView2Settings3>() {
        s3.SetAreBrowserAcceleratorKeysEnabled(false)?;
    }
    if let Ok(s4) = s.cast::<ICoreWebView2Settings4>() {
        s4.SetIsPasswordAutosaveEnabled(false)?;
        s4.SetIsGeneralAutofillEnabled(false)?;
    }
    if let Ok(s5) = s.cast::<ICoreWebView2Settings5>() {
        s5.SetIsPinchZoomEnabled(false)?;
    }
    if let Ok(s6) = s.cast::<ICoreWebView2Settings6>() {
        s6.SetIsSwipeNavigationEnabled(false)?;
    }
    Ok(())
}

/// What a permission ask tells the app (Electron's permission handler: its name, address and media types). `frame`:
/// asked from a frame's own event, with that frame's address ('' when not known yet).
fn permission_info(kind: COREWEBVIEW2_PERMISSION_KIND, url: String, user: bool, frame: Option<String>) -> Value {
    let mut info = json!({ "permission": permission_name(kind), "url": url, "isUserInitiated": user });
    if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
        info["mediaTypes"] = json!(["audio"]);
    } else if kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA {
        info["mediaTypes"] = json!(["video"]);
    }
    if let Some(f) = frame {
        info["isMainFrame"] = json!(false);
        info["frameUrl"] = json!(f);
    }
    info
}

/// One permission ask, answered later by the app (never kept in the WebView2 profile: Electron asks each time).
unsafe fn ask_permission(args: ICoreWebView2PermissionRequestedEventArgs, hk: &Hooks, frame: Option<String>) -> windows::core::Result<()> {
    let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
    args.PermissionKind(&mut kind)?;
    let info = permission_info(kind, pw(|p| args.Uri(p)), flag(|b| args.IsUserInitiated(b)), frame);
    if let Ok(a3) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() {
        let _ = a3.SetSavesInProfile(false);
    }
    let deferral = args.GetDeferral()?;
    let later = Later::new(false, move |allow: bool| {
        let _ = args.SetState(if allow { COREWEBVIEW2_PERMISSION_STATE_ALLOW } else { COREWEBVIEW2_PERMISSION_STATE_DENY });
        let _ = deferral.Complete();
    });
    (hk.permission)(info, later);
    Ok(())
}

/// A guest page's frame (and its frames, where WebView2 has ICoreWebView2Frame7): its permission asks are answered
/// from its own event, with its own address (kept from its navigations), and not again by the page's event.
unsafe fn guest_frame_permissions(frame: ICoreWebView2Frame, hk: Hooks) {
    let url = Arc::new(Mutex::new(String::new()));
    let mut t = 0i64;
    if let Ok(f2) = frame.cast::<ICoreWebView2Frame2>() {
        let u = url.clone();
        let _ = f2.add_NavigationStarting(
            &FrameNavigationStartingEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    if let Ok(mut s) = u.lock() {
                        *s = pw(|p| args.Uri(p));
                    }
                }
                Ok(())
            })),
            &mut t,
        );
    }
    if let Ok(f3) = frame.cast::<ICoreWebView2Frame3>() {
        let (u, h) = (url.clone(), hk.clone());
        let _ = f3.add_PermissionRequested(
            &FramePermissionRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                args.SetHandled(true)?;
                let here = u.lock().map(|s| s.clone()).unwrap_or_default();
                ask_permission(args.cast()?, &h, Some(here))
            })),
            &mut t,
        );
    }
    if let Ok(f7) = frame.cast::<ICoreWebView2Frame7>() {
        let _ = f7.add_FrameCreated(
            &FrameChildFrameCreatedEventHandler::create(Box::new(move |_, args| {
                if let Some(child) = args.and_then(|a| a.Frame().ok()) {
                    guest_frame_permissions(child, hk.clone());
                }
                Ok(())
            })),
            &mut t,
        );
    }
}

fn permission_name(k: COREWEBVIEW2_PERMISSION_KIND) -> &'static str {
    match k {
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE | COREWEBVIEW2_PERMISSION_KIND_CAMERA => "media",
        COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION => "geolocation",
        COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS => "notifications",
        COREWEBVIEW2_PERMISSION_KIND_OTHER_SENSORS => "sensors",
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ => "clipboard-read",
        COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS => "automatic-downloads",
        COREWEBVIEW2_PERMISSION_KIND_FILE_READ_WRITE => "fileSystem",
        COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY => "autoplay",
        COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS => "local-fonts",
        COREWEBVIEW2_PERMISSION_KIND_MIDI_SYSTEM_EXCLUSIVE_MESSAGES => "midiSysex",
        COREWEBVIEW2_PERMISSION_KIND_WINDOW_MANAGEMENT => "window-management",
        _ => "unknown",
    }
}

/// `a\b\..\c` as `a\c`, without touching the disk.
fn without_dots(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                // Nothing above a root.
                Some(Component::RootDir | Component::Prefix(_)) => {}
                _ => out.push(c),
            },
            _ => out.push(c),
        }
    }
    out
}

fn download_state(op: &ICoreWebView2DownloadOperation) -> (&'static str, i32) {
    let mut s = COREWEBVIEW2_DOWNLOAD_STATE::default();
    let mut why = COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON::default();
    unsafe {
        let _ = op.State(&mut s);
        let _ = op.InterruptReason(&mut why);
    }
    let name = match s {
        COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS => "progressing",
        COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED => "completed",
        _ if why == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_CANCELED => "cancelled",
        _ => "interrupted",
    };
    (name, why.0)
}

unsafe fn nav_info(args: &ICoreWebView2NavigationStartingEventArgs, main: bool) -> Value {
    json!({
        "url": pw(|p| args.Uri(p)),
        "isMainFrame": main,
        "isRedirect": flag(|b| args.IsRedirected(b)),
        "isUserInitiated": flag(|b| args.IsUserInitiated(b)),
    })
}

unsafe fn setup_guest(container: HWND, controller: ICoreWebView2Controller, env: ICoreWebView2Environment, profile: Profile, spec: &GuestSpec, h: Hooks) -> Result<u64, String> {
    let id = next_id();
    let webview = controller.CoreWebView2().map_err(err)?;
    let (_, _, w, hgt) = spec.bounds;
    controller.SetBounds(RECT { left: 0, top: 0, right: w, bottom: hgt }).map_err(err)?;
    let parked = !spec.visible && spec.keep_alive;
    controller.SetIsVisible(spec.visible || parked).map_err(err)?;
    lock_down(&webview, spec.user_agent.as_deref()).map_err(err)?;
    // Web messages are off, but the object stays: take it away (pages and frames).
    add_document_script(&webview, &no_webview_script(false))?;
    let mut t = 0i64;

    // Main frame: the hook decides; the shell's own pages never.
    let hk = h.clone();
    webview
        .add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let info = nav_info(&args, true);
                let url = info["url"].as_str().unwrap_or("").to_string();
                let q = if info["isRedirect"].as_bool() == Some(true) { "will-redirect" } else { "will-navigate" };
                // A main frame's navigation is always answered now (guests.rs).
                let allow = !shell_only(&url) && (hk.navigate)(q, &info).unwrap_or(false);
                args.SetCancel(!allow)?;
                (hk.note)(if allow { "did-start-navigation" } else { "blocked-navigation" }, info);
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    // Subframes (Electron's will-frame-navigate).
    let hk = h.clone();
    webview
        .add_FrameNavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let info = nav_info(&args, false);
                let url = info["url"].as_str().unwrap_or("").to_string();
                // None: an http(s) frame whose answer comes later (the sidecar is busy):
                // it goes on, and its document's request waits for the answer (document_later).
                let allow = !shell_only(&url) && (hk.navigate)("will-frame-navigate", &info).unwrap_or(true);
                args.SetCancel(!allow)?;
                if !allow {
                    (hk.note)("blocked-navigation", info);
                }
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    let hk = h.clone();
    webview
        .add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |wv, args| {
                let Some(args) = args else { return Ok(()) };
                let ok = flag(|b| args.IsSuccess(b));
                let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                let _ = args.WebErrorStatus(&mut status);
                let http = args.cast::<ICoreWebView2NavigationCompletedEventArgs2>().ok().and_then(|a| {
                    let mut c = 0i32;
                    a.HttpStatusCode(&mut c).ok().map(|_| c)
                });
                let url = wv.map(|w| pw(|p| w.Source(p))).unwrap_or_default();
                (hk.note)(if ok { "did-finish-load" } else { "did-fail-load" }, json!({ "url": url, "errorStatus": status.0, "httpStatus": http }));
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    let hk = h.clone();
    webview
        .add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |wv, args| {
                let new_doc = args.map(|a| flag(|b| a.IsNewDocument(b))).unwrap_or(true);
                let url = wv.map(|w| pw(|p| w.Source(p))).unwrap_or_default();
                (hk.note)(if new_doc { "did-navigate" } else { "did-navigate-in-page" }, json!({ "url": url }));
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    let hk = h.clone();
    webview
        .add_DocumentTitleChanged(
            &DocumentTitleChangedEventHandler::create(Box::new(move |wv, _| {
                let title = wv.map(|w| pw(|p| w.DocumentTitle(p))).unwrap_or_default();
                (hk.note)("page-title-updated", json!({ "title": title }));
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    let hk = h.clone();
    webview
        .add_HistoryChanged(
            &HistoryChangedEventHandler::create(Box::new(move |wv, _| {
                if let Some(w) = wv {
                    (hk.note)("history", json!({ "canGoBack": flag(|b| w.CanGoBack(b)), "canGoForward": flag(|b| w.CanGoForward(b)) }));
                }
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    let hk = h.clone();
    webview
        .add_ContainsFullScreenElementChanged(
            &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |wv, _| {
                if let Some(w) = wv {
                    (hk.note)("fullscreen", json!({ "on": flag(|b| w.ContainsFullScreenElement(b)) }));
                }
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    let hk = h.clone();
    let w2: ICoreWebView2_2 = webview.cast().map_err(err)?;
    w2.add_DOMContentLoaded(
        &DOMContentLoadedEventHandler::create(Box::new(move |_, _| {
            (hk.note)("dom-ready", json!({}));
            Ok(())
        })),
        &mut t,
    )
    .map_err(err)?;

    let hk = h.clone();
    webview
        .add_ProcessFailed(
            &ProcessFailedEventHandler::create(Box::new(move |_, args| {
                (hk.note)("render-process-gone", failure_facts(args.as_ref()));
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    let hk = h.clone();
    webview
        .add_WindowCloseRequested(
            &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                (hk.note)("close-requested", json!({}));
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    // Popups: answered later with a guest made for them, or refused.
    let hk = h.clone();
    webview
        .add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |wv, args| {
                let Some(args) = args else { return Ok(()) };
                let mut info = json!({ "url": pw(|p| args.Uri(p)), "isUserInitiated": flag(|b| args.IsUserInitiated(b)) });
                if let Ok(a2) = args.cast::<ICoreWebView2NewWindowRequestedEventArgs2>() {
                    info["frameName"] = json!(pw(|p| a2.Name(p)));
                }
                // The page that opened it (the frame, else the page shown).
                let from_frame = args.cast::<ICoreWebView2NewWindowRequestedEventArgs3>().ok().and_then(|a3| a3.OriginalSourceFrameInfo().ok()).map(|f| pw(|p| f.Source(p))).filter(|s| !s.is_empty());
                info["referrer"] = json!(from_frame.unwrap_or_else(|| wv.map(|w| pw(|p| w.Source(p))).unwrap_or_default()));
                if let Ok(f) = args.WindowFeatures() {
                    let (mut l, mut tp, mut wd, mut ht) = (0u32, 0u32, 0u32, 0u32);
                    if flag(|b| f.HasPosition(b)) && f.Left(&mut l).is_ok() && f.Top(&mut tp).is_ok() {
                        info["x"] = json!(l);
                        info["y"] = json!(tp);
                    }
                    if flag(|b| f.HasSize(b)) && f.Width(&mut wd).is_ok() && f.Height(&mut ht).is_ok() {
                        info["width"] = json!(wd);
                        info["height"] = json!(ht);
                    }
                }
                let deferral = args.GetDeferral()?;
                // Never WebView2's own popup window.
                args.SetHandled(true)?;
                let later = Later::new(NewWindow::Deny, move |a: NewWindow| {
                    if let NewWindow::Guest(gid) = a {
                        if let Some(g) = guest(gid) {
                            let _ = args.SetNewWindow(&g.webview);
                        }
                    }
                    let _ = args.SetHandled(true);
                    let _ = deferral.Complete();
                });
                (hk.new_window)(info, later);
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    // Permissions: answered later, never remembered by WebView2 (Electron asks each time).
    let hk = h.clone();
    webview
        .add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                ask_permission(args, &hk, None)
            })),
            &mut t,
        )
        .map_err(err)?;
    // A frame's asks, from its own event with its own address: the page's event gives the top page's origin for
    // them (Chromium asks on the top page's behalf), so a rule couldn't tell another site's frame from the page.
    if let Ok(w4) = webview.cast::<ICoreWebView2_4>() {
        let hk = h.clone();
        w4.add_FrameCreated(
            &FrameCreatedEventHandler::create(Box::new(move |_, args| {
                if let Some(f) = args.and_then(|a| a.Frame().ok()) {
                    guest_frame_permissions(f, hk.clone());
                }
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;
    }

    // Downloads (will-download): where to save, or cancel; no download bar.
    let hk = h.clone();
    let w4: ICoreWebView2_4 = webview.cast().map_err(err)?;
    w4.add_DownloadStarting(
        &DownloadStartingEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let op = args.DownloadOperation()?;
            let url = pw(|p| op.Uri(p));
            let mut total = 0i64;
            let _ = op.TotalBytesToReceive(&mut total);
            let dl = next_id();
            let info = json!({
                "download": dl,
                "url": url,
                "mimeType": pw(|p| op.MimeType(p)),
                "contentDisposition": pw(|p| op.ContentDisposition(p)),
                "totalBytes": total,
                "suggestedPath": pw(|p| args.ResultFilePath(p)),
            });
            let (hn, u2) = (hk.clone(), url.clone());
            let mut tok = 0i64;
            op.add_StateChanged(
                &StateChangedEventHandler::create(Box::new(move |op, _| {
                    let Some(op) = op else { return Ok(()) };
                    let (state, why) = download_state(&op);
                    let mut got = 0i64;
                    let _ = op.BytesReceived(&mut got);
                    let path = pw(|p| op.ResultFilePath(p));
                    let ev = if state == "progressing" { "download-updated" } else { "download-done" };
                    (hn.note)(ev, json!({ "download": dl, "url": u2, "state": state, "reason": why, "receivedBytes": got, "path": path }));
                    Ok(())
                })),
                &mut tok,
            )?;
            args.SetHandled(true)?;
            let deferral = args.GetDeferral()?;
            let later = Later::new(Download::Cancel, move |a: Download| {
                match a {
                    Download::SaveTo(p) => {
                        // WebView2 fails a path with ".." in it (FILE_FAILED).
                        let p = without_dots(&p);
                        if let Some(dir) = p.parent() {
                            let _ = std::fs::create_dir_all(dir);
                        }
                        let _ = args.SetResultFilePath(&HSTRING::from(p.as_path()));
                    }
                    Download::Cancel => {
                        let _ = args.SetCancel(true);
                    }
                }
                let _ = deferral.Complete();
            });
            (hk.download)(info, later);
            Ok(())
        })),
        &mut t,
    )
    .map_err(err)?;

    // The app's own menu instead of WebView2's: suppressed, details forwarded.
    let hk = h.clone();
    let w11: ICoreWebView2_11 = webview.cast().map_err(err)?;
    w11.add_ContextMenuRequested(
        &ContextMenuRequestedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            args.SetHandled(true)?;
            let mut at = POINT::default();
            let _ = args.Location(&mut at);
            let mut info = json!({ "x": at.x, "y": at.y });
            if let Ok(tg) = args.ContextMenuTarget() {
                let mut kind = COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND::default();
                let _ = tg.Kind(&mut kind);
                info["kind"] = json!(kind.0);
                info["isEditable"] = json!(flag(|b| tg.IsEditable(b)));
                info["isMainFrame"] = json!(flag(|b| tg.IsRequestedForMainFrame(b)));
                info["pageURL"] = json!(pw(|p| tg.PageUri(p)));
                info["frameURL"] = json!(pw(|p| tg.FrameUri(p)));
                if flag(|b| tg.HasLinkUri(b)) {
                    info["linkURL"] = json!(pw(|p| tg.LinkUri(p)));
                }
                if flag(|b| tg.HasLinkText(b)) {
                    info["linkText"] = json!(pw(|p| tg.LinkText(p)));
                }
                if flag(|b| tg.HasSourceUri(b)) {
                    info["srcURL"] = json!(pw(|p| tg.SourceUri(p)));
                }
                if flag(|b| tg.HasSelection(b)) {
                    info["selectionText"] = json!(pw(|p| tg.SelectionText(p)));
                }
            }
            (hk.note)("context-menu", info);
            Ok(())
        })),
        &mut t,
    )
    .map_err(err)?;

    // mailto:, ms-settings: and the like never leave the app from a guest.
    let hk = h.clone();
    let w18: ICoreWebView2_18 = webview.cast().map_err(err)?;
    w18.add_LaunchingExternalUriScheme(
        &LaunchingExternalUriSchemeEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            args.SetCancel(true)?;
            (hk.note)("external-scheme-refused", json!({ "url": pw(|p| args.Uri(p)), "initiator": pw(|p| args.InitiatingOrigin(p)), "isUserInitiated": flag(|b| args.IsUserInitiated(b)) }));
            Ok(())
        })),
        &mut t,
    )
    .map_err(err)?;

    let hk = h.clone();
    controller
        .add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                let mut key = 0u32;
                let _ = args.KeyEventKind(&mut kind);
                let _ = args.VirtualKey(&mut key);
                let down = |k: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY| GetKeyState(k.0 as i32) < 0;
                (hk.note)("accelerator", json!({ "kind": kind.0, "key": key, "ctrl": down(VK_CONTROL), "shift": down(VK_SHIFT), "alt": down(VK_MENU) }));
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    // The app's schemes and the shell's address answer 403 here (Electron:
    // guest sessions answer file and vibedeck-asset with 403).
    for f in ["vibedeck-asset:*", "vibedeck-artifact:*", "mailimg:*", "http://evani.localhost/*", "https://evani.localhost/*"] {
        add_filter(&webview, f).map_err(err)?;
    }
    // Every document's request too: a frame's request can go out before its
    // FrameNavigationStarting, or after a cancel there (phase 1's finding).
    let any = HSTRING::from("*");
    match webview.cast::<ICoreWebView2_22>() {
        Ok(w22) => w22.AddWebResourceRequestedFilterWithRequestSourceKinds(&any, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL),
        Err(_) => webview.AddWebResourceRequestedFilter(&any, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT),
    }
    .map_err(err)?;
    let (hk, env3) = (h.clone(), env.clone());
    webview
        .add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let url = pw(|p| args.Request()?.Uri(p));
                let mut context = COREWEBVIEW2_WEB_RESOURCE_CONTEXT::default();
                let _ = args.ResourceContext(&mut context);
                let document = context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT;
                let decided = if shell_only(&url) { Some(false) } else if document { (hk.document)(&url) } else { Some(true) };
                match decided {
                    Some(true) => {}
                    Some(false) => {
                        args.SetResponse(&response_of(&env3, &Response::text(403, "not allowed"))?)?;
                        (hk.note)("blocked-request", json!({ "url": url, "document": document }));
                    }
                    // Not known yet: asked without holding the UI thread (the sidecar may be
                    // busy for seconds); the request waits for the answer. A refusal answers
                    // 204, so a frame whose navigation went on keeps what it showed.
                    None => {
                        let deferral = args.GetDeferral()?;
                        let (note, env4, url2) = (hk.note.clone(), env3.clone(), url.clone());
                        let later = Later::new(false, move |allow: bool| {
                            if !allow {
                                if let Ok(r) = response_of(&env4, &refusal(true)) {
                                    let _ = args.SetResponse(&r);
                                }
                                note("blocked-request", json!({ "url": url2, "document": true }));
                            }
                            let _ = deferral.Complete();
                        });
                        (hk.document_later)(&url, later);
                    }
                }
                Ok(())
            })),
            &mut t,
        )
        .map_err(err)?;

    let r = GuestRef { webview, controller, env, container: container.0 as isize, profile };
    GUESTS.with(|g| g.borrow_mut().insert(id, Guest { r, world: None, keep: Vec::new(), bounds: spec.bounds, parked }));
    Ok(id)
}

/// The guest's preload in an isolated world (see isolated_world). Its context
/// in the current document is kept for send_to_world.
pub fn guest_preload(id: u64, world: &str, binding: &str, script: &str, on_message: impl Fn(String) + 'static, done: impl FnOnce(Result<(), String>) + 'static) {
    let Some(g) = guest(id) else { return done(Err("no such guest".into())) };
    isolated_world(
        &g.webview,
        world,
        binding,
        script,
        move |ctx| {
            GUESTS.with(|gs| {
                if let Some(g) = gs.borrow_mut().get_mut(&id) {
                    g.world = Some(ctx);
                }
            })
        },
        // Only the current document's world: an old document's late messages are dropped.
        move |ctx, payload| {
            if GUESTS.with(|gs| gs.borrow().get(&id).and_then(|g| g.world)) == Some(ctx) {
                on_message(payload)
            }
        },
        move |r| {
            done(r.map(|rx| {
                GUESTS.with(|gs| {
                    if let Some(g) = gs.borrow_mut().get_mut(&id) {
                        g.keep.extend(rx);
                    }
                })
            }))
        },
    );
}

/// Runs `expr` in the guest's isolated world (Electron: webContents.send to the preload).
pub fn send_to_world(id: u64, expr: &str, done: impl FnOnce(Result<Value, String>) + 'static) {
    let found = GUESTS.with(|gs| gs.borrow().get(&id).map(|g| (g.r.webview.clone(), g.world)));
    match found {
        Some((wv, Some(ctx))) => evaluate(&wv, expr, Some(ctx), done),
        Some((_, None)) => done(Err("the preload hasn't started yet".into())),
        None => done(Err("no such guest".into())),
    }
}

pub fn set_bounds(id: u64, b: (i32, i32, i32, i32)) -> Result<(), String> {
    let g = guest(id).ok_or("no such guest")?;
    // A parked page keeps its new size but stays off the window until it's shown.
    let parked = GUESTS.with(|gs| {
        gs.borrow_mut()
            .get_mut(&id)
            .map(|x| {
                x.bounds = b;
                x.parked
            })
            .unwrap_or(false)
    });
    let (x, y, w, h) = b;
    let (x, y) = if parked { parked_at(b) } else { (x, y) };
    unsafe {
        SetWindowPos(hwnd(g.container), None, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE).map_err(err)?;
        g.controller.SetBounds(RECT { left: 0, top: 0, right: w, bottom: h }).map_err(err)
    }
}

/// Shows or hides a page. Hidden with `keep_alive` (Electron's backgroundThrottling:
/// false), it's parked instead (parked_at): still shown to WebView2, so it runs on.
pub fn set_visible(id: u64, visible: bool, keep_alive: bool) -> Result<(), String> {
    let g = guest(id).ok_or("no such guest")?;
    let park = !visible && keep_alive;
    let (was, b) = GUESTS.with(|gs| {
        gs.borrow_mut()
            .get_mut(&id)
            .map(|x| {
                let was = x.parked;
                x.parked = park;
                (was, x.bounds)
            })
            .unwrap_or((false, (0, 0, 0, 0)))
    });
    unsafe {
        if park != was {
            let (x, y) = if park { parked_at(b) } else { (b.0, b.1) };
            let _ = SetWindowPos(hwnd(g.container), None, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        }
        let _ = ShowWindow(hwnd(g.container), if visible || park { SW_SHOWNA } else { SW_HIDE });
        g.controller.SetIsVisible(visible || park).map_err(err)
    }
}

/// Into another window (src/main/browserPages.ts: the Browser tab shown in a pop-out, or back to the main
/// window): the page's container gets `parent` (a Tauri window's HWND) as its parent, on top of its new
/// siblings, at the same place; WebView2 is told its window moved. The same page carries on: no reload, its
/// sign-ins, history, DevTools connection and scripts stay. The caller sets its bounds for the new window.
pub fn reparent(id: u64, parent: isize) -> Result<(), String> {
    let g = guest(id).ok_or("no such guest")?;
    unsafe {
        let now = GetParent(hwnd(g.container)).ok().map(|h| h.0 as isize);
        if now != Some(parent) {
            SetParent(hwnd(g.container), Some(hwnd(parent))).map_err(err)?;
        }
        let _ = SetWindowPos(hwnd(g.container), Some(HWND_TOP), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER);
        g.controller.NotifyParentWindowPositionChanged().map_err(err)
    }
}

/// Parked now (hidden but kept running: set_visible with keep_alive).
pub fn is_parked(id: u64) -> bool {
    GUESTS.with(|gs| gs.borrow().get(&id).map(|g| g.parked).unwrap_or(false))
}

/// On top of its siblings (the main page and other guests).
pub fn raise(id: u64) -> Result<(), String> {
    let g = guest(id).ok_or("no such guest")?;
    unsafe { SetWindowPos(hwnd(g.container), Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) }.map_err(err)
}

/// Keyboard focus into the page (webContents.focus). Never in tests.
pub fn focus(id: u64) -> Result<(), String> {
    let g = guest(id).ok_or("no such guest")?;
    unsafe { g.controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC) }.map_err(err)
}

/// Keeps DevTools event receivers for as long as the guest lives.
pub fn keep(id: u64, rx: Vec<ICoreWebView2DevToolsProtocolEventReceiver>) {
    GUESTS.with(|gs| {
        if let Some(g) = gs.borrow_mut().get_mut(&id) {
            g.keep.extend(rx);
        }
    })
}

/// back, forward, reload, stop (navigationHistory, webContents.reload/stop).
pub fn history(id: u64, action: &str) -> Result<(), String> {
    let g = guest(id).ok_or("no such guest")?;
    unsafe {
        match action {
            "back" => g.webview.GoBack(),
            "forward" => g.webview.GoForward(),
            "reload" => g.webview.Reload(),
            "stop" => g.webview.Stop(),
            _ => return Err(format!("no history action {action:?}")),
        }
    }
    .map_err(err)
}

/// The page's state as Electron's getters see it.
pub fn state(id: u64) -> Option<Value> {
    let g = guest(id)?;
    let w = &g.webview;
    let mut zoom = 1.0f64;
    unsafe {
        let _ = g.controller.ZoomFactor(&mut zoom);
        Some(json!({
            "url": pw(|p| w.Source(p)),
            "title": pw(|p| w.DocumentTitle(p)),
            "canGoBack": flag(|b| w.CanGoBack(b)),
            "canGoForward": flag(|b| w.CanGoForward(b)),
            "zoom": zoom,
        }))
    }
}

pub fn set_zoom(id: u64, factor: f64) -> Result<(), String> {
    let g = guest(id).ok_or("no such guest")?;
    unsafe { g.controller.SetZoomFactor(factor.clamp(0.25, 5.0)) }.map_err(err)
}

pub fn set_user_agent(id: u64, ua: &str) -> Result<(), String> {
    let g = guest(id).ok_or("no such guest")?;
    unsafe { g.webview.Settings().and_then(|s| s.cast::<ICoreWebView2Settings2>()).and_then(|s| s.SetUserAgent(&HSTRING::from(ua))) }.map_err(err)
}

/// webContents.setAudioMuted: WebView2's IsMuted. The page's audio keeps running
/// (Web Audio, media, analysers); only its output to the speakers is silenced.
pub fn set_muted(id: u64, muted: bool) -> Result<(), String> {
    let g = guest(id).ok_or("no such guest")?;
    unsafe { g.webview.cast::<ICoreWebView2_8>().and_then(|w| w.SetIsMuted(muted)) }.map_err(err)
}

/// What shows before the page paints (setBackgroundColor): #rrggbb or #aarrggbb.
pub fn set_background(id: u64, (r, gr, b, a): (u8, u8, u8, u8)) -> Result<(), String> {
    let g = guest(id).ok_or("no such guest")?;
    unsafe { g.controller.cast::<ICoreWebView2Controller2>().and_then(|c| c.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { A: a, R: r, G: gr, B: b })) }.map_err(err)
}

pub fn close(id: u64) {
    let g = GUESTS.with(|gs| gs.borrow_mut().remove(&id));
    if let Some(g) = g {
        unsafe {
            let _ = g.r.controller.Close();
            let _ = DestroyWindow(hwnd(g.r.container));
        }
    }
}

thread_local! {
    /// The main page's controller (guests.rs main_page_added), closed on quit.
    static MAIN_CONTROLLER: RefCell<Option<ICoreWebView2Controller>> = const { RefCell::new(None) };
}

pub fn remember_main_controller(c: ICoreWebView2Controller) {
    MAIN_CONTROLLER.with(|m| *m.borrow_mut() = Some(c));
}

/// On the main thread, as the app ends: every web view and the main page close, and our hold on the
/// environments goes, so WebView2's browser can shut down by itself (shell.rs release_then_exit; then
/// release_on_quit as the backstop).
pub fn close_all_for_quit() {
    let ids: Vec<u64> = GUESTS.with(|gs| gs.borrow().keys().copied().collect());
    for id in ids {
        close(id);
    }
    if let Some(c) = MAIN_CONTROLLER.with(|m| m.borrow_mut().take()) {
        unsafe {
            let _ = c.Close();
        }
    }
    crate::guests::forget_main_environment();
    ENVS.with(|e| e.borrow_mut().clear());
}

/// On quit (main.rs RunEvent::Exit, the main thread), before the process ends: every web view and the
/// main page are closed and the environments let go, so WebView2's browser shuts down by itself, and this
/// waits up to `limit` for it to have gone. Without this the app job ends the browser with the shell, mid-
/// write, and its processes then take minutes to finish ending while they hold the data folder's lock: the
/// next start failed ("the requested resource is in use") and on 13 Nov 2026 an update rolled back
/// (webview_folder.rs). Returns (browsers, still running after the wait, how long it took).
pub fn release_on_quit(limit: std::time::Duration) -> (usize, usize, std::time::Duration) {
    let start = std::time::Instant::now();
    let browsers = crate::webview_folder::sys::own_browsers();
    close_all_for_quit();
    let mut left: Vec<_> = browsers.iter().collect();
    while !left.is_empty() && start.elapsed() < limit {
        left.retain(|(_, h)| !crate::webview_folder::sys::ended(h, 0));
        // No message pumping here: the event loop is ending (tao's window procedures mustn't run again),
        // and the browser's own shutdown needs nothing more from this thread once its controllers are closed.
        if !left.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
    (browsers.len(), left.len(), start.elapsed())
}

#[cfg(test)]
mod tests {
    #[test]
    fn leave_site_never_waits_for_a_box_and_alerts_still_show() {
        use super::*;
        assert_eq!(script_dialog_choice(COREWEBVIEW2_SCRIPT_DIALOG_KIND_BEFOREUNLOAD), DialogChoice::Leave);
        assert_eq!(script_dialog_choice(COREWEBVIEW2_SCRIPT_DIALOG_KIND_ALERT), DialogChoice::Tell);
        assert_eq!(script_dialog_choice(COREWEBVIEW2_SCRIPT_DIALOG_KIND_CONFIRM), DialogChoice::Ask);
        assert_eq!(script_dialog_choice(COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT), DialogChoice::Nothing);
        // The main page and Evani.App's own windows get it with their frame guard.
        let src = include_str!("wv2.rs");
        let guard = &src[src.find("pub fn guard_frames(").unwrap()..];
        assert!(guard[..guard.find("unsafe {").unwrap()].contains("decide_script_dialogs(webview)?;"));
        assert!(src.contains(".SetAreDefaultScriptDialogsEnabled(false)"), "WebView2's own (possibly hidden) box is never used");
    }

    #[test]
    fn a_frames_permission_ask_says_it_is_a_frame_and_where() {
        use super::*;
        let page = permission_info(COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, "https://claude.ai".into(), true, None);
        assert_eq!(page["permission"], "media");
        assert_eq!(page["mediaTypes"], json!(["audio"]));
        assert!(page.get("isMainFrame").is_none() && page.get("frameUrl").is_none());
        let frame = permission_info(COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, "https://claude.ai".into(), false, Some("https://other.example/x".into()));
        assert_eq!(frame["isMainFrame"], false);
        assert_eq!(frame["frameUrl"], "https://other.example/x");
        assert_eq!(frame["url"], "https://claude.ai");
        let unknown = permission_info(COREWEBVIEW2_PERMISSION_KIND_CAMERA, "https://claude.ai".into(), false, Some(String::new()));
        assert_eq!(unknown["mediaTypes"], json!(["video"]));
        assert_eq!(unknown["frameUrl"], "");
        assert!(permission_info(COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION, String::new(), false, None).get("mediaTypes").is_none());
    }

    use super::*;

    #[test]
    fn the_page_runs_in_the_process_that_lists_its_frame() {
        let procs = vec![(100, vec![]), (200, vec![3, 7]), (300, vec![9])];
        assert_eq!(process_of_frame(7, &procs), Some(200));
        assert_eq!(process_of_frame(9, &procs), Some(300));
        assert_eq!(process_of_frame(1, &procs), None);
        assert_eq!(process_of_frame(5, &[(0, vec![5])]), None);
    }

    #[test]
    fn partitions_become_profiles() {
        assert_eq!(profile_of("persist:vibedeck-browser"), Profile { name: "p-vibedeck-browser".into(), in_private: false });
        assert_eq!(profile_of("claude-web-strip"), Profile { name: "m-claude-web-strip".into(), in_private: true });
        assert_eq!(profile_of(""), Profile { name: String::new(), in_private: false });
        // Case and odd characters: still distinct, still a valid name.
        let (a, b) = (profile_of("persist:Studio-A"), profile_of("persist:studio-a"));
        assert_ne!(a.name, b.name);
        let long = profile_of(&format!("persist:vibedeck-studio-{}-before", "x".repeat(80)));
        for p in [a, b, long, profile_of("persist:a b/c:d")] {
            assert!(p.name.len() <= 64, "{}", p.name);
            assert!(p.name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "-_~".contains(c)), "{}", p.name);
        }
        assert_ne!(profile_of("persist:x").name, profile_of("x").name);
    }

    #[test]
    fn guests_never_get_the_shells_pages() {
        for no in ["vibedeck-asset://abc/x.png", "VIBEDECK-ARTIFACT://v1/", "mailimg://m/p/x", "file:///C:/Windows/win.ini", "http://evani.localhost/index.html", "https://EVANI.localhost:443/", "http://u@evani.localhost/", "http://a.evani.localhost/"] {
            assert!(shell_only(no), "{no}");
        }
        for ok in ["http://127.0.0.1:5000/", "https://example.com/evani.localhost", "http://evani.localhost.example.com/", "about:blank"] {
            assert!(!shell_only(ok), "{ok}");
        }
        assert!(page_allowed("https://example.com/") && page_allowed("about:blank"));
        assert!(!page_allowed("javascript:alert(1)") && !page_allowed("data:text/html,x"));
    }

    #[test]
    fn download_paths_lose_their_dots() {
        assert_eq!(without_dots(Path::new(r"C:\a\shell\..\.tmp\x.bin")), PathBuf::from(r"C:\a\.tmp\x.bin"));
        assert_eq!(without_dots(Path::new(r"C:\a\.\b\..\..\..\c")), PathBuf::from(r"C:\c"));
    }

    #[test]
    fn later_answers_once_and_falls_back() {
        // Posts queue up; this thread plays the UI thread and runs them.
        let queue: Arc<Mutex<Vec<Task>>> = Arc::new(Mutex::new(Vec::new()));
        let q = queue.clone();
        init(Arc::new(move |t: Task| q.lock().unwrap().push(t)));
        let run = || {
            let tasks: Vec<Task> = std::mem::take(&mut *queue.lock().unwrap());
            tasks.into_iter().for_each(|t| t());
        };
        let got = Rc::new(RefCell::new(Vec::new()));
        let (g1, g2, g3) = (got.clone(), got.clone(), got.clone());
        Later::new(0, move |v| g1.borrow_mut().push(v)).answer(7);
        drop(Later::new(-1, move |v| g2.borrow_mut().push(v)));
        let l = Later::new(-2, move |v| g3.borrow_mut().push(v));
        assert!(got.borrow().is_empty(), "answers wait for the UI thread");
        std::thread::spawn(move || l.answer(9)).join().unwrap();
        run();
        assert_eq!(*got.borrow(), vec![7, -1, 9]);
        assert!(WAITING.with(|w| w.borrow().is_empty()));
    }
}

// The proofs on real offscreen WebView2 (#[ignore]: one per process, see the file).
#[cfg(test)]
#[path = "wv2_live.rs"]
mod live;
