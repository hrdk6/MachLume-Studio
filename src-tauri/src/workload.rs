//! AI workload profiling against the Ollama server on this PC, over the loopback interface only
//! (http://127.0.0.1:11434, or the port OLLAMA_HOST names).
//! The generation runs while the telemetry collector keeps sampling; its phases are placed on the
//! collector's clock, so every hardware sample can be attributed to load, prefill or decode.

use crate::telemetry::{self, Sample, Shared};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Duration;

type Response = ureq::http::Response<ureq::Body>;

/// Ollama's address on this PC, from OLLAMA_HOST read the way Ollama reads it (envconfig.Host:
/// default 127.0.0.1:11434; port 80 when the value starts with "http://" and names no port; an empty
/// host or 0.0.0.0 or :: is every interface). Only this PC is profiled, so only a loopback or
/// every-interface address is accepted, and reached over loopback.
pub fn ollama_url(host: Option<&str>) -> Result<String, String> {
    let raw = host.unwrap_or("").trim().trim_matches(['"', '\'']);
    if raw.is_empty() {
        return Ok("http://127.0.0.1:11434".into());
    }
    let (rest, default_port) = match raw.split_once("://") {
        None => (raw, 11434),
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("http") => (rest, 80),
        Some(_) => return Err(format!("OLLAMA_HOST is \"{raw}\". MachLume Studio talks to Ollama on this PC over plain HTTP, so it cannot use that address.")),
    };
    let (hostport, path) = rest.split_once('/').map_or((rest, ""), |(h, p)| (h, p.trim_end_matches('/')));
    // Go's net.SplitHostPort: "[v6]:port" or "host:port"; anything else is a bare host (or IP).
    let split = if let Some(inner) = hostport.strip_prefix('[') {
        inner.split_once(']').and_then(|(h, p)| p.strip_prefix(':').map(|p| (h, p)))
    } else {
        hostport.split_once(':').filter(|(_, p)| !p.contains(':'))
    };
    let (host, port) = match split {
        Some((h, p)) => (h, p.parse::<u16>().unwrap_or(default_port)),
        None => (hostport.trim_matches(['[', ']']), default_port),
    };
    let local = match host.to_ascii_lowercase().as_str() {
        "" | "localhost" => Some("127.0.0.1".to_string()),
        h => match h.parse::<IpAddr>() {
            // Ollama listens on every interface; reach it on loopback.
            Ok(ip) if ip.is_unspecified() => Some("127.0.0.1".to_string()),
            Ok(IpAddr::V4(ip)) if ip.is_loopback() => Some(ip.to_string()),
            Ok(IpAddr::V6(ip)) if ip.is_loopback() => Some(format!("[{ip}]")),
            _ => None,
        },
    };
    let Some(local) = local else {
        return Err(format!(
            "OLLAMA_HOST points Ollama at \"{host}\", which is not a loopback address. MachLume Studio profiles Ollama on this PC and connects to it only over loopback: set OLLAMA_HOST to 127.0.0.1 or 0.0.0.0, with any port, and restart Ollama and the app."
        ));
    };
    Ok(if path.is_empty() { format!("http://{local}:{port}") } else { format!("http://{local}:{port}/{path}") })
}

/// Ollama's base URL, from this process's OLLAMA_HOST (read once: Ollama, too, reads it when it starts).
fn base() -> Result<&'static str, String> {
    static BASE: OnceLock<Result<String, String>> = OnceLock::new();
    BASE.get_or_init(|| ollama_url(std::env::var("OLLAMA_HOST").ok().as_deref())).as_deref().map_err(|e| e.clone())
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .timeout_connect(Some(Duration::from_secs(2)))
        // Loopback only: never route through a system proxy, and never follow a redirect, which
        // could send the request to another machine.
        .proxy(None)
        .max_redirects(0)
        // Ollama explains a refusal in the body; `checked` reads it instead of failing on the status.
        .http_status_as_error(false)
        .user_agent("machlume-studio-desktop")
        .build()
        .into()
}

/// Ollama's answer, or why it refused. Ollama explains an error in the body (`{"error": "..."}`, for
/// example that a model needs more memory than is free), which the bare status would lose.
fn checked(mut resp: Response) -> Result<Response, String> {
    let status = resp.status();
    if status.is_success() {
        return Ok(resp);
    }
    let body = resp.body_mut().with_config().limit(64 * 1024).read_to_string().unwrap_or_default();
    Err(ollama_error(status.as_u16(), &body))
}

