// What Evani.App, the broker and the helper say to each other: one JSON object per line.
//
//   Evani.App's main process -> broker (its stdin):   start, run, firewall, firewall-remove, note-refusal, switch-off, stop
//   broker -> helper (the session's pipe):             run, firewall, firewall-remove, note-refusal, switch-off, bye
//   helper -> broker -> Evani.App (stdout):            started, failed, result
//   broker -> Evani.App:                               ready, failed, ended
//
// The helper's first line is its hello (the session secret and its process id); the broker answers welcome, which
// carries what Evani.App put in its start: the proof and the vouch pipe (S2), the expected SHA-256s and whether to
// copy the helper into its protected folder (S1), and why it starts (the owner's switch, or a job: S6). The helper
// then makes its own checks and says started, or failed and ends.
// No other verbs exist: there is no "run anything" without the deny list, and nothing reaches the helper but
// the ops below, re-written by the broker from what it parsed.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const PIPE_PREFIX: &str = r"\\.\pipe\evani-admin-";
pub const SECRET_HEX: usize = 64; // 256 bits
pub const MAX_COMMAND: usize = 8000;
pub const MAX_LINE: usize = 64 * 1024;
pub const MAX_OUTPUT: usize = 256 * 1024; // each of stdout and stderr, the end kept
pub const MAX_PROGRAMS: usize = 12;
// How long a session may sit without a request before the helper ends it by itself. Since 18 Nov 2026 Evani.App ends a
// session when the last approved job ends (owner-approved admin work, one yes per job: adminJobs.ts), so the helper's
// own end is only a last resort, a little past the longest job approval (8 hours: adminPrompts.ts ADMIN_IDLE_MAX).
pub const IDLE_MIN_MIN: u64 = 30;
pub const JOB_IDLE_MAX_MIN: u64 = 8 * 60 + 15;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Who {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub project: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub job: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub agent: String,
    // the job's thread, whose yes covers the command, and who said yes for it (the admin log)
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub job_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub approved_by: String,
}

/// The owner's yes on his phone for ONE always-ask command (a "windows-prompt" rule), which the session then runs. It
/// names exactly what runs by its fingerprint (the first 32 bytes of SHA-512, hex, of approval_text: the command, its
/// folder and its time limit), so it covers that one run only. `at`: when the phone said yes (ms since 1970).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunApproval {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub by: String,
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub command_hash: String,
    #[serde(default)]
    pub at: u64,
}

/// What a phone's yes covers, as one text (M3 of the 18 Nov 2026 review): the command exactly as it runs, the folder it
/// runs in and its time limit. Evani.App builds the same text (src/shared/adminJobs.ts approvalTextOf).
pub fn approval_text(command: &str, cwd: &str, timeout_ms: u64) -> String {
    format!("evani-admin-approval/1\ncwd={cwd}\ntimeoutMs={timeout_ms}\n{command}")
}

/// Whether an approval is a phone's yes for exactly this run (its fingerprint, worked out by the helper itself).
pub fn approval_covers(approval: Option<&RunApproval>, command_fingerprint: Option<&str>) -> bool {
    match (approval, command_fingerprint) {
        (Some(a), Some(f)) => a.kind == "command" && a.command_hash.len() == 64 && !a.id.is_empty() && same_secret(&a.command_hash.to_ascii_lowercase(), f),
        _ => false,
    }
}

