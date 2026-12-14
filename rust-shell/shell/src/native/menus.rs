// The tray icon and native menus (Electron's Tray and Menu; tray.ts,
// contextMenu.ts). The shim sends a menu as plain items with ids it made
// ({id, type, label, enabled, checked, accelerator, submenu}); a click comes
// back as the note native.menu-click {id}, and the shim calls that item's
// click handler. Tray clicks come back as native.tray {id, event}.
//
// Test runs build the same menus (real muda menus, never shown) but record the
// tray and pop-ups instead of showing them; native.test.tray and
// native.test.menu-click stand in for your clicks.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

use super::{record, st};
use crate::link::bytes_of;
use crate::shell::Shell;
use crate::window::MAIN;

#[derive(Default)]
struct Menus {
    /// Ids in menus that are live now (the tray's and the last pop-up's).
    tray_ids: HashMap<String, HashSet<String>>,
    popup_ids: HashSet<String>,
    /// Test runs: what the tray would show.
    fake_trays: HashMap<String, Value>,
}

fn menus() -> &'static Mutex<Menus> {
    static M: OnceLock<Mutex<Menus>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(Menus::default()))
}

/// Builds a menu from the shim's items; `ids` gets every clickable id.
fn build(app: &AppHandle, items: &Value, ids: &mut HashSet<String>) -> Result<Menu<Wry>, String> {
    let menu = Menu::new(app).map_err(|e| e.to_string())?;
    for k in kinds(app, items, ids)? {
        menu.append(&k).map_err(|e| e.to_string())?;
    }
    Ok(menu)
}

fn kinds(app: &AppHandle, items: &Value, ids: &mut HashSet<String>) -> Result<Vec<MenuItemKind<Wry>>, String> {
    let mut out = Vec::new();
    let e = |e: tauri::Error| e.to_string();
    for it in items.as_array().into_iter().flatten() {
        if it["visible"].as_bool() == Some(false) {
            continue;
        }
        let id = it["id"].as_str().unwrap_or("").to_string();
        let label = it["label"].as_str().unwrap_or("");
        let enabled = it["enabled"].as_bool().unwrap_or(true);
        let accel = it["accelerator"].as_str();
        let kind = match it["type"].as_str().unwrap_or("normal") {
            "separator" => MenuItemKind::Predefined(PredefinedMenuItem::separator(app).map_err(e)?),
            "checkbox" | "radio" => MenuItemKind::Check(CheckMenuItem::with_id(app, id.clone(), label, enabled, it["checked"].as_bool().unwrap_or(false), accel).map_err(e)?),
            "submenu" => {
                let sub = Submenu::with_id(app, id.clone(), label, enabled).map_err(e)?;
                for k in kinds(app, &it["submenu"], ids)? {
                    sub.append(&k).map_err(|e| e.to_string())?;
                }
                MenuItemKind::Submenu(sub)
            }
            _ => MenuItemKind::MenuItem(MenuItem::with_id(app, id.clone(), label, enabled, accel).map_err(e)?),
        };
        if !id.is_empty() && enabled {
            ids.insert(id);
        }
        out.push(kind);
    }
    Ok(out)
}

/// A click on any of our menus (app.on_menu_event, main.rs's setup).
pub fn clicked(shell: &Shell, id: &str) {
    shell.note("native.menu-click", json!({ "id": id }));
}

