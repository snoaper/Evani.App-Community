// Cleanup when Evani is told to end from outside: Ctrl+C, closing its console,
// logoff/shutdown (Windows console control events); SIGINT, SIGTERM, SIGHUP
// (Unix). Every session is stopped (stop_all), then the default action runs.
// Quit and window close call stop_all from the shell itself; a crash is
// covered by the job (Windows), the launcher's watch (macOS) and the
// manifest reaper at the next launch.

use std::sync::{Arc, OnceLock};

use crate::session::SessionManager;

static MANAGER: OnceLock<Arc<SessionManager>> = OnceLock::new();

pub fn install(m: Arc<SessionManager>) {
    if MANAGER.set(m).is_err() {
        return;
    }
    imp::install();
}

fn stop_everything(by: &str) {
    if let Some(m) = MANAGER.get() {
        m.stop_all(by);
    }
}

#[cfg(windows)]
mod imp {
    use windows_sys::core::BOOL;
    use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;

    unsafe extern "system" fn handler(_event: u32) -> BOOL {
        super::stop_everything("console signal");
        0 // carry on to the default handler (which ends the process)
    }

    pub fn install() {
        unsafe { SetConsoleCtrlHandler(Some(handler), 1) };
    }
}

#[cfg(unix)]
mod imp {
    use std::sync::atomic::{AtomicI32, Ordering};

    static PIPE_W: AtomicI32 = AtomicI32::new(-1);

    extern "C" fn on_signal(sig: libc::c_int) {
        let fd = PIPE_W.load(Ordering::SeqCst);
        if fd >= 0 {
            let b = sig as u8;
            unsafe { libc::write(fd, &b as *const u8 as *const libc::c_void, 1) };
        }
    }

    pub fn install() {
        let mut fds = [0i32; 2];
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return;
        }
        PIPE_W.store(fds[1], Ordering::SeqCst);
        let r = fds[0];
        std::thread::spawn(move || {
            let mut b = 0u8;
            if unsafe { libc::read(r, &mut b as *mut u8 as *mut libc::c_void, 1) } == 1 {
                super::stop_everything("signal");
                unsafe {
                    libc::signal(b as i32, libc::SIG_DFL);
                    libc::raise(b as i32);
                }
            }
        });
        for sig in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
            unsafe { libc::signal(sig, on_signal as *const () as libc::sighandler_t) };
        }
    }
}
