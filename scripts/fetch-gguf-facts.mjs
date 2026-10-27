// Reads the headers of the GGUF files the CPU engine (wllama / llama.cpp) downloads, so the model
// knows each build's exact bytes per tensor type. Only the header is fetched (HTTP range requests).
// Usage: node scripts/fetch-gguf-facts.mjs > scripts/out/gguf-facts.json
// Sources: the official Qwen repos and ggml-org where they publish Q4_0/Q8_0, otherwise bartowski's
// conversions (llama.cpp's own quantizer). Every URL is recorded.

const BUILDS = [
  { id: "smollm2-135m", quant: "gguf_q4_0", repo: "bartowski/SmolLM2-135M-Instruct-GGUF", file: "SmolLM2-135M-Instruct-Q4_0.gguf" },
  { id: "smollm2-135m", quant: "gguf_q8_0", repo: "bartowski/SmolLM2-135M-Instruct-GGUF", file: "SmolLM2-135M-Instruct-Q8_0.gguf" },
  { id: "smollm2-360m", quant: "gguf_q4_0", repo: "bartowski/SmolLM2-360M-Instruct-GGUF", file: "SmolLM2-360M-Instruct-Q4_0.gguf" },
  { id: "smollm2-360m", quant: "gguf_q8_0", repo: "bartowski/SmolLM2-360M-Instruct-GGUF", file: "SmolLM2-360M-Instruct-Q8_0.gguf" },
  { id: "qwen2.5-0.5b", quant: "gguf_q4_0", repo: "Qwen/Qwen2.5-0.5B-Instruct-GGUF", file: "qwen2.5-0.5b-instruct-q4_0.gguf" },
  { id: "qwen2.5-0.5b", quant: "gguf_q8_0", repo: "Qwen/Qwen2.5-0.5B-Instruct-GGUF", file: "qwen2.5-0.5b-instruct-q8_0.gguf" },
  { id: "qwen3-0.6b", quant: "gguf_q4_0", repo: "ggml-org/Qwen3-0.6B-GGUF", file: "Qwen3-0.6B-Q4_0.gguf" },
  { id: "qwen3-0.6b", quant: "gguf_q8_0", repo: "ggml-org/Qwen3-0.6B-GGUF", file: "Qwen3-0.6B-Q8_0.gguf" },
  { id: "llama3.2-1b", quant: "gguf_q4_0", repo: "bartowski/Llama-3.2-1B-Instruct-GGUF", file: "Llama-3.2-1B-Instruct-Q4_0.gguf" },
  { id: "llama3.2-1b", quant: "gguf_q8_0", repo: "bartowski/Llama-3.2-1B-Instruct-GGUF", file: "Llama-3.2-1B-Instruct-Q8_0.gguf" },
  { id: "qwen2.5-1.5b", quant: "gguf_q4_0", repo: "Qwen/Qwen2.5-1.5B-Instruct-GGUF", file: "qwen2.5-1.5b-instruct-q4_0.gguf" },
];

/** ggml types: [name, elements per block, bytes per block] (ggml/include/ggml.h, ggml.c type_traits). */
const TYPES = {
  0: ["F32", 1, 4],
  1: ["F16", 1, 2],
  2: ["Q4_0", 32, 18],
  3: ["Q4_1", 32, 20],
  6: ["Q5_0", 32, 22],
  7: ["Q5_1", 32, 24],
  8: ["Q8_0", 32, 34],
  9: ["Q8_1", 32, 36],
  10: ["Q2_K", 256, 84],
  11: ["Q3_K", 256, 110],
  12: ["Q4_K", 256, 144],
  13: ["Q5_K", 256, 176],
  14: ["Q6_K", 256, 210],
  15: ["Q8_K", 256, 292],
  30: ["BF16", 1, 2],
};

