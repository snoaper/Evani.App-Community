// The deny list (src/shared/adminDenyList.json, the one list Evani.App reads too: src/shared/adminPrompts.ts).
// The helper checks every command itself before it runs one, so a request that got past Evani.App's own check
// (or one sent by anything else that reached the broker) is still refused. A command is read lower-cased, with
// PowerShell's backtick and cmd's caret escapes removed and spaces collapsed, the same as normalizeCommand.

use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use std::sync::OnceLock;

const LIST: &str = include_str!("../../../src/shared/adminDenyList.json");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Refuse,
    WindowsPrompt,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Denial {
    pub action: Action,
    pub rule: String,
    pub why: String,
}

/// A rule's script files (S5): a command naming a file with one of these extensions anywhere but under one of the
/// system's own folders matches it.
#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScriptFiles {
    pub extensions: Vec<String>,
    pub safe_folders: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRule {
    id: String,
    action: String,
    why: String,
    patterns: Vec<String>,
    #[serde(default)]
    script_files: Option<ScriptFiles>,
}
#[derive(Deserialize)]
struct RawList {
    rules: Vec<RawRule>,
}

struct Rule {
    id: String,
    action: Action,
    why: String,
    patterns: Vec<Regex>,
    script_files: Option<ScriptFiles>,
}

// What may follow a script file's extension: the end of its name.
const NAME_END: [char; 12] = [' ', '"', '\'', ';', '|', '&', ')', ',', '>', '<', '}', ']'];
// What may stand before an unquoted path: where it starts.
const PATH_START: [char; 11] = [' ', '"', '\'', '(', '=', ';', '|', '&', ',', '>', '<'];

/// Where the path ending just before `dot` starts: after its opening quote when it is inside quotes, else after the
/// last space or shell character. The same as adminPrompts.ts pathStartOf.
pub fn path_start(text: &str, dot: usize) -> usize {
    let (mut dq, mut sq, mut open) = (false, false, 0usize);
    for (i, c) in text[..dot].char_indices() {
        if c == '"' && !sq {
            dq = !dq;
            open = i + 1;
        } else if c == '\'' && !dq {
            sq = !sq;
            open = i + 1;
        }
    }
    if dq || sq {
        return open;
    }
    text[..dot].rfind(|c: char| PATH_START.contains(&c)).map(|i| i + 1).unwrap_or(0)
}

fn drive_root(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\'
}

/// R4: a script path read the way Windows reads it, before it is compared with the safe folders. Lower-cased text in, a
/// path out: "/" read as "\", the \\?\ and \??\ forms of a drive path opened, repeated separators and "." dropped, ".."
/// applied, and a name's trailing dots and spaces dropped (Windows drops them too). None when the text can't be read
/// that way: a path on another machine or a device (UNC, rooted without a drive), a ".." above the top, a name made of
/// only dots. The same as adminPrompts.ts canonicalScriptPath (tests/fixtures/admin-deny-cases.json is read by both).
pub fn canonical_script_path(path: &str) -> Option<String> {
    let mut s = path.replace('/', "\\");
    for pre in ["\\\\?\\", "\\\\.\\", "\\??\\"] {
        if let Some(rest) = s.strip_prefix(pre) {
            if drive_root(rest) {
                s = rest.to_string();
                break;
            }
        }
    }
    if s.starts_with('\\') {
        return None;
    }
    let mut out: Vec<&str> = Vec::new();
    for seg in s.split('\\') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            out.pop()?;
            continue;
        }
        let name = seg.trim_end_matches(['.', ' ']);
        if name.is_empty() {
            return None;
        }
        out.push(name);
    }
    Some(out.join("\\"))
}

/// What can't be read from the text once a path starts in a safe folder: variables, streams, wildcards, 8.3 short names.
fn unreadable_rest(rest: &str) -> bool {
    let b = rest.as_bytes();
    rest.chars().any(|c| "$%:*?<>|".contains(c)) || b.windows(2).any(|w| w[0] == b'~' && w[1].is_ascii_digit())
}

