// Screens, the cursor, idle time, power and the session, read from Windows
// for Electron's screen and powerMonitor (bridge/shim/native.cjs keeps a copy
// so its getters stay synchronous). Also the window list for desktopCapturer
// and the taskbar's overlay icon.
//
// One hidden top-level window (never shown) gets Windows' broadcasts: sleep
// and wake, lock and unlock, display and settings changes, and the end of the
// Windows session. A second thread looks every 100 ms and sends a note only
// when something changed.

use std::collections::VecDeque;
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows_sys::Win32::Graphics::Gdi::{
    EnumDisplayDevicesW, EnumDisplayMonitors, EnumDisplaySettingsW, GetMonitorInfoW, DEVMODEW, DISPLAY_DEVICEW, ENUM_CURRENT_SETTINGS, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
use windows_sys::Win32::System::RemoteDesktop::{WTSRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION};
use windows_sys::Win32::System::SystemInformation::GetTickCount;
use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

use crate::shell::Shell;

// ---- Displays, in Electron's shape ----

#[derive(Clone)]
struct Disp {
    id: u32,
    label: String,
    phys: RECT,
    work: RECT,
    scale: f64,
    freq: u32,
    bits: u32,
    rotation: u32,
    primary: bool,
    /// The top-left corner in DIP (screen coordinates Electron reports).
    dip: (f64, f64),
}

impl Disp {
    fn pw(&self) -> f64 {
        (self.phys.right - self.phys.left) as f64
    }
    fn ph(&self) -> f64 {
        (self.phys.bottom - self.phys.top) as f64
    }
    fn json(&self) -> Value {
        let s = self.scale;
        let (x, y) = (self.dip.0.round() as i64, self.dip.1.round() as i64);
        let (w, h) = ((self.pw() / s).round() as i64, (self.ph() / s).round() as i64);
        let wx = (self.dip.0 + (self.work.left - self.phys.left) as f64 / s).round() as i64;
        let wy = (self.dip.1 + (self.work.top - self.phys.top) as f64 / s).round() as i64;
        let ww = ((self.work.right - self.work.left) as f64 / s).round() as i64;
        let wh = ((self.work.bottom - self.work.top) as f64 / s).round() as i64;
        json!({
            "id": self.id,
            "label": self.label,
            "bounds": { "x": x, "y": y, "width": w, "height": h },
            "workArea": { "x": wx, "y": wy, "width": ww, "height": wh },
            "size": { "width": w, "height": h },
            "workAreaSize": { "width": ww, "height": wh },
            "scaleFactor": s,
            "rotation": self.rotation,
            "internal": false,
            "monochrome": false,
            "touchSupport": "unknown",
            "accelerometerSupport": "unknown",
            "colorDepth": if self.bits > 0 { self.bits } else { 24 },
            "colorSpace": "{primaries:BT709, transfer:SRGB, matrix:RGB, range:FULL}",
            "depthPerComponent": if self.bits >= 30 { 10 } else { 8 },
            "displayFrequency": self.freq,
            "detected": true,
            "maximumCursorSize": { "width": 0, "height": 0 },
            "nativeOrigin": { "x": self.phys.left, "y": self.phys.top },
        })
    }
}

fn wstr(w: &[u16]) -> String {
    let n = w.iter().position(|&c| c == 0).unwrap_or(w.len());
    String::from_utf16_lossy(&w[..n])
}

fn fnv32(s: &str) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for b in s.bytes() {
        h ^= b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}

unsafe extern "system" fn monitor_cb(h: HMONITOR, _: HDC, _: *mut RECT, l: LPARAM) -> windows_sys::core::BOOL {
    unsafe { (*(l as *mut Vec<HMONITOR>)).push(h) };
    1
}

fn read_displays() -> Vec<Disp> {
    let mut hs: Vec<HMONITOR> = Vec::new();
    unsafe { EnumDisplayMonitors(null_mut(), null(), Some(monitor_cb), &mut hs as *mut _ as LPARAM) };
    let mut out = Vec::new();
    for h in hs {
        unsafe {
            let mut mi: MONITORINFOEXW = zeroed();
            mi.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
            if GetMonitorInfoW(h, &mut mi as *mut _ as *mut MONITORINFO) == 0 {
                continue;
            }
            let (mut dx, mut dy) = (96u32, 96u32);
            if GetDpiForMonitor(h, MDT_EFFECTIVE_DPI, &mut dx, &mut dy) != 0 {
                dx = 96;
            }
            let mut dm: DEVMODEW = zeroed();
            dm.dmSize = size_of::<DEVMODEW>() as u16;
            let (freq, bits, rotation) = if EnumDisplaySettingsW(mi.szDevice.as_ptr(), ENUM_CURRENT_SETTINGS, &mut dm) != 0 {
                (dm.dmDisplayFrequency, dm.dmBitsPerPel, dm.Anonymous1.Anonymous2.dmDisplayOrientation * 90)
            } else {
                (60, 24, 0)
            };
            let mut dd: DISPLAY_DEVICEW = zeroed();
            dd.cb = size_of::<DISPLAY_DEVICEW>() as u32;
            let device = wstr(&mi.szDevice);
            let label = if EnumDisplayDevicesW(mi.szDevice.as_ptr(), 0, &mut dd, 0) != 0 { wstr(&dd.DeviceString) } else { device.clone() };
            out.push(Disp {
                id: fnv32(&device),
                label,
                phys: mi.monitorInfo.rcMonitor,
                work: mi.monitorInfo.rcWork,
                scale: (dx as f64 / 96.0 * 100.0).round() / 100.0,
                freq,
                bits,
                rotation,
                primary: mi.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
                dip: (0.0, 0.0),
            });
        }
    }
    // The primary first, as Electron lists it.
    out.sort_by_key(|d| !d.primary);
    layout(&mut out);
    out
}

/// Places the displays in DIP as Chromium does: the primary at its own
/// origin, each other display next to one already placed that it touches.
fn layout(ds: &mut [Disp]) {
    if ds.is_empty() {
        return;
    }
    let n = ds.len();
    let mut placed = vec![false; n];
    ds[0].dip = (ds[0].phys.left as f64 / ds[0].scale, ds[0].phys.top as f64 / ds[0].scale);
    placed[0] = true;
    let mut queue = VecDeque::from([0usize]);
    while let Some(p) = queue.pop_front() {
        for d in 0..n {
            if placed[d] {
                continue;
            }
            let (a, b) = (&ds[p], &ds[d]);
            let overlap_y = b.phys.top < a.phys.bottom && b.phys.bottom > a.phys.top;
            let overlap_x = b.phys.left < a.phys.right && b.phys.right > a.phys.left;
            let along_y = a.dip.1 + (b.phys.top - a.phys.top) as f64 / a.scale;
            let along_x = a.dip.0 + (b.phys.left - a.phys.left) as f64 / a.scale;
            let dip = if b.phys.left == a.phys.right && overlap_y {
                Some((a.dip.0 + a.pw() / a.scale, along_y))
            } else if b.phys.right == a.phys.left && overlap_y {
                Some((a.dip.0 - b.pw() / b.scale, along_y))
            } else if b.phys.top == a.phys.bottom && overlap_x {
                Some((along_x, a.dip.1 + a.ph() / a.scale))
            } else if b.phys.bottom == a.phys.top && overlap_x {
                Some((along_x, a.dip.1 - b.ph() / b.scale))
            } else {
                None
            };
            if let Some(dip) = dip {
                ds[d].dip = dip;
                placed[d] = true;
                queue.push_back(d);
            }
        }
    }
    for d in ds.iter_mut().zip(placed) {
        if !d.1 {
            d.0.dip = (d.0.phys.left as f64 / d.0.scale, d.0.phys.top as f64 / d.0.scale);
        }
    }
}

fn displays() -> &'static Mutex<Vec<Disp>> {
    static D: OnceLock<Mutex<Vec<Disp>>> = OnceLock::new();
    D.get_or_init(|| Mutex::new(read_displays()))
}

