import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { Stat } from "../../bench/types";
import type { Figure } from "../../desktop/analysis";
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

/**
 * Commands, settings and file paths in a sentence. Paths: Windows ("C:\\..."), the home folder ("~/...")
 * and the Linux system folders ("/usr/...", "/dev/accel"), never ending in the sentence's punctuation.
 * Commands: Ollama's, and the few sudo lines the app tells people to run themselves. One capturing group
 * only, so that splitting keeps each literal once.
 */
const LITERAL = new RegExp(
  "(" +
    [
      String.raw`\/set parameter \S+ \d+`,
      String.raw`ollama pull [^\s,]*[^\s,.]`,
      String.raw`sudo (?:apt install|dnf install|systemctl [a-z-]+|usermod -aG \w+) [^\s,)]*[^\s,).]`,
      String.raw`Environment="[A-Z_]+=[^"\s]*"`,
      String.raw`\[Service\]`,
      "num_thread",
      String.raw`num_ctx \d+`,
      String.raw`OLLAMA_[A-Z_]+=\d+`,
      String.raw`[A-Z]:\\[^\s),]*[^\s),.]`,
      String.raw`~\/[^\s),]*[^\s),.]`,
      String.raw`\/(?:usr|dev|sys|proc|etc|opt|var|lib|lib64|home|run|tmp)\/[^\s),]*[^\s),.]`,
    ].join("|") +
    ")",
);

/** Plain text and literals in turn: every odd part is a command, a setting or a file path. */
export const splitLiterals = (text: string): string[] => text.split(LITERAL);

/** A sentence with its commands, settings and file paths set as code, so they read as things to type. */
export function Literal(props: { text: string }) {
  return <>{splitLiterals(props.text).map((p, i) => (i % 2 ? <code>{p}</code> : p))}</>;
}

/** A finding's numbers, label over value like every other readout. */
export function Figures(props: { list: Figure[] }) {
  return (
    <dl class="figures">
      {props.list.map((f) => (
        <div>
          <dt>{f.label}</dt>
          <dd>
            {f.value}
            {f.unit && <small>{f.unit}</small>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * One row of a `.findings` list: what was found, how far to trust it, the numbers that carry it and the
 * evidence in words. A lamp only lights when the state means something; plain facts stay neutral.
 */
export function Finding(props: { state?: "ok" | "warn" | "bad" | "info"; title: string; tag?: ComponentChildren; figures?: Figure[]; children?: ComponentChildren }) {
  return (
    <li class="finding">
      <span class="led" data-state={props.state} aria-hidden="true" />
      <div class="finding-text">
        <b>{props.title}</b> {props.tag}
        {props.children}
      </div>
      {props.figures && props.figures.length > 0 && <Figures list={props.figures} />}
    </li>
  );
}

const prefersReducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * A number that moves to its new value like a meter needle settling (ease-out, ~0.7 s).
 * From zero on first render when `fromZero`, otherwise only when the value changes.
 */
export function useSettled(target: number | null | undefined, fromZero = false): { value: number | null | undefined; settling: boolean } {
  const ok = target != null && Number.isFinite(target);
  const [shown, setShown] = useState<number | null | undefined>(fromZero && ok && !prefersReducedMotion() ? 0 : target);
  const [settling, setSettling] = useState(false);
  const current = useRef<number | null | undefined>(shown);
  useEffect(() => {
    const from = current.current;
    if (!ok || from == null || !Number.isFinite(from) || from === target || prefersReducedMotion()) {
      current.current = target;
      setShown(target);
      return;
    }
    const t0 = performance.now();
    const duration = 700;
    let raf = 0;
    setSettling(true);
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / duration);
      const v = from + (target! - from) * (1 - (1 - k) ** 3);
      current.current = v;
      setShown(v);
      if (k < 1) raf = requestAnimationFrame(step);
      else setSettling(false);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target]);
  return { value: shown, settling };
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
  /** Count up from zero on first render (fresh measurements). */
  settle?: boolean;
}) {
  const { stat } = props;
  const { value, settling } = useSettled(props.value, props.settle);
  return (
    <div class={`readout ${props.kind ?? ""} ${settling ? "settling" : ""}`}>
      <div class="label">
        {props.label}
        {props.tip && <Tip label={props.label}>{props.tip}</Tip>}
      </div>
      <div class="value" aria-live="off">
        <span class="sr-only">{props.value == null || !Number.isFinite(props.value) ? "not available" : sig(props.value, props.digits ?? 3)}</span>
        <span aria-hidden="true">{value == null || !Number.isFinite(value) ? "–" : sig(value, props.digits ?? 3)}</span>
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
export function SourceTag(props: { kind: "measured" | "manual" | "estimate" | "pure" | "calibrated" | "verified" | "predicted" }) {
  const text: Record<typeof props.kind, string> = {
    measured: "measured on this device",
    manual: "manual ceilings",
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

export function Segmented<T extends string>(props: { label: string; value: T; options: { value: T; label: string; disabled?: boolean }[]; onChange: (v: T) => void }) {
  return (
    <div class="segmented" role="group" aria-label={props.label}>
      {props.options.map((o) => (
        <button type="button" aria-pressed={o.value === props.value} disabled={o.disabled} onClick={() => props.onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}
