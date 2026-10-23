import type { ComponentChildren } from "preact";
import { useId, useState } from "preact/hooks";
import type { Stat } from "../../bench/types";
import { sig } from "../format";

/** Course reference shown under "Why?" panels (the owner's NPTEL notes, chapter + lectures). */
export interface CourseRef {
  chapter: string;
  lectures: string;
}

/** A "Why does this matter?" disclosure: one idea, tied to a course concept. */
export function Why(props: { title: string; children: ComponentChildren; course?: CourseRef; open?: boolean }) {
  return (
    <details class="why" open={props.open}>
      <summary>{props.title}</summary>
      <div class="body">
        {props.children}
        {props.course && (
          <p class="src">
            Course: NPTEL "Computer System Optimizations for ML", {props.course.chapter} (lectures {props.course.lectures}).
          </p>
        )}
      </div>
    </details>
  );
}

/** Inline one- or two-sentence explanation for a metric. Toggle button: works with touch and keyboard. */
export function Tip(props: { label: string; children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <button
        type="button"
        class="tip-btn"
        aria-expanded={open}
        aria-controls={id}
        aria-label={`What is ${props.label}?`}
        onClick={() => setOpen(!open)}
      >
        ?
      </button>
      {open && (
        <span id={id} class="tip-text" role="note">
          {props.children}
        </span>
      )}
    </>
  );
}

export function Notice(props: { kind?: "bad" | "warn" | "ok" | "info"; title?: string; children?: ComponentChildren; role?: "status" | "alert" }) {
  return (
    <div class={`notice ${props.kind ?? ""}`} role={props.role ?? (props.kind === "bad" ? "alert" : undefined)}>
      {props.title && <strong>{props.title}</strong>}
      {props.children}
    </div>
  );
}

export function Readout(props: {
  label: string;
  value: number | null | undefined;
  unit: string;
  stat?: Stat;
  kind?: "mem" | "comp" | "meas";
  tip?: ComponentChildren;
  digits?: number;
  note?: string;
}) {
  const { stat } = props;
  return (
    <div class={`readout ${props.kind ?? ""}`}>
      <div class="label">
        {props.label}
        {props.tip && <Tip label={props.label}>{props.tip}</Tip>}
      </div>
      <div class="value">
        {props.value == null || !Number.isFinite(props.value) ? "–" : sig(props.value, props.digits ?? 3)}
        <span class="unit">{props.unit}</span>
      </div>
      {stat && (
        <div class="spread">
          range {sig(stat.min)}–{sig(stat.max)}, CV {sig(stat.cv * 100, 2)}%, n = {stat.n}
        </div>
      )}
      {props.note && <div class="spread">{props.note}</div>}
    </div>
  );
}

/** Where a number came from. Shown next to every prediction. */
export function SourceTag(props: { kind: "measured" | "manual" | "fleet" | "estimate" | "pure" | "calibrated" | "verified" | "predicted" }) {
  const text: Record<typeof props.kind, string> = {
    measured: "measured on this device",
    manual: "manual ceilings",
    fleet: "fleet median",
    estimate: "model estimate",
    pure: "pure roofline",
    calibrated: "calibrated",
    verified: "verified run",
    predicted: "predicted",
  };
  const cls = props.kind === "measured" || props.kind === "verified" ? "measured" : "estimate";
  return <span class={`tag ${cls}`}>{text[props.kind]}</span>;
}

export function Field(props: { label: string; hint?: string; children: ComponentChildren; id?: string }) {
  return (
    <div class="field">
      <label for={props.id}>{props.label}</label>
      {props.children}
      {props.hint && <span class="hint">{props.hint}</span>}
    </div>
  );
}

export function NumberInput(props: {
  id: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (v: number) => void;
}) {
  return (
    <input
      id={props.id}
      type="number"
      inputMode="decimal"
      value={props.value}
      min={props.min}
      max={props.max}
      step={props.step ?? "any"}
      onChange={(e) => {
        const v = Number((e.target as HTMLInputElement).value);
        if (Number.isFinite(v)) props.onChange(Math.min(props.max ?? Infinity, Math.max(props.min ?? -Infinity, v)));
      }}
    />
  );
}

export function Segmented<T extends string>(props: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div class="segmented" role="group" aria-label={props.label}>
      {props.options.map((o) => (
        <button type="button" aria-pressed={o.value === props.value} onClick={() => props.onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}
