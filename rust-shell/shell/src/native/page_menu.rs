// The main page's right-click menu (the Rust shell; Electron's contextMenu.ts
// was never wired here, DECISIONS.md N8). WebView2 raises ContextMenuRequested
// for any right-click the page didn't cancel (the app's own menus, the
// sidebar's and Monaco's, cancel it, so they never get a second one). The
// shell takes it over:
//
//   1. WebView2's own items (cut, copy, paste, select all, copy image, save
//      image as, copy link address) are kept by name with WebView2's own
//      enabled state, so they behave exactly as Ctrl+X/C/V do (a paste is the
//      page's own paste event: pictures and files go through the box's
//      attach path).
//   1b. A misspelled word in a text box: WebView2 marks it with its spelling
//      items ("spellcheck"), but hands them over with blank words (it fills
//      them in later, in its own menu only). So the words come from the
//      Windows spell checker, the one WebView2 uses: its suggestions and Add
//      to dictionary come first. A suggestion is typed over the selected word
//      (CDP Input.insertText: the box's own input event and undo).
//   2. The page says what is under the pointer (contextTarget.ts): a chat
//      message's text for "Copy message", the message box for "Attach a
//      file…", or the code editor (no menu: it has its own).
//   3. plan() turns all of that into the items (pure, unit-tested below), and
//      a plain Windows menu shows them at the pointer. A WebView2 item runs as
//      WebView2's own command (SelectedCommandId); ours run here.
//
// Frames (artifacts, mail) get at most Copy; a custom tab's frame also gets
// Copy image and Save image as… on a picture (TOOL-26), never Inspect. "Save image as…"
// asks where with a save window that starts in Downloads, and the file goes
// only there (the main page's DownloadStarting, for that download only).
// Links open only when they are web addresses (native::open_page_link).
// Test runs never show the menu or a save window: they are recorded, and
// native.test.page-menu-click picks an item.

#![cfg_attr(not(windows), allow(dead_code))]

use serde_json::{json, Value};

/// What was right-clicked, from WebView2's target and the page.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Target {
    pub main_frame: bool,
    /// A custom tab's own frame (vibedeck-artifact://t<id>/): pictures in it can be copied and saved.
    pub tab_frame: bool,
    pub editable: bool,
    pub selection: String,
    pub link: Option<String>,
    /// The picture's address (WebView2 says "image" for these).
    pub image: Option<String>,
    /// From the page (contextTarget.ts).
    pub zone: Zone,
    pub message: Option<String>,
    pub can_attach: bool,
    /// WebView2's own items: name and whether it is enabled.
    pub builtins: Vec<(String, bool)>,
    /// A misspelled word under the pointer (WebView2 offered spelling items).
    pub misspelled: Option<Misspelled>,
    /// A development build (Inspect).
    pub dev: bool,
}

/// The misspelled word and the Windows spell checker's suggestions for it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Misspelled {
    pub word: String,
    pub suggestions: Vec<String>,
    /// The spell checker can add it to your dictionary.
    pub can_add: bool,
}

/// At most this many suggestions, as a browser shows.
pub const MAX_SUGGESTIONS: usize = 5;

/// The word a right-click selected, if it is one word a spell checker can take.
pub fn spell_word(selection: &str) -> Option<&str> {
    let w = selection.trim();
    (!w.is_empty() && w.chars().count() <= 64 && !w.chars().any(char::is_whitespace)).then_some(w)
}

/// A Windows menu label shows '&' as an underline: a word's own '&' is doubled.
pub fn menu_label(word: &str) -> String {
    word.replace('&', "&&")
}