/// "Ollama: <its message>" from an error response, or the status when the body gives no reason.
pub fn ollama_error(status: u16, body: &str) -> String {
    if (300..400).contains(&status) {
        return format!("Ollama's address answered with a redirect (HTTP {status}). MachLume Studio talks to Ollama on this PC only and follows no redirects.");
    }
    let said = serde_json::from_str::<Value>(body).ok().and_then(|v| v["error"].as_str().map(str::to_string)).or_else(|| {
        let t = body.trim();
        (!t.is_empty() && t.len() <= 300 && !t.starts_with('<')).then(|| t.to_string())
    });
    match said {
        Some(m) => format!("Ollama: {m}"),
        None => format!("Ollama answered HTTP {status}."),
    }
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
    let resp = agent(Duration::from_secs(5)).get(&format!("{}{path}", base()?)).call().map_err(|e| e.to_string())?;
    checked(resp)?.body_mut().read_json::<Value>().map_err(|e| e.to_string())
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
    let url = match base() {
        Ok(u) => u,
        Err(e) => return OllamaStatus { running: false, error: Some(e), ..Default::default() },
    };
    let version = match get_json("/api/version") {
        Ok(v) => v["version"].as_str().map(str::to_string),
        Err(e) => {
            return OllamaStatus {
                running: false,
                error: Some(format!("Ollama is not reachable at {url} ({e}). Install it from ollama.com or start it, then refresh.")),
                ..Default::default()
            };
        }
    };
    // Running but unable to list its models is not the same as having none: say so.
    let (tags, error) = match get_json("/api/tags") {
        Ok(v) => (v, None),
        Err(e) => (Value::Null, Some(format!("Ollama is running but did not list its models ({e}). Check that Ollama is up to date, then check again."))),
    };
    let models = tags["models"]
        .as_array()
        .map(|a| a.as_slice())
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
    OllamaStatus { running: true, version, models, loaded: loaded(), error }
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
    /// Exact weight counts (elements) per operation class, so FLOPs need no assumption about the layer shapes.
    pub op_params: OpBytes,
    /// Query and key widths summed over all layers (from attn_q / attn_k shapes): exact attention work and
    /// KV-cache size even when layers differ (Gemma's sliding-window and global layers).
    pub attn_dims: AttnDims,
    pub tensor_bytes: u64,
    pub bytes_by_type: BTreeMap<String, u64>,
    pub head_type: String,
    pub head_tied: bool,
    pub layer_types: Vec<String>,
    /// Tensors whose type this app does not know, so their bytes are missing from the totals.
    pub unknown_types: Vec<String>,
    /// Q/K/V projections carry bias vectors (Qwen2), from the tensor table.
    pub qkv_bias: bool,
    /// Per-head RMSNorm on q and k (Qwen3, Gemma 3), from the tensor table.
    pub qk_norm: bool,
    /// d-sized norm weight vectors per layer (2 for pre-norm blocks, 4 for Gemma 2/3).
    pub norms_per_layer: u64,
    /// Mixture of experts: expert count, experts used per token and expert FFN width (0 when dense).
    pub experts: u64,
    pub experts_used: u64,
    pub expert_ffn: u64,
    /// sha256 of the model's GGUF blob (from the Modelfile's FROM line), to match Ollama's log.
    pub blob: Option<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AttnDims {
    pub q: u64,
    pub kv: u64,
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
        experts: n("expert_count"),
        experts_used: n("expert_used_count"),
        expert_ffn: n("expert_feed_forward_length"),
        blob: show["modelfile"].as_str().and_then(|m| m.lines().find(|l| l.starts_with("FROM ") && l.contains("sha256-"))).and_then(|l| l.split("sha256-").nth(1)).map(|h| h.chars().take_while(char::is_ascii_hexdigit).collect()),
        ..Default::default()
    };
    let mut layer_types = std::collections::BTreeSet::new();
    let mut has_output = false;
    let mut embed_type = String::new();
    for t in tensors {
        let tname = t["name"].as_str().unwrap_or_default();
        let ttype = t["type"].as_str().unwrap_or_default().to_string();
        let shape: Vec<u64> = t["shape"].as_array().map(|s| s.iter().filter_map(Value::as_u64).collect()).unwrap_or_default();
        // The shape comes from the model file's header, which can say anything: one whose size would
        // not fit is listed as unknown rather than wrapped into a wrong number of bytes.
        let Some(elems) = shape.iter().try_fold(1u64, |a, &d| a.checked_mul(d)).filter(|&e| e < 1 << 48) else {
            if f.unknown_types.len() < 100 {
                f.unknown_types.push(format!("{tname} (shape {shape:?})"));
            }
            continue;
        };
        // GGUF shapes list the input width first: [d, outputs].
        let outputs = shape.get(1).copied().unwrap_or(0);
        let Some((blk, bytes)) = ggml_type(&ttype) else {
            if f.unknown_types.len() < 100 {
                f.unknown_types.push(format!("{tname} ({ttype})"));
            }
            continue;
        };
        let b = elems / blk * bytes;
        f.tensor_bytes += b;
        *f.bytes_by_type.entry(ttype.clone()).or_default() += b;
        let is_layer = tname.starts_with("blk.") && tname.ends_with(".weight");
        if tname.starts_with("blk.0.") {
            if tname.ends_with("attn_q.bias") {
                f.qkv_bias = true;
            } else if tname.ends_with("attn_q_norm.weight") {
                f.qk_norm = true;
            } else if tname.ends_with("norm.weight") && t["shape"].as_array().is_some_and(|s| s.len() == 1 && s[0].as_u64() == Some(d_model)) {
                f.norms_per_layer += 1;
            }
        }
        if is_layer && ["attn_q.", "attn_k.", "attn_v.", "attn_qkv.", "attn_output."].iter().any(|p| tname.contains(p)) {
            f.op_bytes.attn += b;
            f.op_params.attn += elems;
            layer_types.insert(ttype.clone());
            if tname.ends_with("attn_q.weight") {
                f.attn_dims.q += outputs;
            } else if tname.ends_with("attn_k.weight") {
                f.attn_dims.kv += outputs;
            }
        } else if is_layer && ["ffn_gate", "ffn_up", "ffn_down"].iter().any(|p| tname.contains(p)) {
            f.op_bytes.ffn += b;
            f.op_params.ffn += elems;
            layer_types.insert(ttype.clone());
        } else if tname == "output.weight" {
            f.op_bytes.head = b;
            f.op_params.head = elems;
            f.head_type = ttype.clone();
            has_output = true;
        } else if tname == "token_embd.weight" {
            f.op_bytes.embed = b;
            f.op_params.embed = elems;
            embed_type = ttype.clone();
        }
    }
    if !has_output {
        f.head_tied = true;
        f.op_bytes.head = f.op_bytes.embed;
        f.op_params.head = f.op_params.embed;
        f.head_type = embed_type;
    }
    f.layer_types = layer_types.into_iter().collect();
    Ok(f)
}

pub fn model_facts(name: &str) -> Result<ModelFacts, String> {
    let resp = agent(Duration::from_secs(20)).post(&format!("{}/api/show", base()?)).send_json(json!({ "model": name, "verbose": true })).map_err(|e| e.to_string())?;
    let show = checked(resp)?.body_mut().with_config().limit(64 * 1024 * 1024).read_json::<Value>().map_err(|e| e.to_string())?;
    facts_from_show(name, &show)
}

/// Ask Ollama to unload a model now (keep_alive 0); errors are ignored, the model may not be loaded.
pub fn unload(model: &str) {
    if let Ok(url) = base() {
        let _ = agent(Duration::from_secs(30)).post(&format!("{url}/api/generate")).send_json(json!({ "model": model, "keep_alive": 0 }));
    }
}

/* ------------------------------------------------------------------ engine configuration */

/// How llama.cpp inside Ollama was configured for the latest model load, read from Ollama's own log
/// (llama.cpp prints these lines when it loads a model). Only the fields below are extracted.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EngineConfig {
    /// The lines were written during this run (a cold start); otherwise they describe an earlier load.
    pub from_this_run: bool,
    /// sha256 of the loaded GGUF blob, to match against the profiled model.
    pub model_blob: Option<String>,
    /// ggml CPU build that was loaded, e.g. "alderlake" (AVX2 + AVX-VNNI) or "haswell" (AVX2).
    pub cpu_backend: Option<String>,
    pub threads: Option<u32>,
    pub threads_batch: Option<u32>,
    pub hardware_threads: Option<u32>,
    /// Instruction sets and options llama.cpp reports as enabled ("AVX_VNNI", "REPACK", ...).
    pub features: Vec<String>,
    /// Weights moved into the CPU_REPACK buffer (interleaved for the 8x8 kernels), MiB.
    pub repack_mib: Option<f64>,
    pub cpu_buffer_mib: Option<f64>,
    /// "offloaded N/M layers to GPU".
    pub gpu_layers: Option<String>,
    pub n_ctx: Option<u32>,
    pub n_batch: Option<u32>,
    pub n_ubatch: Option<u32>,
    pub flash_attn: Option<String>,
    /// Ollama skipped an integrated GPU at start-up (its message names the setting that enables it).
    pub igpu_dropped: Option<String>,
}