/// Where a path really is on this PC (links, junctions and short names followed), lower-cased without a \\?\ prefix; a
/// file that doesn't exist yet is resolved through its nearest folder that does. None: not a drive path. Some(""):
/// it can't be told (never "safe"). src/main/adminRealPath.ts does the same on Evani.App's side.
pub fn real_path(canon: &str) -> Option<String> {
    if !drive_root(canon) {
        return None;
    }
    let mut rest: Vec<String> = Vec::new();
    let mut cur = std::path::PathBuf::from(canon);
    for _ in 0..64 {
        match std::fs::canonicalize(&cur) {
            Ok(p) => {
                let s = p.to_string_lossy().to_string();
                let s = match s.strip_prefix("\\\\?\\") {
                    Some(r) if drive_root(r) => r.to_string(),
                    _ => s,
                };
                rest.reverse();
                let mut all = vec![s];
                all.extend(rest);
                return Some(all.join("\\").to_lowercase());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.raw_os_error() == Some(267) => {
                let Some(name) = cur.file_name().map(|n| n.to_string_lossy().to_string()) else { return Some(String::new()) };
                let Some(up) = cur.parent().map(|p| p.to_path_buf()) else { return Some(String::new()) };
                rest.push(name);
                cur = up;
            }
            Err(_) => return Some(String::new()),
        }
    }
    Some(String::new())
}

/// A RealPath resolver: see real_path.
pub type RealPath<'a> = Option<&'a dyn Fn(&str) -> Option<String>>;

/// Whether a script path is inside a system folder: by its text read whole, and, given a resolver, by where it really
/// is. The same as adminPrompts.ts scriptPathIsSafe.
pub fn script_path_is_safe(path: &str, sf: &ScriptFiles, real: RealPath) -> bool {
    let Some(canon) = canonical_script_path(path) else { return false };
    if !sf.safe_folders.iter().any(|f| canon.starts_with(f.as_str()) && canon.len() > f.len() && !unreadable_rest(&canon[f.len()..])) {
        return false;
    }
    let Some(real) = real else { return true };
    if !drive_root(&canon) {
        return true;
    }
    match real(&canon) {
        None => true,
        Some(r) if r.is_empty() => false,
        Some(r) => sf.safe_folders.iter().any(|f| {
            if r.starts_with(f.as_str()) {
                return true;
            }
            let rf = if drive_root(f) { real(&f[..f.len() - 1]) } else { None };
            rf.is_some_and(|rf| !rf.is_empty() && r.starts_with(&format!("{rf}\\")))
        }),
    }
}

/// Whether a (normalized) command names a script file outside the system's own folders (S5). The same as
/// adminPrompts.ts unsafeScriptOf.
pub fn unsafe_script(text: &str, sf: &ScriptFiles, real: RealPath) -> Option<String> {
    let mut from = 0;
    while let Some(off) = text[from..].find('.') {
        let dot = from + off;
        from = dot + 1;
        let rest = &text[dot + 1..];
        let len = rest.find(|c: char| !c.is_ascii_alphanumeric()).unwrap_or(rest.len());
        let ext = &rest[..len];
        if ext.is_empty() || !sf.extensions.iter().any(|e| e == ext) {
            continue;
        }
        match rest[len..].chars().next() {
            None => {}
            Some(c) if NAME_END.contains(&c) => {}
            _ => continue,
        }
        let path = &text[path_start(text, dot)..dot + 1 + len];
        if !script_path_is_safe(path, sf, real) {
            return Some(path.to_string());
        }
    }
    None
}

fn rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        let raw: RawList = serde_json::from_str(LIST).expect("the deny list is valid JSON");
        raw.rules
            .into_iter()
            .map(|r| Rule {
                patterns: r
                    .patterns
                    .iter()
                    .map(|p| RegexBuilder::new(p).case_insensitive(true).build().unwrap_or_else(|e| panic!("deny list rule {}: {e}", r.id)))
                    .collect(),
                action: if r.action == "windows-prompt" { Action::WindowsPrompt } else { Action::Refuse },
                script_files: r.script_files.map(|s| ScriptFiles {
                    extensions: s.extensions.iter().map(|e| e.to_lowercase()).collect(),
                    safe_folders: s.safe_folders.iter().map(|f| f.to_lowercase()).collect(),
                }),
                id: r.id,
                why: r.why,
            })
            .collect()
    })
}

