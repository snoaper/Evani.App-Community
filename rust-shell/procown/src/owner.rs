// Evani's own process joins the app job at startup (Windows). Call `init()`
// first thing in main(), before any thread or child exists. The job handle is
// kept for the life of the process on purpose: when the process ends in any
// way, Windows closes the handle and ends every process still in the job.

use std::sync::OnceLock;

#[derive(Debug)]
pub struct AppOwnership {
    #[cfg(windows)]
    pub job: Option<crate::win::Job>,
    pub job_name: Option<String>,
    /// Why ownership is weaker than planned (shown in the processes list), if it is.
    pub problem: Option<String>,
}

static APP: OnceLock<AppOwnership> = OnceLock::new();

pub fn app_job_name(pid: u32) -> String {
    format!("Local\\EvaniApp-{pid}")
}

pub fn session_job_name(app_pid: u32, session_id: &str) -> String {
    let safe: String = session_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    format!("Local\\EvaniSession-{app_pid}-{safe}")
}

pub fn init() -> &'static AppOwnership {
    APP.get_or_init(|| {
        #[cfg(windows)]
        {
            let name = app_job_name(std::process::id());
            match crate::win::Job::create(Some(&name), true, true).and_then(|j| j.assign_current().map(|_| j)) {
                Ok(j) => AppOwnership { job: Some(j), job_name: Some(name), problem: None },
                Err(e) => AppOwnership {
                    job: None,
                    job_name: None,
                    problem: Some(format!("Evani couldn't join its own job ({e}); sessions still have their own jobs and leftovers are ended at the next start")),
                },
            }
        }
        #[cfg(unix)]
        {
            AppOwnership { job_name: None, problem: None }
        }
    })
}

pub fn get() -> Option<&'static AppOwnership> {
    APP.get()
}
