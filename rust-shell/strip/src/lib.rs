// evani-strip's pure parts (main.rs and win.rs use them; tested on any platform):
//
//   - the split: a screen's left part exactly 16:9 at its full height (2560x1440 on a 3440x1440
//     ultrawide), the rest on the right for the panels (880 px there); none when the screen is too
//     narrow for a useful strip;
//   - the state file written before a reservation (the screen, its work area before, who holds it)
//     and read back by `recover`;
//   - the repair: after ABM_REMOVE, whether the work area is still short on the right, and the one
//     rectangle that puts back only that edge (anything else the owner changed meanwhile stays).

use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl Rect {
    pub fn width(&self) -> i32 {
        self.right - self.left
    }
    pub fn height(&self) -> i32 {
        self.bottom - self.top
    }
    pub fn to_json(self) -> Value {
        json!({ "x": self.left, "y": self.top, "width": self.width(), "height": self.height() })
    }
    pub fn from_json(v: &Value) -> Option<Rect> {
        let n = |k: &str| v.get(k).and_then(Value::as_i64).filter(|n| n.abs() < 1_000_000).map(|n| n as i32);
        let (x, y, w, h) = (n("x")?, n("y")?, n("width")?, n("height")?);
        (w > 0 && h > 0).then_some(Rect { left: x, top: y, right: x + w, bottom: y + h })
    }
}

/// The narrowest strip worth reserving (the panels need room to read).
pub const MIN_STRIP: i32 = 320;

/// The split of a screen: the streamed part's width (16:9 at full height, even) and the strip's.
pub fn split(screen_w: i32, screen_h: i32) -> Option<(i32, i32)> {
    if screen_w <= 0 || screen_h <= 0 {
        return None;
    }
    let region = ((screen_h as i64 * 16 + 4) / 9) as i32 & !1;
    let strip = screen_w - region;
    (strip >= MIN_STRIP).then_some((region, strip))
}

/// The strip on a screen (its right edge), from the split.
pub fn strip_rect(monitor: Rect, strip_w: i32) -> Rect {
    Rect { left: monitor.right - strip_w, ..monitor }
}

/// What `reserve` writes before it reserves anything, and `recover` reads.
#[derive(Clone, Debug, PartialEq)]
pub struct State {
    pub device: String,
    pub monitor: Rect,
    pub work: Rect, // the work area before the strip
    pub width: i32,
    pub pid: u32,   // the strip program holding it
    pub hwnd: i64,  // its appbar window (0 until made)
    pub parent: u32, // Evani.App's process it watches
    pub at: u64,
}

impl State {
    pub fn to_json(&self) -> Value {
        json!({
            "v": 1, "device": self.device, "monitor": self.monitor.to_json(), "work": self.work.to_json(),
            "width": self.width, "pid": self.pid, "hwnd": self.hwnd.to_string(), "parent": self.parent, "at": self.at
        })
    }
    pub fn from_json(v: &Value) -> Option<State> {
        let device = v.get("device")?.as_str()?.to_string();
        if device.is_empty() || device.len() > 64 {
            return None;
        }
        Some(State {
            device,
            monitor: Rect::from_json(v.get("monitor")?)?,
            work: Rect::from_json(v.get("work")?)?,
            width: v.get("width")?.as_i64().filter(|w| *w > 0 && *w < 100_000)? as i32,
            pid: v.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32,
            hwnd: v.get("hwnd").and_then(|h| h.as_str().and_then(|s| s.parse().ok()).or_else(|| h.as_i64())).unwrap_or(0),
            parent: v.get("parent").and_then(Value::as_u64).unwrap_or(0) as u32,
            at: v.get("at").and_then(Value::as_u64).unwrap_or(0),
        })
    }
}

