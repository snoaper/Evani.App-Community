// evani-strip: Evani.Live's reserved screen strip (lib.rs and win.rs say what it does). One JSON
// line per event on stdout.
//
//   evani-strip monitors
//   evani-strip reserve  --device \\.\DISPLAY1 --state <file> [--width 880] [--parent <pid>]
//   evani-strip recover  --state <file> [--force]
//   evani-strip panels   --rect x,y,w,h --page <file.html> --data <webview folder> [--parent <pid>] [--test]
//   evani-strip link-view --data <webview folder> [--parent <pid>] [--test]   (Evani.Link's full-screen view: win/link_view.rs)
//   evani-strip probe-max --device \\.\DISPLAY1            (checks: an invisible test window maximised)
//   evani-strip probe-fullscreen --device \\.\DISPLAY1 [--ms 1500]
//
// A Windows-subsystem program: nothing ever opens a console window; stdin and stdout still work
// through the pipes Evani.App gives it.

#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod win;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

#[cfg(windows)]
fn main() {
    use evani_strip::Rect;
    use serde_json::json;
    use std::path::PathBuf;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().cloned().unwrap_or_default();
    let device = arg(&args, "--device").unwrap_or_default();
    let parent = arg(&args, "--parent").and_then(|p| p.parse().ok()).unwrap_or(0);
    let code = match cmd.as_str() {
        "monitors" => {
            win::dpi_aware();
            win::out(json!({ "event": "monitors", "list": win::monitors().iter().map(|m| m.to_json()).collect::<Vec<_>>() }));
            0
        }
        "reserve" => match arg(&args, "--state") {
            Some(state) => win::reserve(&device, arg(&args, "--width").and_then(|w| w.parse().ok()), PathBuf::from(state), parent),
            None => 9,
        },
        "recover" => match arg(&args, "--state") {
            Some(state) => {
                let r = win::recover(&PathBuf::from(state), args.iter().any(|a| a == "--force"));
                let ok = r["ok"] == true;
                win::out(r);
                if ok {
                    0
                } else {
                    8
                }
            }
            None => 9,
        },
        "panels" => {
            let rect = arg(&args, "--rect").and_then(|r| {
                let n: Vec<i32> = r.split(',').filter_map(|x| x.trim().parse().ok()).collect();
                (n.len() == 4 && n[2] > 0 && n[3] > 0).then(|| Rect { left: n[0], top: n[1], right: n[0] + n[2], bottom: n[1] + n[3] })
            });
            match (rect, arg(&args, "--page"), arg(&args, "--data")) {
                (Some(r), Some(page), Some(data)) => win::panels(r, &PathBuf::from(page), &PathBuf::from(data), parent, args.iter().any(|a| a == "--test")),
                _ => 9,
            }
        }
        // Evani.Link's full-screen view of another PC (win/link_view.rs): its page and monitor come on stdin.
        "link-view" => match arg(&args, "--data") {
            Some(data) => win::link_view::link_view(&PathBuf::from(data), parent, args.iter().any(|a| a == "--test")),
            None => 9,
        },
        "probe-max" => {
            win::out(win::probe_max(&device, arg(&args, "--ex").and_then(|x| u32::from_str_radix(x.trim_start_matches("0x"), 16).ok())));
            0
        }
        "probe-fullscreen" => {
            win::out(win::probe_fullscreen(&device, arg(&args, "--ms").and_then(|m| m.parse().ok()).unwrap_or(1500)));
            0
        }
        _ => {
            win::out(json!({ "event": "error", "error": "usage: evani-strip monitors|reserve|recover|panels|link-view|probe-max|probe-fullscreen" }));
            9
        }
    };
    std::process::exit(code);
}

#[cfg(not(windows))]
fn main() {
    let _ = arg(&[], "");
    println!("{{\"event\":\"error\",\"error\":\"The reserved strip is Windows only.\"}}");
    std::process::exit(9);
}
