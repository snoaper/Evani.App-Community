// Evani.App vouches for its broker (S2). Before the elevated helper serves anything, it asks Evani.App's main process
// itself, over a pipe that main process made (`\\.\pipe\evani-admin-vouch-<its pid>-<random>`, checked by the pipe's
// server process id, which Windows reports and nobody can fake): "did you start broker <pid>, and give it this
// proof?". The proof is 256 random bits Evani.App handed that broker on its standard input (an inherited handle,
// never the command line). A program that starts its own broker (and gets the owner to answer the same Windows
// prompt) never gets a yes: Evani.App never started that broker. src/main/adminPromptsCore.ts AdminVoucher answers.

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::HANDLE;

use super::pipe::{Line, LineReader, Pipe};
use crate::proto::{line, SECRET_HEX};

pub const VOUCH_PREFIX: &str = r"\\.\pipe\evani-admin-vouch-";

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Ask {
    pub vouch: u32,
    pub broker: u32,
    pub helper: u32,
    pub proof: String,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Answer {
    pub ok: bool,
}

pub fn hex64(s: &str) -> bool {
    s.len() == SECRET_HEX && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A vouch pipe name Evani.App makes: the prefix, its process id, 256 random bits in hex.
pub fn name_ok(name: &str, app_pid: u32) -> bool {
    let Some(rest) = name.strip_prefix(VOUCH_PREFIX) else { return false };
    let Some((pid, rand)) = rest.split_once('-') else { return false };
    pid.parse::<u32>().ok() == Some(app_pid) && hex64(rand)
}

/// Asks Evani.App's main process (`app_pid`) to vouch for `broker`. Err: why not, in plain words.
pub fn ask(name: &str, app_pid: u32, broker: u32, helper: u32, proof: &str, stop: &[HANDLE]) -> Result<(), String> {
    if !name_ok(name, app_pid) || !hex64(proof) {
        return Err("the broker didn't pass on Evani.App's proof".into());
    }
    let p = Pipe::open_client(name, 10_000).map_err(|e| format!("Evani.App couldn't be asked ({e})"))?;
    if p.server_pid().ok() != Some(app_pid) {
        return Err("another program answered for Evani.App".into());
    }
    p.write_all(line(&Ask { vouch: 1, broker, helper, proof: proof.to_string() }).as_bytes()).map_err(|e| e.to_string())?;
    let mut r = LineReader::new(4096);
    match r.next(&p, stop, 15_000) {
        Ok(Line::Text(t)) if serde_json::from_str::<Answer>(&t).map(|a| a.ok).unwrap_or(false) => Ok(()),
        Ok(Line::Text(_)) => Err("Evani.App didn't start this broker".into()),
        _ => Err("Evani.App didn't answer".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_proofs() {
        let r = "ab".repeat(32);
        assert!(name_ok(&format!("{VOUCH_PREFIX}42-{r}"), 42));
        assert!(!name_ok(&format!("{VOUCH_PREFIX}43-{r}"), 42), "another process's pipe");
        assert!(!name_ok(&format!(r"\\.\pipe\other-42-{r}"), 42));
        assert!(!name_ok(&format!("{VOUCH_PREFIX}42-short"), 42));
        assert!(hex64(&r) && !hex64(&r.to_uppercase()));
        assert_eq!(ask(&format!("{VOUCH_PREFIX}42-{r}"), 42, 1, 2, "nothex", &[]), Err("the broker didn't pass on Evani.App's proof".into()));
    }

    // A vouch pipe made by some other process (here: this test, while naming another process as Evani.App) is refused:
    // the server's process id is Windows' own word.
    #[test]
    fn a_pipe_made_by_another_process_is_refused() {
        let me = std::process::id();
        let r = "cd".repeat(32);
        let other = me.wrapping_add(4);
        let name = format!("{VOUCH_PREFIX}{other}-{r}");
        let user = crate::win::token::user_sid().unwrap();
        let server = Pipe::create_server(&name, &user).unwrap();
        let t = std::thread::spawn(move || {
            let _ = server.connect(&[], 5_000);
            std::thread::sleep(std::time::Duration::from_millis(500));
        });
        assert_eq!(ask(&name, other, 1, 2, &r, &[]), Err("another program answered for Evani.App".into()));
        t.join().unwrap();
    }
}
