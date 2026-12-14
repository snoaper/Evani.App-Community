// Test windows never touch your screens (CLAUDE.md): beyond every monitor,
// never activated, not in the taskbar or Alt+Tab, the mouse passing through,
// never always-on-top. Shown with SW_SHOWNOACTIVATE so WebView2 still draws
// (a hidden WebView2 stops painting, and the trials need screenshots).
// If the window would overlap a screen it is hidden and the start fails.

use tauri::{PhysicalPosition, Runtime, Window};

fn overlaps<R: Runtime>(window: &Window<R>) -> Result<bool, String> {
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let (x0, y0, x1, y1) = (pos.x as i64, pos.y as i64, pos.x as i64 + size.width as i64, pos.y as i64 + size.height as i64);
    for m in window.available_monitors().map_err(|e| e.to_string())? {
        let (mx0, my0) = (m.position().x as i64, m.position().y as i64);
        let (mx1, my1) = (mx0 + m.size().width as i64, my0 + m.size().height as i64);
        if x0 < mx1 && x1 > mx0 && y0 < my1 && y1 > my0 {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn place<R: Runtime>(window: &Window<R>) -> Result<(), String> {
    let monitors = window.available_monitors().map_err(|e| e.to_string())?;
    let right = monitors.iter().map(|m| m.position().x + m.size().width as i32).max().unwrap_or(0);
    let bottom = monitors.iter().map(|m| m.position().y + m.size().height as i32).max().unwrap_or(0);
    window.set_position(PhysicalPosition::new(right + 2000, bottom + 2000)).map_err(|e| e.to_string())?;
    let _ = window.set_skip_taskbar(true);
    let _ = window.set_always_on_top(false);
    let _ = window.set_ignore_cursor_events(true);
    if overlaps(window)? {
        let _ = window.hide();
        return Err("the test window would be on a screen".into());
    }
    show_inactive(window)?;
    if overlaps(window)? {
        let _ = window.hide();
        return Err("the test window moved onto a screen when shown".into());
    }
    Ok(())
}

#[cfg(windows)]
fn show_inactive<R: Runtime>(window: &Window<R>) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, SetWindowLongPtrW, ShowWindow, GWL_EXSTYLE, SW_SHOWNOACTIVATE, WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW};
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as windows_sys::Win32::Foundation::HWND;
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, (ex | (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as isize) & !(WS_EX_APPWINDOW as isize));
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
    Ok(())
}

/// Hides a test window shown by show_inactive (tao didn't see it shown, so its
/// own hide would do nothing).
#[cfg(windows)]
pub fn hide<R: Runtime>(window: &Window<R>) -> tauri::Result<()> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
    let hwnd = window.hwnd()?.0 as windows_sys::Win32::Foundation::HWND;
    unsafe { ShowWindow(hwnd, SW_HIDE) };
    Ok(())
}

#[cfg(not(windows))]
pub fn hide<R: Runtime>(window: &Window<R>) -> tauri::Result<()> {
    window.hide()
}

#[cfg(not(windows))]
fn show_inactive<R: Runtime>(window: &Window<R>) -> Result<(), String> {
    // macOS/Linux test runs are stage 2 (DECISIONS.md, trial d): no focus there either.
    let _ = window.set_focusable(false);
    window.show().map_err(|e| e.to_string())
}

/// Windows' own light or dark choice for apps (the page follows it when the
/// theme is "follow Windows").
#[cfg(windows)]
pub fn os_dark() -> bool {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let key: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0".encode_utf16().collect();
    let name: Vec<u16> = "AppsUseLightTheme\0".encode_utf16().collect();
    let mut value: u32 = 1;
    let mut size = std::mem::size_of::<u32>() as u32;
    let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), &mut value as *mut u32 as *mut _, &mut size) };
    r == 0 && value == 0
}

#[cfg(not(windows))]
pub fn os_dark() -> bool {
    false
}