/// The tray icon: made on first use, then its icon, tooltip and menu.
/// args: {id, icon?: {width, height, rgba}, tooltip?, menu?: items}
pub fn tray_set(app: &AppHandle, shell: &Arc<Shell>, a: &Value) -> Result<Value, String> {
    let id = a["id"].as_str().ok_or("tray.set: no id")?.to_string();
    let icon = match (a["icon"]["width"].as_u64(), a["icon"]["height"].as_u64(), bytes_of(&a["icon"]["rgba"])) {
        (Some(w), Some(h), Some(px)) if px.len() as u64 == w * h * 4 => Some((w as u32, h as u32, px)),
        _ => None,
    };
    let mut ids = HashSet::new();
    let menu = if a["menu"].is_array() { Some(build(app, &a["menu"], &mut ids)?) } else { None };
    if menu.is_some() {
        menus().lock().unwrap().tray_ids.insert(id.clone(), ids);
    }
    if st().test {
        let mut m = menus().lock().unwrap();
        let t = m.fake_trays.entry(id.clone()).or_insert_with(|| json!({}));
        if let Some((w, h, _)) = &icon {
            t["icon"] = json!([w, h]);
        }
        if let Some(s) = a["tooltip"].as_str() {
            t["tooltip"] = Value::from(s);
        }
        if a["menu"].is_array() {
            t["menu"] = a["menu"].clone();
        }
        let shown = t.clone();
        drop(m);
        record("tray", json!({ "id": id, "tray": shown }));
        return Ok(Value::Null);
    }
    let tray = match app.tray_by_id(&id) {
        Some(t) => t,
        None => {
            let (w, h, px) = icon.clone().ok_or("tray.set: the first call needs an icon")?;
            let sh = shell.clone();
            let tid = id.clone();
            TrayIconBuilder::with_id(id.clone())
                .icon(Image::new_owned(px, w, h))
                .show_menu_on_left_click(false)
                .on_tray_icon_event(move |_t, e| {
                    let event = match e {
                        TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => "click",
                        TrayIconEvent::Click { button: MouseButton::Right, button_state: MouseButtonState::Up, .. } => "right-click",
                        TrayIconEvent::DoubleClick { button: MouseButton::Left, .. } => "double-click",
                        _ => return,
                    };
                    sh.note("native.tray", json!({ "id": tid, "event": event }));
                })
                .build(app)
                .map_err(|e| format!("couldn't make the tray icon: {e}"))?
        }
    };
    if let Some((w, h, px)) = icon {
        tray.set_icon(Some(Image::new_owned(px, w, h))).map_err(|e| e.to_string())?;
    }
    if let Some(s) = a["tooltip"].as_str() {
        tray.set_tooltip(Some(s)).map_err(|e| e.to_string())?;
    }
    if let Some(m) = menu {
        tray.set_menu(Some(m)).map_err(|e| e.to_string())?;
    }
    Ok(Value::Null)
}

pub fn tray_destroy(app: &AppHandle, id: &str) -> Result<Value, String> {
    let mut m = menus().lock().unwrap();
    m.tray_ids.remove(id);
    if st().test {
        m.fake_trays.remove(id);
        drop(m);
        record("tray removed", json!({ "id": id }));
        return Ok(Value::Null);
    }
    drop(m);
    app.remove_tray_by_id(id);
    Ok(Value::Null)
}

/// Menu.popup({window, x, y}): at the cursor, or at x, y in the window (DIP).
pub fn popup(app: &AppHandle, a: &Value) -> Result<Value, String> {
    let mut ids = HashSet::new();
    let menu = build(app, &a["items"], &mut ids)?;
    menus().lock().unwrap().popup_ids = ids;
    if st().test {
        record("menu popup", json!({ "items": a["items"], "x": a["x"], "y": a["y"] }));
        return Ok(Value::Null);
    }
    let w = app.get_window(MAIN).ok_or("no window for the menu")?;
    match (a["x"].as_f64(), a["y"].as_f64()) {
        (Some(x), Some(y)) => w.popup_menu_at(&menu, tauri::LogicalPosition::new(x, y)),
        _ => w.popup_menu(&menu),
    }
    .map_err(|e| e.to_string())?;
    Ok(Value::Null)
}

// ---- Test ops ----

/// A click on a live menu item, as on_menu_event would report it.
pub fn test_click(shell: &Shell, id: &str) -> bool {
    let m = menus().lock().unwrap();
    let live = m.popup_ids.contains(id) || m.tray_ids.values().any(|s| s.contains(id));
    drop(m);
    if live {
        clicked(shell, id);
    }
    live
}

pub fn test_tray_event(shell: &Shell, a: &Value) -> Result<Value, String> {
    let id = a["id"].as_str().unwrap_or("");
    if !menus().lock().unwrap().fake_trays.contains_key(id) {
        return Err(format!("no tray {id:?}"));
    }
    shell.note("native.tray", json!({ "id": id, "event": a["event"].as_str().unwrap_or("click") }));
    Ok(Value::Bool(true))
}

pub fn test_state() -> Value {
    let m = menus().lock().unwrap();
    let mut tray_ids: Vec<&String> = m.tray_ids.values().flatten().collect();
    tray_ids.sort();
    let mut popup_ids: Vec<&String> = m.popup_ids.iter().collect();
    popup_ids.sort();
    json!({ "trays": m.fake_trays, "trayIds": tray_ids, "popupIds": popup_ids })
}