static DIRTY: AtomicBool = AtomicBool::new(false);

fn screen_json(ds: &[Disp]) -> Value {
    let list: Vec<Value> = ds.iter().map(|d| d.json()).collect();
    let primary = ds.iter().position(|d| d.primary).map(|i| list[i].clone()).or_else(|| list.first().cloned()).unwrap_or(Value::Null);
    json!({ "displays": list, "primary": primary })
}

/// Physical screen pixels -> DIP, through the display the point is on.
pub fn to_dip(x: i32, y: i32) -> (i64, i64) {
    let ds = displays().lock().unwrap();
    let d = ds.iter().find(|d| x >= d.phys.left && x < d.phys.right && y >= d.phys.top && y < d.phys.bottom).or_else(|| ds.first());
    match d {
        Some(d) => ((d.dip.0 + (x - d.phys.left) as f64 / d.scale).round() as i64, (d.dip.1 + (y - d.phys.top) as f64 / d.scale).round() as i64),
        None => (x as i64, y as i64),
    }
}

fn cursor() -> Value {
    let mut p = POINT { x: 0, y: 0 };
    unsafe { GetCursorPos(&mut p) };
    let (x, y) = to_dip(p.x, p.y);
    json!({ "x": x, "y": y })
}

fn idle_seconds() -> u64 {
    let mut li = LASTINPUTINFO { cbSize: size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    if unsafe { GetLastInputInfo(&mut li) } == 0 {
        return 0;
    }
    (unsafe { GetTickCount() }.wrapping_sub(li.dwTime) / 1000) as u64
}

fn on_battery() -> bool {
    let mut s: SYSTEM_POWER_STATUS = unsafe { zeroed() };
    unsafe { GetSystemPowerStatus(&mut s) != 0 && s.ACLineStatus == 0 }
}

/// Everything the shim's synchronous getters start from (native-init.json).
pub fn snapshot() -> Value {
    let mut v = screen_json(&displays().lock().unwrap());
    v["cursor"] = cursor();
    v["idle"] = Value::from(idle_seconds());
    v["onBattery"] = Value::from(on_battery());
    v
}

// ---- Watching: the broadcast window and the 100 ms look ----

static SHELL: OnceLock<Arc<Shell>> = OnceLock::new();

pub fn start(shell: Arc<Shell>) {
    let _ = SHELL.set(shell.clone());
    std::thread::Builder::new().name("evani-system-watch".into()).spawn(broadcast_window).ok();
    std::thread::Builder::new().name("evani-system-look".into()).spawn(move || look(shell)).ok();
}

fn look(shell: Arc<Shell>) {
    let mut last_cursor = cursor();
    let mut last_idle = idle_seconds();
    let mut last_battery = on_battery();
    let mut last_screen = screen_json(&displays().lock().unwrap());
    let mut last_read = Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(100));
        if !shell.link.is_up() {
            continue;
        }
        if DIRTY.swap(false, Ordering::SeqCst) || last_read.elapsed() >= Duration::from_secs(1) {
            last_read = Instant::now();
            let fresh = read_displays();
            let s = screen_json(&fresh);
            *displays().lock().unwrap() = fresh;
            if s != last_screen {
                shell.note("native.screen", s.clone());
                last_screen = s;
            }
        }
        let mut tick = serde_json::Map::new();
        let c = cursor();
        if c != last_cursor {
            tick.insert("cursor".into(), c.clone());
            last_cursor = c;
        }
        let idle = idle_seconds();
        if idle != last_idle {
            tick.insert("idle".into(), Value::from(idle));
            last_idle = idle;
        }
        if !tick.is_empty() {
            shell.note("native.tick", Value::Object(tick));
        }
        let b = on_battery();
        if b != last_battery {
            shell.note("native.power", json!({ "event": if b { "on-battery" } else { "on-ac" } }));
            last_battery = b;
        }
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe extern "system" fn broadcast_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    let power = |event: &str| {
        if let Some(sh) = SHELL.get() {
            sh.note("native.power", json!({ "event": event }));
        }
    };
    match msg {
        WM_POWERBROADCAST => match wp as u32 {
            PBT_APMSUSPEND => power("suspend"),
            PBT_APMRESUMEAUTOMATIC => power("resume"),
            _ => {}
        },
        WM_WTSSESSION_CHANGE => match wp as u32 {
            WTS_SESSION_LOCK => power("lock-screen"),
            WTS_SESSION_UNLOCK => power("unlock-screen"),
            _ => {}
        },
        WM_DISPLAYCHANGE | WM_SETTINGCHANGE | WM_DPICHANGED => DIRTY.store(true, Ordering::SeqCst),
        WM_ENDSESSION if wp != 0 => {
            if let Some(sh) = SHELL.get() {
                sh.to_sidecar(json!({ "t": "window-event", "name": "session-end" }));
            }
        }
        _ => {}
    }
    unsafe { DefWindowProcW(hwnd, msg, wp, lp) }
}