/// M3: whether a text draws as what it is: no control characters but tab and a line break, no invisible or reordering
/// characters (format characters, direction marks, embeddings, overrides and isolates, the byte-order mark, tags), no
/// line or paragraph separators, no spaces other than the plain one, no fillers, variation selectors or private-use
/// characters. And (R2-S3) nothing that could pass for another letter: past printable ASCII only ordinary accented Latin
/// letters (PLAIN_LATIN), so no combining mark, no blank braille sign, no letter from another script or styled form.
/// The same list as Evani.App's (src/shared/adminJobs.ts hiddenCharacterOf); both are tested on
/// tests/fixtures/admin-plain-text-cases.json.
pub fn shows_plainly(s: &str) -> bool {
    // Latin-1's letters (not × or ÷) and Latin Extended-A, less the dotless i, the kra and the long s, and (R3-S2) the
    // look-alike pairs Ð/Đ (U+00D0, U+0110) and Ŀ/ŀ (U+013F, U+0140).
    const PLAIN_LATIN: &[(u32, u32)] = &[(0xc0, 0xcf), (0xd1, 0xd6), (0xd8, 0xf6), (0xf8, 0x10f), (0x111, 0x130), (0x132, 0x137), (0x139, 0x13e), (0x141, 0x17e)];
    const HIDDEN: &[(u32, u32)] = &[
        (0x00, 0x08), (0x0b, 0x0c), (0x0e, 0x1f), (0x7f, 0x9f), (0xa0, 0xa0), (0xad, 0xad), (0x034f, 0x034f), (0x0600, 0x0605),
        (0x061c, 0x061c), (0x06dd, 0x06dd), (0x070f, 0x070f), (0x0890, 0x0891), (0x08e2, 0x08e2), (0x115f, 0x1160), (0x1680, 0x1680), (0x180b, 0x180e),
        (0x2000, 0x200f), (0x2028, 0x202f), (0x205f, 0x206f), (0x3000, 0x3000), (0x3164, 0x3164), (0xd800, 0xdfff), (0xe000, 0xf8ff),
        (0xfe00, 0xfe0f), (0xfeff, 0xfeff), (0xffa0, 0xffa0), (0xfff0, 0xfffb), (0x110bd, 0x110bd), (0x110cd, 0x110cd),
        (0x13430, 0x1343f), (0x1bca0, 0x1bca3), (0x1d173, 0x1d17a), (0xe0000, 0xe0fff), (0xf0000, 0x10ffff),
    ];
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\t' || c == '\n' {
            continue;
        }
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                continue;
            }
            return false;
        }
        let cp = c as u32;
        if HIDDEN.iter().any(|&(a, b)| cp >= a && cp <= b) {
            return false;
        }
        if cp > 0x7e && !PLAIN_LATIN.iter().any(|&(a, b)| cp >= a && cp <= b) {
            return false;
        }
    }
    true
}

/// How long a phone's yes for one command stays good (Evani.App's card waits as long: ADMIN_COMMAND_CARD_MS), and how far
/// ahead of this PC's clock its time may be.
pub const APPROVAL_MAX_AGE_MS: u64 = 15 * 60_000;
pub const APPROVAL_SKEW_MS: u64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalCheck {
    /// It covers exactly this run: run it, and remember its id.
    Covers,
    /// No approval for this run: Evani.App asks for it (needs-prompt).
    NotThisRun,
    /// The command or its folder doesn't draw as what it is (M3).
    Hidden,
    /// Its id was honoured before in this session (S3).
    Used,
    /// Older than APPROVAL_MAX_AGE_MS, or from the future (S3).
    Old,
}

/// The helper's own check of a phone's yes before it runs one always-ask command (M3, S3 of the 18 Nov review).
pub fn check_approval(approval: Option<&RunApproval>, command: &str, cwd: &str, fingerprint: Option<&str>, now_ms: u64, used: &HashSet<String>) -> ApprovalCheck {
    let Some(a) = approval else { return ApprovalCheck::NotThisRun };
    if !shows_plainly(command) || !shows_plainly(cwd) {
        return ApprovalCheck::Hidden;
    }
    if !approval_covers(Some(a), fingerprint) {
        return ApprovalCheck::NotThisRun;
    }
    if used.contains(&a.id) {
        return ApprovalCheck::Used;
    }
    if a.at == 0 || a.at > now_ms.saturating_add(APPROVAL_SKEW_MS) || now_ms.saturating_sub(a.at) > APPROVAL_MAX_AGE_MS {
        return ApprovalCheck::Old;
    }
    ApprovalCheck::Covers
}

/// The kinds of Evani.App's notes the helper copies into its protected log; anything else is logged as a refusal.
pub const NOTE_KINDS: &[&str] = &[
    "refused", "declined", "job-approved", "job-declined", "job-ended", "job-joined", "job-restored", "command-approved", "command-declined", "notes-dropped",
];
pub fn note_kind(kind: &str) -> &'static str {
    NOTE_KINDS.iter().copied().find(|k| *k == kind).unwrap_or("refused")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Program {
    pub path: String,
    pub name: String,
}

