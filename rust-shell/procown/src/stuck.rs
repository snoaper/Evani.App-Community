// "Possibly stuck": a session that has said nothing for a long time, is not
// waiting for you, and still has a program of its own running. It is only a
// flag with a Stop button beside it: nothing is ever stopped automatically,
// and idle sessions or ones waiting for you are never flagged.

pub const DEFAULT_QUIET_MS: u64 = 15 * 60 * 1000;

#[derive(Clone, Copy, Debug)]
pub struct StuckInput {
    pub now_ms: u64,
    pub last_output_ms: u64,
    pub waiting_for_input: bool,
    pub paused: bool,
    /// Processes of the session's own still running besides its root (a build, a test run).
    pub running_children: usize,
    /// Whether the session's root process is still running.
    pub root_running: bool,
}

pub fn possibly_stuck(i: &StuckInput, quiet_ms: u64) -> bool {
    !i.waiting_for_input && !i.paused && i.root_running && i.running_children > 0 && i.now_ms.saturating_sub(i.last_output_ms) >= quiet_ms
}

#[cfg(test)]
mod tests {
    use super::*;
    fn base() -> StuckInput {
        StuckInput { now_ms: 10_000_000, last_output_ms: 10_000_000 - DEFAULT_QUIET_MS, waiting_for_input: false, paused: false, running_children: 1, root_running: true }
    }

    #[test]
    fn quiet_with_a_child_running_is_flagged() {
        assert!(possibly_stuck(&base(), DEFAULT_QUIET_MS));
    }

    #[test]
    fn never_flags_waiting_paused_idle_or_recent() {
        assert!(!possibly_stuck(&StuckInput { waiting_for_input: true, ..base() }, DEFAULT_QUIET_MS));
        assert!(!possibly_stuck(&StuckInput { paused: true, ..base() }, DEFAULT_QUIET_MS));
        assert!(!possibly_stuck(&StuckInput { running_children: 0, ..base() }, DEFAULT_QUIET_MS), "an idle session is not stuck");
        assert!(!possibly_stuck(&StuckInput { last_output_ms: base().now_ms - 1000, ..base() }, DEFAULT_QUIET_MS));
        assert!(!possibly_stuck(&StuckInput { root_running: false, ..base() }, DEFAULT_QUIET_MS));
    }
}
