//! Recorded sessions, stored as JSON files in the app's own data folder and nowhere else.
//! A session is composed by the UI (workload result, model facts, prediction); this module only stores,
//! lists, loads and deletes it. Ids are generated here and validated on every access, so a request
//! cannot name a file outside the sessions folder.

use serde::Serialize;
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::Duration;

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
    static NEXT: AtomicU16 = AtomicU16::new(0);
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let label = session["label"].as_str().unwrap_or("Recorded session").chars().take(120).collect::<String>();
    let model = session["result"]["model"].as_str().unwrap_or_default().chars().take(120).collect::<String>();
    // The id is the time plus a few bits that differ between saves and between running copies of
    // the app; a name already taken is never overwritten, the next one is tried.
    for _ in 0..16 {
        let created = crate::telemetry::wall_ms();
        let bits = (created.fract() * 65535.0) as u16 ^ (std::process::id() as u16) ^ NEXT.fetch_add(0x9e37, Ordering::Relaxed);
        let id = format!("s{}-{bits:04x}", created as u64);
        let path = file(dir, &id)?;
        if path.exists() {
            continue;
        }
        session["id"] = Value::String(id.clone());
        session["createdMs"] = Value::from(created);
        let text = serde_json::to_string(&session).map_err(|e| e.to_string())?;
        if text.len() > MAX_SESSION_BYTES {
            return Err(format!("Session too large to store ({} MB).", text.len() / (1024 * 1024)));
        }
        write_atomic(&path, text.as_bytes()).map_err(|e| e.to_string())?;
        return Ok(SessionMeta { id, created_ms: created, label, model, bytes: text.len() as u64 });
    }
    Err("No free name for the session was found. Try saving again.".into())
}

/// Writes `bytes` to `path` through a temporary file in the same folder, so a crash or a power cut
/// mid-write leaves the whole file or none, never a truncated one that would no longer load.
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    let result = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        // A virus scanner may still hold the new file for a moment.
        let mut tries = 0;
        loop {
            match std::fs::rename(&tmp, path) {
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && tries < 5 => {
                    tries += 1;
                    std::thread::sleep(Duration::from_millis(50));
                }
                other => return other,
            }
        }
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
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
        // Larger than the app ever saves: not one of its sessions, and not worth reading.
        if bytes > MAX_SESSION_BYTES as u64 {
            continue;
        }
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
    let path = file(dir, id)?;
    let len = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
    if len > MAX_SESSION_BYTES as u64 {
        return Err(format!("This session file is {} MB, more than the app ever saves, so it was not opened.", len >> 20));
    }
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("This session file could not be read ({e}). It may have been damaged or edited."))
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
    // Each name is created only if it does not exist yet, so an existing file is never overwritten,
    // even one that appears while the report is being saved.
    for n in 1..10_000 {
        let path = if n == 1 { dir.join(&name) } else { dir.join(format!("{stem} ({n}).html")) };
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut f) => {
                f.write_all(html.as_bytes()).map_err(|e| e.to_string())?;
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Err(format!("The folder already holds too many reports named \"{stem}\"."))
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
    fn saves_never_collide_and_leave_no_partial_files() {
        let dir = std::env::temp_dir().join(format!("machlume-sessions-atomic-{}", std::process::id()));
        let ids: std::collections::HashSet<String> = (0..50).map(|i| save(&dir, json!({ "label": format!("run {i}"), "result": { "model": "m" } })).unwrap().id).collect();
        assert_eq!(ids.len(), 50, "50 saves in a row get 50 names");
        assert_eq!(list(&dir).len(), 50);
        let leftovers = std::fs::read_dir(&dir).unwrap().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "tmp")).count();
        assert_eq!(leftovers, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn damaged_and_oversized_files_are_refused_with_a_reason() {
        let dir = std::env::temp_dir().join(format!("machlume-sessions-bad-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("s1-0001.json"), "{\"label\": \"cut off").unwrap();
        let big = std::fs::File::create(dir.join("s2-0002.json")).unwrap();
        big.set_len(MAX_SESSION_BYTES as u64 + 1).unwrap();
        drop(big);
        assert!(list(&dir).is_empty(), "neither is listed");
        assert!(load(&dir, "s1-0001").unwrap_err().contains("damaged or edited"));
        assert!(load(&dir, "s2-0002").unwrap_err().contains("more than the app ever saves"));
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