fn broadcast_window() {
    unsafe {
        let class = wide("EvaniShellSystemWatch");
        let inst = GetModuleHandleW(null());
        let wc = WNDCLASSW { lpfnWndProc: Some(broadcast_proc), hInstance: inst, lpszClassName: class.as_ptr(), ..zeroed() };
        RegisterClassW(&wc);
        // A top-level window (message-only windows don't get broadcasts), never shown.
        let title = wide("Evani.App system watch");
        let hwnd = CreateWindowExW(WS_EX_TOOLWINDOW, class.as_ptr(), title.as_ptr(), WS_OVERLAPPED, 0, 0, 0, 0, null_mut(), null_mut(), inst, null());
        if hwnd.is_null() {
            eprintln!("[shell] native: couldn't make the system watch window");
            return;
        }
        WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION);
        let mut m: MSG = zeroed();
        while GetMessageW(&mut m, null_mut(), 0, 0) > 0 {
            TranslateMessage(&m);
            DispatchMessageW(&m);
        }
    }
}

// ---- desktopCapturer.getSources ----

unsafe extern "system" fn window_cb(h: HWND, l: LPARAM) -> windows_sys::core::BOOL {
    unsafe { (*(l as *mut Vec<HWND>)).push(h) };
    1
}

pub fn sources(a: &Value) -> Value {
    let types: Vec<&str> = a["types"].as_array().into_iter().flatten().filter_map(|t| t.as_str()).collect();
    let mut out = Vec::new();
    if types.contains(&"screen") {
        let ds = displays().lock().unwrap();
        let one = ds.len() == 1;
        for (i, d) in ds.iter().enumerate() {
            out.push(json!({ "id": format!("screen:{}:0", d.id), "name": if one { "Entire screen".to_string() } else { format!("Screen {}", i + 1) }, "display_id": d.id.to_string() }));
        }
    }
    if types.contains(&"window") {
        let mut hs: Vec<HWND> = Vec::new();
        unsafe { EnumWindows(Some(window_cb), &mut hs as *mut _ as LPARAM) };
        for h in hs {
            unsafe {
                if IsWindowVisible(h) == 0 || !GetWindow(h, GW_OWNER).is_null() {
                    continue;
                }
                let ex = GetWindowLongPtrW(h, GWL_EXSTYLE) as u32;
                if ex & WS_EX_TOOLWINDOW != 0 && ex & WS_EX_APPWINDOW == 0 {
                    continue;
                }
                let mut cloaked: u32 = 0;
                if DwmGetWindowAttribute(h, DWMWA_CLOAKED as u32, &mut cloaked as *mut _ as *mut _, 4) == 0 && cloaked != 0 {
                    continue;
                }
                let mut buf = [0u16; 512];
                let n = GetWindowTextW(h, buf.as_mut_ptr(), buf.len() as i32);
                if n <= 0 {
                    continue;
                }
                out.push(json!({ "id": format!("window:{}:0", h as usize), "name": String::from_utf16_lossy(&buf[..n as usize]), "display_id": "" }));
            }
        }
    }
    Value::Array(out)
}

