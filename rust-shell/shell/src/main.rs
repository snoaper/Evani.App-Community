// Evani.App in a Tauri 2 shell (rust-shell/DECISIONS.md: stage 1, then
// "Stage 2 foundation" S1-S8).
//
// The window shows the existing React build (the same files electron-vite
// makes, never out/), served from disk over the shell's own protocol. The
// existing main-process code runs unchanged as a Node sidecar
// (bridge/sidecar-boot.cjs answers require('electron') with the shim in
// bridge/shim/). The preload is the same file too, run by an init script
// (bridge/renderer-bridge.js) whose require('electron') talks over Tauri IPC;
// this shell relays in order to the sidecar and back (bridge.rs, router.rs).
//
// This file is the wiring only. Each module registers itself in three places
// below, one line each: its route in `calls`, its plugins on the builder, its
// setup in .setup(). A worker adds only its own lines.
//
// Process ownership comes first: owner::init() puts this process in the app
// job before any thread or child exists, so the sidecar, WebView2 and
// everything they start end with the shell, however it ends (procown).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod allowlist;
mod appsys;
mod assets;
mod bridge;
mod config;
mod engine_restart;
mod guests;
mod keep_running;
mod link;
mod native;
mod offscreen;
mod recovery;
mod router;
mod secrets;
mod shell;
mod sidecar;
mod tab_sign;
mod testlink;
mod titlebar;
mod trial_b;
// Keep the card state machine available for unit tests even when its
// installer-only view and process entry point are absent from this build.
#[cfg_attr(not(all(windows, update_card_assets)), allow(dead_code))]
mod update_card;
mod updater;
mod visible;
mod webview_folder;
mod webview_runtime;
mod window;
#[cfg(windows)]
mod wv2;

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::RunEvent;

use allowlist::Allowlist;
use config::ShellConfig;
use link::Link;
use procown::{quit, SessionManager};
use router::Calls;
use shell::Shell;
use sidecar::Sidecar;

/// A smoke test that hasn't ended by now has hung. It must stay above health.ts's own
/// limits (45 s for the window, then up to 70 s for the safety checks, counted from
/// when its code has loaded: on a busy PC a fresh copy can take a minute to load and
/// its timers run late), so the app's own verdict, with its reason, always comes
/// first; and below the updater's (shellInstall.mjs smokeTest, 300 s), so this one
/// still ends it. tests/smokeTimeLimits.test.mjs checks the order. At 120 s it cut a
/// slow but healthy start short on 1 Nov 2026 (exit code 2, no reason in the log).
const SMOKE_BACKSTOP: Duration = Duration::from_secs(240);

/// How long quitting waits for WebView2's browser to shut down by itself (wv2.rs release_on_quit). Well
/// inside the exit backstop (shell.rs EXIT_HANDLER_GRACE) and the updater's wait for the app to close.
#[cfg(windows)]
const QUIT_WEBVIEW_WAIT: Duration = Duration::from_secs(20);

fn fail(e: impl std::fmt::Display) -> ! {
    eprintln!("[shell] {e}");
    std::process::exit(2);
}

