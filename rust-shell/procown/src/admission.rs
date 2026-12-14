// Load-based limiting: a new session starts only while the PC is under the
// owner's budget (default 70% of CPU, RAM and, when known, GPU) and fewer than
// the safety ceiling (12) are active. Otherwise it waits; nothing running is
// ever stopped or paused by this. Replaces the start-gating half of
// src/main/resourceGuardCore.ts (its card and pause offer stay as they are).

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
pub struct Load {
    pub cpu_pct: f32,
    pub ram_pct: f32,
    /// None when it can't be measured here (the sidecar's GPU reading is used until ported).
    pub gpu_pct: Option<f32>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct Limits {
    pub budget_pct: f32,
    pub max_active: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { budget_pct: 70.0, max_active: 12 }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Admission {
    Start,
    Wait { reason: String },
}

/// May one more session start now? `active` counts running sessions (not paused,
/// stopped or ended ones).
pub fn admit(load: Load, active: usize, limits: Limits) -> Admission {
    if active >= limits.max_active {
        return Admission::Wait { reason: format!("{active} sessions are already running (the safety limit is {})", limits.max_active) };
    }
    let over = [("CPU", Some(load.cpu_pct)), ("memory", Some(load.ram_pct)), ("graphics card", load.gpu_pct)]
        .into_iter()
        .filter_map(|(what, v)| v.filter(|v| *v >= limits.budget_pct).map(|v| format!("{what} {v:.0}%")))
        .collect::<Vec<_>>();
    if over.is_empty() {
        Admission::Start
    } else {
        Admission::Wait { reason: format!("the computer is busy ({}; the limit is {:.0}%)", over.join(", "), limits.budget_pct) }
    }
}

/// CPU and RAM now (two CPU readings a moment apart, as sysinfo needs).
pub fn sample_load(sys: &mut sysinfo::System) -> Load {
    sys.refresh_memory();
    sys.refresh_cpu_usage();
    std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL.max(std::time::Duration::from_millis(200)));
    sys.refresh_cpu_usage();
    let total = sys.total_memory().max(1) as f64;
    Load { cpu_pct: sys.global_cpu_usage(), ram_pct: ((total - sys.available_memory() as f64) / total * 100.0) as f32, gpu_pct: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    const L: Limits = Limits { budget_pct: 70.0, max_active: 12 };
    fn load(c: f32, r: f32, g: Option<f32>) -> Load {
        Load { cpu_pct: c, ram_pct: r, gpu_pct: g }
    }

    #[test]
    fn starts_under_budget() {
        assert_eq!(admit(load(20.0, 50.0, None), 3, L), Admission::Start);
        assert_eq!(admit(load(69.9, 69.9, Some(69.9)), 11, L), Admission::Start);
    }

    #[test]
    fn waits_at_or_over_budget_on_any_measure() {
        for l in [load(70.0, 10.0, None), load(10.0, 85.0, None), load(10.0, 10.0, Some(90.0))] {
            match admit(l, 0, L) {
                Admission::Wait { reason } => assert!(reason.contains("busy"), "{reason}"),
                a => panic!("expected wait, got {a:?}"),
            }
        }
    }

    #[test]
    fn ceiling_of_twelve_even_when_idle() {
        match admit(load(1.0, 1.0, None), 12, L) {
            Admission::Wait { reason } => assert!(reason.contains("12")),
            a => panic!("expected wait, got {a:?}"),
        }
        assert_eq!(Limits::default().max_active, 12);
        assert_eq!(Limits::default().budget_pct, 70.0);
    }
}