// ---- The taskbar's overlay icon (on the main thread) ----

pub fn set_overlay_icon(hwnd: isize, img: Option<(u32, u32, Vec<u8>)>, desc: &str) {
    use windows::core::HSTRING;
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{ITaskbarList3, TaskbarList};
    let icon = img.and_then(|(w, h, rgba)| icon_from_rgba(w, h, &rgba));
    unsafe {
        let list: windows::core::Result<ITaskbarList3> = CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER);
        match list {
            Ok(list) => {
                let _ = list.HrInit();
                let hi = windows::Win32::UI::WindowsAndMessaging::HICON(icon.unwrap_or(null_mut()));
                if let Err(e) = list.SetOverlayIcon(windows::Win32::Foundation::HWND(hwnd as *mut _), hi, &HSTRING::from(desc)) {
                    eprintln!("[shell] native: couldn't set the taskbar icon: {e}");
                }
            }
            Err(e) => eprintln!("[shell] native: no taskbar: {e}"),
        }
        if let Some(i) = icon {
            DestroyIcon(i);
        }
    }
}

/// An HICON from straight RGBA pixels (top row first).
pub fn icon_from_rgba(w: u32, h: u32, rgba: &[u8]) -> Option<HICON> {
    use windows_sys::Win32::Graphics::Gdi::{CreateBitmap, CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS};
    unsafe {
        let mut bi: BITMAPINFO = zeroed();
        bi.bmiHeader = BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, biWidth: w as i32, biHeight: -(h as i32), biPlanes: 1, biBitCount: 32, biCompression: BI_RGB, ..zeroed() };
        let mut bits: *mut core::ffi::c_void = null_mut();
        let color = CreateDIBSection(null_mut(), &bi, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        if color.is_null() || bits.is_null() {
            return None;
        }
        let px = std::slice::from_raw_parts_mut(bits as *mut u8, (w * h * 4) as usize);
        for (d, s) in px.chunks_exact_mut(4).zip(rgba.chunks_exact(4)) {
            d.copy_from_slice(&[s[2], s[1], s[0], s[3]]);
        }
        let mask_bits = vec![0u8; (w.div_ceil(16) * 2 * h) as usize];
        let mask = CreateBitmap(w as i32, h as i32, 1, 1, mask_bits.as_ptr() as *const _);
        let info = ICONINFO { fIcon: 1, xHotspot: 0, yHotspot: 0, hbmMask: mask, hbmColor: color };
        let icon = CreateIconIndirect(&info);
        DeleteObject(color);
        DeleteObject(mask);
        if icon.is_null() {
            None
        } else {
            Some(icon)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(l: i32, t: i32, r: i32, b: i32, scale: f64, primary: bool) -> Disp {
        let rc = RECT { left: l, top: t, right: r, bottom: b };
        Disp { id: 0, label: String::new(), phys: rc, work: rc, scale, freq: 60, bits: 32, rotation: 0, primary, dip: (0.0, 0.0) }
    }

    #[test]
    fn layout_places_neighbours_in_dip() {
        // A 4K primary at 150% with a 1080p screen at 100% on its right, a little lower.
        let mut ds = vec![d(0, 0, 3840, 2160, 1.5, true), d(3840, 300, 5760, 1380, 1.0, false), d(-1920, 0, 0, 1080, 1.0, false)];
        layout(&mut ds);
        assert_eq!(ds[0].dip, (0.0, 0.0));
        assert_eq!(ds[1].dip, (2560.0, 200.0));
        assert_eq!(ds[2].dip, (-1920.0, 0.0));
        assert_eq!(ds[1].json()["bounds"], json!({ "x": 2560, "y": 200, "width": 1920, "height": 1080 }));
    }
}
