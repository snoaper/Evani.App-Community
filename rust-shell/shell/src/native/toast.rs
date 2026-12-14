// Windows toasts for Electron's Notification (WinRT, as Electron does): show,
// close, and the click / close / failed events as the note native.notify.
// A toast needs an AppUserModelID Windows knows (a Start Menu shortcut with
// System.AppUserModel.ID, or HKCU\Software\Classes\AppUserModelId\<id>): the
// installer registers it; the main code sets it with app.setAppUserModelId.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::json;
use windows::core::{IInspectable, Ref, HSTRING};
use windows::Data::Xml::Dom::XmlDocument;
use windows::Foundation::TypedEventHandler;
use windows::UI::Notifications::{ToastDismissedEventArgs, ToastFailedEventArgs, ToastNotification, ToastNotificationManager};

use crate::shell::Shell;

struct Toasts {
    aumid: String,
    live: HashMap<String, ToastNotification>,
}

// ToastNotification is agile (free-threaded), so holding it across threads is fine.
struct Holder(Mutex<Toasts>);
unsafe impl Send for Holder {}
unsafe impl Sync for Holder {}

fn toasts() -> &'static Mutex<Toasts> {
    static T: OnceLock<Holder> = OnceLock::new();
    &T.get_or_init(|| Holder(Mutex::new(Toasts { aumid: super::DEFAULT_AUMID.into(), live: HashMap::new() }))).0
}

pub fn set_aumid(id: &str) -> Result<(), String> {
    if id.is_empty() {
        return Ok(());
    }
    // A side-by-side copy (the Beta) keeps its own taskbar button and notifications.
    let id = crate::config::app_user_model_id(id);
    toasts().lock().unwrap().aumid = id.to_string();
    unsafe { windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(id)) }.map_err(|e| format!("couldn't set the app's taskbar id: {e}"))
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

pub fn show(shell: Arc<Shell>, id: &str, title: &str, body: &str, silent: bool) -> Result<(), String> {
    let e = |e: windows::core::Error| format!("couldn't show the notification: {e}");
    unsafe {
        // Either result is fine: this thread is now in a COM apartment.
        let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_MULTITHREADED);
    }
    let xml = format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual>{}</toast>",
        esc(title),
        esc(body),
        if silent { "<audio silent=\"true\"/>" } else { "" }
    );
    let doc = XmlDocument::new().map_err(e)?;
    doc.LoadXml(&HSTRING::from(xml)).map_err(e)?;
    let toast = ToastNotification::CreateToastNotification(&doc).map_err(e)?;

    let (sh, tid) = (shell.clone(), id.to_string());
    toast
        .Activated(&TypedEventHandler::new(move |_: Ref<ToastNotification>, _: Ref<IInspectable>| {
            sh.note("native.notify", json!({ "id": tid, "event": "click" }));
            Ok(())
        }))
        .map_err(e)?;
    let (sh, tid) = (shell.clone(), id.to_string());
    toast
        .Dismissed(&TypedEventHandler::new(move |_: Ref<ToastNotification>, _: Ref<ToastDismissedEventArgs>| {
            toasts().lock().unwrap().live.remove(&tid);
            sh.note("native.notify", json!({ "id": tid, "event": "close" }));
            Ok(())
        }))
        .map_err(e)?;
    let (sh, tid) = (shell, id.to_string());
    toast
        .Failed(&TypedEventHandler::new(move |_: Ref<ToastNotification>, _: Ref<ToastFailedEventArgs>| {
            toasts().lock().unwrap().live.remove(&tid);
            sh.note("native.notify", json!({ "id": tid, "event": "failed" }));
            Ok(())
        }))
        .map_err(e)?;

    let aumid = toasts().lock().unwrap().aumid.clone();
    toasts().lock().unwrap().live.insert(id.to_string(), toast.clone());
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(aumid)).map_err(e)?;
    if let Err(err) = notifier.Show(&toast) {
        toasts().lock().unwrap().live.remove(id);
        return Err(e(err));
    }
    Ok(())
}

pub fn close(id: &str) {
    // The lock is let go first: Hide may fire Dismissed on this thread.
    let (toast, aumid) = {
        let mut t = toasts().lock().unwrap();
        (t.live.remove(id), t.aumid.clone())
    };
    if let Some(toast) = toast {
        if let Ok(n) = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(aumid)) {
            let _ = n.Hide(&toast);
        }
    }
}
