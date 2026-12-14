// The IPC allow-list (DECISIONS.md A7, S2; PARITY gap 17). The bridge has no
// isolated world, so a script in the main page could name any channel. Here
// bridge_invoke and bridge_send accept only the channels the preload itself
// calls: the string literals in its invoke("...") and ipcRenderer.send("...")
// calls, read from the same preload text the shell injects. It is the rule
// health.ts's smoke test uses ("every channel the preload calls has a
// handler"), so the two always agree. Anything else is refused with an error,
// never forwarded to the sidecar, and logged once per channel.

use std::collections::HashSet;
use std::sync::Mutex;

pub struct Allowlist {
    invoke: HashSet<String>,
    send: HashSet<String>,
    /// Calls whose channel isn't a plain literal: the list can't see them.
    pub dynamic: usize,
    refused: Mutex<HashSet<String>>,
}

const QUOTES: [char; 3] = ['"', '\'', '`'];

/// The string literals passed first to `call` (e.g. `invoke(`), and how many
/// calls pass something else. Same as health.ts: /invoke\(\s*["'`]([^"'`]+)["'`]/.
fn literals(text: &str, call: &str) -> (HashSet<String>, usize) {
    let mut found = HashSet::new();
    let mut dynamic = 0;
    for (at, _) in text.match_indices(call) {
        let rest = text[at + call.len()..].trim_start();
        let Some(q) = rest.chars().next().filter(|c| QUOTES.contains(c)) else {
            // invoke() with no arguments, or a name in a variable.
            if !rest.starts_with(')') {
                dynamic += 1;
            }
            continue;
        };
        let body = &rest[q.len_utf8()..];
        match body.find(QUOTES) {
            Some(end) if end > 0 && !(q == '`' && body[..end].contains("${")) => {
                found.insert(body[..end].to_string());
            }
            _ => dynamic += 1,
        }
    }
    (found, dynamic)
}

impl Allowlist {
    pub fn from_preload(preload: &str) -> Allowlist {
        let (invoke, d1) = literals(preload, "invoke(");
        let (send, d2) = literals(preload, "ipcRenderer.send(");
        Allowlist { invoke, send, dynamic: d1 + d2, refused: Mutex::new(HashSet::new()) }
    }

    /// (invoke channels, send channels)
    pub fn counts(&self) -> (usize, usize) {
        (self.invoke.len(), self.send.len())
    }

    pub fn check_invoke(&self, channel: &str) -> Result<(), String> {
        if self.invoke.contains(channel) {
            return Ok(());
        }
        Err(self.refuse("invoke", channel))
    }

    pub fn check_send(&self, channel: &str) -> Result<(), String> {
        if self.send.contains(channel) {
            return Ok(());
        }
        Err(self.refuse("send", channel))
    }

    fn refuse(&self, how: &str, channel: &str) -> String {
        let shown: String = channel.chars().take(120).collect();
        // Once per channel; a page naming endless channels can't grow the set past this.
        let mut refused = self.refused.lock().unwrap();
        if refused.len() < 500 && refused.insert(format!("{how} {shown}")) {
            eprintln!("[shell] refused IPC {how} on {shown:?}: not a channel the preload calls");
        }
        format!("Not allowed: {shown:?} isn't a channel Evani.App's preload uses.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PRELOAD: &str = r#"
      const api = {
        getState: () => electron.ipcRenderer.invoke("state:get"),
        add: (p) => electron.ipcRenderer.invoke( 'projects:add', p),
        tpl: () => electron.ipcRenderer.invoke(`files:list`),
        bad: (c) => electron.ipcRenderer.invoke(c),
        badTpl: (x) => electron.ipcRenderer.invoke(`dyn:${x}`),
        ready: () => electron.ipcRenderer.send("app:rendererReady"),
        err: (k, m) => electron.ipcRenderer.send("app:rendererError", k, m),
        on: (fn) => electron.ipcRenderer.on("state:changed", fn)
      }"#;

    #[test]
    fn reads_the_preloads_channels() {
        let a = Allowlist::from_preload(PRELOAD);
        assert_eq!(a.counts(), (3, 2));
        assert_eq!(a.dynamic, 2, "a variable and a template with ${{}}");
        for ok in ["state:get", "projects:add", "files:list"] {
            assert!(a.check_invoke(ok).is_ok(), "{ok}");
        }
        assert!(a.check_send("app:rendererReady").is_ok());
        assert!(a.check_send("app:rendererError").is_ok());
    }

    #[test]
    fn refuses_everything_else() {
        let a = Allowlist::from_preload(PRELOAD);
        // Not called by the preload, only listened to, sent the other way, a variable's name.
        for no in ["not:a:channel", "state:changed", "app:rendererReady", "c", "dyn:", "", "STATE:GET", "state:get "] {
            let e = a.check_invoke(no).unwrap_err();
            assert!(e.starts_with("Not allowed"), "{e}");
        }
        assert!(a.check_send("state:get").is_err(), "an invoke channel is not a send channel");
        assert!(a.check_send("not:a:channel").is_err());
        // Logged once per channel, refused every time.
        assert!(a.check_invoke("not:a:channel").is_err());
        assert_eq!(a.refused.lock().unwrap().iter().filter(|c| c.as_str() == "invoke not:a:channel").count(), 1);
    }

    #[test]
    fn model_settings_channels_are_literal_and_unknown_channels_stay_refused() {
        let a = Allowlist::from_preload(include_str!("../../../src/preload/index.ts"));
        for channel in ["models:groups", "models:refreshGroup", "models:toggle", "models:toggleProvider", "models:setMode", "models:setDefaultOrchestrator"] {
            assert!(a.check_invoke(channel).is_ok(), "{channel}");
        }
        assert!(a.check_invoke("models:anyUnknownSetting").is_err());
    }

    #[test]
    fn the_real_preload() {
        // The build the shell loads, when it's there (rust-shell/.tmp-build/out).
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.tmp-build/out/preload/index.js");
        let Ok(text) = std::fs::read_to_string(&p) else { return };
        let a = Allowlist::from_preload(&text);
        let (inv, snd) = a.counts();
        assert!(inv > 400 && snd >= 3, "{inv} invoke, {snd} send");
        // The only non-literal call is the wrapper's own `ipcRenderer.invoke(channel, ...args)`.
        assert!(a.dynamic <= 1, "every channel is a literal (the wrapper's own call aside): {} not literal", a.dynamic);
        assert!(a.check_invoke("state:get").is_ok() && a.check_send("app:rendererReady").is_ok());
    }
}