async function fetchRange(url, start, end) {
  const r = await fetch(url, { headers: { Range: `bytes=${start}-${end}`, "User-Agent": "machlume-studio-data-script" }, redirect: "follow" });
  if (!r.ok && r.status !== 206) throw new Error(`${url}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

async function fileSize(url) {
  const r = await fetch(url, { method: "HEAD", headers: { "User-Agent": "machlume-studio-data-script" }, redirect: "follow" });
  return Number(r.headers.get("x-linked-size") ?? r.headers.get("content-length"));
}

/** Parses a GGUF (v2/v3) header from a growing byte prefix of the file. */
async function readHeader(url) {
  let buf = await fetchRange(url, 0, 8 * 2 ** 20 - 1);
  const ensure = async (n) => {
    while (n > buf.length) {
      const more = await fetchRange(url, buf.length, buf.length + 8 * 2 ** 20 - 1);
      const next = new Uint8Array(buf.length + more.length);
      next.set(buf);
      next.set(more, buf.length);
      buf = next;
    }
  };
  let p = 0;
  const view = () => new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u32 = async () => (await ensure(p + 4), (p += 4), view().getUint32(p - 4, true));
  const u64 = async () => (await ensure(p + 8), (p += 8), Number(view().getBigUint64(p - 8, true)));
  const str = async () => {
    const n = await u64();
    await ensure(p + n);
    const s = new TextDecoder().decode(buf.subarray(p, p + n));
    p += n;
    return s;
  };
  const SIZES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
  const value = async (t) => {
    if (t === 8) return str();
    if (t === 9) {
      const at = await u32();
      const n = await u64();
      if (at === 8) {
        for (let i = 0; i < n; i++) await str();
        return { array: "string", length: n };
      }
      await ensure(p + n * SIZES[at]);
      p += n * SIZES[at];
      return { array: at, length: n };
    }
    const sz = SIZES[t];
    await ensure(p + sz);
    const v = view();
    const out = { 0: () => v.getUint8(p), 1: () => v.getInt8(p), 2: () => v.getUint16(p, true), 3: () => v.getInt16(p, true), 4: () => v.getUint32(p, true), 5: () => v.getInt32(p, true), 6: () => v.getFloat32(p, true), 7: () => v.getUint8(p) !== 0, 10: () => Number(v.getBigUint64(p, true)), 11: () => Number(v.getBigInt64(p, true)), 12: () => v.getFloat64(p, true) }[t]();
    p += sz;
    return out;
  };

  await ensure(4);
  const magic = new TextDecoder().decode(buf.subarray(0, 4));
  if (magic !== "GGUF") throw new Error(`${url}: not a GGUF file`);
  p = 4;
  const version = await u32();
  const nTensors = await u64();
  const nKv = await u64();
  const meta = {};
  for (let i = 0; i < nKv; i++) {
    const k = await str();
    const t = await u32();
    meta[k] = await value(t);
  }
  const tensors = [];
  for (let i = 0; i < nTensors; i++) {
    const name = await str();
    const nd = await u32();
    const dims = [];
    for (let d = 0; d < nd; d++) dims.push(await u64());
    const type = await u32();
    await u64(); // offset
    const [tname, blk, bytes] = TYPES[type] ?? [`type${type}`, 1, NaN];
    const elems = dims.reduce((a, b) => a * b, 1);
    tensors.push({ name, dims, type: tname, elems, bytes: (elems / blk) * bytes });
  }
  return { version, meta, tensors };
}

const out = { generated: new Date().toISOString(), builds: [] };
for (const b of BUILDS) {
  const url = `https://huggingface.co/${b.repo}/resolve/main/${b.file}`;
  const { version, meta, tensors } = await readHeader(url);
  const arch = meta["general.architecture"];
  const byType = {};
  for (const t of tensors) byType[t.type] = (byType[t.type] ?? 0) + t.bytes;
  const embed = tensors.find((t) => t.name === "token_embd.weight");
  const head = tensors.find((t) => t.name === "output.weight");
  const layerTypes = [...new Set(tensors.filter((t) => /^blk\.\d+\.(attn_(q|k|v|output)|ffn_(gate|up|down))\.weight$/.test(t.name)).map((t) => t.type))];
  const sum = (re) => tensors.filter((t) => re.test(t.name)).reduce((s, t) => s + t.bytes, 0);
  // Bytes the model reads per operation class: attention and FFN matrices of all layers, the LM head
  // (output.weight, or the tied embedding), and one embedding row per token.
  const opBytes = {
    attn: sum(/^blk\.\d+\.attn_(q|k|v|output)\.weight$/),
    ffn: sum(/^blk\.\d+\.ffn_(gate|up|down)\.weight$/),
    head: head ? head.bytes : (embed?.bytes ?? 0),
    embed: embed?.bytes ?? 0,
  };
  out.builds.push({
    ...b,
    url,
    fileBytes: await fileSize(url),
    ggufVersion: version,
    arch,
    contextLength: meta[`${arch}.context_length`],
    blockCount: meta[`${arch}.block_count`],
    embeddingLength: meta[`${arch}.embedding_length`],
    headCount: meta[`${arch}.attention.head_count`],
    headCountKv: meta[`${arch}.attention.head_count_kv`],
    feedForwardLength: meta[`${arch}.feed_forward_length`],
    vocab: meta["tokenizer.ggml.tokens"]?.length,
    fileType: meta["general.file_type"],
    tensorBytes: tensors.reduce((s, t) => s + t.bytes, 0),
    opBytes,
    byType,
    layerTypes,
    embedType: embed?.type,
    headType: head?.type ?? embed?.type,
    headTied: !head,
  });
  console.error(`${b.id} ${b.quant}: ${layerTypes.join("/")} layers, embed ${embed?.type}, head ${head?.type ?? "(tied)"}`);
}
console.log(JSON.stringify(out, null, 1));
