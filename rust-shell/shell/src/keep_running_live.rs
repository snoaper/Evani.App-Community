// A live measurement of keep_running.rs on real WebView2: frames a second of an
// export-shaped loop (a cross-site stage iframe clones its DOM into an SVG picture,
// the page encodes it with WebCodecs, as src/renderer/src/motion/exporter.ts does),
// with the window placed, minimised, and minimised while held.
//
//   KR_MODE=real KR_NORMAL=1 KR_SOAK=5 KR_HELD=4 KR_AFTER=4 KR_SECS=10 \
//     cargo test -p evani-shell keep_running::live::export_speed -- --ignored --exact --nocapture
//   KR_MODE=awake ... (the test copies' switches always on, for comparison)
//
// KR_NORMAL=1 runs at normal priority, as the installed app does (a worker's shell is below
// normal and WebView2 would inherit it); KR_SOAK, KR_HELD and KR_AFTER are how many stretches of
// KR_SECS seconds to measure minimised before, during and after the hold. Results so far:
// rust-shell/BENCHMARKS.md, "Exports while the window is minimised".
//
// The window sits beyond every screen and is never shown, focused or activated (it's
// minimised with SW_SHOWMINNOACTIVE); audio is muted; local pages only. Results go to
// rust-shell/.tmp-keep-running/<mode>.json.

use super::*;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write as _};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, WebviewUrl};
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2;

thread_local! {
    static CORE: std::cell::RefCell<Option<ICoreWebView2>> = const { std::cell::RefCell::new(None) };
}

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(".tmp-keep-running")
}

