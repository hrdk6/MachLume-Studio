// Builds src/data/models.json from scripts/out/model-facts.json (fetched configs) plus the small
// overlay below. The overlay holds facts that are not plain config fields; each is either from the
// model card (URL given) or is an architecture fact that the unit tests confirm by reproducing the
// engine's exact parameter bytes (tensor-cache.json ParamBytes). Card parameter counts are only
// listed where the model card was fetched and read (Qwen, Phi-3.5, TinyLlama); gated cards are not.
// Usage: node scripts/fetch-model-data.mjs > scripts/out/model-facts.json && node scripts/build-models-json.mjs
import { readFileSync, writeFileSync } from "node:fs";

const facts = JSON.parse(readFileSync(new URL("./out/model-facts.json", import.meta.url), "utf8"));
// GGUF builds for the CPU engine (scripts/fetch-gguf-facts.mjs).
const gguf = JSON.parse(readFileSync(new URL("./out/gguf-facts.json", import.meta.url), "utf8"));
/** Context window the CPU engine allocates (llama.cpp reserves the whole KV cache up front). */
const CPU_CONTEXT = 2048;
const RETRIEVED = facts.generated.slice(0, 10);

const OVERLAY = {
  "smollm2-135m": { name: "SmolLM2-135M-Instruct", family: "SmolLM2", card: {} },
  "smollm2-360m": { name: "SmolLM2-360M-Instruct", family: "SmolLM2", card: {} },
  "qwen2.5-0.5b": { name: "Qwen2.5-0.5B-Instruct", family: "Qwen2.5", qkvBias: true, card: { totalParamsB: 0.49, nonEmbeddingParamsB: 0.36 } },
  "qwen3-0.6b": { name: "Qwen3-0.6B", family: "Qwen3", qkNorm: true, card: { totalParamsB: 0.6, nonEmbeddingParamsB: 0.44 } },
  "llama3.2-1b": { name: "Llama-3.2-1B-Instruct", family: "Llama 3.2", card: {} },
  "tinyllama-1.1b": { name: "TinyLlama-1.1B-Chat-v1.0", family: "TinyLlama", card: { totalParamsB: 1.1 } },
  "qwen2.5-1.5b": { name: "Qwen2.5-1.5B-Instruct", family: "Qwen2.5", qkvBias: true, card: { totalParamsB: 1.54, nonEmbeddingParamsB: 1.31 } },
  "qwen3-1.7b": { name: "Qwen3-1.7B", family: "Qwen3", qkNorm: true, card: { totalParamsB: 1.7, nonEmbeddingParamsB: 1.4 } },
  "smollm2-1.7b": { name: "SmolLM2-1.7B-Instruct", family: "SmolLM2", card: {} },
  "gemma2-2b": { name: "Gemma 2 2B IT", family: "Gemma 2", normsPerLayer: 4, tiedEmbeddings: true, card: {} },
  "llama3.2-3b": { name: "Llama-3.2-3B-Instruct", family: "Llama 3.2", card: {} },
  "qwen2.5-3b": { name: "Qwen2.5-3B-Instruct", family: "Qwen2.5", qkvBias: true, card: { totalParamsB: 3.09, nonEmbeddingParamsB: 2.77 } },
  "phi3.5-mini": { name: "Phi-3.5-mini-instruct", family: "Phi-3.5", card: { totalParamsB: 3.8 } },
  "qwen3-4b": { name: "Qwen3-4B", family: "Qwen3", qkNorm: true, card: { totalParamsB: 4.0, nonEmbeddingParamsB: 3.6 } },
  "qwen3-30b-a3b": {
    name: "Qwen3-30B-A3B (MoE)",
    family: "Qwen3",
    qkNorm: true,
    card: { totalParamsB: 30.5, nonEmbeddingParamsB: 29.9, activeParamsB: 3.3 },
    notes: "Mixture of experts: 128 experts, 8 active per token. No WebLLM build: prediction only.",
  },
};