/// How far Ollama's log reached before a run, so that the lines written during the run can be told
/// from earlier ones.
#[derive(Clone, Debug, PartialEq)]
pub enum LogMark {
    /// A log file, and its length in bytes.
    File(PathBuf, u64),
    /// The systemd journal of Ollama's service, from this wall-clock time (µs since the Unix epoch).
    #[cfg(target_os = "linux")]
    Journal(u64),
    /// No log can be found, and why.
    #[cfg(not(target_os = "linux"))]
    Missing(String),
}

/// The Ollama app's log on Windows, `%LOCALAPPDATA%\Ollama\server.log`, which covers the current
/// Ollama session.
#[cfg(not(target_os = "linux"))]
pub fn ollama_log_path() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Ollama").join("server.log"))
}

/// Marks how far Ollama's log reaches before a run.
#[cfg(not(target_os = "linux"))]
pub fn log_mark() -> LogMark {
    match ollama_log_path() {
        Some(path) => {
            let len = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            LogMark::File(path, len)
        }
        None => LogMark::Missing("LOCALAPPDATA is not set, so Ollama's log cannot be found.".into()),
    }
}

/// Marks how far Ollama's log reaches before a run. On Linux, Ollama writes its log to standard
/// error, so the log is wherever that goes: the file MACHLUME_OLLAMA_LOG names (for
/// `ollama serve 2> file`), ~/.ollama/logs/server.log, or else the systemd journal, where the
/// official installer's ollama service sends it.
#[cfg(target_os = "linux")]
pub fn log_mark() -> LogMark {
    let home_log = std::env::var_os("HOME").map(PathBuf::from).filter(|h| h.is_absolute()).map(|h| h.join(".ollama").join("logs").join("server.log"));
    match env_log_file().and_then(Result::ok).or(home_log.filter(|p| p.is_file())) {
        Some(path) => {
            let len = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            LogMark::File(path, len)
        }
        None => LogMark::Journal(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_micros() as u64)),
    }
}

/// The file MACHLUME_OLLAMA_LOG names, for an Ollama started with `ollama serve 2> file`: `None` when
/// the variable is not set, else the path, or what the variable says and why that is not a file.
#[cfg(target_os = "linux")]
fn env_log_file() -> Option<Result<PathBuf, (String, String)>> {
    let path = PathBuf::from(std::env::var_os("MACHLUME_OLLAMA_LOG").filter(|v| !v.is_empty())?);
    Some(match std::fs::metadata(&path) {
        Ok(m) if m.is_file() => Ok(path),
        Ok(_) => Err((path.display().to_string(), "it is not a file".into())),
        Err(e) => Err((path.display().to_string(), e.to_string())),
    })
}

fn num_after<T: std::str::FromStr>(line: &str, key: &str) -> Option<T> {
    let rest = &line[line.find(key)? + key.len()..];
    let rest = rest.trim_start_matches([' ', '=', ':']);
    let end = rest.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(rest.len());
    rest[..end].parse().ok()
}

/// Parses the last model load in an Ollama server log. `since` is the byte offset in `text` where the
/// run's lines begin (the log's length before the run).
pub fn parse_engine_config(text: &str, since: usize) -> Option<EngineConfig> {
    let anchor = text.rfind("load_backend: loaded CPU backend").or_else(|| text.rfind("system_info:"))?;
    let block = &text[anchor..];
    let mut c = EngineConfig { from_this_run: anchor >= since, ..Default::default() };
    for line in block.lines() {
        if let Some(i) = line.find("ggml-cpu-") {
            let name = &line[i + 9..];
            c.cpu_backend = c.cpu_backend.or_else(|| name.split('.').next().map(str::to_string));
        } else if line.contains("system_info:") && c.threads.is_none() {
            c.threads = num_after(line, "n_threads =");
            c.threads_batch = num_after(line, "n_threads_batch =");
            c.hardware_threads = line.split(") /").nth(1).and_then(|r| num_after(r, ""));
            c.features = line.split('|').filter_map(|f| f.trim().strip_suffix("= 1").map(|n| n.trim().rsplit(':').next().unwrap_or("").trim().to_string())).filter(|n| !n.is_empty()).collect();
        } else if line.contains("loaded meta data") {
            c.model_blob = line.split("sha256-").nth(1).map(|s| s.chars().take_while(char::is_ascii_hexdigit).collect());
        } else if line.contains("CPU_REPACK model buffer size") {
            c.repack_mib = num_after(line, "size =");
        } else if line.contains("CPU model buffer size") {
            c.cpu_buffer_mib = num_after(line, "size =");
        } else if let Some(i) = line.find("offloaded ") {
            c.gpu_layers = line[i + 10..].split_whitespace().next().map(str::to_string);
        } else if line.contains("llama_context:") {
            let field = |k: &str| line.split_once(k).filter(|(_, r)| r.trim_start().starts_with('=')).map(|(_, r)| r.trim_start_matches([' ', '=']).trim().to_string());
            if let Some(v) = field("n_ctx ") {
                c.n_ctx = c.n_ctx.or(v.parse().ok());
            } else if let Some(v) = field("n_batch ") {
                c.n_batch = c.n_batch.or(v.parse().ok());
            } else if let Some(v) = field("n_ubatch ") {
                c.n_ubatch = c.n_ubatch.or(v.parse().ok());
            } else if let Some(v) = field("flash_attn ") {
                c.flash_attn = c.flash_attn.or(Some(v));
            }
        }
    }
    c.igpu_dropped = text.lines().rev().find(|l| l.contains("dropping integrated GPU")).map(|l| {
        let desc = l.split("description=\"").nth(1).and_then(|d| d.split('"').next()).unwrap_or("integrated GPU");
        format!("{desc} (Ollama: set OLLAMA_IGPU_ENABLE=1 to use it)")
    });
    Some(c)
}

/// llama.cpp's configuration from Ollama's log, and, when the log could not be read, a note that says why.
pub fn engine_config(mark: &LogMark) -> (Option<EngineConfig>, Option<String>) {
    match mark {
        LogMark::File(path, since) => match log_tail(path) {
            Ok((text, skip)) => (parse_engine_config(&text, since.saturating_sub(skip) as usize), None),
            Err(e) => (None, file_note(path, &e)),
        },
        #[cfg(target_os = "linux")]
        LogMark::Journal(since_us) => journal_config(*since_us),
        #[cfg(not(target_os = "linux"))]
        LogMark::Missing(why) => (None, Some(why.clone())),
    }
}

/// A log file's last 8 MiB as text, and the offset in the file where that text starts. Windows'
/// server.log covers the current Ollama session only, and a log that has grown large costs no more
/// than that.
fn log_tail(path: &Path) -> std::io::Result<(String, u64)> {
    const TAIL: u64 = 8 << 20;
    let mut f = std::fs::File::open(path)?;
    let skip = f.metadata()?.len().saturating_sub(TAIL);
    f.seek(SeekFrom::Start(skip))?;
    let mut bytes = Vec::new();
    f.take(TAIL).read_to_end(&mut bytes)?;
    Ok((String::from_utf8_lossy(&bytes).into_owned(), skip))
}

