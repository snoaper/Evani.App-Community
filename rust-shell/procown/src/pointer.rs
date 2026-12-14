//! One short, explicitly approved drag. All native effects are injected so tests
//! never move the real pointer. Capture is isolated from input and shutdown.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Condvar, Mutex,
};
use std::time::{Duration, Instant};

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub window_id: u64,
    pub pid: u32,
    pub created: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    #[serde(skip)]
    pub frame: Rect,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    pub data: String,
    pub mime_type: String,
}
#[derive(Clone, Serialize)]
pub struct Context {
    pub token: String,
    #[serde(flatten)]
    pub window: Window,
}
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Drag {
    pub token: String,
    pub from_x: i32,
    pub from_y: i32,
    pub to_x: i32,
    pub to_y: i32,
    pub duration_ms: u64,
}
pub trait Gesture {
    fn validate(&mut self, window: &Window, x: i32, y: i32) -> Result<(), String>;
    fn move_to(&mut self, x: i32, y: i32) -> Result<(), String>;
    fn press(&mut self) -> Result<(), String>;
    fn release(&mut self) -> Result<(), String>;
    fn wait(&mut self, ms: u64);
}
pub trait Native: Send + Sync {
    fn inspect(&self, window_id: u64, pid: u32) -> Result<Window, String>;
    fn capture(&self, window: &Window) -> Result<Image, String>;
    fn gesture(&self, window: &Window, cancel: Arc<AtomicBool>)
        -> Result<Box<dyn Gesture>, String>;
    fn token(&self) -> Result<String, String>;
    fn emergency_release(&self);
}
struct Release<'a> {
    backend: &'a mut dyn Gesture,
    down: bool,
}
impl Drop for Release<'_> {
    fn drop(&mut self) {
        if self.down {
            let _ = self.backend.release();
        }
    }
}
pub fn execute(
    backend: &mut dyn Gesture,
    window: &Window,
    drag: &Drag,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let started = Instant::now();
    execute_timed(backend, window, drag, cancel, &|| started.elapsed())
}
fn execute_timed(
    backend: &mut dyn Gesture,
    window: &Window,
    drag: &Drag,
    cancel: &AtomicBool,
    elapsed: &dyn Fn() -> Duration,
) -> Result<(), String> {
    if !(50..=1500).contains(&drag.duration_ms) || window.width <= 0 || window.height <= 0 {
        return Err("Invalid bounded drag.".into());
    }
    let inside = |x: i32, y: i32| x >= 0 && y >= 0 && x < window.width && y < window.height;
    if !inside(drag.from_x, drag.from_y) || !inside(drag.to_x, drag.to_y) {
        return Err("Drag points are outside the captured window.".into());
    }
    let point = |x: i32, y: i32| -> Result<(i32, i32), String> {
        Ok((
            window.x.checked_add(x).ok_or("Invalid coordinate")?,
            window.y.checked_add(y).ok_or("Invalid coordinate")?,
        ))
    };
    let from = point(drag.from_x, drag.from_y)?;
    let to = point(drag.to_x, drag.to_y)?;
    if cancel.load(Ordering::SeqCst) || elapsed() >= Duration::from_millis(1500) {
        return Err("Drag cancelled or timed out.".into());
    }
    backend.validate(window, from.0, from.1)?;
    backend.validate(window, to.0, to.1)?;
    if cancel.load(Ordering::SeqCst) || elapsed() >= Duration::from_millis(1500) {
        return Err("Drag cancelled or timed out.".into());
    }
    backend.move_to(from.0, from.1)?;
    let mut guard = Release {
        backend,
        down: false,
    };
    guard.backend.validate(window, from.0, from.1)?;
    if cancel.load(Ordering::SeqCst) || elapsed() >= Duration::from_millis(1500) {
        return Err("Drag cancelled or timed out before press.".into());
    }
    guard.backend.press()?;
    guard.down = true;
    let steps = (drag.duration_ms / 10).max(1);
    for step in 1..=steps {
        guard.backend.wait(drag.duration_ms / steps);
        if cancel.load(Ordering::SeqCst) {
            return Err("Drag cancelled by user input or Stop.".into());
        }
        let x =
            i64::from(from.0) + (i64::from(to.0) - i64::from(from.0)) * step as i64 / steps as i64;
        let y =
            i64::from(from.1) + (i64::from(to.1) - i64::from(from.1)) * step as i64 / steps as i64;
        guard.backend.validate(window, x as i32, y as i32)?;
        if cancel.load(Ordering::SeqCst) || elapsed() >= Duration::from_millis(1500) {
            return Err("Drag stopped at its safety deadline.".into());
        }
        guard.backend.move_to(x as i32, y as i32)?;
    }
    guard.backend.release()?;
    guard.down = false;
    Ok(())
}