/// The helper's two programs' SHA-256s, as Evani.App's main process carries them for its version (S1).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Expect {
    pub admin: String,
    pub risky: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    Session,
    Once,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "op", rename_all = "kebab-case")]
pub enum Op {
    #[serde(rename_all = "camelCase")]
    Start {
        mode: Mode,
        #[serde(default)]
        about: String,
        #[serde(default)]
        idle_minutes: Option<u32>,
        // S2: 256 random bits (hex) Evani.App gave this broker, and the pipe where it vouches for it
        #[serde(default)]
        proof: String,
        #[serde(default)]
        vouch: String,
        // S1
        #[serde(default)]
        expect: Expect,
        #[serde(default)]
        install: bool,
        // S6: "switch" (the owner switched it on in Settings: the helper records it), "job" or "setup" (the record
        // must be there), and this PC as Evani.App names it
        #[serde(default)]
        reason: String,
        #[serde(default)]
        pc: String,
    },
    #[serde(rename_all = "camelCase")]
    Run {
        id: String,
        command: String,
        #[serde(default)]
        cwd: String,
        #[serde(default)]
        timeout_ms: u64,
        #[serde(default)]
        who: Who,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approval: Option<RunApproval>,
    },
    #[serde(rename_all = "camelCase")]
    Firewall { id: String, programs: Vec<Program> },
    #[serde(rename_all = "camelCase")]
    FirewallRemove { id: String },
    #[serde(rename_all = "camelCase")]
    NoteRefusal {
        id: String,
        #[serde(default)]
        command: String,
        #[serde(default)]
        rule: String,
        why: String,
        #[serde(default)]
        who: Who,
        // when Evani.App noted it (it may have waited for this session), and what: refused, or declined (a No in
        // Windows' prompt)
        #[serde(default)]
        at: String,
        #[serde(default)]
        kind: String,
        // a job's yes, No or end, or one command's answer: who answered, and the code both screens showed
        #[serde(default)]
        by: String,
        #[serde(default)]
        code: String,
        // the same refusal noted this many times while no helper ran (S2), or how many notes were dropped
        #[serde(default)]
        count: u64,
    },
    // The owner switched it off: the switch's record is removed (S6).
    SwitchOff,
    Stop,
    Bye,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub id: String,
    pub exit: Option<i32>,
    #[serde(default)]
    pub stdout: String,
    #[serde(default)]
    pub stderr: String,
    #[serde(default)]
    pub timed_out: bool,
    // refused by the deny list: its rule, and why in plain words
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub refused: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub why: String,
    // a windows-prompt rule in session mode: Evani.App asks Windows for this one command alone
    #[serde(default)]
    pub needs_prompt: bool,
    #[serde(default)]
    pub ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "ev", rename_all = "kebab-case")]