const STAGE: &str = r#"<!doctype html><html><head><title>stage</title></head><body style="margin:0;background:#101820">
<div id="stage" style="position:relative;width:1920px;height:1080px;overflow:hidden;font-family:Segoe UI,sans-serif"></div>
<script>
const st = document.getElementById('stage');
const cards = [];
for (let i = 0; i < 400; i++) {
  const d = document.createElement('div');
  d.style.cssText = `position:absolute;left:${(i % 25) * 76}px;top:${Math.floor(i / 25) * 66}px;width:70px;height:60px;border-radius:10px;` +
    `background:linear-gradient(135deg,hsl(${i * 7 % 360} 70% 50%),hsl(${(i * 7 + 90) % 360} 70% 30%));box-shadow:0 4px 12px rgba(0,0,0,.4);` +
    `color:#fff;font-size:13px;display:flex;align-items:center;justify-content:center;border:1px solid rgba(255,255,255,.3)`;
  d.textContent = 'Card ' + i;
  st.appendChild(d); cards.push(d);
}
const title = document.createElement('h1');
title.style.cssText = 'position:absolute;left:80px;top:900px;color:#fff;font-size:72px;margin:0;text-shadow:0 6px 20px #000';
st.appendChild(title);
function seek(t) {
  for (let i = 0; i < cards.length; i++) cards[i].style.transform = `translateY(${Math.sin(t * 2 + i * 0.3) * 8}px) rotate(${Math.sin(t + i) * 6}deg)`;
  title.textContent = 'Evani.Motion ' + t.toFixed(2) + ' s';
}
const out = new OffscreenCanvas(1920, 1080);
function load(url) { return new Promise((ok, no) => { const im = new Image(); im.decoding = 'sync'; im.onload = () => ok(im); im.onerror = no; im.src = url; }); }
async function capture(t) {
  seek(t);
  const clone = document.documentElement.cloneNode(true);
  for (const s of clone.querySelectorAll('script')) s.remove();
  const xhtml = new XMLSerializer().serializeToString(clone);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><foreignObject x="0" y="0" width="1920" height="1080">${xhtml}</foreignObject></svg>`;
  const im = await load('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg));
  try { await im.decode(); } catch (e) {}
  const ctx = out.getContext('2d', { alpha: false });
  ctx.fillStyle = '#101820'; ctx.fillRect(0, 0, 1920, 1080);
  ctx.drawImage(im, 0, 0, 1920, 1080);
  return out.transferToImageBitmap();
}
addEventListener('message', async (e) => {
  const d = e.data;
  if (!d || d.type !== 'capture') return;
  const bitmap = await capture(d.t);
  parent.postMessage({ type: 'frame', id: d.id, bitmap, vis: document.visibilityState }, '*', [bitmap]);
});
parent.postMessage({ type: 'ready' }, '*');
</script></body></html>"#;

fn main_page(port: u16) -> String {
    format!(
        r#"<!doctype html><html><head><title>main</title></head><body>
<div style="width:40px;height:40px;border-radius:50%;border:4px solid #888;border-top-color:#08f;animation:spin 1s linear infinite"></div>
<style>@keyframes spin {{ to {{ transform: rotate(360deg) }} }}</style>
<script>
const f = document.createElement('iframe');
f.style.cssText = 'position:fixed;left:-30000px;top:0;width:1920px;height:1080px;border:0;opacity:0;pointer-events:none';
f.src = 'http://localhost:{port}/stage.html';
let ready; const readyP = new Promise((r) => (ready = r));
const pend = new Map(); let seq = 0;
addEventListener('message', (e) => {{
  if (e.source !== f.contentWindow) return;
  const d = e.data;
  if (d.type === 'ready') ready();
  else if (d.type === 'frame') {{ const p = pend.get(d.id); pend.delete(d.id); if (p) p(d); }}
}});
document.body.appendChild(f);
const capture = (t) => new Promise((r) => {{ const id = ++seq; pend.set(id, r); f.contentWindow.postMessage({{ type: 'capture', id, t }}, '*'); }});
async function pickConfig() {{
  for (const codec of ['avc1.640028', 'vp8']) {{
    const c = {{ codec, width: 1920, height: 1080, framerate: 30, bitrate: 8e6, hardwareAcceleration: 'prefer-software' }};
    if (codec.startsWith('avc')) c.avc = {{ format: 'avc' }};
    try {{ if ((await VideoEncoder.isConfigSupported(c)).supported) return c; }} catch (e) {{}}
  }}
  throw new Error('no encoder');
}}
let frameNo = 0;
window.bench = async (ms) => {{
  await readyP;
  const config = await pickConfig();
  let failed = null;
  const enc = new VideoEncoder({{ output: () => {{}}, error: (e) => (failed = String(e)) }});
  enc.configure(config);
  let n = 0, stageVis = '';
  const t0 = performance.now();
  while (performance.now() - t0 < ms && !failed) {{
    const d = await capture(frameNo / 30);
    stageVis = d.vis;
    const fr = new VideoFrame(d.bitmap, {{ timestamp: frameNo * 33333 }});
    d.bitmap.close();
    enc.encode(fr, {{ keyFrame: frameNo % 60 === 0 }});
    fr.close();
    while (enc.encodeQueueSize > 2) await new Promise((r) => {{ const t = setTimeout(r, 250); enc.addEventListener('dequeue', () => {{ clearTimeout(t); r(); }}, {{ once: true }}); }});
    n++; frameNo++;
  }}
  await enc.flush();
  enc.close();
  const dt = performance.now() - t0;
  return {{ fps: Math.round((n * 10000) / dt) / 10, frames: n, ms: Math.round(dt), vis: document.visibilityState, stageVis, codec: config.codec, failed }};
}};
window.benchReady = true;
</script></body></html>"#
    )
}

fn serve() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            std::thread::spawn(move || answer(s, port));
        }
    });
    port
}

fn answer(mut s: TcpStream, port: u16) {
    let Ok(c) = s.try_clone() else { return };
    let mut r = BufReader::new(c);
    let mut line = String::new();
    if r.read_line(&mut line).unwrap_or(0) == 0 {
        return;
    }
    loop {
        let mut h = String::new();
        if r.read_line(&mut h).unwrap_or(0) <= 2 {
            break;
        }
    }
    let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
    let (status, body) = match path.as_str() {
        "/main.html" => ("200 OK", main_page(port)),
        "/stage.html" => ("200 OK", STAGE.to_string()),
        _ => ("404 Not Found", "not found".to_string()),
    };
    let head = format!("HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", body.len());
    let _ = s.write_all(head.as_bytes());
    let _ = s.write_all(body.as_bytes());
}

struct H {
    app: AppHandle,
}

impl H {
    fn ui<T: Send + 'static>(&self, f: impl FnOnce(Box<dyn FnOnce(T) + Send>) + Send + 'static) -> Result<T, String> {
        let (tx, rx) = mpsc::channel();
        let _ = self.app.run_on_main_thread(move || {
            f(Box::new(move |v| {
                let _ = tx.send(v);
            }))
        });
        rx.recv_timeout(Duration::from_secs(60)).map_err(|_| "no answer in 60 s".to_string())
    }

    fn eval(&self, js: &str) -> Result<Value, String> {
        let js = js.to_string();
        self.ui(move |reply| match CORE.with(|c| c.borrow().clone()) {
            Some(core) => crate::wv2::evaluate(&core, &js, None, reply),
            None => reply(Err("no page".into())),
        })?
    }

    fn snapshot(&self, browser: u32) -> Value {
        let kids = children_of(browser);
        json!(kids
            .iter()
            .map(|&pid| match sched_of(pid) {
                Some(s) => json!({ "pid": pid, "class": format!("{:#x}", s.class), "control": s.control, "state": s.state, "throttleable": throttleable(s) }),
                None => json!({ "pid": pid, "unreadable": true }),
            })
            .collect::<Vec<_>>())
    }
}

/// CPU time (kernel + user, ms) the browser process and its children have used so far.
fn cpu_ms(browser: u32) -> f64 {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let mut total = 0f64;
    let mut pids = children_of(browser);
    pids.push(browser);
    for pid in pids {
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                continue;
            }
            let z = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut a, mut b, mut k, mut u) = (z, z, z, z);
            if GetProcessTimes(h, &mut a, &mut b, &mut k, &mut u) != 0 {
                let ft = |f: FILETIME| ((f.dwHighDateTime as u64) << 32 | f.dwLowDateTime as u64) as f64 / 10_000.0;
                total += ft(k) + ft(u);
            }
            CloseHandle(h);
        }
    }
    total
}

/// The page's CPU use while nothing runs (a CSS spinner only), in % of one core.
fn idle_cpu(browser: u32, secs: u64) -> Value {
    let a = cpu_ms(browser);
    sleep_ms(secs * 1000);
    let b = cpu_ms(browser);
    json!({ "secs": secs, "cpuMs": (b - a).round(), "percentOfOneCore": ((b - a) / (secs as f64 * 10.0) * 10.0).round() / 10.0 })
}

fn sleep_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

fn minimise(h: &H, hwnd: isize) -> Result<(), String> {
    h.ui(move |reply| {
        use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWMINNOACTIVE};
        unsafe { ShowWindow(hwnd as _, SW_SHOWMINNOACTIVE) };
        reply(())
    })
}

fn body(h: &H, mode: &str, hwnd: isize) -> Result<Value, String> {
    let until = Instant::now() + Duration::from_secs(30);
    while h.eval("window.benchReady === true").ok() != Some(json!(true)) {
        if Instant::now() > until {
            return Err("the page didn't load".into());
        }
        sleep_ms(200);
    }
    let browser = h.ui(|reply| {
        let pid = CORE.with(|c| c.borrow().clone()).map(|core| {
            let mut pid = 0u32;
            let _ = unsafe { core.BrowserProcessId(&mut pid) };
            pid
        });
        reply(pid.unwrap_or(0))
    })?;
    let secs: u64 = std::env::var("KR_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(8);
    let bench = |label: &str| -> Result<Value, String> {
        let v = h.eval(&format!("window.bench({})", secs * 1000))?;
        eprintln!("[keep-running-live] {mode} {label}: {v}");
        Ok(v)
    };
    let mut out = json!({ "mode": mode, "browserPid": browser });
    bench("warm-up")?;
    out["placed"] = bench("placed (beyond the screens)")?;
    out["placedProcs"] = h.snapshot(browser);
    minimise(h, hwnd)?;
    sleep_ms(3000);
    out["minimisedProcs"] = h.snapshot(browser);
    out["minimised"] = bench("minimised")?;
    // A long export, minimised: frames a second every stretch, and how the processes look then.
    let soak: u64 = std::env::var("KR_SOAK").ok().and_then(|s| s.parse().ok()).unwrap_or(0);
    let mut soaked = Vec::new();
    for i in 0..soak {
        let v = bench(&format!("minimised, stretch {}", i + 1))?;
        soaked.push(json!({ "bench": v, "procs": h.snapshot(browser) }));
    }
    out["soak"] = json!(soaked);
    if mode == "real" {
        let before = h.snapshot(browser);
        WANT.store(true, Ordering::SeqCst);
        hold(browser, || true);
        sleep_ms(1500);
        out["heldProcs"] = h.snapshot(browser);
        let held: u64 = std::env::var("KR_HELD").ok().and_then(|s| s.parse().ok()).unwrap_or(1);
        let mut v = Vec::new();
        for i in 0..held {
            v.push(bench(&format!("minimised, held {}", i + 1))?);
        }
        out["minimisedHeld"] = json!(v);
        want(false);
        sleep_ms(1000);
        out["releasedProcs"] = h.snapshot(browser);
        out["restoredExactly"] = json!(out["releasedProcs"] == before);
        eprintln!("[keep-running-live] {mode} put back exactly as before: {}", out["restoredExactly"]);
        let after: u64 = std::env::var("KR_AFTER").ok().and_then(|s| s.parse().ok()).unwrap_or(1);
        let mut v = Vec::new();
        for i in 0..after {
            v.push(bench(&format!("minimised, after release {}", i + 1))?);
        }
        out["minimisedAfter"] = json!(v);
        out["afterProcs"] = h.snapshot(browser);
    }
    // Minimised with nothing running: what an always-awake page would cost (awake) against today's (real).
    sleep_ms(2000);
    out["idleMinimised"] = idle_cpu(browser, 20);
    eprintln!("[keep-running-live] {mode} idle, minimised: {}", out["idleMinimised"]);
    Ok(out)
}

#[test]
#[ignore = "real WebView2: run on its own (see the top of keep_running_live.rs)"]
fn export_speed() {
    let mode = std::env::var("KR_MODE").unwrap_or_else(|_| "real".into());
    let dir = root().join(&mode);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::thread::spawn(|| {
        sleep_ms(900_000);
        eprintln!("[keep-running-live] stalled: ending the run");
        std::process::exit(3);
    });
    if std::env::var("KR_NORMAL").as_deref() == Ok("1") {
        // As the installed app runs: normal priority (a worker's shell starts below normal, and
        // WebView2 would inherit it). A light, short run: one page, one export loop.
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, SetPriorityClass, NORMAL_PRIORITY_CLASS};
        unsafe { SetPriorityClass(GetCurrentProcess(), NORMAL_PRIORITY_CLASS) };
    }
    let port = serve();
    let args = if mode == "awake" {
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --mute-audio".to_string()
    } else {
        // The real window's (window.rs browser_args for an installed copy) plus the mute.
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --mute-audio".to_string()
    };
    let result: Arc<StdMutex<Option<Result<Value, String>>>> = Arc::new(StdMutex::new(None));
    let r2 = result.clone();
    let m2 = mode.clone();
    let app = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            let handle = app.handle().clone();
            let h2 = handle.clone();
            crate::wv2::init(Arc::new(move |t: crate::wv2::Task| {
                let _ = h2.run_on_main_thread(t);
            }));
            let window = tauri::window::WindowBuilder::new(app, "main").inner_size(1000.0, 700.0).visible(false).skip_taskbar(true).focused(false).focusable(false).build()?;
            crate::offscreen::place(&window)?;
            let hwnd = window.hwnd()?.0 as isize;
            let size = window.inner_size()?;
            let url = format!("http://127.0.0.1:{port}/main.html");
            let wvb = WebviewBuilder::new("main", WebviewUrl::External(url.parse().unwrap())).data_directory(dir.join("WebView2")).additional_browser_args(&args);
            let wv = window.add_child(wvb, tauri::PhysicalPosition::new(0, 0), size)?;
            let (tx, rx) = mpsc::channel();
            wv.with_webview(move |p| {
                let core = unsafe { p.controller().CoreWebView2() }.ok();
                CORE.with(|c| *c.borrow_mut() = core);
                let _ = tx.send(());
            })?;
            std::thread::spawn(move || {
                let _ = rx.recv_timeout(Duration::from_secs(20));
                let h = H { app: handle.clone() };
                let r = body(&h, &m2, hwnd);
                *r2.lock().unwrap() = Some(r);
                handle.exit(0);
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("couldn't start Tauri");
    let _ = app.run_return(|_, _| {});
    let r = result.lock().unwrap().take().unwrap_or(Err("no result".into()));
    let out = match &r {
        Ok(v) => v.clone(),
        Err(e) => json!({ "error": e }),
    };
    std::fs::write(root().join(format!("{mode}.json")), serde_json::to_string_pretty(&out).unwrap()).unwrap();
    r.expect("the run failed");
}