/// WebView2's names for spelling items: its docs say "spellCheck", a hidden
/// test run (2026-10-21) saw "spellcheck", so either case; "addToDictionary"
/// in case it names that one apart.
pub fn is_spelling(name: &str) -> bool {
    name.eq_ignore_ascii_case("spellCheck") || name.eq_ignore_ascii_case("addToDictionary")
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Zone {
    #[default]
    Page,
    /// The message box (a box with the attach picker).
    Composer,
    /// The code editor: Monaco's own menu only.
    Editor,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    /// WebView2's own command, by its name.
    Builtin(&'static str),
    /// Type this suggestion over the misspelled word.
    Replace(String),
    /// Add the misspelled word to your dictionary.
    AddToDictionary,
    CopyMessage,
    OpenLink,
    AttachFile,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Item {
    Entry { label: String, action: Action, enabled: bool },
    Separator,
}

impl Item {
    pub fn label(&self) -> Option<&str> {
        match self {
            Item::Entry { label, .. } => Some(label.as_str()),
            Item::Separator => None,
        }
    }
}

impl Target {
    fn builtin(&self, name: &str) -> Option<bool> {
        self.builtins.iter().find(|(n, _)| n == name).map(|(_, on)| *on)
    }
    fn has_selection(&self) -> bool {
        !self.selection.trim().is_empty()
    }

    /// The page's answer (contextTarget.ts), JSON: {zone, message?, canAttach}.
    pub fn with_page(mut self, page: &Value) -> Self {
        self.zone = match page["zone"].as_str() {
            Some("composer") => Zone::Composer,
            Some("editor") => Zone::Editor,
            _ => Zone::Page,
        };
        self.message = page["message"].as_str().filter(|m| !m.trim().is_empty()).map(str::to_string);
        self.can_attach = page["canAttach"].as_bool().unwrap_or(false);
        self
    }
}

/// The menu for a right-click: empty means no menu at all.
pub fn plan(t: &Target) -> Vec<Item> {
    let mut out: Vec<Item> = Vec::new();
    // WebView2's own item, with its enabled state; missing means it can't run now.
    let builtin = |out: &mut Vec<Item>, label: &'static str, name: &'static str| {
        out.push(Item::Entry { label: label.into(), action: Action::Builtin(name), enabled: t.builtin(name).unwrap_or(false) });
    };
    if t.zone == Zone::Editor && t.main_frame {
        return out;
    }
    // A frame (an artifact, an email): Copy at most. A custom tab's frame: also its pictures.
    if !t.main_frame {
        if t.has_selection() && t.builtin("copy").is_some() {
            builtin(&mut out, "Copy", "copy");
        }
        if t.tab_frame && t.image.is_some() {
            out.push(Item::Separator);
            builtin(&mut out, "Copy image", "copyImage");
            builtin(&mut out, "Save image as…", "saveImageAs");
        }
        return tidy(out);
    }
    if t.editable {
        // A misspelled word: its suggestions and Add to dictionary first, as a browser has them.
        if let Some(m) = &t.misspelled {
            for s in m.suggestions.iter().take(MAX_SUGGESTIONS) {
                out.push(Item::Entry { label: menu_label(s), action: Action::Replace(s.clone()), enabled: true });
            }
            if m.suggestions.is_empty() {
                out.push(Item::Entry { label: "No suggestions".into(), action: Action::Replace(String::new()), enabled: false });
            }
            if m.can_add {
                out.push(Item::Entry { label: "Add to dictionary".into(), action: Action::AddToDictionary, enabled: true });
            }
            out.push(Item::Separator);
        }
        builtin(&mut out, "Cut", "cut");
        builtin(&mut out, "Copy", "copy");
        builtin(&mut out, "Paste", "paste");
        out.push(Item::Separator);
        builtin(&mut out, "Select all", "selectAll");
        if t.zone == Zone::Composer {
            out.push(Item::Separator);
            out.push(Item::Entry { label: "Attach a file…".into(), action: Action::AttachFile, enabled: t.can_attach });
        }
    } else {
        if t.has_selection() {
            builtin(&mut out, "Copy", "copy");
        } else if t.message.is_some() {
            out.push(Item::Entry { label: "Copy message".into(), action: Action::CopyMessage, enabled: true });
        }
        if let Some(link) = &t.link {
            out.push(Item::Separator);
            if crate::native::page_link(link).is_some() {
                out.push(Item::Entry { label: "Open link".into(), action: Action::OpenLink, enabled: true });
            }
            builtin(&mut out, "Copy link address", "copyLinkLocation");
        }
        if t.image.is_some() {
            out.push(Item::Separator);
            builtin(&mut out, "Copy image", "copyImage");
            builtin(&mut out, "Save image as…", "saveImageAs");
        }
        // Nothing to do here: no menu (no lone Select all on a picture or a gap).
        if out.iter().all(|i| matches!(i, Item::Separator)) && !t.dev {
            return Vec::new();
        }
    }
    if t.dev && t.builtin("inspectElement").is_some() {
        out.push(Item::Separator);
        builtin(&mut out, "Inspect", "inspectElement");
    }
    tidy(out)
}

/// The right-click was on the main page itself, not in a frame: WebView2's
/// IsRequestedForMainFrame answers false there too, so the frame's address
/// matching the page's also counts (custom tabs and srcdoc frames differ).
pub fn is_main_frame(said: bool, page: &str, frame: &str) -> bool {
    said || (!page.is_empty() && page == frame)
}

/// A custom tab's frame: its own origin, vibedeck-artifact://t<24 hex>/ (customTabsCore.ts customTabCsp).
pub fn is_tab_frame(frame: &str) -> bool {
    let Some(rest) = frame.strip_prefix("vibedeck-artifact://t") else { return false };
    let id: String = rest.chars().take_while(|c| *c != '/').collect();
    id.len() == 24 && id.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

/// No separator first, last or twice in a row.
fn tidy(items: Vec<Item>) -> Vec<Item> {
    let mut out: Vec<Item> = Vec::new();
    for it in items {
        if it == Item::Separator && matches!(out.last(), None | Some(Item::Separator)) {
            continue;
        }
        out.push(it);
    }
    while out.last() == Some(&Item::Separator) {
        out.pop();
    }
    out
}

/// The menu as a test run records it.
pub fn describe(items: &[Item]) -> Value {
    Value::from(
        items
            .iter()
            .map(|i| match i {
                Item::Entry { label, enabled, .. } => json!({ "label": label, "enabled": enabled }),
                Item::Separator => json!({ "type": "separator" }),
            })
            .collect::<Vec<_>>(),
    )
}

#[cfg(windows)]
pub use win::{attach, test_click, test_state};

#[cfg(windows)]
mod win {
    use super::*;
    use std::cell::RefCell;
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    use tauri::{AppHandle, Manager};
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{take_pwstr, ContextMenuRequestedEventHandler, DownloadStartingEventHandler};
    use windows::core::{Interface, BOOL, HSTRING, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{HWND, POINT, RECT};
    use windows::Win32::Graphics::Gdi::ClientToScreen;
    use windows::Win32::UI::WindowsAndMessaging::{
        AppendMenuW, CreatePopupMenu, DestroyMenu, GetAncestor, GetCursorPos, GetWindowRect, TrackPopupMenuEx, GA_ROOT, MF_GRAYED, MF_SEPARATOR, MF_STRING, TPM_NONOTIFY, TPM_RETURNCMD,
        TPM_RIGHTBUTTON,
    };

    use crate::native::{is_test, record};
    use crate::wv2;

    static APP: OnceLock<AppHandle> = OnceLock::new();
    /// "Save image as…" was picked at this time: the next download is that picture's.
    static SAVE_ASKED: Mutex<Option<Instant>> = Mutex::new(None);
    const SAVE_WINDOW: Duration = Duration::from_secs(20);

    /// A right-click waiting for its menu (UI thread only: COM objects).
    struct Pending {
        args: ICoreWebView2ContextMenuRequestedEventArgs,
        deferral: ICoreWebView2Deferral,
        core: ICoreWebView2,
        items: Vec<Item>,
        commands: Vec<(String, i32)>,
        target: Target,
        at: POINT,
        container: HWND,
    }

    thread_local! {
        static PENDING: RefCell<Option<Pending>> = const { RefCell::new(None) };
        /// The Windows spell checker, made on first use (None inside: there is none).
        static SPELLER: RefCell<Option<Option<windows::Win32::Globalization::ISpellChecker>>> = const { RefCell::new(None) };
        static SAVES: RefCell<Vec<(u64, ICoreWebView2DownloadStartingEventArgs, ICoreWebView2Deferral)>> = const { RefCell::new(Vec::new()) };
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

    /// For native/page.rs, once the main page exists.
    pub fn attach(app: &AppHandle, core: &ICoreWebView2, container: HWND) -> Result<(), String> {
        let _ = APP.set(app.clone());
        let e = |e: windows::core::Error| e.to_string();
        let mut token = 0i64;
        unsafe {
            let w11: ICoreWebView2_11 = core.cast().map_err(e)?;
            let c = container.0 as isize;
            w11.add_ContextMenuRequested(
                &ContextMenuRequestedEventHandler::create(Box::new(move |sender, args| {
                    let (Some(core), Some(args)) = (sender, args) else { return Ok(()) };
                    requested(core, args, HWND(c as _));
                    Ok(())
                })),
                &mut token,
            )
            .map_err(e)?;
            let w4: ICoreWebView2_4 = core.cast().map_err(e)?;
            w4.add_DownloadStarting(
                &DownloadStartingEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        download_starting(args);
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(e)?;
        }
        Ok(())
    }

    fn requested(core: ICoreWebView2, args: ICoreWebView2ContextMenuRequestedEventArgs, container: HWND) {
        unsafe {
            // Ours from here: WebView2's own menu never shows on the main page.
            if args.SetHandled(true).is_err() {
                return;
            }
            let Ok(deferral) = args.GetDeferral() else { return };
            let mut at = POINT::default();
            let _ = args.Location(&mut at);
            let mut t = Target { dev: cfg!(debug_assertions), ..Default::default() };
            let mut commands = Vec::new();
            let mut spelling = false;
            if let Ok(items) = args.MenuItems() {
                let mut n = 0u32;
                let _ = items.Count(&mut n);
                for i in 0..n {
                    let Ok(it) = items.GetValueAtIndex(i) else { continue };
                    let name = pw(|p| it.Name(p));
                    let mut id = 0i32;
                    let _ = it.CommandId(&mut id);
                    let on = flag(|b| it.IsEnabled(b));
                    // WebView2's sign of a misspelled word (the words in its items are blank).
                    let mut kind = COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND::default();
                    let _ = it.Kind(&mut kind);
                    if is_test() {
                        eprintln!("[shell] page menu item: {name:?} kind {} label {:?} enabled {on}", kind.0, pw(|p| it.Label(p)));
                    }
                    if is_spelling(&name) && kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND {
                        spelling = true;
                    }
                    t.builtins.push((name.clone(), on));
                    commands.push((name, id));
                }
            }
            if let Ok(tg) = args.ContextMenuTarget() {
                let mut kind = COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND::default();
                let _ = tg.Kind(&mut kind);
                // IsRequestedForMainFrame answers false on the main page too (seen in a
                // test run), so also: the frame's address is the page's (WebView2's docs).
                let (page, frame) = (pw(|p| tg.PageUri(p)), pw(|p| tg.FrameUri(p)));
                let said = flag(|b| tg.IsRequestedForMainFrame(b));
                t.main_frame = is_main_frame(said, &page, &frame);
                t.tab_frame = !t.main_frame && is_tab_frame(&frame);
                if is_test() {
                    eprintln!("[shell] page menu target: isRequestedForMainFrame {said}, page {page:?}, frame {frame:?}, kind {}", kind.0);
                }
                t.editable = flag(|b| tg.IsEditable(b));
                if flag(|b| tg.HasSelection(b)) {
                    t.selection = pw(|p| tg.SelectionText(p));
                }
                if flag(|b| tg.HasLinkUri(b)) {
                    t.link = Some(pw(|p| tg.LinkUri(p))).filter(|l| !l.is_empty());
                }
                // A picture even without a source address (HasSourceUri is false on a data: picture).
                if kind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_IMAGE {
                    t.image = Some(if flag(|b| tg.HasSourceUri(b)) { pw(|p| tg.SourceUri(p)) } else { String::new() });
                }
            }
            // A misspelled word in a text box (main page): the Windows spell checker's words.
            if spelling && t.editable && t.main_frame {
                t.misspelled = spell_word(&t.selection).map(misspelled);
            }
            // Finish any older right-click first (one menu at a time).
            if let Some(old) = PENDING.with(|p| p.borrow_mut().take()) {
                let _ = old.deferral.Complete();
            }
            let pending = Pending { args, deferral, core: core.clone(), items: Vec::new(), commands, target: t, at, container };
            PENDING.with(|p| *p.borrow_mut() = Some(pending));
            // What is under the pointer, from the page (main frame only).
            let main = pending_target().map(|t| t.main_frame).unwrap_or(false);
            if !main {
                return show();
            }
            let js = "(()=>{try{return window.__evaniContextTarget?JSON.stringify(window.__evaniContextTarget()):null}catch(e){return null}})()";
            wv2::execute_script(&core, js, |r| {
                let page = r.ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()).and_then(|v| v.as_str().and_then(|s| serde_json::from_str::<Value>(s).ok())).unwrap_or(Value::Null);
                PENDING.with(|p| {
                    if let Some(p) = p.borrow_mut().as_mut() {
                        p.target = p.target.clone().with_page(&page);
                    }
                });
                show();
            });
        }
    }

    fn pending_target() -> Option<Target> {
        PENDING.with(|p| p.borrow().as_ref().map(|p| p.target.clone()))
    }

    /// The plan, then the menu: posted, so the menu's own loop never runs inside a WebView2 callback.
    fn show() {
        let items = PENDING.with(|p| {
            let mut b = p.borrow_mut();
            let p = b.as_mut()?;
            p.items = plan(&p.target);
            Some(p.items.clone())
        });
        let Some(items) = items else { return };
        if items.is_empty() {
            return finish(None);
        }
        if is_test() {
            let t = pending_target().unwrap_or_default();
            record("page menu", json!({ "items": describe(&items), "editable": t.editable, "mainFrame": t.main_frame, "selection": t.selection, "link": t.link, "image": t.image, "misspelled": t.misspelled.as_ref().map(|m| json!({ "word": m.word, "suggestions": m.suggestions, "canAdd": m.can_add })), "message": t.message.as_ref().map(|m| m.chars().count()), "builtins": t.builtins.iter().map(|(n, on)| json!([n, on])).collect::<Vec<_>>() }));
            return;
        }
        wv2::post(Box::new(|| {
            let chosen = popup();
            finish(chosen);
        }));
    }

    /// A plain Windows menu at the pointer (or where a keyboard asked for it). Returns the item's index.
    fn popup() -> Option<usize> {
        let (items, at, container) = PENDING.with(|p| p.borrow().as_ref().map(|p| (p.items.clone(), p.at, p.container)))?;
        unsafe {
            let menu = CreatePopupMenu().ok()?;
            for (i, it) in items.iter().enumerate() {
                let _ = match it {
                    Item::Separator => AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null()),
                    Item::Entry { label, enabled, .. } => AppendMenuW(menu, if *enabled { MF_STRING } else { MF_STRING | MF_GRAYED }, i + 1, &HSTRING::from(label.as_str())),
                };
            }
            let mut cursor = POINT::default();
            let _ = GetCursorPos(&mut cursor);
            let mut rect = RECT::default();
            let _ = GetWindowRect(container, &mut rect);
            let inside = cursor.x >= rect.left && cursor.x < rect.right && cursor.y >= rect.top && cursor.y < rect.bottom;
            let mut pos = at;
            let _ = ClientToScreen(container, &mut pos);
            let pt = if inside { cursor } else { pos };
            let owner = GetAncestor(container, GA_ROOT);
            let picked = TrackPopupMenuEx(menu, (TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY).0, pt.x, pt.y, owner, None).0;
            let _ = DestroyMenu(menu);
            (picked > 0).then(|| picked as usize - 1)
        }
    }

    /// Runs the picked item (if any) and lets WebView2 go on.
    fn finish(chosen: Option<usize>) {
        let Some(p) = PENDING.with(|p| p.borrow_mut().take()) else { return };
        let item = chosen.and_then(|i| p.items.get(i).cloned());
        unsafe {
            if let Some(Item::Entry { action, enabled: true, .. }) = item {
                match action {
                    // A test run never writes your clipboard: those are recorded.
                    Action::Builtin(name) if is_test() && matches!(name, "cut" | "copy" | "copyImage" | "copyLinkLocation") => {
                        record("page menu command", json!({ "name": name }));
                    }
                    Action::Builtin(name) => {
                        if let Some((_, id)) = p.commands.iter().find(|(n, _)| n == name) {
                            if name == "saveImageAs" {
                                *SAVE_ASKED.lock().unwrap() = Some(Instant::now());
                            }
                            let _ = p.args.SetSelectedCommandId(*id);
                        }
                    }
                    // Typed over the selected word, as if you typed it (the box's input event, undo).
                    Action::Replace(word) if !word.is_empty() => {
                        let core = p.core.clone();
                        let _ = p.deferral.Complete();
                        if is_test() {
                            record("page menu spelling", json!({ "replace": word }));
                        }
                        wv2::cdp(&core, "Input.insertText", &json!({ "text": word }), |r| {
                            if let Err(e) = r {
                                eprintln!("[shell] page menu: the suggestion wasn't typed: {e}");
                            }
                        });
                        return;
                    }
                    Action::Replace(_) => {}
                    // Your Windows dictionary (a test run never changes it: recorded).
                    Action::AddToDictionary => {
                        let word = p.target.misspelled.as_ref().map(|m| m.word.clone()).unwrap_or_default();
                        if is_test() {
                            record("page menu spelling", json!({ "addToDictionary": word }));
                        } else if let Some(sp) = speller() {
                            if let Err(e) = sp.Add(&HSTRING::from(word.as_str())) {
                                eprintln!("[shell] page menu: couldn't add the word to the dictionary: {e}");
                            }
                        }
                    }
                    Action::CopyMessage => copy_text(p.target.message.as_deref().unwrap_or("")),
                    Action::OpenLink => {
                        if let Some(l) = &p.target.link {
                            crate::native::open_page_link(l);
                        }
                    }
                    Action::AttachFile => {
                        // The box's own picker; a click from a menu counts as yours (userGesture).
                        let core = p.core.clone();
                        let _ = p.deferral.Complete();
                        let expr = json!({ "expression": "window.__evaniContextAttach && window.__evaniContextAttach()", "userGesture": true });
                        if is_test() {
                            record("page menu attach", json!({}));
                        }
                        wv2::cdp(&core, "Runtime.evaluate", &expr, |r| {
                            if let Err(e) = r {
                                eprintln!("[shell] page menu: the file picker didn't open: {e}");
                            }
                        });
                        return;
                    }
                }
            }
            let _ = p.deferral.Complete();
        }
    }

    /// The Windows spell checker for your language (else English), made once.
    fn speller() -> Option<windows::Win32::Globalization::ISpellChecker> {
        use windows::Win32::Globalization::{GetUserDefaultLocaleName, ISpellCheckerFactory, SpellCheckerFactory};
        use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
        SPELLER.with(|s| {
            s.borrow_mut()
                .get_or_insert_with(|| unsafe {
                    let f: ISpellCheckerFactory = CoCreateInstance(&SpellCheckerFactory, None, CLSCTX_INPROC_SERVER).ok()?;
                    let mut buf = [0u16; 85];
                    let n = GetUserDefaultLocaleName(&mut buf);
                    let mine = if n > 1 { String::from_utf16_lossy(&buf[..n as usize - 1]) } else { String::new() };
                    let lang = [mine.as_str(), "en-US", "en-GB"].into_iter().find(|l| !l.is_empty() && f.IsSupported(&HSTRING::from(*l)).is_ok_and(|b| b.as_bool()))?;
                    f.CreateSpellChecker(&HSTRING::from(lang)).ok()
                })
                .clone()
        })
    }

    /// The word and its suggestions (none when there is no spell checker).
    fn misspelled(word: &str) -> Misspelled {
        let mut m = Misspelled { word: word.to_string(), suggestions: Vec::new(), can_add: false };
        let Some(sp) = speller() else { return m };
        m.can_add = true;
        unsafe {
            if let Ok(list) = sp.Suggest(&HSTRING::from(word)) {
                while m.suggestions.len() < MAX_SUGGESTIONS {
                    let mut one = [PWSTR::null()];
                    let mut got = 0u32;
                    if list.Next(&mut one, Some(&mut got)) != windows::Win32::Foundation::S_OK || got == 0 {
                        break;
                    }
                    let s = take_pwstr(one[0]);
                    if !s.is_empty() && s != word && !m.suggestions.contains(&s) {
                        m.suggestions.push(s);
                    }
                }
            }
        }
        m
    }

    fn copy_text(text: &str) {
        if text.is_empty() {
            return;
        }
        if is_test() {
            return record("clipboard.writeText", json!({ "chars": text.chars().count(), "from": "page menu" }));
        }
        use tauri_plugin_clipboard_manager::ClipboardExt;
        if let Some(app) = APP.get() {
            if let Err(e) = app.clipboard().write_text(text.to_string()) {
                eprintln!("[shell] page menu: couldn't copy: {e}");
            }
        }
    }

    /// The main page's downloads: only the picture "Save image as…" just asked
    /// for is taken (a save window in Downloads, saved only where you chose);
    /// any other download is left as it was.
    fn download_starting(args: ICoreWebView2DownloadStartingEventArgs) {
        let asked = SAVE_ASKED.lock().unwrap().take().is_some_and(|t| t.elapsed() < SAVE_WINDOW);
        if !asked {
            return;
        }
        unsafe {
            let suggested = PathBuf::from(pw(|p| args.ResultFilePath(p)));
            let name = suggested.file_name().map(|n| n.to_string_lossy().to_string()).filter(|n| !n.is_empty()).unwrap_or_else(|| "picture.png".into());
            let _ = args.SetHandled(true);
            let Ok(deferral) = args.GetDeferral() else { return };
            let Some(app) = APP.get().cloned() else {
                let _ = args.SetCancel(true);
                let _ = deferral.Complete();
                return;
            };
            let downloads = app.path().download_dir().ok();
            if is_test() {
                record("dialog save", json!({ "from": "page menu", "fileName": name, "directory": downloads }));
                let _ = args.SetCancel(true);
                let _ = deferral.Complete();
                return;
            }
            let id = crate::native::now_ms();
            SAVES.with(|s| s.borrow_mut().push((id, args, deferral)));
            std::thread::spawn(move || {
                use tauri_plugin_dialog::DialogExt;
                let mut d = app.dialog().file().set_title("Save image as").set_file_name(&name);
                if let Some(w) = app.get_window(crate::window::MAIN) {
                    d = d.set_parent(&w);
                }
                if let Some(dir) = downloads.filter(|d| d.is_dir()) {
                    d = d.set_directory(dir);
                }
                if let Some(ext) = std::path::Path::new(&name).extension().map(|e| e.to_string_lossy().to_string()) {
                    d = d.add_filter("Picture", &[ext.as_str()]);
                }
                let chosen = d.blocking_save_file().and_then(|f| f.into_path().ok());
                wv2::post(Box::new(move || saved(id, chosen)));
            });
        }
    }

    fn saved(id: u64, chosen: Option<PathBuf>) {
        let Some((_, args, deferral)) = SAVES.with(|s| {
            let mut s = s.borrow_mut();
            let at = s.iter().position(|(i, _, _)| *i == id)?;
            Some(s.remove(at))
        }) else {
            return;
        };
        unsafe {
            match chosen {
                Some(p) => {
                    let _ = args.SetResultFilePath(&HSTRING::from(p.as_path()));
                }
                None => {
                    let _ = args.SetCancel(true);
                }
            }
            let _ = deferral.Complete();
        }
    }

    // ---- Test ops (EVANI_SHELL_TEST_LINK=1 only; posted to the UI thread) ----

    /// The menu waiting in a test run: its items, or null.
    pub fn test_state() -> Value {
        PENDING.with(|p| p.borrow().as_ref().map(|p| describe(&p.items)).unwrap_or(Value::Null))
    }

    /// Picks the item with this label (none: closes the menu). True if it was there and enabled.
    pub fn test_click(label: Option<&str>) -> bool {
        let at = PENDING.with(|p| p.borrow().as_ref().and_then(|p| p.items.iter().position(|i| matches!(i, Item::Entry { enabled: true, .. }) && i.label() == label)));
        let hit = at.is_some();
        finish(at);
        hit
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: &[&str] = &["cut", "copy", "paste", "selectAll", "copyLinkLocation", "copyImage", "saveImageAs", "inspectElement"];

    fn with(names: &[(&str, bool)]) -> Vec<(String, bool)> {
        names.iter().map(|(n, on)| (n.to_string(), *on)).collect()
    }
    fn all_on() -> Vec<(String, bool)> {
        ALL.iter().map(|n| (n.to_string(), true)).collect()
    }
    fn page() -> Target {
        Target { main_frame: true, builtins: all_on(), ..Default::default() }
    }
    fn labels(items: &[Item]) -> Vec<&str> {
        items.iter().map(|i| i.label().unwrap_or("-")).collect()
    }
    fn enabled(items: &[Item], label: &str) -> bool {
        items.iter().any(|i| matches!(i, Item::Entry { label: l, enabled: true, .. } if l == label))
    }
    fn action(items: &[Item], label: &str) -> Option<Action> {
        items.iter().find_map(|i| match i {
            Item::Entry { label: l, action, .. } if l == label => Some(action.clone()),
            _ => None,
        })
    }

    #[test]
    fn selected_text_copies_with_webview2s_own_copy() {
        let t = Target { selection: "hello world".into(), message: Some("the whole message".into()), ..page() };
        let m = plan(&t);
        assert_eq!(labels(&m), ["Copy"]);
        assert_eq!(action(&m, "Copy"), Some(Action::Builtin("copy")));
    }

    #[test]
    fn a_message_with_nothing_selected_offers_copy_message() {
        let t = Target { message: Some("the whole message".into()), ..page() };
        let m = plan(&t);
        assert_eq!(labels(&m), ["Copy message"]);
        assert_eq!(action(&m, "Copy message"), Some(Action::CopyMessage));
        // A blank selection (a click) is no selection.
        assert_eq!(labels(&plan(&Target { selection: "  ".into(), ..t })), ["Copy message"]);
    }

    #[test]
    fn page_answer_is_read() {
        let t = page().with_page(&json!({ "zone": "composer", "message": "hi", "canAttach": true }));
        assert_eq!((t.zone, t.message.as_deref(), t.can_attach), (Zone::Composer, Some("hi"), true));
        let t = page().with_page(&json!({ "zone": "editor" }));
        assert_eq!((t.zone, t.message, t.can_attach), (Zone::Editor, None, false));
        let t = page().with_page(&Value::Null);
        assert_eq!(t.zone, Zone::Page);
        // An empty message is no message.
        assert_eq!(page().with_page(&json!({ "message": "  " })).message, None);
    }

    #[test]
    fn images_copy_and_save() {
        let t = Target { image: Some("vibedeck-asset://x/a.png".into()), message: Some("m".into()), ..page() };
        let m = plan(&t);
        assert_eq!(labels(&m), ["Copy message", "-", "Copy image", "Save image as…"]);
        assert_eq!(action(&m, "Copy image"), Some(Action::Builtin("copyImage")));
        assert_eq!(action(&m, "Save image as…"), Some(Action::Builtin("saveImageAs")));
        let lone = plan(&Target { image: Some("data:image/png;base64,AA".into()), ..page() });
        assert_eq!(labels(&lone), ["Copy image", "Save image as…"]);
    }

    #[test]
    fn web_links_open_and_copy_other_links_only_copy() {
        let m = plan(&Target { link: Some("https://evani.app/x".into()), ..page() });
        assert_eq!(labels(&m), ["Open link", "Copy link address"]);
        assert_eq!(action(&m, "Open link"), Some(Action::OpenLink));
        assert_eq!(action(&m, "Copy link address"), Some(Action::Builtin("copyLinkLocation")));
        for bad in ["javascript:alert(1)", "file:///C:/Windows/System32/calc.exe", "mailto:a@b.c", "vibedeck-asset://x/y", "ms-settings:display"] {
            assert_eq!(labels(&plan(&Target { link: Some(bad.into()), ..page() })), ["Copy link address"], "{bad}");
        }
        // A link inside a message: both.
        assert_eq!(labels(&plan(&Target { link: Some("http://localhost:5173/".into()), message: Some("m".into()), ..page() })), ["Copy message", "-", "Open link", "Copy link address"]);
    }

    #[test]
    fn editable_follows_each_edit_flag() {
        for bits in 0..16u8 {
            let (cut, copy, paste, all) = (bits & 1 != 0, bits & 2 != 0, bits & 4 != 0, bits & 8 != 0);
            let t = Target { editable: true, builtins: with(&[("cut", cut), ("copy", copy), ("paste", paste), ("selectAll", all)]), ..page() };
            let m = plan(&t);
            assert_eq!(labels(&m), ["Cut", "Copy", "Paste", "-", "Select all"], "{bits}");
            assert_eq!((enabled(&m, "Cut"), enabled(&m, "Copy"), enabled(&m, "Paste"), enabled(&m, "Select all")), (cut, copy, paste, all), "{bits}");
            assert_eq!(action(&m, "Paste"), Some(Action::Builtin("paste")));
        }
        // An item WebView2 didn't offer can't run: shown greyed.
        let m = plan(&Target { editable: true, builtins: vec![], ..page() });
        assert!(!enabled(&m, "Cut") && !enabled(&m, "Paste"));
    }

    #[test]
    fn the_message_box_also_attaches_a_file() {
        let t = Target { editable: true, zone: Zone::Composer, can_attach: true, ..page() };
        let m = plan(&t);
        assert_eq!(labels(&m), ["Cut", "Copy", "Paste", "-", "Select all", "-", "Attach a file…"]);
        assert_eq!(action(&m, "Attach a file…"), Some(Action::AttachFile));
        assert!(enabled(&m, "Attach a file…"));
        // Where pictures can't go, it's greyed.
        assert!(!enabled(&plan(&Target { can_attach: false, ..t }), "Attach a file…"));
        // Another text box: no attach.
        assert!(!labels(&plan(&Target { editable: true, ..page() })).contains(&"Attach a file…"));
    }

    fn word(w: &str, suggestions: &[&str]) -> Option<Misspelled> {
        Some(Misspelled { word: w.into(), suggestions: suggestions.iter().map(|s| s.to_string()).collect(), can_add: true })
    }

    #[test]
    fn a_misspelled_word_offers_suggestions_first() {
        let t = Target { editable: true, selection: "recieved".into(), misspelled: word("recieved", &["received", "relieved"]), ..page() };
        let m = plan(&t);
        assert_eq!(labels(&m), ["received", "relieved", "Add to dictionary", "-", "Cut", "Copy", "Paste", "-", "Select all"]);
        // A suggestion is typed over the word; Add to dictionary adds it.
        assert_eq!(action(&m, "received"), Some(Action::Replace("received".into())));
        assert_eq!(action(&m, "Add to dictionary"), Some(Action::AddToDictionary));
        // The message box keeps Attach a file… too.
        let c = plan(&Target { zone: Zone::Composer, can_attach: true, ..t.clone() });
        assert_eq!(labels(&c), ["received", "relieved", "Add to dictionary", "-", "Cut", "Copy", "Paste", "-", "Select all", "-", "Attach a file…"]);
        // No suggestions: a greyed line, then Add to dictionary.
        let none = plan(&Target { misspelled: word("qzxv", &[]), ..t.clone() });
        assert_eq!(labels(&none)[..2], ["No suggestions", "Add to dictionary"]);
        assert!(!enabled(&none, "No suggestions"));
        // No spell checker on this PC: no Add to dictionary.
        let no_add = plan(&Target { misspelled: Some(Misspelled { can_add: false, ..word("recieved", &["received"]).unwrap() }), ..t.clone() });
        assert_eq!(labels(&no_add)[..2], ["received", "-"]);
        // At most five, and a word's own '&' shows as '&' in a Windows menu.
        let many = plan(&Target { misspelled: word("x", &["a", "b", "c", "d", "e", "f", "g"]), ..t.clone() });
        assert_eq!(labels(&many)[..6], ["a", "b", "c", "d", "e", "Add to dictionary"]);
        let amp = plan(&Target { misspelled: word("ab", &["a&b"]), ..t.clone() });
        assert_eq!(labels(&amp)[0], "a&&b");
        assert_eq!(action(&amp, "a&&b"), Some(Action::Replace("a&b".into())));
        // Not in a frame, and not in the code editor (its own menu).
        assert_eq!(labels(&plan(&Target { main_frame: false, ..t.clone() })), ["Copy"]);
        assert!(plan(&Target { zone: Zone::Editor, ..t }).is_empty());
    }

    #[test]
    fn a_correct_word_or_the_page_is_unchanged() {
        // No misspelled word: the same menu as before.
        assert_eq!(labels(&plan(&Target { editable: true, ..page() })), ["Cut", "Copy", "Paste", "-", "Select all"]);
        // Outside a text box spelling never shows (and a gap still has no menu).
        assert!(plan(&Target { misspelled: word("wrod", &["word"]), ..page() }).is_empty());
        assert_eq!(labels(&plan(&Target { message: Some("m".into()), misspelled: word("wrod", &["word"]), ..page() })), ["Copy message"]);
    }

    #[test]
    fn only_a_single_selected_word_is_checked() {
        assert_eq!(spell_word(" recieved "), Some("recieved"));
        assert_eq!(spell_word("don't"), Some("don't"));
        for no in ["", "   ", "two words", "line\nbreak", "x".repeat(65).as_str()] {
            assert_eq!(spell_word(no), None, "{no:?}");
        }
        assert_eq!(menu_label("R&D"), "R&&D");
    }

    #[test]
    fn spelling_items_are_known_by_webview2s_name() {
        // The docs' name, and the one a test run saw.
        assert!(is_spelling("spellCheck") && is_spelling("spellcheck") && is_spelling("addToDictionary"));
        for n in ["cut", "copy", "paste", "custom", "extension", "other", "moreTools", "spell", ""] {
            assert!(!is_spelling(n), "{n}");
        }
    }

    #[test]
    fn the_code_editor_keeps_its_own_menu() {
        for t in [
            Target { zone: Zone::Editor, editable: true, ..page() },
            Target { zone: Zone::Editor, selection: "x".into(), ..page() },
            Target { zone: Zone::Editor, dev: true, ..page() },
        ] {
            assert!(plan(&t).is_empty(), "{t:?}");
        }
    }

    #[test]
    fn other_frames_get_copy_at_most() {
        let frame = Target { main_frame: false, ..page() };
        assert!(plan(&frame).is_empty());
        assert_eq!(labels(&plan(&Target { selection: "x".into(), ..frame.clone() })), ["Copy"]);
        for t in [
            Target { editable: true, ..frame.clone() },
            Target { link: Some("https://a.example/".into()), ..frame.clone() },
            Target { image: Some("https://a.example/a.png".into()), ..frame.clone() },
            Target { message: Some("m".into()), zone: Zone::Composer, can_attach: true, dev: true, ..frame.clone() },
        ] {
            assert!(plan(&t).is_empty(), "{t:?}");
        }
        assert_eq!(labels(&plan(&Target { selection: "x".into(), link: Some("https://a.example/".into()), dev: true, ..frame })), ["Copy"]);
    }

    #[test]
    fn a_custom_tabs_pictures_can_be_copied_and_saved() {
        let tab = Target { main_frame: false, tab_frame: true, ..page() };
        // A picture (also a data: one with no address): Copy image and Save image as…, WebView2's own commands.
        for image in ["vibedeck-artifact://t0123456789abcdef01234567/img/a.png", ""] {
            let m = plan(&Target { image: Some(image.into()), ..tab.clone() });
            assert_eq!(labels(&m), ["Copy image", "Save image as…"]);
            assert_eq!(action(&m, "Copy image"), Some(Action::Builtin("copyImage")));
            assert_eq!(action(&m, "Save image as…"), Some(Action::Builtin("saveImageAs")));
        }
        // Selected text and a picture: Copy (the text) first.
        assert_eq!(labels(&plan(&Target { selection: "x".into(), image: Some(String::new()), ..tab.clone() })), ["Copy", "-", "Copy image", "Save image as…"]);
        assert_eq!(labels(&plan(&Target { selection: "x".into(), ..tab.clone() })), ["Copy"]);
        // Never Inspect, links or attach in a tab, even in a development build.
        assert_eq!(labels(&plan(&Target { image: Some(String::new()), link: Some("https://a.example/".into()), dev: true, ..tab.clone() })), ["Copy image", "Save image as…"]);
        assert!(plan(&Target { dev: true, ..tab.clone() }).is_empty());
        // WebView2 didn't offer them: shown greyed, never run.
        let none = plan(&Target { image: Some(String::new()), builtins: Vec::new(), ..tab });
        assert!(!enabled(&none, "Copy image") && !enabled(&none, "Save image as…"));
    }

    #[test]
    fn only_a_custom_tabs_own_origin_is_a_tab_frame() {
        assert!(is_tab_frame("vibedeck-artifact://t0123456789abcdef01234567/index.html"));
        assert!(is_tab_frame("vibedeck-artifact://t0123456789abcdef01234567"));
        for no in ["vibedeck-artifact://v0123456789abcdef01234567/index.html", "vibedeck-artifact://t0123/index.html", "vibedeck-artifact://t0123456789ABCDEF01234567/", "https://t0123456789abcdef01234567/", "mailimg://x", "about:srcdoc", ""] {
            assert!(!is_tab_frame(no), "{no}");
        }
    }

    #[test]
    fn main_page_or_frame() {
        let url = "http://evani.localhost/index.html?tours=off";
        // As a test run saw it: WebView2 says "not the main frame" on the main page.
        assert!(is_main_frame(false, url, url));
        assert!(is_main_frame(true, url, "about:srcdoc"));
        assert!(!is_main_frame(false, url, "about:srcdoc"));
        assert!(!is_main_frame(false, url, "http://ctab.localhost/index.html"));
        assert!(!is_main_frame(false, "", ""));
        // A picture with no source address (a data: picture) still gets its items.
        let pic = Target { image: Some(String::new()), ..page() };
        assert_eq!(labels(&plan(&pic)), ["Copy image", "Save image as…"]);
    }

    #[test]
    fn nothing_to_do_means_no_menu() {
        assert!(plan(&page()).is_empty());
    }

    #[test]
    fn inspect_only_in_development_builds() {
        let packaged = Target { selection: "x".into(), ..page() };
        assert!(!labels(&plan(&packaged)).contains(&"Inspect"));
        assert!(!labels(&plan(&Target { editable: true, ..packaged.clone() })).contains(&"Inspect"));
        let dev = Target { dev: true, ..packaged.clone() };
        assert_eq!(labels(&plan(&dev)), ["Copy", "-", "Inspect"]);
        assert_eq!(labels(&plan(&Target { selection: String::new(), ..dev.clone() })), ["Inspect"]);
        // Only when WebView2 itself can (DevTools on).
        assert!(plan(&Target { builtins: with(&[("copy", true)]), ..dev }).iter().all(|i| i.label() != Some("Inspect")));
    }

    #[test]
    fn labels_are_plain_words() {
        let t = Target { editable: true, zone: Zone::Composer, can_attach: true, ..page() };
        let more = [Target { link: Some("https://a.example/".into()), image: Some("x".into()), message: Some("m".into()), ..page() }, t];
        for t in more {
            for l in labels(&plan(&t)) {
                assert!(["Copy", "Copy message", "Copy image", "Save image as…", "Copy link address", "Open link", "Cut", "Paste", "Select all", "Attach a file…", "-"].contains(&l), "{l}");
            }
        }
    }

    #[test]
    fn separators_are_tidy() {
        let m = tidy(vec![Item::Separator, Item::Separator, Item::Entry { label: "Copy".into(), action: Action::Builtin("copy"), enabled: true }, Item::Separator, Item::Separator]);
        assert_eq!(labels(&m), ["Copy"]);
    }

    #[test]
    fn recorded_menu_shape() {
        let m = plan(&Target { editable: true, builtins: with(&[("cut", false), ("copy", true)]), ..page() });
        let d = describe(&m);
        assert_eq!(d[0], json!({ "label": "Cut", "enabled": false }));
        assert_eq!(d[1], json!({ "label": "Copy", "enabled": true }));
        assert_eq!(d[3], json!({ "type": "separator" }));
    }
}