/// Why a log file gave nothing. On Windows only a missing server.log is explained.
fn file_note(path: &Path, e: &std::io::Error) -> Option<String> {
    if cfg!(target_os = "linux") {
        Some(format!("Ollama's log {} cannot be read ({e}).", path.display()))
    } else {
        (e.kind() == std::io::ErrorKind::NotFound).then(|| format!("Ollama's log was not found at {}, where the Ollama app writes it. Started from a terminal (ollama serve), Ollama writes its log there instead.", path.display()))
    }
}

/* ------------------------------------------------------------------ Ollama's log in the systemd journal */

/// journalctl, where systemd installs it; run by its full path, never looked up in PATH.
#[cfg(target_os = "linux")]
const JOURNALCTL: [&str; 2] = ["/usr/bin/journalctl", "/bin/journalctl"];

/// journalctl is stopped after this long.
#[cfg(target_os = "linux")]
const JOURNAL_TIMEOUT: Duration = Duration::from_secs(5);

/// At most this much of journalctl's output is read; 20,000 messages as JSON are 5 to 10 MB.
#[cfg(target_os = "linux")]
const JOURNAL_MAX: u64 = 16 << 20;

/// journalctl's arguments for this boot's messages of Ollama's service: the system's, or with `user`
/// this account's. JSON keeps a message that is not UTF-8 intact; journalctl adds the time to the one
/// field asked for; the last 20,000 messages cover many model loads.
#[cfg(target_os = "linux")]
fn journal_args(user: bool) -> Vec<&'static str> {
    let unit: &[&'static str] = if user { &["--user", "--user-unit=ollama.service"] } else { &["--unit=ollama.service"] };
    [unit, &["--boot", "--output=json", "--output-fields=MESSAGE", "--lines=20000", "--no-pager", "--quiet"]].concat()
}

/// Whether systemd runs Ollama's service now: while a unit runs, systemd keeps a link named after its
/// invocation in `units` (/run/systemd/units for the system, $XDG_RUNTIME_DIR/systemd/units for this
/// account's services), and this account can read both folders.
#[cfg(target_os = "linux")]
fn service_running(units: &Path) -> bool {
    units.join("invocation:ollama.service").symlink_metadata().is_ok()
}

/// What one service's journal gave instead of Ollama's messages.
#[cfg(target_os = "linux")]
#[derive(Clone, Debug, PartialEq)]
enum UnitJournal {
    /// The service does not run, so its journal was not read.
    NotRunning,
    /// The system service runs, and journalctl returned none of its messages to this account, which
    /// is in none of the journal's groups.
    Hidden,
    /// The service runs, but its messages could not be read: why.
    Failed(String),
}

/// llama.cpp's configuration from the journal of Ollama's service (the system's, else this account's),
/// the messages logged at or after `since_us` being this run's; or a note that says why there is none.
#[cfg(target_os = "linux")]
fn journal_config(since_us: u64) -> (Option<EngineConfig>, Option<String>) {
    let system = match service_journal(false, Path::new("/run/systemd/units"), since_us) {
        Ok(config) => return (config, None),
        Err(found) => found,
    };
    // SAFETY: getuid has no preconditions.
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|d| d.is_absolute()).unwrap_or_else(|| PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() })));
    let user = match service_journal(true, &runtime.join("systemd").join("units"), since_us) {
        Ok(config) => return (config, None),
        Err(found) => found,
    };
    let env = env_log_file().and_then(Result::err);
    (None, Some(log_note(env.as_ref(), &system, &user)))
}

/// The configuration from one service's journal (`user`: this account's service) when the service
/// runs and journalctl returns its messages; otherwise what was found instead.
#[cfg(target_os = "linux")]
fn service_journal(user: bool, units: &Path, since_us: u64) -> Result<Option<EngineConfig>, UnitJournal> {
    if !service_running(units) {
        return Err(UnitJournal::NotRunning);
    }
    let out = read_journal(user).map_err(UnitJournal::Failed)?;
    let (text, since, messages) = journal_text(&out, since_us);
    if messages > 0 {
        return Ok(parse_engine_config(&text, since));
    }
    // journalctl shows an account outside the journal's groups no message of a system service, and
    // says nothing about it. Root and members of systemd-journal see them all, so for them the
    // messages are missing rather than hidden.
    // SAFETY: getuid has no preconditions.
    let sees_all = unsafe { libc::getuid() } == 0 || crate::linux::in_group("systemd-journal") == Some(true);
    Err(if user || sees_all { UnitJournal::Failed("it holds none of the service's messages from this boot".into()) } else { UnitJournal::Hidden })
}

/// This boot's messages of Ollama's service as journalctl prints them (JSON, one object per line),
/// whatever it printed before it ended, failed or was stopped.
#[cfg(target_os = "linux")]
fn read_journal(user: bool) -> Result<Vec<u8>, String> {
    let program = JOURNALCTL.iter().map(Path::new).find(|p| p.is_file()).ok_or("journalctl is not installed")?;
    let mut cmd = crate::linux::host_command(program);
    cmd.args(journal_args(user));
    let ran = run_bounded(cmd, JOURNAL_TIMEOUT, JOURNAL_MAX)?;
    match ran.status {
        _ if !ran.out.is_empty() => Ok(ran.out),
        Some(status) if status.success() => Ok(ran.out),
        Some(status) => {
            let err = String::from_utf8_lossy(&ran.err);
            Err(err.lines().map(str::trim).find(|l| !l.is_empty()).map_or_else(|| format!("journalctl ended with {status}"), |l| format!("journalctl: {}", l.trim_end_matches('.'))))
        }
        None => Err(format!("journalctl did not finish within {} seconds", JOURNAL_TIMEOUT.as_secs())),
    }
}

/// What a program run by `run_bounded` left: its output, its error output, and how it ended (`None`:
/// it was stopped at the time limit).
#[cfg(target_os = "linux")]
struct Ran {
    out: Vec<u8>,
    err: Vec<u8>,
    status: Option<std::process::ExitStatus>,
}

/// Runs a program with no input, reading at most `max` bytes of its output and 64 KiB of its error
/// output; one that runs longer than `timeout` is stopped. Either way it is waited for, so it leaves
/// no zombie.
#[cfg(target_os = "linux")]
fn run_bounded(mut cmd: std::process::Command, timeout: Duration, max: u64) -> Result<Ran, String> {
    use std::process::Stdio;
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| e.to_string())?;
    // Each pipe is read on its own thread, so a full one never stalls the program. A reader that
    // reaches its limit closes its end, which ends a program that keeps writing.
    let out = drain(child.stdout.take(), max);
    let err = drain(child.stderr.take(), 64 << 10);
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let collect = |reader: Option<std::thread::JoinHandle<Vec<u8>>>| reader.and_then(|r| r.join().ok()).unwrap_or_default();
    Ok(Ran { out: collect(out), err: collect(err), status })
}

