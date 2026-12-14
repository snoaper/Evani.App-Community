//! The record of versions, <data>/update/slots.json, as the launcher reads and
//! writes it: the launch count and the emergency window's events. The updater
//! (rust-shell/scripts/slots.mjs) owns the rest of the file; every field the
//! launcher doesn't know is kept as it is (the file is handled as JSON values).
//! The decisions are the same as slots.mjs's, checked against the shared cases
//! in rust-shell/safety/slots-cases.json (the tests below and tests/slots.test.mjs).
//! Nothing here is Windows-specific (the Mac's Stage 8 reuses it).

use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

/// Failed launches in a row before the emergency window opens by itself (slots.mjs MAX_FAILED_LAUNCHES).
pub const MAX_FAILED_LAUNCHES: u64 = 2;
const MAX_EVENTS: usize = 30;

pub fn file(data_dir: &Path) -> PathBuf {
    data_dir.join("update").join("slots.json")
}

/// The record, or an empty one. A damaged file is kept aside and read as empty, never a reason not to start.
pub fn read(path: &Path, now: &str) -> Value {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return empty(),
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(v) if v.is_object() => normalise(v),
        _ => {
            let aside = path.with_file_name(format!("slots.json.damaged-{}", now.replace([':', '.'], "-")));
            let _ = std::fs::rename(path, aside);
            add_event(empty(), now, "damaged-record", "The safety net's record of versions was damaged, so it started a new one. Nothing else was changed.")
        }
    }
}

/// Written whole and renamed into place.
pub fn write(path: &Path, v: &Value) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_file_name(format!("slots.json.tmp-{}", std::process::id()));
    std::fs::write(&tmp, serde_json::to_vec_pretty(&normalise(v.clone())).unwrap_or_default())?;
    std::fs::rename(&tmp, path)
}

pub fn empty() -> Value {
    json!({ "schema": 1, "active": null, "lastGood": null, "pending": null, "launches": { "failedInARow": 0, "last": null }, "emergency": null, "events": [] })
}

fn obj(v: &mut Value) -> &mut Map<String, Value> {
    if !v.is_object() {
        *v = empty();
    }
    v.as_object_mut().unwrap()
}

pub fn normalise(mut v: Value) -> Value {
    if !v.is_object() {
        return empty();
    }
    let failed = failed_in_a_row(&v);
    let last = v.get("launches").and_then(|l| l.get("last")).cloned().unwrap_or(Value::Null);
    let o = obj(&mut v);
    o.insert("schema".into(), json!(1));
    for k in ["active", "lastGood", "pending", "emergency"] {
        o.entry(k).or_insert(Value::Null);
    }
    o.insert("launches".into(), json!({ "failedInARow": failed, "last": last }));
    let events = match o.get("events") {
        Some(Value::Array(a)) => Value::Array(a.iter().take(MAX_EVENTS).cloned().collect()),
        _ => json!([]),
    };
    o.insert("events".into(), events);
    v
}

pub fn failed_in_a_row(v: &Value) -> u64 {
    v.get("launches").and_then(|l| l.get("failedInARow")).and_then(Value::as_u64).unwrap_or(0)
}

pub fn add_event(mut v: Value, now: &str, kind: &str, text: &str) -> Value {
    let ev = json!({ "at": now, "kind": kind, "text": text, "by": "the launcher" });
    let o = obj(&mut v);
    let mut events = match o.remove("events") {
        Some(Value::Array(a)) => a,
        _ => vec![],
    };
    events.insert(0, ev);
    events.truncate(MAX_EVENTS);
    o.insert("events".into(), Value::Array(events));
    v
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Launch,
    Emergency(String),
}

/// What the launcher does now (slots.mjs decideLaunch).
pub fn decide(v: &Value) -> Decision {
    let n = failed_in_a_row(v);
    if n >= MAX_FAILED_LAUNCHES {
        Decision::Emergency(format!("Evani.App didn't start {n} times in a row"))
    } else {
        Decision::Launch
    }
}

/// A launch began (slots.mjs launchStarted): an attempt of the pending build is counted.
pub fn started(mut v: Value, now: &str, build: &Value) -> Value {
    v = normalise(v);
    let same = v.pointer("/pending/build/fingerprint").and_then(Value::as_str).is_some_and(|f| Some(f) == build.get("fingerprint").and_then(Value::as_str));
    if same {
        let attempts = v.pointer("/pending/attempts").and_then(Value::as_u64).unwrap_or(0) + 1;
        if let Some(p) = v.get_mut("pending").and_then(Value::as_object_mut) {
            p.insert("attempts".into(), json!(attempts));
        }
    }
    let failed = failed_in_a_row(&v);
    obj(&mut v).insert("launches".into(), json!({ "failedInARow": failed, "last": { "at": now, "build": build, "outcome": "running", "why": "" } }));
    v
}

