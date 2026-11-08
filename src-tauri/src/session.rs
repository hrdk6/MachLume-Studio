//! Recorded sessions, stored as JSON files in the app's own data folder and nowhere else.
//! A session is composed by the UI (workload result, model facts, prediction); this module only stores,
//! lists, loads and deletes it. Ids are generated here and validated on every access, so a request
//! cannot name a file outside the sessions folder.

use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Sessions are bounded so a runaway recording cannot fill the disk.
pub const MAX_SESSION_BYTES: usize = 32 * 1024 * 1024;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub id: String,
    pub created_ms: f64,
    pub label: String,
    pub model: String,
    pub bytes: u64,
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn file(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err("Invalid session id.".into());
    }
    Ok(dir.join(format!("{id}.json")))
}

pub fn save(dir: &Path, mut session: Value) -> Result<SessionMeta, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let created = crate::telemetry::wall_ms();
    let id = format!("s{}-{:04x}", created as u64, (created.fract() * 65535.0) as u16 ^ (std::process::id() as u16));
    let label = session["label"].as_str().unwrap_or("Recorded session").chars().take(120).collect::<String>();
    let model = session["result"]["model"].as_str().unwrap_or_default().chars().take(120).collect::<String>();
    session["id"] = Value::String(id.clone());
    session["createdMs"] = Value::from(created);
    let text = serde_json::to_string(&session).map_err(|e| e.to_string())?;
    if text.len() > MAX_SESSION_BYTES {
        return Err(format!("Session too large to store ({} MB).", text.len() / (1024 * 1024)));
    }
    std::fs::write(file(dir, &id)?, &text).map_err(|e| e.to_string())?;
    Ok(SessionMeta { id, created_ms: created, label, model, bytes: text.len() as u64 })
}

pub fn list(dir: &Path) -> Vec<SessionMeta> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out = Vec::new();
    for e in entries.flatten() {
        let path = e.path();
        let Some(id) = path.file_stem().and_then(|s| s.to_str()).map(str::to_string) else { continue };
        if path.extension().and_then(|s| s.to_str()) != Some("json") || !valid_id(&id) {
            continue;
        }
        let bytes = e.metadata().map(|m| m.len()).unwrap_or(0);
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
        out.push(SessionMeta {
            id,
            created_ms: v["createdMs"].as_f64().unwrap_or(0.0),
            label: v["label"].as_str().unwrap_or_default().into(),
            model: v["result"]["model"].as_str().unwrap_or_default().into(),
            bytes,
        });
    }
    out.sort_by(|a, b| b.created_ms.total_cmp(&a.created_ms));
    out
}