/// Reads at most `limit` bytes from a pipe, on a thread of its own.
#[cfg(target_os = "linux")]
fn drain(pipe: Option<impl Read + Send + 'static>, limit: u64) -> Option<std::thread::JoinHandle<Vec<u8>>> {
    let pipe = pipe?;
    std::thread::Builder::new()
        .name("machlume-pipe".into())
        .spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.take(limit).read_to_end(&mut bytes);
            bytes
        })
        .ok()
}

/// Ollama's log from journalctl's JSON output (one object per line): the messages, each ended by a
/// newline; the byte offset of the first one logged at or after `since_us` (µs since the Unix epoch;
/// the text's length when there is none); and the number of messages. journalctl writes a MESSAGE
/// that is not UTF-8 as an array of byte values. A line that is not an object with a MESSAGE is
/// skipped, as is a MESSAGE journalctl left out as too long (null).
#[cfg(target_os = "linux")]
fn journal_text(out: &[u8], since_us: u64) -> (String, usize, usize) {
    let (mut text, mut since, mut messages) = (String::new(), None, 0);
    for line in out.split(|&b| b == b'\n') {
        let Ok(entry) = serde_json::from_slice::<Value>(line) else { continue };
        let start = text.len();
        match &entry["MESSAGE"] {
            Value::String(s) => text.push_str(s),
            Value::Array(bytes) => text.push_str(&String::from_utf8_lossy(&bytes.iter().filter_map(|b| u8::try_from(b.as_u64()?).ok()).collect::<Vec<u8>>())),
            _ => continue,
        }
        text.push('\n');
        messages += 1;
        if since.is_none() && entry["__REALTIME_TIMESTAMP"].as_str().and_then(|t| t.parse::<u64>().ok()).is_some_and(|t| t >= since_us) {
            since = Some(start);
        }
    }
    let since = since.unwrap_or(text.len());
    (text, since, messages)
}

/// Why no log of Ollama's was read on Linux, from what was found: whether MACHLUME_OLLAMA_LOG names
/// something that is not a readable file (what, and why), and what the journals of Ollama's system and
/// user services gave.
#[cfg(target_os = "linux")]
fn log_note(env: Option<&(String, String)>, system: &UnitJournal, user: &UnitJournal) -> String {
    if let Some((value, why)) = env {
        return format!("MACHLUME_OLLAMA_LOG names {value}, which cannot be read ({why}). Set it to the file Ollama writes its log to.");
    }
    match (system, user) {
        (UnitJournal::Hidden, _) => "Ollama runs as a system service and writes its log to the system journal, which your account cannot read. Add yourself to the systemd-journal group (sudo usermod -aG systemd-journal $USER), sign out and in, and profile again.".into(),
        (UnitJournal::Failed(why), _) | (_, UnitJournal::Failed(why)) => format!("Ollama runs as a systemd service, but its log could not be read from the journal ({why}). If the service writes its log to a file, set MACHLUME_OLLAMA_LOG to that file."),
        _ => "Ollama's log is not saved where MachLume Studio can read it: started from a terminal, it writes its log there. Run it as the ollama service, or start it with `ollama serve 2> ~/.ollama/server.log` and set MACHLUME_OLLAMA_LOG to that file.".into(),
    }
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
    /// llama.cpp threads for this run (Ollama's num_thread option); Ollama's own default when absent.
    pub num_thread: Option<u32>,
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
    /// Every prompt token, including those Ollama took from its cache.
    pub prompt_tokens: u64,
    /// Prompt tokens Ollama reused from its cache instead of evaluating (`prompt_eval_cached_count`);
    /// `prompt_ms` times only the others. None from Ollama versions that do not report it.
    pub prompt_cached: Option<u64>,
    pub prompt_ms: f64,
    pub eval_tokens: u64,
    pub eval_ms: f64,
    pub total_ms: f64,
    /// Decode speed by the same definition as the in-browser engines: (tokens − 1) / generation time.
    pub decode_tps: f64,
    /// Prompt tokens Ollama evaluated (cached ones left out) per second of prompt evaluation.
    pub prefill_tps: f64,
}

/// Ollama's own timings from the final streamed object.
pub fn engine_timings(last: &Value) -> EngineTimings {
    let ns = |k: &str| last[k].as_f64().unwrap_or(0.0) / 1e6;
    let mut e = EngineTimings {
        load_ms: ns("load_duration"),
        prompt_tokens: last["prompt_eval_count"].as_u64().unwrap_or(0),
        prompt_cached: last["prompt_eval_cached_count"].as_u64(),
        prompt_ms: ns("prompt_eval_duration"),
        eval_tokens: last["eval_count"].as_u64().unwrap_or(0),
        eval_ms: ns("eval_duration"),
        total_ms: ns("total_duration"),
        ..Default::default()
    };
    if e.eval_tokens > 1 && e.eval_ms > 0.0 {
        e.decode_tps = (e.eval_tokens - 1) as f64 / (e.eval_ms / 1e3);
    }
    let evaluated = e.prompt_tokens.saturating_sub(e.prompt_cached.unwrap_or(0));
    if e.prompt_ms > 0.0 && evaluated > 0 {
        e.prefill_tps = evaluated as f64 / (e.prompt_ms / 1e3);
    }
    e
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProfileResult {
    pub model: String,
    pub ollama_version: Option<String>,
    /// The tag put before the user's prompt, so Ollama cannot answer from a cached copy of it.
    pub prompt_tag: String,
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
    /// llama.cpp's configuration from Ollama's log, when the log is readable.
    pub engine_config: Option<EngineConfig>,
    /// Why Ollama's log could not be read, when it could not (for example a system journal this
    /// account may not read), so the UI can say what to change.
    pub engine_config_note: Option<String>,
    /// What each NPU did during the run, measured rather than assumed.
    pub npu: Vec<NpuActivity>,
}

/// NPU engine time between the request and the last token, from DXCore's running-time counters:
/// for all processes, and the part Windows attributes to Ollama's own processes.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct NpuActivity {
    pub name: String,
    pub luid: String,
    /// All processes (ms); None when Windows does not report NPU running time.
    pub busy_ms: Option<f64>,
    /// Ollama's processes (ms); None when Windows cannot attribute NPU time to processes.
    pub ollama_busy_ms: Option<f64>,
    pub ollama_processes: usize,
    pub window_ms: f64,
}

/// An NPU's cumulative running time (µs) for all processes and for each Ollama process.
struct NpuSnapshot {
    total: Option<u64>,
    ollama: Option<BTreeMap<u32, u64>>,
}

