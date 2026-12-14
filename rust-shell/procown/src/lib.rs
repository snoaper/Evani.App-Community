//! Evani.App process ownership (stage 1 of the Rust shell).
//!
//! Everything a provider session starts is owned from birth, listed, paused,
//! stopped and, after a crash, ended at the next launch:
//!
//! - Windows: Evani joins an app job (KILL_ON_JOB_CLOSE) at startup; each
//!   session gets a nested job its first process is put in before it runs.
//! - macOS: a process group per session, a descendant sweep for processes that
//!   leave it, a session manifest reaped at the next launch.
//!
//! See rust-shell/DECISIONS.md for every choice and its reason.

pub mod admission;
pub mod diskscan;
pub mod holders;
pub mod manifest;
pub mod owner;
pub mod policy;
pub mod pointer;
#[cfg(windows)]
pub mod pointer_win;
pub mod qos;
pub mod quit;
pub mod session;
pub mod sessionlog;
pub mod smooth;
pub mod snapshot;
pub mod stuck;

#[cfg(unix)]
pub mod unix;
#[cfg(windows)]
pub mod win;

/// The few process calls the rest of the crate uses, the same on every OS.
pub mod platform {
    #[cfg(unix)]
    pub use crate::unix::{alive, kill_exact, resume_pid, spawn_outward, spawn_outward_hidden, start_time, suspend_pid};
    #[cfg(windows)]
    pub use crate::win::{alive, kill_exact, resume_pid, spawn_outward, spawn_outward_hidden, start_time, suspend_pid};
}

pub use session::{Config, SessionManager, SessionSpec, SessionView, State, StopReport};