const models = facts.models.map((m) => {
  const o = OVERLAY[m.id];
  const builds = Object.entries(m.builds);
  const fromHf = Boolean(m.config);
  const c = m.config ?? builds[0][1].mlcModelConfig;
  const heads = c.num_attention_heads;
  const arch = {
    id: m.id,
    name: o.name,
    family: o.family,
    source_url: `https://huggingface.co/${m.hf}`,
    config_url: fromHf ? m.configUrl : builds[0][1].chatConfigUrl,
    retrieved_on: RETRIEVED,
    layers: c.num_hidden_layers,
    dModel: c.hidden_size,
    heads,
    kvHeads: c.num_key_value_heads ?? heads,
    headDim: c.head_dim ?? c.hidden_size / heads,
    dFfn: c.intermediate_size,
    vocab: c.vocab_size,
    tiedEmbeddings: o.tiedEmbeddings ?? Boolean(c.tie_word_embeddings),
    qkvBias: o.qkvBias ?? Boolean(c.attention_bias),
    qkNorm: Boolean(o.qkNorm),
    normsPerLayer: o.normsPerLayer ?? 2,
    maxContext: c.max_position_embeddings ?? c.context_window_size,
    card: { ...o.card, card_url: `https://huggingface.co/${m.hf}` },
    engine: Object.fromEntries(
      builds.map(([q, b]) => [
        q,
        {
          modelId: b.modelId,
          vramMB: b.vramMB,
          paramBytes: b.paramBytes,
          downloadBytes: b.downloadBytes,
          requiresF16: b.requiresF16 || q.endsWith("f16") || q.includes("f16_"),
          defaultContext: b.defaultContext,
          prefillChunk: b.prefillChunk,
        },
      ]),
    ),
  };
  for (const g of gguf.builds.filter((b) => b.id === m.id)) {
    // The file must describe the same architecture as the config, or its bytes mean nothing here.
    const want = { blockCount: arch.layers, embeddingLength: arch.dModel, headCount: arch.heads, headCountKv: arch.kvHeads, feedForwardLength: arch.dFfn, vocab: arch.vocab };
    for (const [k, v] of Object.entries(want)) if (g[k] !== v) throw new Error(`${m.id} ${g.quant}: GGUF ${k} = ${g[k]}, config says ${v}`);
    arch.engine[g.quant] = {
      modelId: `${g.repo}/${g.file}`,
      url: g.url,
      paramBytes: g.tensorBytes,
      downloadBytes: g.fileBytes,
      requiresF16: false,
      defaultContext: Math.min(CPU_CONTEXT, arch.maxContext),
      prefillChunk: 512,
      opBytes: g.opBytes,
      layerTypes: g.layerTypes,
      headType: g.headType,
      headTied: g.headTied,
    };
  }
  if (!fromHf) arch.notes = "Official config is gated on Hugging Face; values read from the MLC build's mlc-chat-config.json (converted from the official config).";
  if (c.num_experts) arch.moe = { numExperts: c.num_experts, expertsPerToken: c.num_experts_per_tok, expertFfnDim: c.moe_intermediate_size };
  if (o.notes) arch.notes = o.notes;
  return arch;
});

const out = {
  $comment: "Generated by scripts/build-models-json.mjs from official configs, WebLLM 0.2.86 build metadata and GGUF file headers. Do not edit by hand.",
  engine: "@mlc-ai/web-llm@0.2.86",
  cpuEngine: "@wllama/wllama@3.8.1",
  retrieved_on: RETRIEVED,
  models,
};
writeFileSync(new URL("../src/data/models.json", import.meta.url), JSON.stringify(out, null, 1) + "\n");
writeFileSync(
  new URL("../shared/model-ids.ts", import.meta.url),
  `// Generated by scripts/build-models-json.mjs. Model ids the fleet API accepts.
export const MODEL_IDS = ${JSON.stringify(models.map((m) => m.id))} as const;
`,
);
console.log(`wrote ${models.length} models`);