#[cfg(windows)]
fn npu_snapshot(luid: &str) -> NpuSnapshot {
    use crate::telemetry::dxcore;
    let ollama = ollama_pids().into_iter().map(|pid| dxcore::busy_us_for_process(luid, pid).map(|t| (pid, t))).collect::<Option<BTreeMap<_, _>>>();
    NpuSnapshot { total: dxcore::busy_us(luid), ollama }
}

#[cfg(not(windows))]
fn npu_snapshot(_luid: &str) -> NpuSnapshot {
    NpuSnapshot { total: None, ollama: None }
}

/// Process ids of Ollama's server and runners ("ollama.exe", "ollama app.exe", and older
/// "ollama_llama_server.exe").
#[cfg(windows)]
fn ollama_pids() -> Vec<u32> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
    let Ok(snap) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else { return Vec::new() };
    let mut out = Vec::new();
    let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut ok = unsafe { Process32FirstW(snap, &mut e) }.is_ok();
    while ok {
        let end = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
        if String::from_utf16_lossy(&e.szExeFile[..end]).to_ascii_lowercase().starts_with("ollama") {
            out.push(e.th32ProcessID);
        }
        ok = unsafe { Process32NextW(snap, &mut e) }.is_ok();
    }
    unsafe {
        let _ = CloseHandle(snap);
    }
    out
}

/// NPU time over the window between two snapshots. A process that appeared during the run (a
/// runner Ollama started) counts from zero.
fn npu_activity(name: &str, luid: &str, before: &NpuSnapshot, after: &NpuSnapshot, window_ms: f64) -> NpuActivity {
    let busy_ms = match (before.total, after.total) {
        (Some(a), Some(b)) => Some(b.saturating_sub(a) as f64 / 1e3),
        _ => None,
    };
    let (ollama_busy_ms, ollama_processes) = match (&before.ollama, &after.ollama) {
        (Some(a), Some(b)) => (Some(b.iter().map(|(pid, t)| t.saturating_sub(*a.get(pid).unwrap_or(&0))).sum::<u64>() as f64 / 1e3), b.len()),
        (_, Some(b)) => (None, b.len()),
        _ => (None, 0),
    };
    NpuActivity { name: name.into(), luid: luid.into(), busy_ms, ollama_busy_ms, ollama_processes, window_ms }
}

/// Longest line accepted from Ollama's stream. One token's line is a few hundred bytes; 1 MiB is far
/// beyond a real one, and still bounded.
const MAX_LINE: u64 = 1 << 20;

const STOPPED: &str = "Stopped. The run was not recorded.";