/// After ABM_REMOVE: the work area to set back, or None when it is right already (or the screen
/// changed since, when it is left alone). Only the right edge comes back: the taskbar or anything
/// else the owner moved meanwhile keeps its place.
pub fn repair(saved: &State, monitor_now: Rect, work_now: Rect) -> Option<Rect> {
    if monitor_now != saved.monitor {
        return None;
    }
    (work_now.right < saved.work.right).then_some(Rect { right: saved.work.right, ..work_now })
}

/// Whether a work area still shows the strip taken (the right edge where the strip begins, or short of it).
pub fn strip_taken(monitor: Rect, work: Rect, strip_w: i32) -> bool {
    work.right <= monitor.right - strip_w + 1
}

/// SHQueryUserNotificationState in words (QUNS_*): a full-screen app is running when "busy" or "d3d".
pub fn notify_state_name(n: i32) -> &'static str {
    match n {
        1 => "notPresent",
        2 => "busy",
        3 => "d3d",
        4 => "presentation",
        5 => "normal",
        6 => "quietTime",
        7 => "app",
        _ => "unknown",
    }
}
pub fn notify_state_fullscreen(n: i32) -> bool {
    n == 2 || n == 3
}

/// The panels' typing boxes (the live chat reply, the banner helper, the bitrate box, and the chat
/// lists, whose lines put the cursor in the reply box), as the page reports them:
/// `{"type":"typingBoxes","boxes":[[left,top,right,bottom],…]}` in the window's client pixels.
/// At most 32 boxes, each a sane, non-empty rectangle; anything else is refused (None).
pub fn typing_boxes_of(v: &Value) -> Option<Vec<Rect>> {
    if v["type"] != "typingBoxes" {
        return None;
    }
    let list = v["boxes"].as_array()?;
    if list.len() > 32 {
        return None;
    }
    let n = |x: &Value| x.as_f64().filter(|f| f.is_finite() && f.abs() < 100_000.0).map(|f| f.round() as i32);
    list.iter()
        .map(|b| {
            let a = b.as_array().filter(|a| a.len() == 4)?;
            let (l, t, r, bt) = (n(&a[0])?, n(&a[1])?, n(&a[2])?, n(&a[3])?);
            (r > l && bt > t).then_some(Rect { left: l, top: t, right: r, bottom: bt })
        })
        .collect()
}

/// Whether a click at (x, y) in the panels' client pixels lands in a typing box: only then does the
/// panels window take the keyboard (WM_MOUSEACTIVATE answers MA_ACTIVATE); a click anywhere else (a
/// deck button, a switch, a slider) leaves the keyboard with the game.
pub fn takes_keyboard_at(boxes: &[Rect], x: i32, y: i32) -> bool {
    boxes.iter().any(|b| x >= b.left && x < b.right && y >= b.top && y < b.bottom)
}

