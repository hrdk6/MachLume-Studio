// Gathers architecture values from official model configs and engine facts from the WebLLM
// builds, so src/data/models.json can be regenerated and audited.
// Usage: node scripts/fetch-model-data.mjs > scripts/out/model-facts.json
// Nothing here is invented: every field is copied from a fetched file whose URL is recorded.
import { prebuiltAppConfig } from "@mlc-ai/web-llm";

const MODELS = [
  { id: "smollm2-135m", hf: "HuggingFaceTB/SmolLM2-135M-Instruct", mlc: "SmolLM2-135M-Instruct" },
  { id: "smollm2-360m", hf: "HuggingFaceTB/SmolLM2-360M-Instruct", mlc: "SmolLM2-360M-Instruct" },
  { id: "qwen2.5-0.5b", hf: "Qwen/Qwen2.5-0.5B-Instruct", mlc: "Qwen2.5-0.5B-Instruct" },
  { id: "qwen3-0.6b", hf: "Qwen/Qwen3-0.6B", mlc: "Qwen3-0.6B" },
  { id: "llama3.2-1b", hf: "meta-llama/Llama-3.2-1B-Instruct", mlc: "Llama-3.2-1B-Instruct" },
  { id: "tinyllama-1.1b", hf: "TinyLlama/TinyLlama-1.1B-Chat-v1.0", mlc: "TinyLlama-1.1B-Chat-v1.0" },
  { id: "qwen2.5-1.5b", hf: "Qwen/Qwen2.5-1.5B-Instruct", mlc: "Qwen2.5-1.5B-Instruct" },
  { id: "qwen3-1.7b", hf: "Qwen/Qwen3-1.7B", mlc: "Qwen3-1.7B" },
  { id: "smollm2-1.7b", hf: "HuggingFaceTB/SmolLM2-1.7B-Instruct", mlc: "SmolLM2-1.7B-Instruct" },
  { id: "gemma2-2b", hf: "google/gemma-2-2b-it", mlc: "gemma-2-2b-it" },
  { id: "llama3.2-3b", hf: "meta-llama/Llama-3.2-3B-Instruct", mlc: "Llama-3.2-3B-Instruct" },
  { id: "qwen2.5-3b", hf: "Qwen/Qwen2.5-3B-Instruct", mlc: "Qwen2.5-3B-Instruct" },
  { id: "phi3.5-mini", hf: "microsoft/Phi-3.5-mini-instruct", mlc: "Phi-3.5-mini-instruct" },
  { id: "qwen3-4b", hf: "Qwen/Qwen3-4B", mlc: "Qwen3-4B" },
  { id: "qwen3-30b-a3b", hf: "Qwen/Qwen3-30B-A3B", mlc: null },
];
const QUANTS = ["q0f32", "q0f16", "q4f32_1", "q4f16_1"];

async function getJson(url) {
  const r = await fetch(url, { headers: { "User-Agent": "machlume-studio-data-script" } });
  if (!r.ok) return { error: r.status };
  return r.json();
}

const out = { generated: new Date().toISOString(), webllm: "0.2.86", models: [] };
for (const m of MODELS) {
  const configUrl = `https://huggingface.co/${m.hf}/resolve/main/config.json`;
  const config = await getJson(configUrl);
  const entry = { id: m.id, hf: m.hf, configUrl, config: config.error ? null : config, configError: config.error ?? null, builds: {} };
  if (m.mlc) {
    for (const q of QUANTS) {
      const modelId = `${m.mlc}-${q}-MLC`;
      const rec = prebuiltAppConfig.model_list.find((x) => x.model_id === modelId);
      if (!rec) continue;
      const base = `${rec.model}/resolve/main/`;
      const tc = await getJson(`${base}tensor-cache.json`);
      const chat = await getJson(`${base}mlc-chat-config.json`);
      entry.builds[q] = {
        modelId,
        repo: rec.model,
        vramMB: rec.vram_required_MB,
        requiresF16: (rec.required_features ?? []).includes("shader-f16"),
        defaultContext: rec.overrides?.context_window_size ?? chat.context_window_size,
        paramBytes: tc.metadata?.ParamBytes ?? null,
        bitsPerParam: tc.metadata?.BitsPerParam ?? null,
        paramCount: tc.metadata?.ParamSize ?? null,
        downloadBytes: tc.records ? tc.records.reduce((s, r) => s + r.nbytes, 0) : null,
        prefillChunk: chat.prefill_chunk_size ?? null,
        mlcModelConfig: chat.model_config ?? null,
        chatConfigUrl: `${base}mlc-chat-config.json`,
        tensorCacheUrl: `${base}tensor-cache.json`,
      };
    }
  }
  out.models.push(entry);
  console.error(`${m.id}: config ${config.error ? `HTTP ${config.error}` : "ok"}, builds ${Object.keys(entry.builds).join(",")}`);
}
console.log(JSON.stringify(out, null, 1));
