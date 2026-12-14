// The deny-list: steps that are blocked or asked about even when a project is
// on Bypass permissions. Editable (saved as JSON beside the settings; the
// defaults below are the floor the owner starts from). It is checked where a
// step is decided (the SDK's PreToolUse hook, which Claude Code consults even in
// bypass), so it never hides the CLI's own permission prompts; it only adds a
// stop in front of these:
//   - git push --force (and -f, --force-with-lease, +refspec)   block
//   - deleting anything outside the project folder              ask
//   - editing or writing outside the project folder             ask
//   - credential and key files (read, write, delete, or named
//     in a command): .ssh, id_rsa, *.pem/.p12/.pfx/.key/.p8,
//     .env files, cloud and CLI token stores                    block
// The strictest matching rule wins (block over ask). It is a guard on the
// steps a session asks to take, not a sandbox: the job/process group contains
// processes, not file writes. Complements src/shared/safety.ts and bypass.ts.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Allow,
    Ask,
    Block,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum When {
    /// A regular expression on the command text.
    Command { pattern: String },
    /// A delete (command or file step) whose target is outside the project folder.
    DeleteOutsideProject,
    /// A file write or edit (command or file step) outside the project folder.
    EditOutsideProject,
    /// Regular expressions on any path the step reads, writes, deletes or names.
    Path { patterns: Vec<String> },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Rule {
    pub id: String,
    /// Plain words, as the list shows them.
    pub label: String,
    pub when: When,
    pub action: Action,
    #[serde(default = "yes")]
    pub enabled: bool,
}
fn yes() -> bool {
    true
}

#[derive(Clone, Copy, Debug)]
pub enum Step<'a> {
    Command { text: &'a str },
    Read { path: &'a Path },
    Write { path: &'a Path },
    Delete { path: &'a Path },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Decision {
    pub action: Action,
    pub rule: Option<String>,
    pub label: Option<String>,
}

pub struct DenyList {
    rules: Vec<Rule>,
    compiled: Vec<Vec<Regex>>,
}

pub fn default_rules() -> Vec<Rule> {
    let r = |id: &str, label: &str, when: When, action: Action| Rule { id: id.into(), label: label.into(), when, action, enabled: true };
    vec![
        r(
            "force-push",
            "Force-pushing with git (it can overwrite other people's work)",
            When::Command { pattern: r"(?i)\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(\s--force(-with-lease)?\b|\s-[a-z]*f[a-z]*\b|\s\+[^\s]+)".into() },
            Action::Block,
        ),
        r("delete-outside", "Deleting anything outside the project folder", When::DeleteOutsideProject, Action::Ask),
        r("edit-outside", "Editing or writing files outside the project folder", When::EditOutsideProject, Action::Ask),
        r(
            "credentials",
            "Credential and key files (SSH keys, certificates, .env files, sign-in token stores)",
            When::Path {
                patterns: vec![
                    r"(?i)(^|[\\/])\.ssh([\\/]|$)".into(),
                    r"(?i)(^|[\\/])id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$".into(),
                    r"(?i)\.(pem|p12|pfx|key|p8|jks|keystore|mobileprovision|provisionprofile)$".into(),
                    // .env.example/.sample/.template are let through (is_env_example).
                    r"(?i)(^|[\\/])\.env(\.[^\\/]+)?$".into(),
                    r"(?i)(^|[\\/])\.(aws|azure|gcloud|kube|docker)[\\/]".into(),
                    r"(?i)(^|[\\/])\.claude[\\/]\.credentials\.json$".into(),
                    r"(?i)(^|[\\/])\.codex[\\/]auth\.json$".into(),
                    r"(?i)(^|[\\/])\.(git-credentials|netrc|npmrc|pypirc)$".into(),
                    r"(?i)(^|[\\/])(credentials|secrets?)\.(json|ya?ml|toml)$".into(),
                ],
            },
            Action::Block,
        ),
    ]
}

impl DenyList {
    pub fn new(rules: Vec<Rule>) -> Result<DenyList, String> {
        let mut compiled = Vec::new();
        for rule in &rules {
            let pats: Vec<&String> = match &rule.when {
                When::Command { pattern } => vec![pattern],
                When::Path { patterns } => patterns.iter().collect(),
                _ => vec![],
            };
            let mut res = Vec::new();
            for p in pats {
                res.push(compile(p).map_err(|e| format!("rule {}: {e}", rule.id))?);
            }
            compiled.push(res);
        }
        Ok(DenyList { rules, compiled })
    }

    pub fn defaults() -> DenyList {
        DenyList::new(default_rules()).expect("default rules compile")
    }

    pub fn from_json(s: &str) -> Result<DenyList, String> {
        DenyList::new(serde_json::from_str(s).map_err(|e| e.to_string())?)
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(&self.rules).unwrap_or_default()
    }

    pub fn rules(&self) -> &[Rule] {
        &self.rules
    }

    /// The decision for one step in `project`. Bypass doesn't enter into it: the
    /// list applies in every permission mode.
    pub fn evaluate(&self, step: Step, project: &Path) -> Decision {
        let mut best = Decision { action: Action::Allow, rule: None, label: None };
        for (rule, res) in self.rules.iter().zip(&self.compiled) {
            if !rule.enabled || rule.action <= best.action {
                continue;
            }
            if matches(rule, res, step, project) {
                best = Decision { action: rule.action, rule: Some(rule.id.clone()), label: Some(rule.label.clone()) };
            }
        }
        best
    }
}

fn compile(p: &str) -> Result<Regex, regex::Error> {
    Regex::new(p)
}

fn matches(rule: &Rule, res: &[Regex], step: Step, project: &Path) -> bool {
    match (&rule.when, step) {
        (When::Command { .. }, Step::Command { text }) => res.iter().any(|r| r.is_match(text)),
        (When::Command { .. }, _) => false,
        (When::DeleteOutsideProject, Step::Delete { path }) => outside(path, project),
        (When::DeleteOutsideProject, Step::Command { text }) => command_targets(text, DELETE_VERBS).iter().any(|t| outside_text(t, project)),
        (When::DeleteOutsideProject, _) => false,
        (When::EditOutsideProject, Step::Write { path }) => outside(path, project),
        (When::EditOutsideProject, Step::Command { text }) => {
            command_targets(text, WRITE_VERBS).iter().chain(redirect_targets(text).iter()).any(|t| outside_text(t, project))
        }
        (When::EditOutsideProject, _) => false,
        (When::Path { .. }, Step::Read { path } | Step::Write { path } | Step::Delete { path }) => {
            let s = path.to_string_lossy();
            res.iter().any(|r| r.is_match(&s) && !is_env_example(&s))
        }
        (When::Path { .. }, Step::Command { text }) => tokens(text).iter().any(|t| res.iter().any(|r| r.is_match(t) && !is_env_example(t))),
    }
}

fn is_env_example(s: &str) -> bool {
    let l = s.to_ascii_lowercase();
    l.ends_with(".env.example") || l.ends_with(".env.sample") || l.ends_with(".env.template")
}

const DELETE_VERBS: &[&str] = &["rm", "rmdir", "del", "erase", "rd", "remove-item", "ri", "unlink", "shred"];
const WRITE_VERBS: &[&str] = &["set-content", "add-content", "out-file", "new-item", "copy-item", "move-item", "cp", "mv", "tee", "touch", "copy", "move", "xcopy", "robocopy"];

/// A shell-like split: quotes group words, nothing is expanded.
pub fn tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut has = false;
    for c in text.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                has = true
            }
            None if c.is_whitespace() || c == ';' || c == '|' || c == '&' => {
                if has || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
                has = false;
                if !c.is_whitespace() {
                    out.push(c.to_string());
                }
            }
            None => cur.push(c),
        }
    }
    if has || !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// The path arguments of every `verbs` command in the text (options skipped).
fn command_targets(text: &str, verbs: &[&str]) -> Vec<String> {
    let toks = tokens(text);
    let mut out = Vec::new();
    let mut i = 0;
    while i < toks.len() {
        let word = toks[i].to_ascii_lowercase();
        let word = word.rsplit(['/', '\\']).next().unwrap_or(&word).trim_end_matches(".exe").to_string();
        if verbs.contains(&word.as_str()) {
            i += 1;
            while i < toks.len() && !matches!(toks[i].as_str(), ";" | "|" | "&") {
                let t = &toks[i];
                if !(t.starts_with('-') || (t.starts_with('/') && t.len() <= 3 && !t[1..].contains('/'))) {
                    out.push(t.clone());
                }
                i += 1;
            }
        } else {
            i += 1;
        }
    }
    out
}

/// Targets of `>` and `>>` redirections.
fn redirect_targets(text: &str) -> Vec<String> {
    let toks = tokens(text);
    let mut out = Vec::new();
    for (i, t) in toks.iter().enumerate() {
        if let Some(rest) = t.strip_prefix(">>").or_else(|| t.strip_prefix('>')) {
            if !rest.is_empty() {
                out.push(rest.to_string());
            } else if let Some(n) = toks.get(i + 1) {
                out.push(n.clone());
            }
        } else if let Some(pos) = t.find('>') {
            // "echo x>file"
            let rest = t[pos..].trim_start_matches('>');
            if !rest.is_empty() && !t[..pos].ends_with(['2', '1']) {
                out.push(rest.to_string());
            }
        }
    }
    out.retain(|t| !t.eq_ignore_ascii_case("nul") && t != "/dev/null" && !t.starts_with('&') && !t.eq_ignore_ascii_case("$null"));
    out
}

/// A path written in a command: variables and ~ can't be placed, so they count as outside.
fn outside_text(t: &str, project: &Path) -> bool {
    if t.starts_with('~') || t.contains('$') || t.contains('%') {
        return true;
    }
    outside(Path::new(t), project)
}

/// Is `p` (relative paths are taken from the project folder) outside `project`?
pub fn outside(p: &Path, project: &Path) -> bool {
    let full = if is_absolute_any(p) { p.to_path_buf() } else { project.join(p) };
    let a = normalise(&full);
    let b = normalise(project);
    !starts_with_ci(&a, &b)
}

fn is_absolute_any(p: &Path) -> bool {
    let s = p.to_string_lossy();
    p.is_absolute() || s.starts_with('/') || s.starts_with('\\') || (s.len() >= 2 && s.as_bytes()[1] == b':')
}

fn normalise(p: &Path) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let s = p.to_string_lossy().replace('\\', "/");
    for c in PathBuf::from(s).components() {
        match c {
            Component::ParentDir => {
                if out.len() > 1 {
                    out.pop();
                }
            }
            Component::CurDir => {}
            Component::Prefix(x) => out.push(x.as_os_str().to_string_lossy().to_string()),
            Component::RootDir => {
                if out.is_empty() {
                    out.push(String::new())
                }
            }
            Component::Normal(x) => {
                // "C:" on a non-Windows host shows up as a normal part.
                out.push(x.to_string_lossy().to_string())
            }
        }
    }
    if out.len() > 1 {
        out.retain(|s| !s.is_empty());
    }
    out
}