/// A launch ended (slots.mjs launchEnded): "ok", "failed" or "neutral".
pub fn ended(mut v: Value, now: &str, outcome: &str, why: &str) -> Value {
    v = normalise(v);
    let n = failed_in_a_row(&v);
    let failed = match outcome {
        "ok" => 0,
        "failed" => n + 1,
        _ => n,
    };
    let mut last = v.pointer("/launches/last").cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
    if let Some(l) = last.as_object_mut() {
        l.insert("at".into(), json!(now));
        l.insert("outcome".into(), json!(outcome));
        l.insert("why".into(), json!(why));
    }
    obj(&mut v).insert("launches".into(), json!({ "failedInARow": failed, "last": last }));
    v
}

/// The emergency window opened, and why.
pub fn emergency_opened(mut v: Value, now: &str, why: &str) -> Value {
    v = normalise(v);
    obj(&mut v).insert("emergency".into(), json!({ "at": now, "why": why }));
    add_event(v, now, "emergency", &format!("The emergency window opened: {why}."))
}

/// An emergency action that worked (slots.mjs emergencyResolved).
pub fn resolved(mut v: Value, now: &str, how: &str) -> Value {
    v = normalise(v);
    let last = v.pointer("/launches/last").cloned().unwrap_or(Value::Null);
    let o = obj(&mut v);
    o.insert("launches".into(), json!({ "failedInARow": 0, "last": last }));
    o.insert("emergency".into(), Value::Null);
    add_event(v, now, "emergency-resolved", &format!("Evani.App started again from the emergency window ({how})."))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CASES: &str = include_str!("../../safety/slots-cases.json");
    const NOW: &str = "2026-10-28T12:00:00.000Z";

    #[test]
    fn shared_cases_give_the_same_answers_as_slots_mjs() {
        let all: Value = serde_json::from_str(CASES).unwrap();
        assert_eq!(all["maxFailedLaunches"].as_u64(), Some(MAX_FAILED_LAUNCHES));
        let cases = all["cases"].as_array().unwrap();
        assert!(cases.len() >= 10);
        for c in cases {
            let name = c["name"].as_str().unwrap();
            let state = if c["state"].is_null() { empty() } else { normalise(c["state"].clone()) };
            let expect = &c["expect"];
            match c["op"].as_str().unwrap() {
                "decide" => {
                    let got = match decide(&state) {
                        Decision::Launch => "launch",
                        Decision::Emergency(_) => "emergency",
                    };
                    assert_eq!(got, expect["action"].as_str().unwrap(), "{name}");
                }
                "ended" => {
                    let v = ended(state, NOW, c["args"]["outcome"].as_str().unwrap(), "");
                    assert_eq!(failed_in_a_row(&v), expect["failedInARow"].as_u64().unwrap(), "{name}");
                }
                "started" => {
                    let v = started(state, NOW, &c["args"]["build"]);
                    assert_eq!(v.pointer("/pending/attempts").and_then(Value::as_u64), expect["pendingAttempts"].as_u64(), "{name}");
                }
                "resolved" => {
                    let v = resolved(state, NOW, c["args"]["how"].as_str().unwrap());
                    assert_eq!(failed_in_a_row(&v), expect["failedInARow"].as_u64().unwrap(), "{name}");
                    assert!(v["emergency"].is_null(), "{name}");
                }
                op => panic!("unknown op {op} in {name}"),
            }
        }
    }

    #[test]
    fn unknown_fields_are_kept() {
        let v = json!({ "active": { "fingerprint": "a" }, "lastGood": { "fingerprint": "a", "goodAt": "x" }, "somethingNew": 7 });
        let v = ended(started(v, NOW, &json!({ "fingerprint": "a" })), NOW, "ok", "");
        assert_eq!(v["somethingNew"], json!(7));
        assert_eq!(v["lastGood"]["goodAt"], json!("x"));
    }

    #[test]
    fn a_damaged_file_reads_as_empty_and_is_kept_aside() {
        let dir = std::env::temp_dir().join(format!("evani-guard-slots-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("update")).unwrap();
        let f = file(&dir);
        std::fs::write(&f, b"{ not json").unwrap();
        let v = read(&f, NOW);
        assert_eq!(failed_in_a_row(&v), 0);
        assert_eq!(v["events"][0]["kind"], json!("damaged-record"));
        assert!(!f.exists());
        write(&f, &v).unwrap();
        assert_eq!(read(&f, NOW)["schema"], json!(1));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