struct Saved {
    context: Context,
    at: Instant,
}
struct Active {
    token: String,
    cancel: Arc<AtomicBool>,
}
pub struct Guardian {
    native: Arc<dyn Native>,
    contexts: Mutex<HashMap<String, Saved>>,
    active: Mutex<Option<Active>>,
    idle: Condvar,
    accepting: AtomicBool,
    capture_busy: Arc<AtomicBool>,
    capture_timeout: Duration,
    draining: AtomicBool,
    drain_gate: Mutex<()>,
}
struct Busy(Arc<AtomicBool>);
impl Drop for Busy {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}
impl Guardian {
    pub fn new(native: Arc<dyn Native>) -> Arc<Self> {
        Self::with_timeout(native, Duration::from_millis(2000))
    }
    fn with_timeout(native: Arc<dyn Native>, capture_timeout: Duration) -> Arc<Self> {
        Arc::new(Self {
            native,
            contexts: Mutex::new(HashMap::new()),
            active: Mutex::new(None),
            idle: Condvar::new(),
            accepting: AtomicBool::new(true),
            capture_busy: Arc::new(AtomicBool::new(false)),
            capture_timeout,
            draining: AtomicBool::new(false),
            drain_gate: Mutex::new(()),
        })
    }
    pub fn context(&self, window_id: u64, pid: u32) -> Result<(Context, Image), String> {
        if !self.accepting.load(Ordering::SeqCst) || self.draining.load(Ordering::SeqCst) {
            return Err("Pointer guardian is stopping.".into());
        }
        if self
            .capture_busy
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("A window capture is still pending.".into());
        }
        let native = self.native.clone();
        let busy = self.capture_busy.clone();
        let (tx, rx) = mpsc::sync_channel(1);
        if std::thread::Builder::new()
            .name("pointer-capture".into())
            .spawn(move || {
                let _busy = Busy(busy);
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
                    || -> Result<(Window, Image), String> {
                        let before = native.inspect(window_id, pid)?;
                        let image = native.capture(&before)?;
                        if native.inspect(window_id, pid)? != before {
                            return Err("Window changed during capture.".into());
                        }
                        Ok((before, image))
                    },
                ))
                .unwrap_or_else(|_| Err("Window capture failed.".into()));
                drop(_busy);
                let _ = tx.send(result);
            })
            .is_err()
        {
            self.capture_busy.store(false, Ordering::SeqCst);
            return Err("Window capture could not start.".into());
        }
        // A hung PrintWindow worker remains the only pending capture. It is not
        // joined by shutdown, and never holds a pointer or guardian mutex.
        let (window, image) = rx
            .recv_timeout(self.capture_timeout)
            .map_err(|_| "Window capture timed out; no input was sent.")??;
        if !self.accepting.load(Ordering::SeqCst) {
            return Err("Pointer guardian is stopping.".into());
        }
        let context = Context {
            token: self.native.token()?,
            window,
        };
        let mut saved = self.contexts.lock().unwrap_or_else(|e| e.into_inner());
        saved.retain(|_, s| s.at.elapsed() < Duration::from_secs(30));
        if saved.len() >= 20 {
            saved.clear();
        }
        saved.insert(
            context.token.clone(),
            Saved {
                context: context.clone(),
                at: Instant::now(),
            },
        );
        Ok((context, image))
    }
    pub fn drag(
        self: &Arc<Self>,
        drag: Drag,
        done: impl FnOnce(Result<(), String>) + Send + 'static,
    ) -> Result<(), String> {
        if !self.accepting.load(Ordering::SeqCst) {
            return Err("Pointer guardian is stopping.".into());
        }
        let saved = self
            .contexts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&drag.token)
            .ok_or("Capture token expired or already used.")?;
        if saved.at.elapsed() >= Duration::from_secs(30) {
            return Err("Capture token expired.".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
            if active.is_some()
                || !self.accepting.load(Ordering::SeqCst)
                || self.draining.load(Ordering::SeqCst)
            {
                return Err("Another drag is active or the guardian is stopping.".into());
            }
            *active = Some(Active {
                token: drag.token.clone(),
                cancel: cancel.clone(),
            });
        }
        let owner = self.clone();
        if std::thread::Builder::new()
            .name("pointer-drag".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
                    || -> Result<(), String> {
                        if owner
                            .native
                            .inspect(saved.context.window.window_id, saved.context.window.pid)?
                            != saved.context.window
                        {
                            return Err("Window identity or geometry changed.".into());
                        }
                        let mut backend = owner
                            .native
                            .gesture(&saved.context.window, cancel.clone())?;
                        execute(backend.as_mut(), &saved.context.window, &drag, &cancel)
                    },
                ))
                .unwrap_or_else(|_| Err("Drag failed; button release was attempted.".into()));
                owner.native.emergency_release();
                *owner.active.lock().unwrap_or_else(|e| e.into_inner()) = None;
                owner.idle.notify_all();
                done(result);
            })
            .is_err()
        {
            *self.active.lock().unwrap_or_else(|e| e.into_inner()) = None;
            self.idle.notify_all();
            return Err("Drag could not start.".into());
        }
        Ok(())
    }
    pub fn cancel(&self, token: Option<&str>) {
        if let Some(token) = token {
            self.contexts
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(token);
        } else {
            self.contexts
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
        }
        if let Some(active) = self
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            if token.is_none() || token == Some(active.token.as_str()) {
                active.cancel.store(true, Ordering::SeqCst);
            }
        }
    }
    pub fn shutdown(&self) {
        self.accepting.store(false, Ordering::SeqCst);
        self.cancel_and_drain();
    }
    pub fn cancel_and_drain(&self) {
        let _gate = self.drain_gate.lock().unwrap_or_else(|e| e.into_inner());
        self.draining.store(true, Ordering::SeqCst);
        self.cancel(None);
        let active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let held = self
            .idle
            .wait_timeout_while(active, Duration::from_millis(2000), |a| a.is_some());
        // Native implementation only releases when its own successful down is
        // still outstanding, never the user's unrelated held button.
        self.native.emergency_release();
        drop(held);
        self.draining.store(false, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    fn window() -> Window {
        Window {
            window_id: 10,
            pid: 20,
            created: "30".into(),
            x: -100,
            y: 40,
            width: 200,
            height: 100,
            frame: Rect::default(),
        }
    }
    fn drag() -> Drag {
        Drag {
            token: "token".into(),
            from_x: 1,
            from_y: 1,
            to_x: 100,
            to_y: 50,
            duration_ms: 50,
        }
    }
    struct Fake {
        events: Arc<Mutex<Vec<&'static str>>>,
        cancel: Arc<AtomicBool>,
        fail_move: bool,
        panic_move: bool,
        cancel_wait: bool,
    }
    impl Gesture for Fake {
        fn validate(&mut self, _: &Window, _: i32, _: i32) -> Result<(), String> {
            Ok(())
        }
        fn move_to(&mut self, _: i32, _: i32) -> Result<(), String> {
            let down = self.events.lock().unwrap().contains(&"down");
            if down && self.panic_move {
                panic!("synthetic movement failure")
            }
            if down && self.fail_move {
                return Err("synthetic movement failure".into());
            }
            self.events.lock().unwrap().push("move");
            Ok(())
        }
        fn press(&mut self) -> Result<(), String> {
            self.events.lock().unwrap().push("down");
            Ok(())
        }
        fn release(&mut self) -> Result<(), String> {
            self.events.lock().unwrap().push("up");
            Ok(())
        }
        fn wait(&mut self, _: u64) {
            if self.cancel_wait {
                self.cancel.store(true, Ordering::SeqCst);
            }
        }
    }
    #[test]
    fn release_on_success_cancel_error_and_panic() {
        for mode in 0..4 {
            let events = Arc::new(Mutex::new(vec![]));
            let cancel = Arc::new(AtomicBool::new(false));
            let mut fake = Fake {
                events: events.clone(),
                cancel: cancel.clone(),
                fail_move: mode == 1,
                panic_move: mode == 2,
                cancel_wait: mode == 3,
            };
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                execute(&mut fake, &window(), &drag(), &cancel)
            }));
            assert_eq!(events.lock().unwrap().last(), Some(&"up"));
            assert_eq!(result.is_ok() && result.unwrap().is_ok(), mode == 0);
        }
    }
    #[test]
    fn invalid_or_precancelled_input_never_presses() {
        for mode in 0..3 {
            let events = Arc::new(Mutex::new(vec![]));
            let cancel = Arc::new(AtomicBool::new(mode == 2));
            let mut d = drag();
            if mode == 0 {
                d.to_x = 200
            }
            if mode == 1 {
                d.duration_ms = 1501
            }
            let mut fake = Fake {
                events: events.clone(),
                cancel: cancel.clone(),
                fail_move: false,
                panic_move: false,
                cancel_wait: false,
            };
            assert!(execute(&mut fake, &window(), &d, &cancel).is_err());
            assert!(!events.lock().unwrap().contains(&"down"));
        }
    }
    struct Platform {
        calls: AtomicUsize,
        blocked: AtomicBool,
    }
    impl Native for Platform {
        fn inspect(&self, _: u64, _: u32) -> Result<Window, String> {
            Ok(window())
        }
        fn capture(&self, _: &Window) -> Result<Image, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            while self.blocked.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(1))
            }
            Ok(Image {
                data: "synthetic".into(),
                mime_type: "image/png".into(),
            })
        }
        fn gesture(&self, _: &Window, cancel: Arc<AtomicBool>) -> Result<Box<dyn Gesture>, String> {
            Ok(Box::new(Fake {
                events: Arc::new(Mutex::new(vec![])),
                cancel,
                fail_move: false,
                panic_move: false,
                cancel_wait: false,
            }))
        }
        fn token(&self) -> Result<String, String> {
            Ok("token".into())
        }
        fn emergency_release(&self) {}
    }
    #[test]
    fn hung_capture_is_single_flight_and_never_blocks_parent_shutdown() {
        let native = Arc::new(Platform {
            calls: AtomicUsize::new(0),
            blocked: AtomicBool::new(true),
        });
        let g = Guardian::with_timeout(native.clone(), Duration::from_millis(20));
        assert!(g.context(10, 20).is_err());
        assert!(g.context(10, 20).is_err());
        let at = Instant::now();
        g.shutdown();
        assert!(at.elapsed() < Duration::from_millis(100));
        assert_eq!(native.calls.load(Ordering::SeqCst), 1);
        native.blocked.store(false, Ordering::SeqCst);
    }
    #[test]
    fn tokens_are_consumed_and_cancelled_tokens_cannot_run() {
        let native = Arc::new(Platform {
            calls: AtomicUsize::new(0),
            blocked: AtomicBool::new(false),
        });
        let g = Guardian::new(native);
        g.context(10, 20).unwrap();
        g.cancel(Some("token"));
        assert!(g.drag(drag(), |_| {}).is_err());
        g.context(10, 20).unwrap();
        let (tx, rx) = mpsc::channel();
        g.drag(drag(), move |r| {
            let _ = tx.send(r);
        })
        .unwrap();
        assert!(rx.recv_timeout(Duration::from_secs(1)).unwrap().is_ok());
        assert!(g.drag(drag(), |_| {}).is_err());
        g.shutdown();
    }
    #[test]
    fn hard_deadline_releases_without_a_late_move() {
        let events = Arc::new(Mutex::new(vec![]));
        let cancel = Arc::new(AtomicBool::new(false));
        let ticks = AtomicUsize::new(0);
        let mut fake = Fake {
            events: events.clone(),
            cancel: cancel.clone(),
            fail_move: false,
            panic_move: false,
            cancel_wait: false,
        };
        assert!(
            execute_timed(&mut fake, &window(), &drag(), &cancel, &|| if ticks
                .fetch_add(1, Ordering::SeqCst)
                < 3
            {
                Duration::ZERO
            } else {
                Duration::from_millis(1500)
            })
            .is_err()
        );
        assert_eq!(*events.lock().unwrap(), vec!["move", "down", "up"]);
    }
    #[test]
    fn initial_move_cannot_bypass_target_or_deadline_checks() {
        struct Changed(Fake, bool);
        impl Gesture for Changed {
            fn validate(&mut self, _: &Window, _: i32, _: i32) -> Result<(), String> {
                if self.1 && !self.0.events.lock().unwrap().is_empty() {
                    return Err("Target changed during initial move.".into());
                }
                Ok(())
            }
            fn move_to(&mut self, x: i32, y: i32) -> Result<(), String> {
                self.0.move_to(x, y)
            }
            fn press(&mut self) -> Result<(), String> {
                self.0.press()
            }
            fn release(&mut self) -> Result<(), String> {
                self.0.release()
            }
            fn wait(&mut self, ms: u64) {
                self.0.wait(ms)
            }
        }
        for changed_target in [false, true] {
            let events = Arc::new(Mutex::new(vec![]));
            let cancel = Arc::new(AtomicBool::new(false));
            let mut fake = Changed(
                Fake {
                    events: events.clone(),
                    cancel: cancel.clone(),
                    fail_move: false,
                    panic_move: false,
                    cancel_wait: false,
                },
                changed_target,
            );
            assert!(execute_timed(&mut fake, &window(), &drag(), &cancel, &|| {
                if !changed_target && !events.lock().unwrap().is_empty() {
                    Duration::from_millis(1500)
                } else {
                    Duration::ZERO
                }
            })
            .is_err());
            assert_eq!(*events.lock().unwrap(), vec!["move"]);
        }
    }
    #[test]
    fn stop_during_validation_never_presses() {
        struct Stops(Fake);
        impl Gesture for Stops {
            fn validate(&mut self, _: &Window, _: i32, _: i32) -> Result<(), String> {
                self.0.cancel.store(true, Ordering::SeqCst);
                Ok(())
            }
            fn move_to(&mut self, x: i32, y: i32) -> Result<(), String> {
                self.0.move_to(x, y)
            }
            fn press(&mut self) -> Result<(), String> {
                self.0.press()
            }
            fn release(&mut self) -> Result<(), String> {
                self.0.release()
            }
            fn wait(&mut self, ms: u64) {
                self.0.wait(ms)
            }
        }
        let events = Arc::new(Mutex::new(vec![]));
        let cancel = Arc::new(AtomicBool::new(false));
        let mut fake = Stops(Fake {
            events: events.clone(),
            cancel: cancel.clone(),
            fail_move: false,
            panic_move: false,
            cancel_wait: false,
        });
        assert!(execute(&mut fake, &window(), &drag(), &cancel).is_err());
        assert!(events.lock().unwrap().is_empty());
    }
    #[test]
    fn stale_tokens_are_not_dispatched() {
        let native = Arc::new(Platform {
            calls: AtomicUsize::new(0),
            blocked: AtomicBool::new(false),
        });
        let g = Guardian::new(native);
        g.context(10, 20).unwrap();
        g.contexts.lock().unwrap().get_mut("token").unwrap().at =
            Instant::now() - Duration::from_secs(31);
        assert!(g.drag(drag(), |_| panic!("must not dispatch")).is_err());
    }
    #[test]
    fn parent_shutdown_releases_active_drag_while_capture_is_blocked() {
        struct Waiting {
            cancel: Arc<AtomicBool>,
            down: Option<mpsc::Sender<()>>,
            released: Arc<AtomicBool>,
        }
        impl Gesture for Waiting {
            fn validate(&mut self, _: &Window, _: i32, _: i32) -> Result<(), String> {
                Ok(())
            }
            fn move_to(&mut self, _: i32, _: i32) -> Result<(), String> {
                Ok(())
            }
            fn press(&mut self) -> Result<(), String> {
                self.down.take().unwrap().send(()).unwrap();
                Ok(())
            }
            fn release(&mut self) -> Result<(), String> {
                self.released.store(true, Ordering::SeqCst);
                Ok(())
            }
            fn wait(&mut self, _: u64) {
                while !self.cancel.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(1))
                }
            }
        }
        struct P {
            base: Platform,
            down: Mutex<Option<mpsc::Sender<()>>>,
            released: Arc<AtomicBool>,
        }
        impl Native for P {
            fn inspect(&self, a: u64, b: u32) -> Result<Window, String> {
                self.base.inspect(a, b)
            }
            fn capture(&self, w: &Window) -> Result<Image, String> {
                self.base.capture(w)
            }
            fn gesture(
                &self,
                _: &Window,
                cancel: Arc<AtomicBool>,
            ) -> Result<Box<dyn Gesture>, String> {
                Ok(Box::new(Waiting {
                    cancel,
                    down: self.down.lock().unwrap().take(),
                    released: self.released.clone(),
                }))
            }
            fn token(&self) -> Result<String, String> {
                Ok("token".into())
            }
            fn emergency_release(&self) {}
        }
        let (tx, rx) = mpsc::channel();
        let released = Arc::new(AtomicBool::new(false));
        let native = Arc::new(P {
            base: Platform {
                calls: AtomicUsize::new(0),
                blocked: AtomicBool::new(false),
            },
            down: Mutex::new(Some(tx)),
            released: released.clone(),
        });
        let g = Guardian::with_timeout(native.clone(), Duration::from_millis(20));
        g.context(10, 20).unwrap();
        native.base.blocked.store(true, Ordering::SeqCst);
        let other = g.clone();
        let capture = std::thread::spawn(move || other.context(10, 20));
        g.drag(drag(), |_| {}).unwrap();
        rx.recv_timeout(Duration::from_secs(1)).unwrap();
        let at = Instant::now();
        g.shutdown();
        assert!(at.elapsed() < Duration::from_millis(500));
        assert!(released.load(Ordering::SeqCst));
        assert!(g.active.lock().unwrap().is_none());
        native.base.blocked.store(false, Ordering::SeqCst);
        assert!(capture.join().unwrap().is_err());
    }
}
