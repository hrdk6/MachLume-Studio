import data from "../data/models.json";
import type { ModelArch, QuantId } from "./types";

export const MODELS: readonly ModelArch[] = data.models as unknown as ModelArch[];
export const ENGINE_VERSION: string = data.engine;

export function modelById(id: string): ModelArch | undefined {
  return MODELS.find((m) => m.id === id);
}

/** The smallest model with a 4-bit build: the default for Verify on unknown devices. */
export const DEFAULT_VERIFY_MODEL = "smollm2-360m";

/** Pick the engine build for a model on this device: f16 builds need the shader-f16 feature. */
export function verifyQuantFor(m: ModelArch, hasF16: boolean, preferred: QuantId = "q4f16_1"): QuantId | null {
  const order: QuantId[] = hasF16 ? [preferred, "q4f16_1", "q4f32_1", "q0f16", "q0f32"] : ["q4f32_1", "q0f32"];
  for (const q of order) {
    const b = m.engine[q];
    if (b && (hasF16 || !b.requiresF16)) return q;
  }
  return null;
}