/// The app's Tauri context (tauri.conf.json), for the app and the update card.
pub fn context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn main() {
    // Started as the disk scanner (`--disk-scan`, procown/src/diskscan.rs):
    // only that, never the app. The sidecar spawns it as a child.
    procown::diskscan::run_if_asked();
    // Started as the update card (update_card.rs): only that, never the app.
    update_card::run_if_asked();
    // First, before any thread or child exists (procown/src/owner.rs).
    let ownership = procown::owner::init();
    if let Some(p) = &ownership.problem {
        eprintln!("[shell] {p}");
    }
    let cfg = ShellConfig::from_env().unwrap_or_else(|e| fail(e));
    // One Evani.App per data folder (Electron or shell), before anything starts.
    appsys::single_instance(&cfg);
    // Never work inside the install folder (a shortcut's "Start in", the
    // updater): what Evani.App opens outward (a document in Word, a link)
    // would keep it busy after closing, and the next update couldn't move it.
    if let Some(to) = procown::holders::own_install_dir().and_then(|i| procown::holders::leave_install_folder(&i)) {
        eprintln!("[shell] working folder: {} (not the install folder)", to.display());
    }
    // WebView2 draws the window: found (or its folder named), else a plain
    // question with Install now, before Tauri's blank window and error box
    // (webview_runtime.rs). Tests (headless, smoke) never ask.
    let bootstrapper = cfg.resources.join("bin").join(webview_runtime::BOOTSTRAPPER);
    if !webview_runtime::ensure(!cfg.headless && !cfg.smoke, &bootstrapper) {
        eprintln!("[shell] no WebView2: Evani.App can't show its window");
        std::process::exit(3);
    }
    // The last run's WebView2 browser can still hold the folder (webview_folder.rs): wait, before
    // anything makes an environment on it, or the page fails ("resource in use") and the app ends.
    webview_folder::wait_until_free(&cfg.profile);
    let preload = bridge::read_preload(&cfg).unwrap_or_else(|e| fail(e));
    let script = bridge::script(&cfg, &preload).unwrap_or_else(|e| fail(e));
    let script = appsys::with_storage_import(&cfg, script);
    let allow = Allowlist::from_preload(&preload);
    let (inv, snd) = allow.counts();
    eprintln!("[shell] IPC allow-list: {inv} invoke and {snd} send channels (from the preload; {} not literal)", allow.dynamic);
    eprintln!("[shell] Node {} (pin {}{})", cfg.node.display(), cfg.node_pin, if cfg.node_explicit { ", EVANI_NODE given" } else { "" });
    // Sessions' ownership: reaps what a crashed run left, before anything starts.
    let sessions = SessionManager::new(procown::Config::new(cfg.profile.join("rust-shell")));
    if !sessions.reaped.ended.is_empty() {
        eprintln!("[shell] ended {} leftover processes from the previous run", sessions.reaped.ended.len());
    }
    quit::install(sessions.clone());

    // The sidecar's calls, by prefix (router.rs): one line per module.
    let calls = Calls::new()
        .route(guests::PREFIX, guests::call)
        .route(native::PREFIX, native::call)
        .route(secrets::PREFIX, secrets::call)
        .route(appsys::PREFIX, appsys::call)
        .route(updater::PREFIX, updater::call)
        .route(tab_sign::PREFIX, tab_sign::call)
        .route(testlink::PREFIX, testlink::call);

    let renderer = cfg.build.join("renderer");
    let shell = Arc::new(Shell {
        cfg,
        link: Link::new(),
        sidecar: Mutex::new(None),
        sessions,
        bridge_script: script,
        allow,
        calls,
        theme_source: Mutex::new("system".into()),
        quitting: AtomicBool::new(false),
    });

    // Each module's Tauri plugins: one line per module.
    let mut builder = tauri::Builder::default();
    builder = guests::plugins(builder);
    builder = native::plugins(builder);
    builder = secrets::plugins(builder);
    builder = appsys::plugins(builder);
    builder = updater::plugins(builder);
    builder = recovery::plugins(builder);

    let app = builder
        .register_uri_scheme_protocol(assets::SCHEME, move |_ctx, request| assets::serve(&renderer, &request))
        .invoke_handler(tauri::generate_handler![bridge::bridge_invoke, bridge::bridge_send, bridge::bridge_hello, appsys::bridge_port])
        .manage(shell.clone())
        .setup({
            let shell = shell.clone();
            move |app| {
                let handle = app.handle().clone();
                // Each module's setup: one line per module.
                guests::setup(&handle, &shell)?;
                native::setup(&handle, &shell)?;
                secrets::setup(&handle, &shell)?;
                appsys::setup(&handle, &shell)?;
                updater::setup(&handle, &shell)?;
                visible::setup(&handle, &shell)?;
                recovery::setup(&handle, &shell)?;

                // Shift held while opening Evani.App (or --recovery): the
                // recovery screen instead, the engine not started (recovery.rs).
                if !recovery::asked() {
                    let (h, sh) = (handle.clone(), shell.clone());
                    let sidecar = Sidecar::start(&shell.cfg, offscreen::os_dark(), shell.link.clone(), move |m| router::on_line(&h, &sh, m))?;
                    eprintln!("[shell] sidecar started (pid {})", sidecar.pid);
                    *shell.sidecar.lock().unwrap() = Some(sidecar);
                }
                if shell.cfg.smoke {
                    std::thread::spawn(move || {
                        std::thread::sleep(SMOKE_BACKSTOP);
                        eprintln!("[shell] the smoke test didn't end in {} s", SMOKE_BACKSTOP.as_secs());
                        shell::exit_app(&handle, 2);
                    });
                }
                Ok(())
            }
        })
        .build(context())
        .unwrap_or_else(|e| fail(format!("couldn't start: {e}")));

    app.run(move |_app, event| {
        if let RunEvent::Exit = event {
            shell::EXIT_HANDLER.store(true, std::sync::atomic::Ordering::SeqCst);
            shell.shutdown("quit");
            // WebView2 closes cleanly and lets go of its data folder before the app job ends it
            // (webview_folder.rs: ended with the job, it held the folder for minutes and the next start failed).
            #[cfg(windows)]
            {
                let (n, left, took) = wv2::release_on_quit(QUIT_WEBVIEW_WAIT);
                if n > 0 {
                    let line = format!("WebView2 closed on quit: {} of {n} browser(s) gone in {:.1} s", n - left, took.as_secs_f32());
                    eprintln!("[shell] {line}");
                    crate::visible::log(&line);
                }
            }
            appsys::on_exit(&shell);
        }
    });
}