/// The non-empty lines of a streamed response, requested and read on their own thread so that the
/// caller can stop waiting at any time: Ollama answers nothing, not even its headers, until it has
/// loaded the model and evaluated the prompt. The thread ends, dropping the connection, at the end
/// of the stream, at an error, or at the first line after the caller has stopped listening; Ollama
/// stops generating when the connection closes.
fn stream_lines(request: impl FnOnce() -> Result<Response, String> + Send + 'static) -> Result<mpsc::Receiver<Result<String, String>>, String> {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("machlume-ollama-stream".into())
        .spawn(move || {
            let resp = match request() {
                Ok(resp) => resp,
                Err(e) => {
                    let _ = tx.send(Err(e));
                    return;
                }
            };
            let mut reader = BufReader::new(resp.into_body().into_reader());
            loop {
                match read_line(&mut reader, MAX_LINE) {
                    Ok(None) => break,
                    Ok(Some(line)) if line.trim().is_empty() => {}
                    Ok(Some(line)) => {
                        if tx.send(Ok(line)).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = tx.send(Err(e));
                        break;
                    }
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(rx)
}

/// One line of `r` without its line ending, at most `max` bytes; `None` at the end of the stream.
/// A line that never ends would otherwise be buffered without bound.
fn read_line(r: &mut impl BufRead, max: u64) -> Result<Option<String>, String> {
    let mut buf = Vec::new();
    r.by_ref().take(max + 1).read_until(b'\n', &mut buf).map_err(|e| e.to_string())?;
    if buf.is_empty() {
        return Ok(None);
    }
    if buf.last() == Some(&b'\n') {
        buf.pop();
        if buf.last() == Some(&b'\r') {
            buf.pop();
        }
    } else if buf.len() as u64 > max {
        return Err(format!("Ollama sent a line of more than {max} bytes, which is not one of its answers."));
    }
    String::from_utf8(buf).map(Some).map_err(|e| e.to_string())
}

/// `npus` are the (name, LUID) of the NPUs whose activity the run records. Setting `cancel` stops
/// the run, also while Ollama is still loading the model.
pub fn profile(state: &Shared, req: ProfileRequest, npus: &[(String, String)], cancel: &AtomicBool, emit: impl Fn(ProfileEvent)) -> Result<ProfileResult, String> {
    let url = base()?;
    let version = match get_json("/api/version") {
        Ok(v) => v["version"].as_str().map(str::to_string),
        Err(e) => return Err(format!("Ollama is not reachable at {url} ({e}). Start Ollama and try again.")),
    };
    if version.is_none() {
        return Err(format!("Ollama at {url} did not say its version. Start Ollama and try again."));
    }
    if crate::lock(state).paused {
        return Err("Collection is paused on the Live monitor, so this run would have no hardware readings. Resume collection there, then profile again.".into());
    }
    if req.unload_before.unwrap_or(false) {
        unload(&req.model);
        // Give the runner time to release memory, so the baseline shows the unloaded state.
        for _ in 0..15 {
            if cancel.load(Ordering::SeqCst) {
                return Err(STOPPED.into());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    let now = || crate::lock(state).now_ms();
    let log_before = log_mark();
    let baseline = req.baseline_s.unwrap_or(5.0).clamp(0.0, 60.0);
    let npu_before: Vec<NpuSnapshot> = npus.iter().map(|(_, l)| npu_snapshot(l)).collect();
    let t_request = now();
    emit(ProfileEvent::Started { t_ms: t_request });
    let mut options = json!({ "temperature": 0, "top_k": 1, "num_predict": req.num_predict.clamp(1, 4096) });
    if let Some(ctx) = req.num_ctx {
        options["num_ctx"] = json!(ctx.clamp(256, 131072));
    }
    if let Some(n) = req.num_thread {
        options["num_thread"] = json!(n.clamp(1, 1024));
    }
    // Ollama reuses the KV cache of a matching prompt prefix and has no switch to turn that off, so a
    // repeated prompt would report a few milliseconds of "prefill". A unique tag at the start of the
    // user's prompt makes every run evaluate it; what still matches the previous run (the chat
    // template's opening, the tag's first characters) is counted by Ollama as cached, see below.
    let prompt_tag = format!("Run {:x}. ", telemetry::wall_ms() as u64);
    let prompt = format!("{prompt_tag}{}", req.prompt);
    let body = json!({ "model": req.model, "prompt": prompt, "stream": true, "options": options });
    let (generate, endpoint) = (agent(Duration::from_secs(1800)), format!("{url}/api/generate"));
    let lines = stream_lines(move || checked(generate.post(&endpoint).send_json(body).map_err(|e| e.to_string())?))?;
    let mut first: Option<f64> = None;
    let mut tokens = 0u32;
    let mut chars = 0usize;
    let mut last = Value::Null;
    loop {
        let line = match lines.recv_timeout(Duration::from_millis(100)) {
            Ok(line) => line?,
            Err(mpsc::RecvTimeoutError::Timeout) if cancel.load(Ordering::SeqCst) => return Err(STOPPED.into()),
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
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
        if cancel.load(Ordering::SeqCst) {
            return Err(STOPPED.into());
        }
    }
    // A stream that ends without its final record (Ollama stopped or crashed) carries no timings,
    // and a run of zeros must not be saved as a measurement.
    if last.is_null() {
        return Err("Ollama stopped before the run finished, so it reported no timings. Check that Ollama is still running, then try again.".into());
    }
    let t_done = now();
    emit(ProfileEvent::Done { t_ms: t_done });
    let npu = npus.iter().zip(&npu_before).map(|((name, l), before)| npu_activity(name, l, before, &npu_snapshot(l), t_done - t_request)).collect();
    let engine = engine_timings(&last);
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
        let c = crate::lock(state);
        let from = t_request - baseline * 1e3;
        let to = t_done + 2000.0;
        (c.catalog_now(), c.history.iter().filter(|s| s.t_ms >= from && s.t_ms <= to).cloned().collect::<Vec<_>>())
    };
    let (engine_config, engine_config_note) = engine_config(&log_before);
    Ok(ProfileResult {
        model: req.model,
        ollama_version: version,
        prompt_tag,
        request_ms: t_request,
        first_token_ms: first,
        done_ms: t_done,
        engine,
        phases,
        loaded,
        output_chars: chars,
        catalog,
        samples,
        engine_config,
        engine_config_note,
        npu,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ollama_says_why_it_refused() {
        // Ollama 0.40's answer when a model does not fit, and the forms an error can take.
        assert_eq!(
            ollama_error(500, r#"{"error":"model requires more system memory (9.6 GiB) than is available (6.2 GiB)"}"#),
            "Ollama: model requires more system memory (9.6 GiB) than is available (6.2 GiB)"
        );
        assert_eq!(ollama_error(404, r#"{"error":"model \"x\" not found, try pulling it first"}"#), r#"Ollama: model "x" not found, try pulling it first"#);
        assert_eq!(ollama_error(503, "server busy"), "Ollama: server busy");
        assert_eq!(ollama_error(502, ""), "Ollama answered HTTP 502.");
        assert_eq!(ollama_error(500, "<html><body>proxy error</body></html>"), "Ollama answered HTTP 500.");
        assert!(ollama_error(302, "").contains("follows no redirects"));
    }

    #[test]
    fn stream_lines_are_bounded() {
        let mut r = BufReader::new(&b"{\"a\":1}\r\n\n{\"b\":2}\nlast"[..]);
        assert_eq!(read_line(&mut r, 64).unwrap().as_deref(), Some("{\"a\":1}"));
        assert_eq!(read_line(&mut r, 64).unwrap().as_deref(), Some(""));
        assert_eq!(read_line(&mut r, 64).unwrap().as_deref(), Some("{\"b\":2}"));
        assert_eq!(read_line(&mut r, 64).unwrap().as_deref(), Some("last"));
        assert_eq!(read_line(&mut r, 64).unwrap(), None);
        // Exactly the limit is a line; one byte more without an end is refused.
        assert_eq!(read_line(&mut BufReader::new(&b"12345678\n"[..]), 8).unwrap().as_deref(), Some("12345678"));
        assert!(read_line(&mut BufReader::new(&b"123456789"[..]), 8).unwrap_err().contains("more than 8 bytes"));
    }

    #[test]
    fn absurd_tensor_shapes_are_unknown_not_wrapped() {
        let show = json!({
            "model_info": { "general.architecture": "llama", "llama.embedding_length": 8, "llama.block_count": 1, "llama.attention.head_count": 1 },
            "tensors": [
                { "name": "blk.0.attn_q.weight", "type": "F16", "shape": [8, 8] },
                { "name": "blk.0.ffn_up.weight", "type": "F16", "shape": [u64::MAX, 4] },
            ],
        });
        let f = facts_from_show("m", &show).unwrap();
        assert_eq!(f.tensor_bytes, 128);
        assert_eq!(f.unknown_types.len(), 1);
        assert!(f.unknown_types[0].starts_with("blk.0.ffn_up.weight (shape"), "{:?}", f.unknown_types);
    }

    #[test]
    fn npu_time_is_attributed_per_process() {
        let before = NpuSnapshot { total: Some(1_000), ollama: Some(BTreeMap::from([(10, 500)])) };
        // Ollama's server used 2 ms more; a runner started during the run used 3 ms.
        let after = NpuSnapshot { total: Some(9_000), ollama: Some(BTreeMap::from([(10, 2_500), (11, 3_000)])) };
        let a = npu_activity("NPU", "luid_x", &before, &after, 4_000.0);
        assert_eq!((a.busy_ms, a.ollama_busy_ms, a.ollama_processes), (Some(8.0), Some(5.0), 2));
        let unknown = NpuSnapshot { total: None, ollama: None };
        let b = npu_activity("NPU", "luid_x", &unknown, &unknown, 1.0);
        assert_eq!((b.busy_ms, b.ollama_busy_ms), (None, None));
    }

    #[cfg(windows)]
    #[test]
    fn lists_processes_without_this_one() {
        // A process list is readable; this test process is not Ollama.
        assert!(!ollama_pids().contains(&std::process::id()));
    }

    #[test]
    fn ollama_address_from_ollama_host() {
        let url = |h: &str| ollama_url(Some(h));
        assert_eq!(ollama_url(None).unwrap(), "http://127.0.0.1:11434");
        assert_eq!(url("").unwrap(), "http://127.0.0.1:11434");
        // Every interface, as Ollama's server reads it, is reached over loopback.
        assert_eq!(url("0.0.0.0").unwrap(), "http://127.0.0.1:11434");
        assert_eq!(url("0.0.0.0:8080").unwrap(), "http://127.0.0.1:8080");
        assert_eq!(url(":11500").unwrap(), "http://127.0.0.1:11500");
        assert_eq!(url("[::]:9000").unwrap(), "http://127.0.0.1:9000");
        assert_eq!(url("\"127.0.0.1:1234\"").unwrap(), "http://127.0.0.1:1234");
        assert_eq!(url("localhost:11434").unwrap(), "http://127.0.0.1:11434");
        assert_eq!(url("::1").unwrap(), "http://[::1]:11434");
        assert_eq!(url("[::1]:11434").unwrap(), "http://[::1]:11434");
        // Ollama's own defaults: port 80 after "http://", and its default port for a bad one.
        assert_eq!(url("http://127.0.0.1").unwrap(), "http://127.0.0.1:80");
        assert_eq!(url("127.0.0.1:99999").unwrap(), "http://127.0.0.1:11434");
        assert_eq!(url("http://127.0.0.1:11434/ollama/").unwrap(), "http://127.0.0.1:11434/ollama");
        // Another machine, or TLS, is refused: the profile would pair its timings with this PC's sensors.
        assert!(url("192.168.1.5:11434").unwrap_err().contains("192.168.1.5"));
        assert!(url("ollama.com").is_err());
        assert!(url("https://127.0.0.1:11434").is_err());
    }

    #[test]
    fn prefill_speed_leaves_out_cached_prompt_tokens() {
        let last = json!({ "load_duration": 30e6, "prompt_eval_count": 60, "prompt_eval_cached_count": 10, "prompt_eval_duration": 1e9, "eval_count": 65, "eval_duration": 4e9, "total_duration": 5.1e9 });
        let e = engine_timings(&last);
        assert_eq!((e.prompt_tokens, e.prompt_cached), (60, Some(10)));
        assert_eq!(e.prefill_tps, 50.0);
        assert_eq!(e.decode_tps, 16.0);
        // Older Ollama versions do not report the cached count: every prompt token counts.
        let old = engine_timings(&json!({ "prompt_eval_count": 60, "prompt_eval_duration": 1e9 }));
        assert_eq!((old.prompt_cached, old.prefill_tps), (None, 60.0));
    }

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
                { "name": "blk.0.attn_k.weight", "type": "Q4_0", "shape": [64, 32] },
                { "name": "blk.0.ffn_up.weight", "type": "Q4_0", "shape": [64, 128] },
                { "name": "blk.0.attn_norm.weight", "type": "F32", "shape": [64] },
                { "name": "blk.0.ffn_norm.weight", "type": "F32", "shape": [64] },
                { "name": "blk.0.attn_q_norm.weight", "type": "F32", "shape": [16] },
                { "name": "output.weight", "type": "Q6_K", "shape": [64, 4096] }
            ],
            "modelfile": "# FROM m:latest\n\nFROM C:\\Users\\x\\.ollama\\models\\blobs\\sha256-6a0746a1ec\nTEMPLATE x"
        });
        let f = facts_from_show("m", &show).unwrap();
        assert_eq!(f.layers, 2);
        assert_eq!(f.head_dim, 16);
        assert_eq!(f.kv_heads, 2);
        assert_eq!(f.op_bytes.attn, (64 * 64 + 64 * 32) / 32 * 18);
        assert_eq!(f.op_params.attn, 64 * 64 + 64 * 32);
        assert_eq!((f.attn_dims.q, f.attn_dims.kv), (64, 32));
        assert_eq!(f.op_params.head, 64 * 4096);
        assert_eq!(f.op_bytes.ffn, 64 * 128 / 32 * 18);
        assert_eq!(f.op_bytes.embed, 64 * 100 / 32 * 18);
        assert_eq!(f.op_bytes.head, 64 * 4096 / 256 * 210);
        assert_eq!(f.head_type, "Q6_K");
        assert!(!f.head_tied);
        assert_eq!(f.tensor_bytes, f.op_bytes.attn + f.op_bytes.ffn + f.op_bytes.embed + f.op_bytes.head + 64 * 4 * 2 + 16 * 4);
        assert_eq!(f.norms_per_layer, 2);
        assert!(f.qk_norm && !f.qkv_bias);
        assert_eq!(f.blob.as_deref(), Some("6a0746a1ec"));
    }

    /// Lines as Ollama 0.13's llama.cpp runner writes them (from the development PC's server log).
    const LOG: &str = r#"time=2026-10-24T11:58:52.911+05:30 level=INFO source=runner.go:405 msg="dropping integrated GPU; to enable, set OLLAMA_IGPU_ENABLE=1" id=0 library=Vulkan compute=0.0 name=Vulkan0 description="Intel(R) Graphics" libdirs=ollama,vulkan
load_backend: loaded CPU backend from C:\Users\x\AppData\Local\Programs\Ollama\lib\ollama\ggml-cpu-alderlake.dll
cmn  common_param: system_info: n_threads = 7 (n_threads_batch = 7) / 14 | CPU : SSE3 = 1 | SSSE3 = 1 | AVX = 1 | AVX_VNNI = 1 | AVX2 = 1 | F16C = 1 | FMA = 1 | BMI2 = 1 | LLAMAFILE = 1 | OPENMP = 1 | REPACK = 1 | 
llama_model_loader: loaded meta data with 22 key-value pairs and 291 tensors from C:\Users\x\.ollama\models\blobs\sha256-6a0746a1ec1a (version GGUF V3 (latest))
load_tensors: offloaded 0/33 layers to GPU
load_tensors:          CPU model buffer size =   693.80 MiB
load_tensors:   CPU_REPACK model buffer size =  3744.00 MiB
llama_context: n_ctx                 = 4096
llama_context: n_ctx_seq             = 4096
llama_context: n_batch               = 512
llama_context: n_ubatch              = 512
llama_context: flash_attn            = auto
"#;

    #[test]
    fn engine_config_from_the_log() {
        let c = parse_engine_config(LOG, 0).unwrap();
        assert!(c.from_this_run);
        assert_eq!(c.cpu_backend.as_deref(), Some("alderlake"));
        assert_eq!((c.threads, c.threads_batch, c.hardware_threads), (Some(7), Some(7), Some(14)));
        assert!(c.features.iter().any(|f| f == "AVX_VNNI") && c.features.iter().any(|f| f == "REPACK") && c.features.iter().any(|f| f == "SSE3"));
        assert_eq!(c.model_blob.as_deref(), Some("6a0746a1ec1a"));
        assert_eq!(c.repack_mib, Some(3744.0));
        assert_eq!(c.cpu_buffer_mib, Some(693.8));
        assert_eq!(c.gpu_layers.as_deref(), Some("0/33"));
        assert_eq!((c.n_ctx, c.n_batch, c.n_ubatch), (Some(4096), Some(512), Some(512)));
        assert_eq!(c.flash_attn.as_deref(), Some("auto"));
        assert!(c.igpu_dropped.unwrap().starts_with("Intel(R) Graphics"));
        // A log that ended before this run's offset describes an earlier load.
        assert!(!parse_engine_config(LOG, LOG.len()).unwrap().from_this_run);
        assert_eq!(parse_engine_config("nothing here", 0), None);
    }
}
