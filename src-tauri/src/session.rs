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
    fn save_list_load_delete() {
        let dir = std::env::temp_dir().join(format!("roofline-sessions-test-{}", std::process::id()));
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
}