pub fn load(dir: &Path, id: &str) -> Result<Value, String> {
    let text = std::fs::read_to_string(file(dir, id)?).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

pub fn delete(dir: &Path, id: &str) -> Result<(), String> {
    std::fs::remove_file(file(dir, id)?).map_err(|e| e.to_string())
}

/// Copies the sessions an earlier install saved in `from` into `to`, once: only while `to` does not
/// exist yet, so a session deleted later never comes back. Copies, never moves, so the earlier
/// install keeps its own. Returns how many were copied.
pub fn adopt(from: &Path, to: &Path) -> usize {
    if to.exists() || !from.is_dir() {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(from) else { return 0 };
    if std::fs::create_dir_all(to).is_err() {
        return 0;
    }
    let mut n = 0;
    for e in entries.flatten() {
        let path = e.path();
        let Some(id) = path.file_stem().and_then(|s| s.to_str()) else { continue };
        if path.extension().and_then(|s| s.to_str()) != Some("json") || !valid_id(id) {
            continue;
        }
        if e.metadata().map(|m| m.len() as usize <= MAX_SESSION_BYTES).unwrap_or(false) && std::fs::copy(&path, to.join(format!("{id}.json"))).is_ok() {
            n += 1;
        }
    }
    n
}

/// Reports are bounded like sessions.
pub const MAX_REPORT_BYTES: usize = 32 * 1024 * 1024;

/// A file name made safe: letters, digits, spaces, dots, dashes and underscores, at most 80 of them,
/// never a path, always ending in ".html". A model tag's colon becomes a dash ("llama3:latest" reads
/// "llama3-latest"); any other character becomes a space, and runs of spaces collapse.
pub fn report_name(name: &str) -> String {
    let mapped: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else if c == ':' { '-' } else { ' ' }).collect();
    let cleaned: String = mapped.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
    let edge = |c: char| c == '.' || c == ' ';
    let stem = cleaned.trim_matches(edge);
    let stem = stem.strip_suffix(".html").unwrap_or(stem).trim_matches(edge);
    format!("{}.html", if stem.is_empty() { "MachLume Studio report" } else { stem })
}

/// Writes an exported report into `dir` (the user's Downloads\MachLume Studio) without overwriting an
/// existing file, and returns the path it wrote.
pub fn save_report(dir: &Path, name: &str, html: &str) -> Result<PathBuf, String> {
    if html.len() > MAX_REPORT_BYTES {
        return Err(format!("Report too large to save ({} MB).", html.len() / (1024 * 1024)));
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let name = report_name(name);
    let stem = name.trim_end_matches(".html").to_string();
    let mut path = dir.join(&name);
    let mut n = 2;
    while path.exists() {
        path = dir.join(format!("{stem} ({n}).html"));
        n += 1;
    }
    std::fs::write(&path, html).map_err(|e| e.to_string())?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ids_cannot_escape_the_folder() {
        assert!(valid_id("s1729760000000-0a1b"));
        for bad in ["", "../x", "a/b", r"a\b", "a.json", "C:", &"x".repeat(65)] {
            assert!(!valid_id(bad), "{bad}");
        }
    }

    #[test]
    fn report_names_stay_in_the_folder() {
        assert_eq!(report_name("llama3:latest, 128 tokens"), "llama3-latest 128 tokens.html");
        assert_eq!(report_name(r"..\..\Windows\evil"), "Windows evil.html");
        assert_eq!(report_name("../../x"), "x.html");
        assert_eq!(report_name("C:\\a"), "C- a.html");
        assert_eq!(report_name("report.html"), "report.html");
        assert_eq!(report_name("  "), "MachLume Studio report.html");
        let dir = std::env::temp_dir().join(format!("machlume-reports-test-{}", std::process::id()));
        let a = save_report(&dir, "run", "<p>1</p>").unwrap();
        let b = save_report(&dir, "run", "<p>2</p>").unwrap();
        assert_ne!(a, b);
        assert!(b.ends_with("run (2).html"));
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "<p>2</p>");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_list_load_delete() {
        let dir = std::env::temp_dir().join(format!("machlume-sessions-test-{}", std::process::id()));
        let meta = save(&dir, json!({ "label": "test run", "result": { "model": "m:1" }, "samples": [1, 2, 3] })).unwrap();
        let all = list(&dir);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].label, "test run");
        assert_eq!(all[0].model, "m:1");
        let v = load(&dir, &meta.id).unwrap();
        assert_eq!(v["samples"][2], 3);
        assert!(load(&dir, "../etc").is_err());
        delete(&dir, &meta.id).unwrap();
        assert!(list(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn adopts_an_earlier_installs_sessions_once() {
        let root = std::env::temp_dir().join(format!("machlume-adopt-test-{}", std::process::id()));
        let (old, new) = (root.join("old"), root.join("new"));
        let meta = save(&old, json!({ "label": "old run", "result": { "model": "m:1" } })).unwrap();
        std::fs::write(old.join("notes.txt"), "not a session").unwrap();
        assert_eq!(adopt(&old, &new), 1);
        assert_eq!(list(&new)[0].label, "old run");
        assert_eq!(list(&old).len(), 1, "the earlier install keeps its copy");
        delete(&new, &meta.id).unwrap();
        assert_eq!(adopt(&old, &new), 0, "a deleted session stays deleted");
        assert!(list(&new).is_empty());
        assert_eq!(adopt(&root.join("missing"), &root.join("other")), 0);
        let _ = std::fs::remove_dir_all(&root);
    }
}