/// One JSON line for stdout.
pub fn line(v: &Value) -> String {
    let mut s = v.to_string();
    s.push('\n');
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    const MON: Rect = Rect { left: 0, top: 0, right: 3440, bottom: 1440 };
    const WORK: Rect = Rect { left: 0, top: 0, right: 3440, bottom: 1392 };

    fn state() -> State {
        State { device: "\\\\.\\DISPLAY1".into(), monitor: MON, work: WORK, width: 880, pid: 7, hwnd: 123, parent: 9, at: 1 }
    }

    #[test]
    fn an_ultrawide_splits_into_1440p_and_880() {
        assert_eq!(split(3440, 1440), Some((2560, 880)));
        assert_eq!(split(5120, 1440), Some((2560, 2560)));
        assert_eq!(split(2560, 1080), Some((1920, 640)));
        // 16:9 and 16:10 screens have no room for a strip
        assert_eq!(split(1920, 1080), None);
        assert_eq!(split(2560, 1600), None);
        assert_eq!(split(0, 1440), None);
    }

    #[test]
    fn the_strip_is_the_right_edge() {
        assert_eq!(strip_rect(MON, 880), Rect { left: 2560, top: 0, right: 3440, bottom: 1440 });
        let second = Rect { left: -3440, top: 0, right: 0, bottom: 1440 };
        assert_eq!(strip_rect(second, 880).left, -880);
    }

    #[test]
    fn state_round_trips_and_bad_files_are_refused() {
        let s = state();
        assert_eq!(State::from_json(&s.to_json()), Some(s));
        assert_eq!(State::from_json(&json!({})), None);
        assert_eq!(State::from_json(&json!({ "device": "", "monitor": MON.to_json(), "work": WORK.to_json(), "width": 880 })), None);
        assert_eq!(State::from_json(&json!({ "device": "x", "monitor": MON.to_json(), "work": WORK.to_json(), "width": -5 })), None);
    }

    #[test]
    fn repair_puts_back_only_the_right_edge_and_only_if_short() {
        let s = state();
        // still reserved after a crash: the right edge comes back
        assert_eq!(repair(&s, MON, Rect { right: 2560, ..WORK }), Some(WORK));
        // already whole (Windows removed the dead appbar itself): nothing to do
        assert_eq!(repair(&s, MON, WORK), None);
        // the owner moved the taskbar to the top meanwhile: that stays, only the right edge comes back
        let moved = Rect { left: 0, top: 48, right: 2560, bottom: 1440 };
        assert_eq!(repair(&s, MON, moved), Some(Rect { right: 3440, ..moved }));
        // the screen changed size since: left alone
        assert_eq!(repair(&s, Rect { right: 2560, ..MON }, Rect { right: 2000, ..WORK }), None);
    }

    #[test]
    fn taken_and_fullscreen_words() {
        assert!(strip_taken(MON, Rect { right: 2560, ..WORK }, 880));
        assert!(!strip_taken(MON, WORK, 880));
        assert!(notify_state_fullscreen(2) && notify_state_fullscreen(3));
        assert!(!notify_state_fullscreen(5));
        assert_eq!(notify_state_name(3), "d3d");
    }

    #[test]
    fn only_clicks_in_a_typing_box_take_the_keyboard() {
        let v = serde_json::json!({ "type": "typingBoxes", "boxes": [[10, 900, 500.4, 940], [10, 600, 500, 640]] });
        let boxes = typing_boxes_of(&v).unwrap();
        assert_eq!(boxes[0], Rect { left: 10, top: 900, right: 500, bottom: 940 });
        assert!(takes_keyboard_at(&boxes, 20, 910));
        assert!(takes_keyboard_at(&boxes, 499, 639));
        assert!(!takes_keyboard_at(&boxes, 500, 910)); // right edge is outside
        assert!(!takes_keyboard_at(&boxes, 20, 100)); // a deck button up top
        assert!(!takes_keyboard_at(&[], 20, 910)); // nothing reported yet: nothing taken
        // no boxes is a real answer (every box hidden or disabled)
        assert_eq!(typing_boxes_of(&serde_json::json!({ "type": "typingBoxes", "boxes": [] })), Some(vec![]));
        // other messages and bad shapes are refused
        assert_eq!(typing_boxes_of(&serde_json::json!({ "type": "deck", "id": "x" })), None);
        assert_eq!(typing_boxes_of(&serde_json::json!({ "type": "typingBoxes", "boxes": [[0, 0, 0, 10]] })), None);
        assert_eq!(typing_boxes_of(&serde_json::json!({ "type": "typingBoxes", "boxes": [[0, 0, 10]] })), None);
        assert_eq!(typing_boxes_of(&serde_json::json!({ "type": "typingBoxes", "boxes": [["a", 0, 10, 10]] })), None);
        let many: Vec<_> = (0..33).map(|i| serde_json::json!([0, i, 10, i + 1])).collect();
        assert_eq!(typing_boxes_of(&serde_json::json!({ "type": "typingBoxes", "boxes": many })), None);
    }
}