/// The command as the list reads it.
pub fn normalize(text: &str) -> String {
    let lower: String = text.to_lowercase().chars().filter(|c| *c != '`' && *c != '^').collect();
    lower.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn path_forms(p: &str) -> Vec<String> {
    let n = normalize(p);
    let n = n.trim_end_matches(['\\', '/']).to_string();
    if n.chars().count() < 4 {
        return vec![];
    }
    let a = n.replace('/', "\\");
    let b = n.replace('\\', "/");
    if a == b {
        vec![a]
    } else {
        vec![a, b]
    }
}

/// The folder named as a whole: followed by the end, a separator, a quote or a shell character, never by more of a
/// longer name (C:\...\Evani.App is not C:\...\Evani.App-dev). The same as adminPrompts.ts namesFolder.
pub fn names_folder(text: &str, form: &str) -> bool {
    if form.is_empty() {
        return false;
    }
    let mut from = 0;
    while let Some(i) = text[from..].find(form) {
        let end = from + i + form.len();
        match text[end..].chars().next() {
            None => return true,
            Some(c) if matches!(c, '\\' | '/' | ' ' | '"' | '\'' | '`' | ';' | ',' | '|' | '&' | ')' | '>' | '<' | '*') => return true,
            _ => {}
        }
        from += i + text[from + i..].chars().next().map(char::len_utf8).unwrap_or(1);
    }
    false
}

/// What the list says about a command: None (it may run), or the first matching rule (a refuse rule wins).
/// `own`: Evani.App's own folders on this PC (its install, the admin log), refused however they are named.
pub fn check(command: &str, own: &[String]) -> Option<Denial> {
    check_with(command, own, Some(&real_path))
}

/// `check` with the resolver given (None: the text alone, as the shared cases' TypeScript side reads it).
pub fn check_with(command: &str, own: &[String], real: RealPath) -> Option<Denial> {
    let text = normalize(command);
    let mut prompt: Option<Denial> = None;
    for r in rules() {
        let hit = r.patterns.iter().any(|re| re.is_match(&text)) || r.script_files.as_ref().is_some_and(|sf| unsafe_script(&text, sf, real).is_some());
        if !hit {
            continue;
        }
        let d = Denial { action: r.action, rule: r.id.clone(), why: r.why.clone() };
        if r.action == Action::Refuse {
            return Some(d);
        }
        if prompt.is_none() {
            prompt = Some(d);
        }
    }
    for f in own {
        if path_forms(f).iter().any(|form| names_folder(&text, form)) {
            return Some(Denial { action: Action::Refuse, rule: "evani-own".into(), why: "it touches Evani.App's own programs, data or admin log".into() });
        }
    }
    prompt
}

pub fn rule_ids() -> Vec<String> {
    rules().iter().map(|r| r.id.clone()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // The cases Evani.App's own tests use too (tests/fixtures/admin-deny-cases.json): both read the list the same way.
    #[derive(Deserialize)]
    struct Case {
        command: String,
        expect: Option<String>,
    }

    #[test]
    fn shared_cases_match_the_app() {
        let text = include_str!("../../../tests/fixtures/admin-deny-cases.json");
        let cases: Vec<Case> = serde_json::from_str(text).unwrap();
        assert!(cases.len() > 30);
        for c in cases {
            let got = check(&c.command, &[]).map(|d| format!("{}:{}", if d.action == Action::Refuse { "refuse" } else { "windows-prompt" }, d.rule));
            assert_eq!(got, c.expect, "{}", c.command);
        }
    }

    #[test]
    fn own_folders_are_refused_in_either_slash() {
        let own = vec![r"C:\Users\x\AppData\Local\Programs\Evani Thing".to_string()];
        assert_eq!(check(r"Remove-Item 'c:/users/x/appdata/local/programs/evani thing/bin' -Recurse", &own).map(|d| d.rule), Some("evani-own".into()));
        assert_eq!(check("Get-Date", &own), None);
        // A longer name that only starts the same is another folder.
        assert_eq!(check(r"dir C:\Users\x\AppData\Local\Programs\Evani Thing-dev\work", &own), None);
        assert_eq!(check(r"dir 'C:\Users\x\AppData\Local\Programs\Evani Thing'", &own).map(|d| d.rule), Some("evani-own".into()));
    }

    #[test]
    fn script_paths_start_at_their_quote_or_word() {
        let t = normalize(r#"& "C:\Program Files\X y\run me.cmd" /s; .\a.ps1"#);
        let dot = t.find(".cmd").unwrap();
        assert_eq!(&t[path_start(&t, dot)..dot], r"c:\program files\x y\run me");
        let dot = t.find(".ps1").unwrap();
        assert_eq!(&t[path_start(&t, dot)..dot], r".\a");
        let sf = ScriptFiles { extensions: vec!["ps1".into(), "cmd".into(), "js".into()], safe_folders: vec![r"c:\program files\".into()] };
        assert_eq!(unsafe_script(&t, &sf, None).as_deref(), Some(r".\a.ps1"));
        assert_eq!(unsafe_script(&normalize(r"& 'C:\Program Files\X\setup.cmd'"), &sf, None), None);
        assert_eq!(unsafe_script(&normalize("Get-Content package.json"), &sf, None), None, ".json isn't .js");
    }

    #[test]
    fn shared_cases_read_the_same_by_text_alone() {
        // Without the file system the answer is the text's: what Evani.App's TypeScript reads in its own shared-case test.
        let text = include_str!("../../../tests/fixtures/admin-deny-cases.json");
        let cases: Vec<Case> = serde_json::from_str(text).unwrap();
        for c in cases {
            let got = check_with(&c.command, &[], None).map(|d| format!("{}:{}", if d.action == Action::Refuse { "refuse" } else { "windows-prompt" }, d.rule));
            assert_eq!(got, c.expect, "{}", c.command);
        }
    }

    #[test]
    fn script_paths_are_read_whole() {
        let c = |p: &str| canonical_script_path(&normalize(p));
        assert_eq!(c(r"C:\Program Files\..\Users\x\a.ps1").as_deref(), Some(r"c:\users\x\a.ps1"));
        assert_eq!(c("C:/Windows/System32/../../Users/x/a.cmd").as_deref(), Some(r"c:\users\x\a.cmd"));
        assert_eq!(c(r"C:\Program Files\.\Demo\\a.cmd").as_deref(), Some(r"c:\program files\demo\a.cmd"));
        assert_eq!(c(r"\\?\C:\Program Files\Demo\a.cmd").as_deref(), Some(r"c:\program files\demo\a.cmd"));
        assert_eq!(c(r"C:\Program Files.\Demo\a.cmd").as_deref(), Some(r"c:\program files\demo\a.cmd"), "Windows drops a trailing dot");
        assert_eq!(c(r"\\?\UNC\server\share\a.cmd"), None);
        assert_eq!(c(r"\\server\share\a.cmd"), None);
        assert_eq!(c(r"C:\Program Files\...\a.cmd"), None);
        assert_eq!(c(r"..\a.cmd"), None);
        let sf = ScriptFiles { extensions: vec!["cmd".into()], safe_folders: vec![r"c:\program files\".into(), r"%programfiles%\".into()] };
        let safe = |p: &str| script_path_is_safe(&normalize(p), &sf, None);
        assert!(safe(r"C:\Program Files\Demo\..\Other\a.cmd"));
        assert!(!safe(r"C:\Program Files\..\Users\a.cmd"));
        assert!(!safe(r"C:\Progra~1\a.cmd"), "a short name can't be read from the text");
        assert!(!safe(r"C:\Program Files\$d\a.cmd"));
        assert!(!safe(r"C:\Program Files\a.cmd:evil"));
        assert!(!safe(r"%programfiles%\..\Users\a.cmd"));
        assert!(safe(r"%programfiles%\x\..\a.cmd"));
    }

    // A junction inside a safe folder that leads out of it (R4): the text says "inside", the file system says "outside".
    #[cfg(windows)]
    #[test]
    fn a_junction_that_leads_out_of_a_safe_folder_is_found() {
        use std::os::windows::process::CommandExt;
        // The temp folder under its long names (the text of a short-named path never starts in the safe folder).
        let tmp = real_path(&std::env::temp_dir().to_string_lossy()).unwrap();
        let base = std::path::PathBuf::from(tmp).join(format!("evani-admin-r4-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (safe, out) = (base.join("Safe"), base.join("Outside"));
        std::fs::create_dir_all(&safe).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("x.cmd"), "echo hi\r\n").unwrap();
        std::fs::write(safe.join("ok.cmd"), "echo hi\r\n").unwrap();
        let link = safe.join("link");
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(&out).creation_flags(0x0800_0000).output().unwrap();
        assert!(made.status.success(), "mklink /J: {}", String::from_utf8_lossy(&made.stdout));
        let safe_real = real_path(&safe.to_string_lossy().to_lowercase()).unwrap();
        let sf = ScriptFiles { extensions: vec!["cmd".into()], safe_folders: vec![format!("{safe_real}\\")] };
        let unsafe_of = |p: &std::path::Path| unsafe_script(&normalize(&format!("& '{}'", p.display())), &sf, Some(&real_path));
        assert_eq!(unsafe_of(&safe.join("ok.cmd")), None, "a real file inside stays safe");
        assert!(unsafe_of(&link.join("x.cmd")).is_some(), "through the junction it leaves the folder");
        assert!(unsafe_of(&link.join("later.cmd")).is_some(), "a file not made yet under the junction too");
        assert_eq!(unsafe_of(&safe.join("new").join("later.cmd")), None, "not made yet under a real folder: as the text says");
        // The text alone can't see the junction: this is why both sides ask the file system.
        assert_eq!(unsafe_script(&normalize(&format!("& '{}'", link.join("x.cmd").display())), &sf, None), None);
        // The junction's own removal never touches what it points to.
        let _ = std::process::Command::new("cmd").args(["/C", "rmdir"]).arg(&link).creation_flags(0x0800_0000).output();
        assert!(out.join("x.cmd").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn escapes_do_not_hide_a_name() {
        assert_eq!(check("bc^dedit /set testsigning on", &[]).map(|d| d.rule), Some("boot".into()));
        assert_eq!(check("Set-Mp`Preference -DisableRealtimeMonitoring $true", &[]).map(|d| d.rule), Some("defender".into()));
    }
}
