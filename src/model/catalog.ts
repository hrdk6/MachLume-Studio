import data from "../data/models.json";
import type { Backend } from "../bench/types";
import { quantIdsFor } from "./quant";
import type { ModelArch, QuantId } from "./types";

export const MODELS: readonly ModelArch[] = data.models as unknown as ModelArch[];
export const ENGINE_VERSION: string = data.engine;

export function modelById(id: string): ModelArch | undefined {
  return MODELS.find((m) => m.id === id);
}

/** The smallest model with a 4-bit build: the default for Verify on unknown devices. */
export const DEFAULT_VERIFY_MODEL = "smollm2-360m";
/** On a phone's CPU the 135M model keeps the download (92 MB) and the run (a few minutes) small. */
export const DEFAULT_CPU_VERIFY_MODEL_MOBILE = "smollm2-135m";

export function defaultVerifyModel(backend: Backend, mobile: boolean): string {
  return backend === "cpu" && mobile ? DEFAULT_CPU_VERIFY_MODEL_MOBILE : DEFAULT_VERIFY_MODEL;
}

/** Models that have at least one build the given engine can run. */
export function verifiableModels(backend: Backend): ModelArch[] {
  const ids = quantIdsFor(backend);
  return MODELS.filter((m) => ids.some((q) => m.engine[q]));
}

/** Pick the engine build for a model on this device: f16 builds need the shader-f16 feature; the CPU prefers 4-bit. */
export function verifyQuantFor(m: ModelArch, hasF16: boolean, preferred: QuantId = "q4f16_1", backend: Backend = "webgpu"): QuantId | null {
  if (backend === "cpu") return (["gguf_q4_0", "gguf_q8_0"] as QuantId[]).find((q) => m.engine[q]) ?? null;
  const order: QuantId[] = hasF16 ? [preferred, "q4f16_1", "q4f32_1", "q0f16", "q0f32"] : ["q4f32_1", "q0f32"];
  for (const q of order) {
    const b = m.engine[q];
    if (b && (hasF16 || !b.requiresF16)) return q;
  }
  return null;
}
