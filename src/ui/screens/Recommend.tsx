import { useMemo, useState } from "preact/hooks";
import { MODELS } from "../../model/catalog";
import { profileBackend } from "../../bench/types";
import { QUANTS } from "../../model/quant";
import { evaluateCandidates, paretoFront, QUALITY_METRICS, QUANT_EVIDENCE, rankPassing, reasonFor, type Axis } from "../../model/recommend";
import { calibrationFor } from "../../model/runs";
import { activeProfile, setState, useAppState } from "../../state/store";
import { useCaps } from "../caps";
import { dur, pct, sig } from "../format";
import { href } from "../router";
import { Field, Notice, NumberInput, Segmented, SourceTag, Why } from "../components/bits";
import { ParetoChart } from "../components/ParetoChart";
import { ProfilePicker } from "../components/ProfilePicker";

const AXES: { value: Axis; label: string }[] = [
  { value: "speed", label: "Speed" },
  { value: "memory", label: "Memory" },
  { value: "ttft", label: "TTFT" },
  { value: "quality", label: "Quality" },
];

export function Recommend() {
  const state = useAppState();
  const caps = useCaps();
  const profile = activeProfile(state);
  const [P, setP] = useState(256);
  const [maxTtftMs, setMaxTtft] = useState(0);
  const [minTps, setMinTps] = useState(0);
  const [metric, setMetric] = useState("mmlu-5shot-base");
  const [minQ, setMinQ] = useState(0);
  const [assumeQ4, setAssumeQ4] = useState(false);
  const [x, setX] = useState<Axis>("memory");
  const [y, setY] = useState<Axis>("speed");
  const ramGB = state.settings.ramGB;
  const cal = calibrationFor(profile, state.runs);
  const hasF16 = profile?.source === "measured" ? profile.env.features.includes("shader-f16") : caps?.gpu.kind === "ok" ? caps.gpu.hasF16 : null;
  // Candidates are the formats of the engine the profile describes: WebLLM builds (GPU) or GGUF files (CPU).
  const backend = profile ? profileBackend(profile) : "webgpu";

  const cands = useMemo(() => {
    if (!profile) return [];
    return evaluateCandidates(
      MODELS,
      profile.ceilings,
      {
        ramGB,
        promptTokens: P,
        genTokens: 128,
        maxTtftS: maxTtftMs > 0 ? maxTtftMs / 1e3 : null,
        minTps: minTps > 0 ? minTps : null,
        minQuality: minQ > 0 ? { metric, value: minQ } : null,
        assumeQ4Lossless: assumeQ4,
        hasF16,
        limits: profile.source === "measured" ? profile.env.limits : {},
        backend,
      },
      metric,
      state.runs.filter((r) => r.profileId === profile.id),
      cal,
    );
  }, [profile, ramGB, P, maxTtftMs, minTps, metric, minQ, assumeQ4, hasF16, state.runs, cal, backend]);

  const front = useMemo(() => paretoFront(cands.filter((c) => c.rejects.length === 0), [x, y]), [cands, x, y]);
  const ranked = rankPassing(cands, minQ > 0 ? metric : null);
  const rejected = cands.filter((c) => c.rejects.length > 0);
  const evidence = QUANT_EVIDENCE[0]!;

  return (
    <>
      <div class="page-head">
        <h1>Recommend a configuration</h1>
        <p>
          Every model and quantization in the data file, predicted on your ceilings, filtered by your limits. Quality comes only from published
          numbers; configurations without one are marked unknown rather than guessed.
        </p>
      </div>
      <ProfilePicker />
      {profile && (
        <section class="panel" aria-labelledby="con-h">
          <h2 id="con-h">Your limits</h2>
          <div class="fields">
            <Field label="RAM budget (GB)" id="r-ram" hint="0 = no limit">
              <NumberInput id="r-ram" value={ramGB ?? 0} min={0} max={512} step={0.5} onChange={(v) => setState((s) => ({ ...s, settings: { ...s.settings, ramGB: v > 0 ? v : null } }))} />
            </Field>
            <Field label="Prompt length (tokens)" id="r-p" hint="TTFT is predicted for this prompt.">
              <NumberInput id="r-p" value={P} min={1} max={32768} step={1} onChange={(v) => setP(Math.round(v))} />
            </Field>
            <Field label="Max TTFT (ms)" id="r-ttft" hint="0 = no target">
              <NumberInput id="r-ttft" value={maxTtftMs} min={0} max={600000} step={50} onChange={setMaxTtft} />
            </Field>
            <Field label="Min decode speed (tok/s)" id="r-tps" hint="0 = no target">
              <NumberInput id="r-tps" value={minTps} min={0} max={10000} step={1} onChange={setMinTps} />
            </Field>
          </div>
          <div class="fields" style={{ marginTop: 12 }}>
            <Field label="Quality metric" id="r-metric">
              <select id="r-metric" value={metric} onChange={(e) => setMetric((e.target as HTMLSelectElement).value)}>
                {Object.entries(QUALITY_METRICS).map(([id, mm]) => (
                  <option value={id}>{mm.label}</option>
                ))}
              </select>
            </Field>
            <Field label="Minimum score" id="r-minq" hint="0 = no quality filter">
              <NumberInput id="r-minq" value={minQ} min={0} max={100} step={1} onChange={setMinQ} />
            </Field>
          </div>
          <p class="small muted" style={{ marginTop: 6 }}>
            {QUALITY_METRICS[metric]?.note}
          </p>
          <label class="check small">
            <input type="checkbox" checked={assumeQ4} onChange={(e) => setAssumeQ4((e.target as HTMLInputElement).checked)} />
            Assume quantized builds ({backend === "cpu" ? "Q4_0, Q8_0" : "4-bit"}) keep the unquantized score (optimistic)
          </label>
          <p class="small faint">
            No source publishes quality for {backend === "cpu" ? "these GGUF files" : "MLC's q4 schemes"}. For context, Meta reports Llama 3.2 1B Instruct MMLU {evidence.bf16} in bf16 versus{" "}
            {Object.entries(evidence.variants)
              .map(([k, v]) => `${v} with ${k}`)
              .join(", ")}{" "}
            (different 4-bit methods, <a href={evidence.source_url}>source</a>).
          </p>
        </section>
      )}

      {profile && (
        <>
          <Notice kind={cal ? "ok" : "info"} title={cal ? "Speeds use your calibrated model" : "Speeds are pure roofline predictions"}>
            <p class="small">
              {cal
                ? `Fitted on ${cal.runs} verified runs (α = ${sig(cal.fit.alpha, 3)}, τ = ${dur(cal.fit.tau)}); leave-one-out median error TTFT ${cal.looMedianAbs.ttft === null ? "–" : pct(cal.looMedianAbs.ttft)}, decode ${cal.looMedianAbs.tpot === null ? "–" : pct(cal.looMedianAbs.tpot)}.`
                : "Pure predictions ignore engine overheads that Verify measures; on some devices they are optimistic by several times. Verify 3 runs to switch to calibrated speeds."}{" "}
              <a href={href("verify")}>Verify</a>
            </p>
          </Notice>

          <section class="panel" aria-labelledby="rank-h">
            <h2 id="rank-h">Recommended ({ranked.length} of {cands.length} pass)</h2>
            {ranked.length === 0 ? (
              <p class="small">Nothing meets every limit. The table of rejected configurations below shows which limit stopped each one.</p>
            ) : (
              <ol class="small" style={{ paddingLeft: 20 }}>
                {ranked.slice(0, 6).map((c, i) => (
                  <li style={{ marginBottom: 10 }}>
                    <b>
                      {c.model.name}, {QUANTS[c.quant].label}
                    </b>{" "}
                    {c.verified ? <SourceTag kind="verified" /> : <SourceTag kind="predicted" />}
                    {!c.hasBuild && <span class="tag estimate">no engine build</span>}
                    <div>{reasonFor(c, i, front.has(c.key))}</div>
                    {c.quality && (
                      <div class="faint">
                        Quality: {c.quality.entry.variant}, <a href={c.quality.entry.source_url}>source</a>
                        {c.quality.assumed ? " (assumed for this quantized build)" : ""}
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </section>

          <section class="panel" aria-labelledby="pareto-h">
            <h2 id="pareto-h">Trade-offs</h2>
            <div class="row" style={{ marginBottom: 8 }}>
              <span class="small muted">x</span>
              <Segmented label="x axis" value={x} onChange={setX} options={AXES.filter((a) => a.value !== y)} />
              <span class="small muted">y</span>
              <Segmented label="y axis" value={y} onChange={setY} options={AXES.filter((a) => a.value !== x)} />
            </div>
            <ParetoChart cands={cands} x={x} y={y} front={front} />
            <Why title="What is the frontier, and what is goodput?" course={{ chapter: "Ch 11, Serving LLMs (TTFT, TBT, goodput)", lectures: "30–34" }}>
              <p class="small">
                A configuration is on the frontier when no other one is at least as good on both shown axes and better on one. Everything else is
                dominated. TTFT and decode-speed limits work like service-level objectives: goodput counts only requests that meet both, so a
                configuration that is fast on average but misses the TTFT target adds nothing to goodput.
              </p>
            </Why>
          </section>

          <details class="why">
            <summary>Rejected configurations ({rejected.length}) and why</summary>
            <div class="body">
              <div class="table-wrap">
                <table>
                  <caption>The first limit each configuration fails.</caption>
                  <thead>
                    <tr>
                      <th scope="col">Configuration</th>
                      <th scope="col" class="wrap">
                        Eliminated by
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rejected.map((c) => (
                      <tr>
                        <th scope="row" style={{ fontWeight: 500 }} class="wrap">
                          {c.model.name}, {QUANTS[c.quant].label}
                        </th>
                        <td class="wrap" style={{ textAlign: "left" }}>
                          {c.rejects[0]}
                          {c.rejects.length > 1 && <span class="faint"> (+{c.rejects.length - 1} more)</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </details>
        </>
      )}
    </>
  );
}
