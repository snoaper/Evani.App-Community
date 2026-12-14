//! Win32 implementation: exact target capture, per-gesture low-level input
//! cancellation, and only marked SendInput events. No focus or privilege bypass.
use crate::pointer::{Gesture, Image, Native, Rect, Window};
use crate::win::{open_process, Handle};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Graphics::{Dwm::*, Gdi::*};
use windows_sys::Win32::Security::{Cryptography::*, *};
use windows_sys::Win32::Storage::Xps::PrintWindow;
use windows_sys::Win32::System::{
    Diagnostics::ToolHelp::*, LibraryLoader::GetModuleHandleW, Threading::*,
};
use windows_sys::Win32::UI::{HiDpi::*, Input::KeyboardAndMouse::*, WindowsAndMessaging::*};

static MARKER: AtomicUsize = AtomicUsize::new(0);
static OWNED_DOWN: AtomicBool = AtomicBool::new(false);
static HOOK_CANCEL: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);
pub struct WindowsNative {
    excluded: Vec<u32>,
}
impl WindowsNative {
    pub fn new(app_pid: u32) -> Self {
        let mut excluded = vec![app_pid, std::process::id()];
        unsafe {
            if let Some(snapshot) = Handle::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)) {
                let mut entry: PROCESSENTRY32W = zeroed();
                entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
                let mut parents = std::collections::HashMap::new();
                if Process32FirstW(snapshot.raw(), &mut entry) != 0 {
                    loop {
                        parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
                        if Process32NextW(snapshot.raw(), &mut entry) == 0 {
                            break;
                        }
                    }
                }
                let mut p = app_pid;
                for _ in 0..32 {
                    let Some(&next) = parents.get(&p) else { break };
                    if next == 0 || excluded.contains(&next) {
                        break;
                    }
                    excluded.push(next);
                    p = next;
                }
            }
        }
        Self { excluded }
    }
}
struct Dpi(DPI_AWARENESS_CONTEXT);
impl Dpi {
    fn enter() -> Result<Self, String> {
        let old =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        if old.is_null() {
            Err("Physical-pixel DPI context is unavailable.".into())
        } else {
            Ok(Self(old))
        }
    }
}
impl Drop for Dpi {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                SetThreadDpiAwarenessContext(self.0);
            }
        }
    }
}
fn hwnd(id: u64) -> Result<HWND, String> {
    if id == 0 || id > usize::MAX as u64 || id > 9_007_199_254_740_991 {
        Err("Invalid window.".into())
    } else {
        Ok(id as usize as HWND)
    }
}
fn frame(r: RECT) -> Result<Rect, String> {
    let width = r
        .right
        .checked_sub(r.left)
        .ok_or("Invalid window geometry")?;
    let height = r
        .bottom
        .checked_sub(r.top)
        .ok_or("Invalid window geometry")?;
    if width <= 0
        || height <= 0
        || width > 8192
        || height > 8192
        || i64::from(width) * i64::from(height) > 16_777_216
    {
        return Err("Window is too large or empty.".into());
    }
    Ok(Rect {
        x: r.left,
        y: r.top,
        width,
        height,
    })
}
fn inspect_window(window_id: u64, pid: u32) -> Result<Window, String> {
    let _dpi = Dpi::enter()?;
    let h = hwnd(window_id)?;
    unsafe {
        let mut actual_pid = 0;
        if IsWindow(h) == 0
            || IsWindowVisible(h) == 0
            || IsIconic(h) != 0
            || GetAncestor(h, GA_ROOT) != h
            || GetWindowThreadProcessId(h, &mut actual_pid) == 0
            || actual_pid != pid
        {
            return Err("Window is unavailable or its process changed.".into());
        }
        let process = open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION)
            .ok_or("Window process cannot be verified.")?;
        let (mut created, mut exited, mut kernel, mut user): (
            FILETIME,
            FILETIME,
            FILETIME,
            FILETIME,
        ) = (zeroed(), zeroed(), zeroed(), zeroed());
        if GetProcessTimes(
            process.raw(),
            &mut created,
            &mut exited,
            &mut kernel,
            &mut user,
        ) == 0
        {
            return Err("Window process identity unavailable.".into());
        }
        let mut token = null_mut();
        if OpenProcessToken(process.raw(), TOKEN_QUERY, &mut token) == 0 {
            return Err("Window privilege cannot be verified.".into());
        }
        let token = Handle::new(token).ok_or("Window privilege unavailable")?;
        let mut elevation: TOKEN_ELEVATION = zeroed();
        let mut bytes = 0;
        if GetTokenInformation(
            token.raw(),
            TokenElevation,
            &mut elevation as *mut _ as *mut _,
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut bytes,
        ) == 0
            || elevation.TokenIsElevated != 0
        {
            return Err("Elevated windows are not admitted for foreground dragging.".into());
        }
        let mut bounds: RECT = zeroed();
        if GetWindowRect(h, &mut bounds) == 0 {
            return Err("Window geometry unavailable.".into());
        }
        let outer = frame(bounds)?;
        let mut crop = outer.clone();
        let mut dwm: RECT = zeroed();
        if DwmGetWindowAttribute(
            h,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            &mut dwm as *mut _ as *mut _,
            size_of::<RECT>() as u32,
        ) >= 0
        {
            if let (Some(left), Some(top), Some(right), Some(bottom)) = (
                dwm.left.checked_add(1),
                dwm.top.checked_add(1),
                dwm.right.checked_sub(1),
                dwm.bottom.checked_sub(1),
            ) {
                if let Ok(candidate) = frame(RECT {
                    left,
                    top,
                    right,
                    bottom,
                }) {
                    if i64::from(left) >= i64::from(outer.x)
                        && i64::from(top) >= i64::from(outer.y)
                        && i64::from(left) + i64::from(candidate.width)
                            <= i64::from(outer.x) + i64::from(outer.width)
                        && i64::from(top) + i64::from(candidate.height)
                            <= i64::from(outer.y) + i64::from(outer.height)
                    {
                        crop = candidate;
                    }
                }
            }
        }
        let mut final_pid = 0;
        if GetWindowThreadProcessId(h, &mut final_pid) == 0 || final_pid != pid {
            return Err("Window process changed.".into());
        }
        Ok(Window {
            window_id,
            pid,
            created: ((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
                .to_string(),
            x: crop.x,
            y: crop.y,
            width: crop.width,
            height: crop.height,
            frame: outer,
        })
    }
}
struct Bitmap {
    dc: HDC,
    bitmap: HBITMAP,
    old: HGDIOBJ,
}
impl Drop for Bitmap {
    fn drop(&mut self) {
        unsafe {
            if !self.old.is_null() {
                SelectObject(self.dc, self.old);
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
            if !self.dc.is_null() {
                DeleteDC(self.dc);
            }
        }
    }
}
fn capture_window(w: &Window) -> Result<Image, String> {
    let _dpi = Dpi::enter()?;
    let h = hwnd(w.window_id)?;
    let mut resource = Bitmap {
        dc: unsafe { CreateCompatibleDC(null_mut()) },
        bitmap: null_mut(),
        old: null_mut(),
    };
    if resource.dc.is_null() {
        return Err("Window capture unavailable.".into());
    }
    let mut info: BITMAPINFO = unsafe { zeroed() };
    info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
    info.bmiHeader.biWidth = w.frame.width;
    info.bmiHeader.biHeight = -w.frame.height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    let mut bits = null_mut();
    resource.bitmap =
        unsafe { CreateDIBSection(resource.dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0) };
    if resource.bitmap.is_null() || bits.is_null() {
        return Err("Window capture buffer unavailable.".into());
    }
    resource.old = unsafe { SelectObject(resource.dc, resource.bitmap) };
    // No screen/WGC fallback: this exact image has a known full-frame origin.
    if unsafe { PrintWindow(h, resource.dc, 2) } == 0 {
        return Err("This window cannot provide a mapped capture.".into());
    }
    let pixels = unsafe {
        std::slice::from_raw_parts(
            bits as *const u8,
            w.frame.width as usize * w.frame.height as usize * 4,
        )
    };
    encode_pixels(w, pixels)
}
fn encode_pixels(w: &Window, pixels: &[u8]) -> Result<Image, String> {
    if w.frame.width <= 0
        || w.frame.height <= 0
        || w.width <= 0
        || w.height <= 0
        || i64::from(w.x) < i64::from(w.frame.x)
        || i64::from(w.y) < i64::from(w.frame.y)
        || i64::from(w.x) + i64::from(w.width) > i64::from(w.frame.x) + i64::from(w.frame.width)
        || i64::from(w.y) + i64::from(w.height) > i64::from(w.frame.y) + i64::from(w.frame.height)
        || pixels.len() != w.frame.width as usize * w.frame.height as usize * 4
    {
        return Err("Capture geometry is invalid.".into());
    }
    let scale = 1280.0 / f64::from(w.width.max(w.height));
    let scale = scale.min(1.0);
    let width = (f64::from(w.width) * scale).floor().max(1.0) as u32;
    let height = (f64::from(w.height) * scale).floor().max(1.0) as u32;
    let mut rgb = Vec::with_capacity(width as usize * height as usize * 3);
    let ox = (w.x - w.frame.x) as usize;
    let oy = (w.y - w.frame.y) as usize;
    for y in 0..height {
        for x in 0..width {
            let sx = ox + (u64::from(x) * w.width as u64 / u64::from(width)) as usize;
            let sy = oy + (u64::from(y) * w.height as u64 / u64::from(height)) as usize;
            let i = (sy * w.frame.width as usize + sx) * 4;
            rgb.extend_from_slice(&[pixels[i + 2], pixels[i + 1], pixels[i]]);
        }
    }
    if rgb.iter().all(|b| *b == 0) {
        return Err("Window returned an empty capture; no drag context was issued.".into());
    }
    let mut encoded = vec![];
    {
        let mut encoder = png::Encoder::new(&mut encoded, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|_| "Capture encoding failed")?;
        writer
            .write_image_data(&rgb)
            .map_err(|_| "Capture encoding failed")?;
    }
    if encoded.len() > 6_700_000 {
        return Err("Window capture is too large.".into());
    }
    Ok(Image {
        data: STANDARD.encode(encoded),
        mime_type: "image/png".into(),
    })
}
fn pump() {
    unsafe {
        let mut m: MSG = zeroed();
        while PeekMessageW(&mut m, null_mut(), 0, 0, PM_REMOVE) != 0 {
            TranslateMessage(&m);
            DispatchMessageW(&m);
        }
    }
}
fn cancel_hardware() {
    if let Some(c) = HOOK_CANCEL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        c.store(true, Ordering::SeqCst)
    }
}
fn own_event(flags: u32, extra: usize, marker: usize) -> bool {
    marker != 0 && flags & LLMHF_INJECTED != 0 && extra == marker
}
unsafe extern "system" fn mouse_hook(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 && l != 0 {
        let event = unsafe { &*(l as *const MSLLHOOKSTRUCT) };
        let marker = MARKER.load(Ordering::SeqCst);
        if !own_event(event.flags, event.dwExtraInfo, marker) {
            cancel_hardware()
        }
    }
    unsafe { CallNextHookEx(null_mut(), code, w, l) }
}
unsafe extern "system" fn key_hook(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 {
        cancel_hardware()
    }
    unsafe { CallNextHookEx(null_mut(), code, w, l) }
}
struct Hooks {
    mouse: HHOOK,
    key: HHOOK,
}
impl Hooks {
    fn new(cancel: Arc<AtomicBool>) -> Result<Self, String> {
        let mut bytes = [0u8; size_of::<usize>()];
        if unsafe {
            BCryptGenRandom(
                null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        } < 0
        {
            return Err("Pointer event marker generation failed.".into());
        }
        let marker = usize::from_ne_bytes(bytes);
        if marker == 0 {
            return Err("Pointer event marker unavailable.".into());
        }
        MARKER.store(marker, Ordering::SeqCst);
        *HOOK_CANCEL.lock().unwrap_or_else(|e| e.into_inner()) = Some(cancel);
        let module = unsafe { GetModuleHandleW(null()) };
        let hooks = Self {
            mouse: unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), module, 0) },
            key: unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(key_hook), module, 0) },
        };
        if hooks.mouse.is_null() || hooks.key.is_null() {
            return Err("User-input cancellation hooks could not start.".into());
        }
        Ok(hooks)
    }
}
impl Drop for Hooks {
    fn drop(&mut self) {
        unsafe {
            if !self.mouse.is_null() {
                UnhookWindowsHookEx(self.mouse);
            }
            if !self.key.is_null() {
                UnhookWindowsHookEx(self.key);
            }
        }
        *HOOK_CANCEL.lock().unwrap_or_else(|e| e.into_inner()) = None;
        if !OWNED_DOWN.load(Ordering::SeqCst) {
            MARKER.store(0, Ordering::SeqCst);
        }
    }
}
fn mouse(flags: u32, x: i32, y: i32) -> Result<(), String> {
    let marker = MARKER.load(Ordering::SeqCst);
    if marker == 0 {
        return Err("No active pointer event marker.".into());
    }
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: x,
                dy: y,
                mouseData: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: marker,
            },
        },
    };
    if unsafe { SendInput(1, &input, size_of::<INPUT>() as i32) } == 1 {
        Ok(())
    } else {
        Err("Windows refused pointer input.".into())
    }
}
fn release_owned() -> Result<(), String> {
    if OWNED_DOWN.load(Ordering::SeqCst) {
        mouse(MOUSEEVENTF_LEFTUP, 0, 0)?;
        OWNED_DOWN.store(false, Ordering::SeqCst);
    }
    Ok(())
}
fn held_input() -> bool {
    (1..256).any(|key| unsafe { GetAsyncKeyState(key) } < 0)
}
struct WindowsGesture {
    cancel: Arc<AtomicBool>,
    _hooks: Hooks,
    _dpi: Dpi,
}
impl Gesture for WindowsGesture {
    fn validate(&mut self, w: &Window, x: i32, y: i32) -> Result<(), String> {
        pump();
        if self.cancel.load(Ordering::SeqCst) {
            return Err("Drag cancelled by user input.".into());
        }
        if inspect_window(w.window_id, w.pid)? != *w {
            return Err("Window identity or geometry changed.".into());
        }
        let target = hwnd(w.window_id)?;
        unsafe {
            if GetAncestor(GetForegroundWindow(), GA_ROOT) != target
                || GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT) != target
            {
                return Err("Target is not foreground or the drag path is obscured.".into());
            }
        }
        Ok(())
    }
    fn move_to(&mut self, x: i32, y: i32) -> Result<(), String> {
        let (left, top, width, height) = unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )
        };
        if width <= 1
            || height <= 1
            || i64::from(x) < i64::from(left)
            || i64::from(y) < i64::from(top)
            || i64::from(x) >= i64::from(left) + i64::from(width)
            || i64::from(y) >= i64::from(top) + i64::from(height)
        {
            return Err("Point is outside the active desktop.".into());
        }
        if self.cancel.load(Ordering::SeqCst) {
            return Err("Drag cancelled.".into());
        }
        mouse(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            ((i64::from(x) - i64::from(left)) * 65535 / i64::from(width - 1)) as i32,
            ((i64::from(y) - i64::from(top)) * 65535 / i64::from(height - 1)) as i32,
        )
    }
    fn press(&mut self) -> Result<(), String> {
        pump();
        if self.cancel.load(Ordering::SeqCst) || held_input() {
            return Err("User input is active; no button was pressed.".into());
        }
        if self.cancel.load(Ordering::SeqCst) {
            return Err("Drag cancelled.".into());
        }
        mouse(MOUSEEVENTF_LEFTDOWN, 0, 0)?;
        OWNED_DOWN.store(true, Ordering::SeqCst);
        Ok(())
    }
    fn release(&mut self) -> Result<(), String> {
        release_owned()
    }
    fn wait(&mut self, ms: u64) {
        let end = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < end {
            pump();
            if self.cancel.load(Ordering::SeqCst) {
                break;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        pump();
    }
}
impl Native for WindowsNative {
    fn inspect(&self, id: u64, pid: u32) -> Result<Window, String> {
        if self.excluded.contains(&pid) {
            return Err("Evani and its owning processes are not pointer targets.".into());
        }
        inspect_window(id, pid)
    }
    fn capture(&self, w: &Window) -> Result<Image, String> {
        capture_window(w)
    }
    fn gesture(
        &self,
        window: &Window,
        cancel: Arc<AtomicBool>,
    ) -> Result<Box<dyn Gesture>, String> {
        let dpi = Dpi::enter()?;
        if cancel.load(Ordering::SeqCst) || held_input() {
            return Err("Release physical keys and mouse buttons before dragging.".into());
        }
        let hooks = Hooks::new(cancel.clone())?;
        let target = hwnd(window.window_id)?;
        // Standard foreground activation only, under the consumed one-use
        // approval. Never AttachThreadInput or bypass Windows foreground locks.
        unsafe {
            if GetAncestor(GetForegroundWindow(), GA_ROOT) != target {
                SetForegroundWindow(target);
            }
        }
        pump();
        if cancel.load(Ordering::SeqCst)
            || unsafe { GetAncestor(GetForegroundWindow(), GA_ROOT) } != target
        {
            return Err(
                "Windows did not give this target foreground focus; no pointer input was sent."
                    .into(),
            );
        }
        Ok(Box::new(WindowsGesture {
            cancel,
            _hooks: hooks,
            _dpi: dpi,
        }))
    }
    fn token(&self) -> Result<String, String> {
        let mut bytes = [0u8; 24];
        if unsafe {
            BCryptGenRandom(
                null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        } < 0
        {
            return Err("Capture token generation failed.".into());
        }
        Ok(URL_SAFE_NO_PAD.encode(bytes))
    }
    fn emergency_release(&self) {
        for _ in 0..3 {
            if release_owned().is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        if !OWNED_DOWN.load(Ordering::SeqCst) {
            MARKER.store(0, Ordering::SeqCst);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_current_marked_injection_is_exempt() {
        assert!(own_event(LLMHF_INJECTED, 123, 123));
        assert!(!own_event(0, 123, 123));
        assert!(!own_event(LLMHF_INJECTED, 123, 456));
        assert!(!own_event(LLMHF_INJECTED, 0, 0));
    }
    #[test]
    fn exact_capture_crop_and_resize_match_returned_geometry() {
        let mut w = Window {
            window_id: 1,
            pid: 2,
            created: "3".into(),
            x: -9,
            y: 21,
            width: 2,
            height: 2,
            frame: Rect {
                x: -10,
                y: 20,
                width: 4,
                height: 4,
            },
        };
        let mut raw = vec![];
        for y in 0..4 {
            for x in 0..4 {
                raw.extend_from_slice(&[x, y, 99, 0]);
            }
        }
        let image = encode_pixels(&w, &raw).unwrap();
        let bytes = STANDARD.decode(image.data).unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(bytes))
            .read_info()
            .unwrap();
        let mut data = vec![0; reader.output_buffer_size()];
        let info = reader.next_frame(&mut data).unwrap();
        assert_eq!((info.width, info.height), (2, 2));
        assert_eq!(&data[..6], &[99, 1, 1, 99, 1, 2]);
        w.frame = Rect {
            x: 0,
            y: 0,
            width: 1281,
            height: 1,
        };
        w.x = 0;
        w.y = 0;
        w.width = 1281;
        w.height = 1;
        let raw = [1, 2, 3, 0].repeat(1281);
        let image = encode_pixels(&w, &raw).unwrap();
        let bytes = STANDARD.decode(image.data).unwrap();
        let reader = png::Decoder::new(std::io::Cursor::new(bytes))
            .read_info()
            .unwrap();
        assert_eq!((reader.info().width, reader.info().height), (1280, 1));
        w.x = -1;
        assert!(encode_pixels(&w, &raw).is_err());
    }
}
