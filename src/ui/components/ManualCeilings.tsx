import { useState } from "preact/hooks";
import type { Ceilings, DeviceProfile, EnvSummary } from "../../bench/types";
import { newId, saveProfile } from "../../state/store";
import { Field, Notice } from "./bits";

type Key = keyof Ceilings;

const FIELDS: { key: Key; label: string; unit: string; required: boolean; hint: string }[] = [
  { key: "gemmF32", label: "Matmul throughput, f32", unit: "GFLOP/s", required: true, hint: "Achievable GEMM, not the datasheet peak." },
  { key: "gemmF16", label: "Matmul throughput, f16", unit: "GFLOP/s", required: false, hint: "Leave empty if f16 is not supported." },
  { key: "peakF32", label: "FMA peak, f32", unit: "GFLOP/s", required: true, hint: "Upper reference line on the roofline." },
  { key: "bwRead", label: "Memory bandwidth (stream read)", unit: "GB/s", required: true, hint: "Achievable, e.g. from a STREAM-style test." },
  { key: "bwGemvF32", label: "Matrix-vector bandwidth", unit: "GB/s", required: true, hint: "Decode-shaped reads; often a bit below stream read." },
  { key: "bwGemvQ4", label: "4-bit matrix-vector bandwidth", unit: "GB/s", required: false, hint: "Packed bytes per second including unpacking." },
  { key: "dispatchUs", label: "Per-dispatch overhead", unit: "µs", required: true, hint: "Cost of one extra GPU kernel launch." },
  { key: "syncUs", label: "GPU→CPU round trip", unit: "µs", required: true, hint: "One submit plus readback." },
];

/**
 * Manual ceilings for devices without WebGPU (or to test what-ifs). Starts empty on purpose:
 * the app never invents device numbers. Saved profiles are labelled "manual" everywhere.
 */
export function ManualCeilings(props: { env: EnvSummary; onSaved?: (p: DeviceProfile) => void }) {
  const [vals, setVals] = useState<Partial<Record<Key, string>>>({});
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string | null>(null);

  const save = (e: Event) => {
    e.preventDefault();
    const c: Partial<Ceilings> = {};
    for (const f of FIELDS) {
      const raw = vals[f.key]?.trim();
      if (!raw) {
        if (f.required) return setError(`"${f.label}" is required.`);
        continue;
      }
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0 || (f.key !== "dispatchUs" && f.key !== "syncUs" && v === 0)) return setError(`"${f.label}" must be a positive number.`);
      c[f.key] = v;
    }
    setError(null);
    const p: DeviceProfile = {
      id: newId(),
      createdAt: new Date().toISOString(),
      source: "manual",
      label: label.trim() || "Manual ceilings",
      env: props.env,
      ceilings: c as Ceilings,
    };
    saveProfile(p);
    props.onSaved?.(p);
  };

  return (
    <form onSubmit={save} aria-label="Manual ceilings">
      <p class="small muted">
        Enter numbers you trust, for example from a desktop benchmark or a datasheet you have checked. Predictions made from these are labelled
        "manual ceilings".
      </p>
      <div class="fields">
        <Field label="Profile name" id="mc-label">
          <input id="mc-label" type="text" value={label} maxLength={60} onInput={(e) => setLabel((e.target as HTMLInputElement).value)} placeholder="e.g. My laptop" />
        </Field>
        {FIELDS.map((f) => (
          <Field label={`${f.label} (${f.unit})${f.required ? "" : ", optional"}`} id={`mc-${f.key}`} hint={f.hint}>
            <input
              id={`mc-${f.key}`}
              type="number"
              inputMode="decimal"
              min="0"
              step="any"
              required={f.required}
              value={vals[f.key] ?? ""}
              onInput={(e) => setVals({ ...vals, [f.key]: (e.target as HTMLInputElement).value })}
            />
          </Field>
        ))}
      </div>
      {error && (
        <Notice kind="bad" role="alert">
          <p class="small">{error}</p>
        </Notice>
      )}
      <div class="row" style={{ marginTop: 12 }}>
        <button class="btn" type="submit">
          Save manual ceilings
        </button>
      </div>
    </form>
  );
}