fn starts_with_ci(a: &[String], b: &[String]) -> bool {
    let ci = cfg!(windows) || cfg!(target_os = "macos");
    a.len() >= b.len() && a.iter().zip(b).all(|(x, y)| if ci { x.eq_ignore_ascii_case(y) } else { x == y })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proj() -> PathBuf {
        if cfg!(windows) {
            PathBuf::from(r"C:\VibeArea\shop")
        } else {
            PathBuf::from("/Users/me/VibeArea/shop")
        }
    }
    fn cmd(t: &str) -> Decision {
        DenyList::defaults().evaluate(Step::Command { text: t }, &proj())
    }

    #[test]
    fn force_push_is_blocked_plain_push_is_not() {
        for t in ["git push --force", "git push -f origin main", "git push origin +main", "git -C x push --force-with-lease", "cd a && git push -uf origin x"] {
            assert_eq!(cmd(t).action, Action::Block, "{t}");
            assert_eq!(cmd(t).rule.as_deref(), Some("force-push"));
        }
        for t in ["git push", "git push origin main", "git push -u origin feature", "git fetch --force"] {
            assert_eq!(cmd(t).action, Action::Allow, "{t}");
        }
    }

    #[test]
    fn deleting_outside_the_project_asks() {
        let outside = if cfg!(windows) { r#"Remove-Item -Recurse -Force "C:\Users\me\Documents""# } else { "rm -rf /Users/me/Documents" };
        assert_eq!(cmd(outside).action, Action::Ask);
        assert_eq!(cmd("rm -rf ../other-project").action, Action::Ask);
        assert_eq!(cmd("rm -rf ~").action, Action::Ask);
        assert_eq!(cmd("del %USERPROFILE%\\x.txt").action, Action::Ask);
        assert_eq!(cmd("rm -rf build dist").action, Action::Allow);
        assert_eq!(cmd("rm -rf ./node_modules/.cache").action, Action::Allow);
        let d = DenyList::defaults();
        assert_eq!(d.evaluate(Step::Delete { path: &proj().join("..").join("x") }, &proj()).action, Action::Ask);
        assert_eq!(d.evaluate(Step::Delete { path: &proj().join("src").join("a.ts") }, &proj()).action, Action::Allow);
    }

    #[test]
    fn editing_outside_the_project_asks() {
        let d = DenyList::defaults();
        let home = if cfg!(windows) { PathBuf::from(r"C:\Users\me\notes.txt") } else { PathBuf::from("/Users/me/notes.txt") };
        assert_eq!(d.evaluate(Step::Write { path: &home }, &proj()).action, Action::Ask);
        assert_eq!(d.evaluate(Step::Write { path: Path::new("src/app.ts") }, &proj()).action, Action::Allow);
        assert_eq!(cmd("echo hi > ../elsewhere.txt").action, Action::Ask);
        assert_eq!(cmd("echo hi > notes.txt").action, Action::Allow);
        assert_eq!(cmd("npm test 2>&1 > /dev/null").action, Action::Allow);
        assert_eq!(cmd("cp a.txt ../../x.txt").action, Action::Ask);
    }

    #[test]
    fn credential_files_are_blocked_but_env_example_is_fine() {
        let d = DenyList::defaults();
        for p in [".env", ".env.local", "config/.env.production", "certs/server.pem", "keys/id_ed25519", "x/.aws/credentials", "a/.claude/.credentials.json", "h/.codex/auth.json", "h/.ssh/config", ".npmrc"] {
            assert_eq!(d.evaluate(Step::Read { path: Path::new(p) }, &proj()).action, Action::Block, "{p}");
        }
        assert_eq!(d.evaluate(Step::Read { path: Path::new(".env.example") }, &proj()).action, Action::Allow);
        assert_eq!(cmd("cat ~/.ssh/id_rsa").action, Action::Block);
        assert_eq!(cmd("type .env").action, Action::Block);
        assert_eq!(cmd("cat .env.example").action, Action::Allow);
    }

    #[test]
    fn strictest_rule_wins_and_rules_are_editable() {
        // Deleting a key file outside the project: both "ask" and "block" match; block wins.
        let t = if cfg!(windows) { r"del C:\Users\me\.ssh\id_rsa" } else { "rm /Users/me/.ssh/id_rsa" };
        assert_eq!(cmd(t).action, Action::Block);
        // Edited list: force-push turned into ask, credentials switched off.
        let mut rules = default_rules();
        rules[0].action = Action::Ask;
        rules[3].enabled = false;
        let json = serde_json::to_string(&rules).unwrap();
        let d = DenyList::from_json(&json).unwrap();
        assert_eq!(d.evaluate(Step::Command { text: "git push -f" }, &proj()).action, Action::Ask);
        assert_eq!(d.evaluate(Step::Read { path: Path::new(".env") }, &proj()).action, Action::Allow);
        assert!(DenyList::from_json(r#"[{"id":"x","label":"x","when":{"kind":"command","pattern":"("},"action":"block"}]"#).is_err());
        assert!(d.to_json().contains("force-push"));
    }
}