pub enum Event {
    // test: a debug build started with its test switch, which starts the helper without Windows' prompt (the tests
    // go on only when it says so: none of them may ever raise a real admin prompt)
    #[serde(rename_all = "camelCase")]
    Ready {
        pid: u32,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        test: bool,
    },
    #[serde(rename_all = "camelCase")]
    Started { helper_pid: u32, signed: String },
    // code: declined (Windows' prompt answered No), timeout, peer (the wrong program dialled in), launch, pipe
    #[serde(rename_all = "camelCase")]
    Failed { code: String, why: String },
    Result(RunResult),
    #[serde(rename_all = "camelCase")]
    Ended { why: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    pub hello: u32,
    pub secret: String,
    pub pid: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Welcome {
    pub welcome: u32,
    #[serde(default)]
    pub proof: String,
    #[serde(default)]
    pub vouch: String,
    #[serde(default)]
    pub expect: Expect,
    #[serde(default)]
    pub install: bool,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub pc: String,
}

pub fn line<T: Serialize>(v: &T) -> String {
    let mut s = serde_json::to_string(v).unwrap_or_else(|_| "{}".into());
    s.push('\n');
    s
}

/// The pipe's name for a broker and its secret.
pub fn pipe_name(broker_pid: u32, secret_hex: &str) -> String {
    format!("{PIPE_PREFIX}{broker_pid}-{secret_hex}")
}

/// A pipe name the helper accepts: Evani.App's prefix, the broker's process id, a 256-bit secret in lower-case hex.
/// Returns (broker pid, secret).
pub fn parse_pipe_name(name: &str) -> Option<(u32, String)> {
    let rest = name.strip_prefix(PIPE_PREFIX)?;
    let (pid, secret) = rest.split_once('-')?;
    if pid.is_empty() || pid.len() > 10 || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if secret.len() != SECRET_HEX || !secret.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    Some((pid.parse().ok()?, secret.to_string()))
}

pub fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Equal without leaking where they differ.
pub fn same_secret(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The broker's check of the helper's hello: the secret, and the process id the pipe itself reported.
pub fn check_hello(text: &str, secret: &str, client_pid: u32) -> Result<(), &'static str> {
    let h: Hello = serde_json::from_str(text.trim()).map_err(|_| "no hello")?;
    if h.hello != 1 {
        return Err("unknown hello");
    }
    if !same_secret(&h.secret, secret) {
        return Err("wrong secret");
    }
    if h.pid != client_pid {
        return Err("wrong process id");
    }
    Ok(())
}

/// The end of a long output (the start dropped), cut on a character boundary.
pub fn keep_end(mut s: String, max: usize) -> String {
    if s.len() <= max {
        return s;
    }
    let mut cut = s.len() - max;
    while !s.is_char_boundary(cut) {
        cut += 1;
    }
    s.replace_range(..cut, "…");
    s
}

/// The same limit as adminPrompts.ts ADMIN_ABOUT_MAX: Evani.App refuses a risky command that does not fit (R3), so the cut here never hides part of one.
pub const ABOUT_MAX: usize = 600;

/// A plain text for Windows' prompt's details ("about", always Evani.App's own words: M1): one line, double quotes
/// shown as single ones, at most ABOUT_MAX characters.
pub fn about_arg(text: &str) -> String {
    let one: String = text.chars().map(|c| if c == '"' { '\'' } else if c.is_control() { ' ' } else { c }).collect();
    let one = one.split_whitespace().collect::<Vec<_>>().join(" ");
    one.chars().take(ABOUT_MAX).collect()
}

/// The about text as one quoted command-line argument (backslashes before the closing quote doubled, so Windows
/// reads it back exactly).
pub fn about_quoted(text: &str) -> String {
    let a = about_arg(text);
    let trailing = a.len() - a.trim_end_matches('\\').len();
    format!("\"{a}{}\"", "\\".repeat(trailing))
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn pipe_names() {
        let n = pipe_name(4321, S);
        assert_eq!(parse_pipe_name(&n), Some((4321, S.to_string())));
        assert_eq!(parse_pipe_name(r"\\.\pipe\evani-admin-12-short"), None);
        assert_eq!(parse_pipe_name(&n.replace("evani-admin", "other")), None);
        assert_eq!(parse_pipe_name(&format!("{PIPE_PREFIX}12-{}", S.to_uppercase())), None);
        assert_eq!(parse_pipe_name(&format!("{PIPE_PREFIX}x-{S}")), None);
    }

    #[test]
    fn hello_needs_the_secret_and_the_pid() {
        let ok = line(&Hello { hello: 1, secret: S.into(), pid: 7 });
        assert_eq!(check_hello(&ok, S, 7), Ok(()));
        assert_eq!(check_hello(&ok, S, 8), Err("wrong process id"));
        let wrong = line(&Hello { hello: 1, secret: S.replace('0', "1"), pid: 7 });
        assert_eq!(check_hello(&wrong, S, 7), Err("wrong secret"));
        assert_eq!(check_hello(r#"{"hello":1,"pid":7}"#, S, 7), Err("no hello"));
        assert_eq!(check_hello("", S, 7), Err("no hello"));
        assert_eq!(check_hello(r#"{"hello":1,"secret":"","pid":7}"#, S, 7), Err("wrong secret"));
    }

    #[test]
    fn ops_round_trip_and_unknown_ops_fail() {
        let op: Op = serde_json::from_str(r#"{"op":"run","id":"a","command":"reg query HKLM","timeoutMs":5000,"who":{"job":"j"}}"#).unwrap();
        assert!(matches!(op, Op::Run { ref id, timeout_ms: 5000, .. } if id == "a"));
        assert!(serde_json::from_str::<Op>(r#"{"op":"exec","command":"x"}"#).is_err());
        assert!(serde_json::from_str::<Op>(r#"{"op":"start","mode":"session"}"#).is_ok());
        let st: Op = serde_json::from_str(r#"{"op":"start","mode":"once","proof":"p","vouch":"v","expect":{"admin":"a","risky":"r"},"install":true,"reason":"job","pc":"pc|me"}"#).unwrap();
        assert!(matches!(st, Op::Start { install: true, ref reason, ref expect, .. } if reason == "job" && expect.risky == "r"));
        assert!(serde_json::from_str::<Op>(r#"{"op":"switch-off"}"#).is_ok());
        let w = line(&Welcome { welcome: 1, install: true, ..Default::default() });
        assert!(w.contains(r#""install":true"#), "{w}");
        let ev = line(&Event::Result(RunResult { id: "a".into(), exit: Some(0), ..Default::default() }));
        assert!(ev.contains(r#""ev":"result""#), "{ev}");
    }

    #[test]
    fn a_phone_yes_covers_its_one_command_only() {
        let f = "ab".repeat(32);
        let yes = RunApproval { kind: "command".into(), id: "r1".into(), by: "on your phone (P)".into(), code: "ACD-EFH".into(), command_hash: f.clone(), at: 1 };
        assert!(approval_covers(Some(&yes), Some(&f)));
        assert!(!approval_covers(Some(&yes), Some(&"cd".repeat(32))), "another command");
        assert!(!approval_covers(None, Some(&f)), "no approval");
        assert!(!approval_covers(Some(&yes), None), "a command the helper couldn't fingerprint");
        assert!(!approval_covers(Some(&RunApproval { kind: "job".into(), ..yes.clone() }), Some(&f)), "a job's yes never covers an always-ask command");
        assert!(!approval_covers(Some(&RunApproval { id: String::new(), ..yes.clone() }), Some(&f)));
        assert!(!approval_covers(Some(&RunApproval { command_hash: "ab".into(), ..yes.clone() }), Some("ab")));
        let op: Op = serde_json::from_str(&format!(r#"{{"op":"run","id":"a","command":"x","approval":{{"kind":"command","id":"r1","by":"b","code":"c","commandHash":"{f}"}},"who":{{"jobId":"j1","approvedBy":"on this PC"}}}}"#)).unwrap();
        assert!(matches!(op, Op::Run { approval: Some(ref a), ref who, .. } if a.command_hash == f && who.job_id == "j1"));
        // An older Evani.App's run (no approval) still reads.
        assert!(matches!(serde_json::from_str::<Op>(r#"{"op":"run","id":"a","command":"x"}"#).unwrap(), Op::Run { approval: None, .. }));
        assert_eq!(note_kind("job-approved"), "job-approved");
        assert_eq!(note_kind("run"), "refused", "a note can't pose as a command that ran");
        assert_eq!(note_kind("job-joined"), "job-joined");
        assert_eq!(note_kind("job-restored"), "job-restored");
        assert_eq!(note_kind("notes-dropped"), "notes-dropped");
    }

    // M3: the approval names the command, its folder and its time limit, in the text Evani.App builds too.
    #[test]
    fn an_approval_covers_the_command_its_folder_and_its_time_limit() {
        assert_eq!(approval_text("bcdedit /enum", "C:\\Work", 600000), "evani-admin-approval/1\ncwd=C:\\Work\ntimeoutMs=600000\nbcdedit /enum");
        assert_ne!(approval_text("x", "C:\\A", 1000), approval_text("x", "C:\\B", 1000), "another folder");
        assert_ne!(approval_text("x", "", 1000), approval_text("x", "", 2000), "another time limit");
        let op: Op = serde_json::from_str(r#"{"op":"note-refusal","id":"n1","why":"w","kind":"refused","count":7}"#).unwrap();
        assert!(matches!(op, Op::NoteRefusal { count: 7, .. }));
    }

    // M3: what the phone showed must be what runs.
    #[test]
    fn hidden_and_reordering_characters_are_refused() {
        assert!(shows_plainly("reg add HKLM\\SOFTWARE\\X /v A /d \"b c\" /f"));
        assert!(shows_plainly("line one\r\n\tline two\nline three"));
        assert!(shows_plainly("Copy-Item C:\\Données\\a.txt"), "ordinary letters");
        for bad in ["a\u{200B}b", "a\u{202E}b", "a\u{2066}b", "a\u{2069}b", "a\u{FEFF}b", "a\u{00A0}b", "a\u{0007}b", "a\rb", "a\u{2028}b", "a\u{E0041}b", "a\u{FE0F}b", "a\u{3164}b", "a\u{AD}b", "a\u{1B}[2Jb", "a\u{0600}b", "a\u{0890}b"] {
            assert!(!shows_plainly(bad), "{bad:?}");
        }
    }

    // R2-S3: look-alike letters and combining marks; the cases Evani.App's own tests use too, so the lists can't drift.
    #[test]
    fn look_alike_letters_and_combining_marks_are_refused_as_the_app_refuses_them() {
        #[derive(serde::Deserialize)]
        struct Cases {
            plain: Vec<String>,
            refused: Vec<String>,
        }
        let cases: Cases = serde_json::from_str(include_str!("../../../tests/fixtures/admin-plain-text-cases.json")).unwrap();
        assert!(cases.plain.len() >= 4 && cases.refused.len() >= 30);
        for ok in &cases.plain {
            assert!(shows_plainly(ok), "{ok:?}");
        }
        for bad in &cases.refused {
            assert!(!shows_plainly(bad), "{bad:?}");
        }
    }

    // S3: the helper honours each phone yes once, and only while it is fresh.
    #[test]
    fn a_phone_yes_is_used_once_and_only_while_fresh() {
        let f = "ab".repeat(32);
        let now = 1_800_000_000_000u64;
        let yes = RunApproval { kind: "command".into(), id: "r1".into(), by: "on your phone (P)".into(), code: "ACD-EFH".into(), command_hash: f.clone(), at: now - 60_000 };
        let mut used = HashSet::new();
        assert_eq!(check_approval(Some(&yes), "bcdedit /enum", "", Some(&f), now, &used), ApprovalCheck::Covers);
        used.insert(yes.id.clone());
        assert_eq!(check_approval(Some(&yes), "bcdedit /enum", "", Some(&f), now, &used), ApprovalCheck::Used, "a second use");
        let used = HashSet::new();
        let old = RunApproval { at: now - APPROVAL_MAX_AGE_MS - 1, ..yes.clone() };
        assert_eq!(check_approval(Some(&old), "bcdedit /enum", "", Some(&f), now, &used), ApprovalCheck::Old, "older than its card");
        let ahead = RunApproval { at: now + APPROVAL_SKEW_MS + 1, ..yes.clone() };
        assert_eq!(check_approval(Some(&ahead), "bcdedit /enum", "", Some(&f), now, &used), ApprovalCheck::Old, "from the future");
        let none = RunApproval { at: 0, ..yes.clone() };
        assert_eq!(check_approval(Some(&none), "bcdedit /enum", "", Some(&f), now, &used), ApprovalCheck::Old, "an older Evani.App's yes without a time");
        assert_eq!(check_approval(Some(&yes), "bcdedit\u{202E} /enum", "", Some(&f), now, &used), ApprovalCheck::Hidden);
        assert_eq!(check_approval(Some(&yes), "bcdedit /enum", "C:\\a\u{200B}", Some(&f), now, &used), ApprovalCheck::Hidden, "its folder too");
        assert_eq!(check_approval(Some(&yes), "bcdedit /enum", "", Some(&"cd".repeat(32)), now, &used), ApprovalCheck::NotThisRun);
        assert_eq!(check_approval(None, "bcdedit /enum", "", Some(&f), now, &used), ApprovalCheck::NotThisRun);
        let op: Op = serde_json::from_str(&format!(r#"{{"op":"run","id":"a","command":"x","approval":{{"kind":"command","id":"r1","commandHash":"{f}","at":5}}}}"#)).unwrap();
        assert!(matches!(op, Op::Run { approval: Some(ref a), .. } if a.at == 5));
    }

    #[test]
    fn long_output_keeps_its_end() {
        let s = "é".repeat(100);
        let k = keep_end(s, 11);
        assert!(k.starts_with('…') && k.ends_with('é'));
        assert_eq!(about_arg("a \"b\"\n  c"), "a 'b' c");
        assert_eq!(about_quoted(r"dir C:\"), r#""dir C:\\""#);
        assert_eq!(about_arg(&"x".repeat(900)).len(), ABOUT_MAX);
    }
}
