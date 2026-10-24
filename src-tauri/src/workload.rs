//! AI workload profiling against a local Ollama server (http://127.0.0.1:11434 only).
//! The generation runs while the telemetry collector keeps sampling; its phases are placed on the
//! collector's clock, so every hardware sample can be attributed to load, prefill or decode.

use crate::telemetry::{self, Sample, Shared};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::time::Duration;

const OLLAMA: &str = "http://127.0.0.1:11434";

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .timeout_connect(Some(Duration::from_secs(2)))
        // Loopback only: never route through a system proxy.
        .proxy(None)
        .user_agent("roofline-lab-desktop")
        .build()
        .into()
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct OllamaModel {
    pub name: String,
    pub size_bytes: u64,
    pub family: String,
    pub parameter_size: String,
    pub quantization: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LoadedModel {
    pub name: String,
    pub size_bytes: u64,
    /// Bytes held in GPU memory; the rest is on the CPU. Ollama's `ollama ps` derives "% GPU" from this.
    pub size_vram_bytes: u64,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct OllamaStatus {
    pub running: bool,
    pub version: Option<String>,
    pub models: Vec<OllamaModel>,
    pub loaded: Vec<LoadedModel>,
    pub error: Option<String>,
}

fn get_json(path: &str) -> Result<Value, String> {
    agent(Duration::from_secs(5)).get(&format!("{OLLAMA}{path}")).call().map_err(|e| e.to_string())?.body_mut().read_json::<Value>().map_err(|e| e.to_string())
}

pub fn loaded() -> Vec<LoadedModel> {
    get_json("/api/ps")
        .ok()
        .and_then(|v| v["models"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .map(|m| LoadedModel {
            name: m["name"].as_str().unwrap_or_default().into(),
            size_bytes: m["size"].as_u64().unwrap_or(0),
            size_vram_bytes: m["size_vram"].as_u64().unwrap_or(0),
        })
        .collect()
}

pub fn status() -> OllamaStatus {
    let version = match get_json("/api/version") {
        Ok(v) => v["version"].as_str().map(str::to_string),
        Err(e) => {
            return OllamaStatus {
                running: false,
                error: Some(format!("Ollama is not reachable at {OLLAMA} ({e}). Install it from ollama.com or start it, then refresh.")),
                ..Default::default()
            };
        }
    };
    let models = get_json("/api/tags")
        .ok()
        .and_then(|v| v["models"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .map(|m| OllamaModel {
            name: m["name"].as_str().unwrap_or_default().into(),
            size_bytes: m["size"].as_u64().unwrap_or(0),
            family: m["details"]["family"].as_str().unwrap_or_default().into(),
            parameter_size: m["details"]["parameter_size"].as_str().unwrap_or_default().into(),
            quantization: m["details"]["quantization_level"].as_str().unwrap_or_default().into(),
        })
        .collect();
    OllamaStatus { running: true, version, models, loaded: loaded(), error: None }
}

/* ------------------------------------------------------------------ model facts */

/// ggml tensor types: elements per block and bytes per block (ggml.c type_traits).
pub fn ggml_type(name: &str) -> Option<(u64, u64)> {
    Some(match name {
        "F32" => (1, 4),
        "F16" | "BF16" => (1, 2),
        "Q4_0" => (32, 18),
        "Q4_1" => (32, 20),
        "Q5_0" => (32, 22),
        "Q5_1" => (32, 24),
        "Q8_0" => (32, 34),
        "Q2_K" => (256, 84),
        "Q3_K" => (256, 110),
        "Q4_K" => (256, 144),
        "Q5_K" => (256, 176),
        "Q6_K" => (256, 210),
        "Q8_K" => (256, 292),
        "IQ4_NL" => (32, 18),
        "IQ4_XS" => (256, 136),
        _ => return None,
    })
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelFacts {
    pub name: String,
    pub architecture: String,
    pub parameter_count: u64,
    pub quantization: String,
    pub layers: u64,
    pub d_model: u64,
    pub heads: u64,
    pub kv_heads: u64,
    pub head_dim: u64,
    pub d_ffn: u64,
    pub vocab: u64,
    pub max_context: u64,
    /// Exact weight bytes per operation class, summed from the tensor table (as for the catalogue's GGUF files).
    pub op_bytes: OpBytes,
    pub tensor_bytes: u64,
    pub bytes_by_type: BTreeMap<String, u64>,
    pub head_type: String,
    pub head_tied: bool,
    pub layer_types: Vec<String>,
    /// Tensors whose type this app does not know, so their bytes are missing from the totals.
    pub unknown_types: Vec<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct OpBytes {
    pub attn: u64,
    pub ffn: u64,
    pub head: u64,
    pub embed: u64,
}

pub fn facts_from_show(name: &str, show: &Value) -> Result<ModelFacts, String> {
    let mi = &show["model_info"];
    let arch = mi["general.architecture"].as_str().ok_or("Ollama returned no architecture for this model")?.to_string();
    let n = |k: &str| mi[format!("{arch}.{k}")].as_u64().unwrap_or(0);
    let heads = n("attention.head_count");
    let d_model = n("embedding_length");
    let head_dim = {
        let k = n("attention.key_length");
        if k > 0 { k } else { d_model.checked_div(heads).unwrap_or(0) }
    };
    let vocab = {
        let v = n("vocab_size");
        if v > 0 { v } else { mi["tokenizer.ggml.tokens"].as_array().map(|a| a.len() as u64).unwrap_or(0) }
    };
    let tensors = show["tensors"].as_array().ok_or("Ollama returned no tensor table (needs a version that supports verbose /api/show)")?;
    let mut f = ModelFacts {
        name: name.into(),
        architecture: arch.clone(),
        parameter_count: mi["general.parameter_count"].as_u64().unwrap_or(0),
        quantization: show["details"]["quantization_level"].as_str().unwrap_or_default().into(),
        layers: n("block_count"),
        d_model,
        heads,
        kv_heads: { let kv = n("attention.head_count_kv"); if kv > 0 { kv } else { heads } },
        head_dim,
        d_ffn: n("feed_forward_length"),
        vocab,
        max_context: n("context_length"),
        ..Default::default()
    };
    let mut layer_types = std::collections::BTreeSet::new();
    let mut has_output = false;
    let mut embed_type = String::new();
    for t in tensors {
        let tname = t["name"].as_str().unwrap_or_default();
        let ttype = t["type"].as_str().unwrap_or_default().to_string();
        let elems: u64 = t["shape"].as_array().map(|s| s.iter().filter_map(Value::as_u64).product()).unwrap_or(0);
        let Some((blk, bytes)) = ggml_type(&ttype) else {
            f.unknown_types.push(format!("{tname} ({ttype})"));
            continue;
        };
        let b = elems / blk * bytes;
        f.tensor_bytes += b;
        *f.bytes_by_type.entry(ttype.clone()).or_default() += b;
        let is_layer = tname.starts_with("blk.") && tname.ends_with(".weight");
        if is_layer && ["attn_q.", "attn_k.", "attn_v.", "attn_output."].iter().any(|p| tname.contains(p)) {
            f.op_bytes.attn += b;
            layer_types.insert(ttype.clone());
        } else if is_layer && ["ffn_gate.", "ffn_up.", "ffn_down."].iter().any(|p| tname.contains(p)) {
            f.op_bytes.ffn += b;
            layer_types.insert(ttype.clone());
        } else if tname == "output.weight" {
            f.op_bytes.head = b;
            f.head_type = ttype.clone();
            has_output = true;
        } else if tname == "token_embd.weight" {
            f.op_bytes.embed = b;
            embed_type = ttype.clone();
        }
    }
    if !has_output {
        f.head_tied = true;
        f.op_bytes.head = f.op_bytes.embed;
        f.head_type = embed_type;
    }
    f.layer_types = layer_types.into_iter().collect();
    Ok(f)
}

pub fn model_facts(name: &str) -> Result<ModelFacts, String> {
    let show = agent(Duration::from_secs(20))
        .post(&format!("{OLLAMA}/api/show"))
        .send_json(json!({ "model": name, "verbose": true }))
        .map_err(|e| e.to_string())?
        .body_mut()
        .with_config()
        .limit(64 * 1024 * 1024)
        .read_json::<Value>()
        .map_err(|e| e.to_string())?;
    facts_from_show(name, &show)
}

/// Ask Ollama to unload a model now (keep_alive 0); errors are ignored, the model may not be loaded.
pub fn unload(model: &str) {
    let _ = agent(Duration::from_secs(30)).post(&format!("{OLLAMA}/api/generate")).send_json(json!({ "model": model, "keep_alive": 0 }));
}

/* ------------------------------------------------------------------ profiling */

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRequest {
    pub model: String,
    pub prompt: String,
    /// Tokens to generate. With greedy decoding and Ollama's stop tokens disabled where possible.
    pub num_predict: u32,
    pub num_ctx: Option<u32>,
    /// Seconds of telemetry kept before the request, as the baseline (default 5).
    pub baseline_s: Option<f64>,
    /// Unload the model after the run, so a later run measures loading again (default false).
    pub unload_after: Option<bool>,
    /// Unload the model before the run, so this run includes loading it (a cold start).
    pub unload_before: Option<bool>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ProfileEvent {
    Started { t_ms: f64 },
    FirstToken { t_ms: f64 },
    Tokens { t_ms: f64, count: u32 },
    Done { t_ms: f64 },
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Phase {
    /// "baseline", "load", "prefill", "decode", "tail".
    pub name: String,
    pub start_ms: f64,
    pub end_ms: f64,
    /// How the boundaries were placed.
    pub source: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct EngineTimings {
    pub load_ms: f64,
    pub prompt_tokens: u64,
    pub prompt_ms: f64,
    pub eval_tokens: u64,
    pub eval_ms: f64,
    pub total_ms: f64,
    /// Decode speed by the same definition as the in-browser engines: (tokens − 1) / generation time.
    pub decode_tps: f64,
    pub prefill_tps: f64,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProfileResult {
    pub model: String,
    pub ollama_version: Option<String>,
    pub request_ms: f64,
    /// When the first token arrived over HTTP, on the collector's clock (a cross-check of the phases).
    pub first_token_ms: Option<f64>,
    pub done_ms: f64,
    pub engine: EngineTimings,
    pub phases: Vec<Phase>,
    pub loaded: Vec<LoadedModel>,
    pub output_chars: usize,
    pub catalog: telemetry::Catalog,
    pub samples: Vec<Sample>,
}

pub fn profile(state: &Shared, req: ProfileRequest, emit: impl Fn(ProfileEvent)) -> Result<ProfileResult, String> {
    let version = get_json("/api/version").ok().and_then(|v| v["version"].as_str().map(str::to_string));
    if version.is_none() {
        return Err(format!("Ollama is not reachable at {OLLAMA}. Start Ollama and try again."));
    }
    if req.unload_before.unwrap_or(false) {
        unload(&req.model);
        // Give the runner time to release memory, so the baseline shows the unloaded state.
        std::thread::sleep(Duration::from_millis(1500));
    }
    let now = || state.lock().unwrap().now_ms();
    let baseline = req.baseline_s.unwrap_or(5.0).clamp(0.0, 60.0);
    let t_request = now();
    emit(ProfileEvent::Started { t_ms: t_request });
    let mut options = json!({ "temperature": 0, "top_k": 1, "num_predict": req.num_predict.clamp(1, 4096) });
    if let Some(ctx) = req.num_ctx {
        options["num_ctx"] = json!(ctx.clamp(256, 131072));
    }
    // Ollama reuses the KV cache of a matching prompt prefix and has no switch to turn that off, so a
    // repeated prompt would report a few milliseconds of "prefill". A unique tag at the very start makes
    // every run evaluate its whole prompt.
    let prompt = format!("Run {:x}. {}", telemetry::wall_ms() as u64, req.prompt);
    let body = json!({ "model": req.model, "prompt": prompt, "stream": true, "options": options });
    let resp = agent(Duration::from_secs(1800)).post(&format!("{OLLAMA}/api/generate")).send_json(body).map_err(|e| e.to_string())?;
    let reader = BufReader::new(resp.into_body().into_reader());
    let mut first: Option<f64> = None;
    let mut tokens = 0u32;
    let mut chars = 0usize;
    let mut last = Value::Null;
    for line in reader.lines() {
        let line = line.map_err(|e| e.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        let v: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
        if let Some(err) = v["error"].as_str() {
            return Err(format!("Ollama: {err}"));
        }
        let piece = v["response"].as_str().unwrap_or_default();
        if !piece.is_empty() {
            tokens += 1;
            chars += piece.len();
            if first.is_none() {
                let t = now();
                first = Some(t);
                emit(ProfileEvent::FirstToken { t_ms: t });
            } else if tokens.is_multiple_of(8) {
                emit(ProfileEvent::Tokens { t_ms: now(), count: tokens });
            }
        }
        if v["done"].as_bool() == Some(true) {
            last = v;
            break;
        }
    }
    let t_done = now();
    emit(ProfileEvent::Done { t_ms: t_done });
    let ns = |k: &str| last[k].as_f64().unwrap_or(0.0) / 1e6;
    let mut engine = EngineTimings {
        load_ms: ns("load_duration"),
        prompt_tokens: last["prompt_eval_count"].as_u64().unwrap_or(0),
        prompt_ms: ns("prompt_eval_duration"),
        eval_tokens: last["eval_count"].as_u64().unwrap_or(0),
        eval_ms: ns("eval_duration"),
        total_ms: ns("total_duration"),
        ..Default::default()
    };
    if engine.eval_tokens > 1 && engine.eval_ms > 0.0 {
        engine.decode_tps = (engine.eval_tokens - 1) as f64 / (engine.eval_ms / 1e3);
    }
    if engine.prompt_ms > 0.0 {
        engine.prefill_tps = engine.prompt_tokens as f64 / (engine.prompt_ms / 1e3);
    }
    // Phases are anchored at the end of the response (our clock) and laid backwards using the engine's
    // own durations, so decode and prefill have the engine's lengths; whatever remains between the
    // request and prefill is loading plus HTTP and scheduling.
    let decode_start = t_done - engine.eval_ms;
    let prefill_start = (decode_start - engine.prompt_ms).max(t_request);
    let phases = vec![
        Phase { name: "baseline".into(), start_ms: t_request - baseline * 1e3, end_ms: t_request, source: "Before the request".into() },
        Phase {
            name: "load".into(),
            start_ms: t_request,
            end_ms: prefill_start,
            source: format!("Request to prefill start; Ollama reports {:.0} ms of loading", engine.load_ms),
        },
        Phase { name: "prefill".into(), start_ms: prefill_start, end_ms: decode_start, source: "Ollama prompt_eval_duration, before decode".into() },
        Phase { name: "decode".into(), start_ms: decode_start, end_ms: t_done, source: "Ollama eval_duration, ending at the last token".into() },
        Phase { name: "tail".into(), start_ms: t_done, end_ms: t_done + 2000.0, source: "Two seconds after the last token".into() },
    ];
    let loaded = loaded();
    if req.unload_after.unwrap_or(false) {
        unload(&req.model);
    }
    // Let the collector take the tail samples, then slice the history.
    std::thread::sleep(Duration::from_millis(2100));
    let (catalog, samples) = {
        let c = state.lock().unwrap();
        let from = t_request - baseline * 1e3;
        let to = t_done + 2000.0;
        let mut cat = c.catalog.clone();
        cat.interval_ms = c.interval.as_millis() as u64;
        (cat, c.history.iter().filter(|s| s.t_ms >= from && s.t_ms <= to).cloned().collect::<Vec<_>>())
    };
    Ok(ProfileResult {
        model: req.model,
        ollama_version: version,
        request_ms: t_request,
        first_token_ms: first,
        done_ms: t_done,
        engine,
        phases,
        loaded,
        output_chars: chars,
        catalog,
        samples,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ggml_block_sizes() {
        assert_eq!(ggml_type("Q4_0"), Some((32, 18)));
        assert_eq!(ggml_type("Q6_K"), Some((256, 210)));
        assert_eq!(ggml_type("nope"), None);
    }

    #[test]
    fn facts_from_a_show_response() {
        let show = json!({
            "details": { "quantization_level": "Q4_0" },
            "model_info": {
                "general.architecture": "llama",
                "general.parameter_count": 1000,
                "llama.block_count": 2,
                "llama.embedding_length": 64,
                "llama.attention.head_count": 4,
                "llama.attention.head_count_kv": 2,
                "llama.feed_forward_length": 128,
                "llama.context_length": 4096,
                "llama.vocab_size": 100
            },
            "tensors": [
                { "name": "token_embd.weight", "type": "Q4_0", "shape": [64, 100] },
                { "name": "blk.0.attn_q.weight", "type": "Q4_0", "shape": [64, 64] },
                { "name": "blk.0.ffn_up.weight", "type": "Q4_0", "shape": [64, 128] },
                { "name": "blk.0.attn_norm.weight", "type": "F32", "shape": [64] },
                { "name": "output.weight", "type": "Q6_K", "shape": [64, 4096] }
            ]
        });
        let f = facts_from_show("m", &show).unwrap();
        assert_eq!(f.layers, 2);
        assert_eq!(f.head_dim, 16);
        assert_eq!(f.kv_heads, 2);
        assert_eq!(f.op_bytes.attn, 64 * 64 / 32 * 18);
        assert_eq!(f.op_bytes.ffn, 64 * 128 / 32 * 18);
        assert_eq!(f.op_bytes.embed, 64 * 100 / 32 * 18);
        assert_eq!(f.op_bytes.head, 64 * 4096 / 256 * 210);
        assert_eq!(f.head_type, "Q6_K");
        assert!(!f.head_tied);
        assert_eq!(f.tensor_bytes, f.op_bytes.attn + f.op_bytes.ffn + f.op_bytes.embed + f.op_bytes.head + 64 * 4);
    }
}
