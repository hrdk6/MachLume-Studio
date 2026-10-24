import { useEffect, useRef, useState } from "preact/hooks";
import { profileBackend, profileCpuEngine, type BenchResult, type DeviceProfile } from "../../bench/types";
import { native, type HardwareInfo } from "../../desktop/native";
import { HIDDEN_MESSAGE } from "../../bench/visibility";
import { activeProfile, setState, useAppState } from "../../state/store";
import { useCaps } from "../caps";
import { sig } from "../format";
import { href } from "../router";
import { liveRoofs, profileRoofs } from "../roofs";
import { availableBackends, runMeasurement, type MeasureOutcome, type MeasureTarget } from "../measureRun";
import { Field, Notice, NumberInput, Readout, Segmented, Why } from "../components/bits";
import { GpuStateNotice } from "../components/GpuStateNotice";
import { ManualCeilings } from "../components/ManualCeilings";
import { RooflineChart } from "../components/RooflineChart";

const ERROR_TEXT: Record<string, string> = {
  "device-lost": "The GPU device was lost (the driver reset it, or the browser reclaimed it). Close other GPU-heavy tabs and try again.",
  oom: "The GPU ran out of memory for the bandwidth buffers. Close other tabs or apps and try again.",
  validation: "The browser rejected one of the benchmark shaders. This is a bug or an unsupported GPU; the message below has details.",
  internal: "The benchmark failed unexpectedly.",
  unsupported: "This backend is not available in this browser.",
  hidden: HIDDEN_MESSAGE,
};

export function BenchTable(props: { results: BenchResult[] }) {
  return (
    <div class="table-wrap">
      <table>
        <caption>Every benchmark, median of K repetitions after warm-up. CV = standard deviation / mean.</caption>
        <thead>
          <tr>
            <th scope="col">Benchmark</th>
            <th scope="col">Median</th>
            <th scope="col">Min</th>
            <th scope="col">Max</th>
            <th scope="col">CV</th>
            <th scope="col">n</th>
            <th scope="col">Timer</th>
          </tr>
        </thead>
        <tbody>
          {props.results.map((r) => (
            <tr>
              <th scope="row" class="wrap" style={{ fontWeight: 500 }}>
                {r.label}
                {r.note && <div class="small faint">{r.note}</div>}
              </th>
              {r.status === "ok" && r.stat ? (
                <>
                  <td>
                    {sig(r.stat.median)} {r.unit}
                  </td>
                  <td>{sig(r.stat.min)}</td>
                  <td>{sig(r.stat.max)}</td>
                  <td>{r.group === "dispatch" && r.id === "dispatch" ? "fit" : `${sig(r.stat.cv * 100, 2)}%`}</td>
                  <td>{r.stat.n}</td>
                  <td class="small">{r.timing === "timestamp-query" ? "GPU timestamps" : "wall clock"}</td>
                </>
              ) : (
                <td colSpan={6} class="faint">
                  {r.status}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** CPU ceilings: block dot products and SIMD bandwidth, the numbers llama.cpp's WebAssembly build runs at. */
function CpuCeilings(props: { profile: DeviceProfile; settle?: boolean }) {
  const { profile: p, settle } = props;
  const c = p.ceilings;
  const s = p.stats ?? {};
  return (
    <section class="panel" aria-labelledby="ceil-h">
      <h2 id="ceil-h">CPU ceilings {p.source === "measured" ? "measured on this device" : p.source === "manual" ? "(manual)" : "(fleet median)"}</h2>
      <p class="small muted">
        WebAssembly SIMD on {c.threads ?? 1} thread{c.threads === 1 ? "" : "s"}, the same number the CPU engine uses.
      </p>
      <h3 class="small muted">Compute</h3>
      <div class="readouts">
        <Readout settle={settle} kind="comp" label="Dot, 4-bit" value={c.dotQ4} unit="GFLOP/s" stat={s.dotQ4} note={c.dotQ4 ? undefined : "not measured"} tip="4-bit weights times 8-bit activations, data in cache: the rate llama.cpp's 4-bit matmuls reach in prefill." />
        <Readout settle={settle} kind="comp" label="Dot, 8-bit" value={c.dotQ8} unit="GFLOP/s" stat={s.dotQ8} note={c.dotQ8 ? undefined : "not measured"} tip="8-bit weights times 8-bit activations, data in cache." />
        <Readout settle={settle} kind="comp" label="Dot, f32" value={c.gemmF32} unit="GFLOP/s" stat={s.gemmF32} tip="f32 dot products from cache: llama.cpp's f32 matmul (used by attention) is one dot product per output." />
        <Readout settle={settle} kind="comp" label="SIMD peak, f32" value={c.peakF32} unit="GFLOP/s" stat={s.peakF32} tip="Register-only multiply-adds, no memory traffic: the classic roofline peak." />
      </div>
      <h3 class="small muted" style={{ marginTop: 14 }}>
        Memory
      </h3>
      <div class="readouts">
        <Readout settle={settle} kind="mem" label="Stream read" value={c.bwRead} unit="GB/s" stat={s.bwRead} tip="Reading a buffer much larger than any cache: the slope of the roofline." />
        <Readout settle={settle} kind="mem" label="GEMV f32" value={c.bwGemvF32} unit="GB/s" stat={s.bwGemvF32} />
        <Readout settle={settle} kind="mem" label="GEMV 8-bit" value={c.bwGemvQ8} unit="GB/s" stat={s.bwGemvQ8} note={c.bwGemvQ8 ? undefined : "not measured"} />
        <Readout settle={settle} kind="mem" label="GEMV 4-bit" value={c.bwGemvQ4} unit="GB/s" stat={s.bwGemvQ4} note={c.bwGemvQ4 ? undefined : "not measured"} tip="The shape of every decode step with 4-bit weights. This sets CPU decode speed." />
      </div>
    </section>
  );
}

/**
 * Native CPU ceilings: llama.cpp's own x86 kernels (ported to Rust, checked against a scalar
 * reference) on the engine's thread count, so they describe what Ollama can reach on this PC.
 */
function NativeCeilings(props: { profile: DeviceProfile; settle?: boolean }) {
  const { profile: p, settle } = props;
  const c = p.ceilings;
  const s = p.stats ?? {};
  const kernels = p.results?.find((r) => r.detail?.kernels)?.detail?.kernels;
  return (
    <section class="panel" aria-labelledby="ceil-h">
      <h2 id="ceil-h">CPU ceilings measured natively</h2>
      <p class="small muted">
        llama.cpp's own CPU kernels{kernels ? ` (${kernels})` : ""} on {c.threads ?? "?"} threads, all working at once as llama.cpp's threads do. These are
        the rates Ollama can reach on this PC.
      </p>
      <h3 class="small muted">Compute</h3>
      <div class="readouts">
        <Readout settle={settle} kind="comp" label="Prefill GEMM, 4-bit" value={c.gemmQ4x8} unit="GFLOP/s" stat={s.gemmQ4x8} note={c.gemmQ4x8 ? undefined : "not measured"} tip="llama.cpp stores 4-bit weights interleaved eight rows at a time on AVX2 CPUs and multiplies 16 prompt tokens at once: the prefill rate for Q4_0 models." />
        <Readout settle={settle} kind="comp" label="Dot, 8-bit" value={c.dotQ8} unit="GFLOP/s" stat={s.dotQ8} note={c.dotQ8 ? undefined : "not measured"} tip="ggml_vec_dot_q8_0_q8_0 from cache: 8-bit weights are not repacked on x86." />
        <Readout settle={settle} kind="comp" label="Attention, decode" value={c.attnF16} unit="GFLOP/s" stat={s.attnF16} note={c.attnF16 ? undefined : "not measured"} tip="llama.cpp's CPU flash attention for one new token: per cached position an fp16 dot product, the online softmax and an fp16 accumulation of the value. Long contexts slow decode at this rate." />
        <Readout settle={settle} kind="comp" label="Dot, f16" value={c.dotF16} unit="GFLOP/s" stat={s.dotF16} note={c.dotF16 ? undefined : "not measured"} tip="ggml_vec_dot_f16 from cache: the rate prefill attention runs at." />
        <Readout settle={settle} kind="comp" label="FMA peak, f32" value={c.peakF32} unit="GFLOP/s" stat={s.peakF32} tip="Register-only AVX2 multiply-adds: the classic roofline peak, which real kernels stay below." />
      </div>
      <h3 class="small muted" style={{ marginTop: 14 }}>
        Memory
      </h3>
      <div class="readouts">
        <Readout settle={settle} kind="mem" label="Decode GEMV, 4-bit" value={c.bwGemvQ4x8} unit="GB/s" stat={s.bwGemvQ4x8} note={c.bwGemvQ4x8 ? undefined : "not measured"} tip="The repacked 4-bit GEMV streaming weights from RAM: what sets decode speed for Q4_0 models." />
        <Readout settle={settle} kind="mem" label="Stream read" value={c.bwRead} unit="GB/s" stat={s.bwRead} tip="Reading buffers far larger than any cache: the slope of the roofline." />
        <Readout settle={settle} kind="mem" label="GEMV 8-bit" value={c.bwGemvQ8} unit="GB/s" stat={s.bwGemvQ8} note={c.bwGemvQ8 ? undefined : "not measured"} />
        <Readout settle={settle} kind="mem" label="GEMV 4-bit, not repacked" value={c.bwGemvQ4} unit="GB/s" stat={s.bwGemvQ4} note={c.bwGemvQ4 ? undefined : "not measured"} tip="ggml_vec_dot_q4_0_q8_0 per row, the path llama.cpp takes when repacking is off." />
      </div>
    </section>
  );
}

export function ProfileResults(props: { profile: DeviceProfile; settle?: boolean }) {
  const { profile: p } = props;
  const c = p.ceilings;
  const s = p.stats ?? {};
  const cpu = profileBackend(p) === "cpu";
  const ridgeGemm = (cpu ? (c.gemmQ4x8 ?? c.dotQ4 ?? c.gemmF32) : (c.gemmF16 ?? c.gemmF32)) / c.bwRead;
  return (
    <>
      {p.thermal?.warning && (
        <Notice kind="warn" title="Likely thermal throttling">
          <p class="small">
            FMA throughput fell from {sig(p.thermal.start)} to {sig(p.thermal.end)} GFLOP/s ({sig(p.thermal.dropPct * 100, 2)}%) during the run.
            Both numbers are kept. Let the device cool and re-run for steady-state ceilings.
          </p>
        </Notice>
      )}
      <section aria-labelledby="roof-h" style={{ marginBottom: 18 }}>
        <h2 id="roof-h" class="sr-only">Roofline</h2>
        <RooflineChart title={`Roofline of ${p.label}`} caption={p.label} roofs={profileRoofs(p)} />
        <p class="small muted" style={{ marginTop: 8 }}>
          Ridge point: <b class="num">{sig(ridgeGemm, 2)} FLOP/byte</b>. Work below this intensity is limited by memory bandwidth; above it, by arithmetic.
        </p>
        <Why title="Why does the ridge point matter for LLMs?" course={{ chapter: "Ch 11, Serving LLMs; Ch 16, Performance characterization", lectures: "30–34, 51–55" }}>
          <p class="small">
            Decoding one token reads every weight once and does about 2 FLOPs per weight. With 16-bit weights that is about 1 FLOP per byte, far left
            of a ridge at {sig(ridgeGemm, 2)}, so decode speed is set by memory bandwidth. Prefill pushes P prompt tokens through the same weights at
            once: intensity grows roughly with P, and past the ridge prefill becomes compute-bound. That is why TTFT and decode speed need separate
            ceilings.
          </p>
        </Why>
      </section>
      {profileCpuEngine(p) === "native" ? (
        <NativeCeilings profile={p} settle={props.settle} />
      ) : cpu ? (
        <CpuCeilings profile={p} settle={props.settle} />
      ) : (
      <section class="panel" aria-labelledby="ceil-h">
        <h2 id="ceil-h">Ceilings {p.source === "measured" ? "measured on this device" : p.source === "manual" ? "(manual)" : "(fleet median)"}</h2>
        <h3 class="small muted">Compute</h3>
        <div class="readouts">
          <Readout settle={props.settle} kind="comp" label="Matmul, f32" value={c.gemmF32} unit="GFLOP/s" stat={s.gemmF32} tip="Best tiled GEMM: what a well-written matrix multiply achieves. Prefill runs at about this rate once it is compute-bound." />
          <Readout settle={props.settle} kind="comp" label="Matmul, f16" value={c.gemmF16} unit="GFLOP/s" stat={s.gemmF16} note={c.gemmF16 ? undefined : "not available"} />
          <Readout settle={props.settle} kind="comp" label="FMA peak, f32" value={c.peakF32} unit="GFLOP/s" stat={s.peakF32} tip="Register-only multiply-adds, no memory traffic: the classic roofline peak. Real kernels stay below it." />
          <Readout settle={props.settle} kind="comp" label="FMA peak, f16" value={c.peakF16} unit="GFLOP/s" stat={s.peakF16} note={c.peakF16 ? undefined : "not available"} />
        </div>
        <h3 class="small muted" style={{ marginTop: 14 }}>
          Memory
        </h3>
        <div class="readouts">
          <Readout settle={props.settle} kind="mem" label="Stream read" value={c.bwRead} unit="GB/s" stat={s.bwRead} tip="Reading a buffer much larger than any cache: the slope of the roofline." />
          <Readout settle={props.settle} kind="mem" label="Stream copy" value={c.bwCopy} unit="GB/s" stat={s.bwCopy} tip="Read + write, counted as 2 bytes moved per byte copied." />
          <Readout settle={props.settle} kind="mem" label="GEMV f32" value={c.bwGemvF32} unit="GB/s" stat={s.bwGemvF32} tip="Matrix times vector: the shape of every decode step. This bandwidth sets decode speed." />
          <Readout settle={props.settle} kind="mem" label="GEMV f16" value={c.bwGemvF16} unit="GB/s" stat={s.bwGemvF16} note={c.bwGemvF16 ? undefined : "not available"} />
          <Readout settle={props.settle} kind="mem" label="GEMV 4-bit" value={c.bwGemvQ4} unit="GB/s" stat={s.bwGemvQ4} tip="Packed 4-bit weights plus scales, unpacked on the fly. If this is below GEMV f16, dequantization costs time." />
        </div>
        <h3 class="small muted" style={{ marginTop: 14 }}>
          Overhead
        </h3>
        <div class="readouts">
          <Readout settle={props.settle} label="Per dispatch" value={c.dispatchUs} unit="µs" tip="Extra time for each GPU kernel launch. Decode launches hundreds of small kernels per token, so this adds up." />
          <Readout settle={props.settle} label="Readback round trip" value={c.syncUs} unit="µs" stat={s.syncUs} tip="Submit, wait for the GPU, map the result: paid once per token when logits come back to the CPU." />
        </div>
      </section>
      )}
    </>
  );
}

/**
 * Thread counts worth measuring at, llama.cpp's default first: on Windows it uses half the logical
 * processors when there are more than four (common.cpp), which is what Ollama runs with by default.
 */
export function nativeThreadOptions(hw: HardwareInfo): { value: number; label: string }[] {
  const logical = hw.cpu.logicalProcessors || 1;
  const def = logical <= 4 ? logical : Math.floor(logical / 2);
  const perf = hw.cpu.coreClasses.length > 1 ? hw.cpu.coreClasses[0]!.cores : 0;
  const opts = [
    { value: def, label: `${def} (llama.cpp's default, as Ollama uses)` },
    { value: hw.cpu.physicalCores, label: `${hw.cpu.physicalCores} (one per core)` },
    { value: logical, label: `${logical} (every logical processor)` },
    ...(perf ? [{ value: perf, label: `${perf} (performance cores only)` }] : []),
  ];
  return opts.filter((o, i) => o.value > 0 && opts.findIndex((x) => x.value === o.value) === i);
}

export function Measure() {
  const caps = useCaps();
  const state = useAppState();
  const [running, setRunning] = useState(false);
  const [fraction, setFraction] = useState(0);
  const [label, setLabel] = useState("");
  const [live, setLive] = useState<BenchResult[]>([]);
  const [outcome, setOutcome] = useState<MeasureOutcome | null>(null);
  const abort = useRef<AbortController | null>(null);
  const profile = activeProfile(state);
  const { benchReps, benchBudgetS } = state.settings;
  const backends = caps ? availableBackends(caps) : null;
  const [picked, setPicked] = useState<MeasureTarget | null>(null);
  // The desktop app measures the CPU natively by default (what Ollama runs); a browser uses WebGPU when
  // it has it, otherwise the CPU, so every device gets a measurement.
  const backend: MeasureTarget = picked ?? (backends?.native ? "native" : backends && !backends.webgpu ? "cpu" : "webgpu");
  const canRun = Boolean(backends?.[backend]);
  const unit = backend === "webgpu" ? "GPU" : "CPU";
  const [hw, setHw] = useState<HardwareInfo | null>(null);
  const [threads, setThreads] = useState<number | null>(null);
  useEffect(() => {
    if (backends?.native) void native.hardwareInfo().then(setHw).catch(() => setHw(null));
  }, [backends?.native]);
  const threadOptions = hw ? nativeThreadOptions(hw) : [];
  const sameTarget = (p: DeviceProfile) => (backend === "native" ? profileCpuEngine(p) === "native" : profileBackend(p) === backend && profileCpuEngine(p) !== "native");

  const start = async () => {
    if (!caps) return;
    abort.current = new AbortController();
    setRunning(true);
    setOutcome(null);
    setLive([]);
    setFraction(0);
    const res = await runMeasurement(
      caps,
      {
        reps: benchReps,
        budgetS: benchBudgetS,
        signal: abort.current.signal,
        onProgress: (p) => {
          setFraction(p.fraction);
          setLabel(p.label);
          if (p.result) setLive((l) => [...l, p.result!]);
        },
      },
      backend,
      { threads: threads ?? threadOptions[0]?.value, cpuName: hw?.cpu.brand ?? "" },
    );
    setOutcome(res);
    setRunning(false);
  };

  const shown = outcome?.profile ?? (outcome ? null : profile);
  const results = outcome?.output?.results ?? (outcome ? live : profile?.results ?? []);

  return (
    <>
      <div class="page-head">
        <h1>Measure this device</h1>
        <p>
          {backends?.native
            ? "Times how fast this PC can do arithmetic and move memory: the CPU natively, with the kernels llama.cpp runs in Ollama, or from inside the app's browser engine through WebGPU and WebAssembly. These achievable ceilings become the roofline that every prediction uses."
            : "Times how fast this device can do arithmetic and move memory, from inside the browser: the GPU through WebGPU, or the CPU through WebAssembly. These achievable ceilings become the roofline that every prediction uses."}
        </p>
      </div>
      {caps && <GpuStateNotice caps={caps} />}
      {backends && !backends.webgpu && !backends.cpu && (
        <Notice kind="bad" title="Nothing can be measured in this browser">
          <p class="small">
            It has neither WebGPU nor WebAssembly SIMD. You can still enter ceilings by hand below, or use fleet medians from other devices on the{" "}
            <a href={href("fleet")}>Fleet</a> screen.
          </p>
        </Notice>
      )}

      {canRun && !running && (
        <section class="panel" aria-labelledby="run-h">
          <h2 id="run-h">Run the benchmarks</h2>
          <div style={{ marginBottom: 12 }}>
            <Segmented<MeasureTarget>
              label="What to measure"
              value={backend}
              onChange={setPicked}
              options={[
                ...(backends?.native ? [{ value: "native" as const, label: "CPU (native)" }] : []),
                { value: "webgpu", label: "GPU (WebGPU)", disabled: !backends?.webgpu },
                { value: "cpu", label: "CPU (WebAssembly)", disabled: !backends?.cpu },
              ]}
            />
          </div>
          {backend === "native" ? (
            <p class="small">
              Runs llama.cpp's own CPU kernels (4-bit and 8-bit matmuls, f16 attention, memory streams) on every chosen thread at once, about 30 s at full
              load. Close heavy programs and leave Ollama idle: anything else running lowers the numbers. You can cancel at any time.
            </p>
          ) : (
            <p class="small">
              Takes up to about {benchBudgetS} s with the {unit} at full load. Phones get warm and use battery: plug in if you can, keep the screen on and
              this tab in front. You can cancel at any time.
            </p>
          )}
          <div class="fields" style={{ marginBottom: 12 }}>
            <Field label="Repetitions per benchmark (K)" id="reps" hint="Median, min, max and CV are reported over K runs after warm-up.">
              <NumberInput id="reps" value={benchReps} min={3} max={21} step={1} onChange={(v) => setState((s) => ({ ...s, settings: { ...s.settings, benchReps: Math.round(v) } }))} />
            </Field>
            {backend === "native" ? (
              <Field label="Threads" id="nthreads" hint="The ceilings hold for this many threads. Ollama uses llama.cpp's default unless you set num_thread.">
                <select id="nthreads" value={String(threads ?? threadOptions[0]?.value ?? "")} onChange={(e) => setThreads(Number((e.target as HTMLSelectElement).value))}>
                  {threadOptions.map((o) => (
                    <option value={String(o.value)}>{o.label}</option>
                  ))}
                </select>
              </Field>
            ) : (
              <Field label="Time budget (s)" id="budget" hint="Optional benchmarks are skipped once exceeded.">
                <NumberInput id="budget" value={benchBudgetS} min={15} max={180} step={5} onChange={(v) => setState((s) => ({ ...s, settings: { ...s.settings, benchBudgetS: Math.round(v) } }))} />
              </Field>
            )}
          </div>
          <button class="btn" type="button" onClick={start}>
            {profile?.source === "measured" && sameTarget(profile) ? `Measure the ${unit} again` : `Measure the ${unit}`}
          </button>
        </section>
      )}

      {running && (
        <section class="panel" aria-live="polite" aria-labelledby="prog-h">
          <h2 id="prog-h">Measuring</h2>
          <RooflineChart title="Roofline being measured" caption={label} roofs={liveRoofs(live)} live />
          <div class="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)} aria-label="Benchmark progress">
            <span style={{ width: `${Math.round(fraction * 100)}%` }} />
          </div>
          <ol class="log">
            {live.map((r) => (
              <li>
                {r.label}: {r.status === "ok" && r.stat ? `${sig(r.stat.median)} ${r.unit} (CV ${sig(r.stat.cv * 100, 2)}%)` : r.status}
              </li>
            ))}
          </ol>
          <button class="btn danger" type="button" style={{ marginTop: 10 }} onClick={() => abort.current?.abort()}>
            Cancel
          </button>
        </section>
      )}

      {outcome?.error && (
        <Notice kind="bad" title="Benchmark stopped">
          <p class="small">{ERROR_TEXT[outcome.error.kind] ?? ERROR_TEXT.internal}</p>
          <p class="small faint">{outcome.error.message}</p>
        </Notice>
      )}
      {outcome?.output?.cancelled && (
        <Notice kind="warn" title="Benchmark cancelled">
          <p class="small">Partial results are shown below. Nothing was saved; run it to completion to get a profile.</p>
        </Notice>
      )}
      {outcome?.output && !outcome.output.cancelled && !outcome.profile && (
        <Notice kind="warn" title="Incomplete measurement">
          <p class="small">A required benchmark did not finish, so no profile was saved.</p>
        </Notice>
      )}
      {outcome?.profile && (
        <Notice kind="ok" title="Saved as this device's profile">
          <p class="small">
            Finished in {sig(outcome.profile.totalMs! / 1e3, 2)} s using {outcome.profile.timing === "timestamp-query" ? "GPU timestamp queries" : "wall-clock timing"}.
            Next: <a href={href("predict")}>predict a model</a>.
          </p>
        </Notice>
      )}

      {shown && <ProfileResults profile={shown} settle={Boolean(outcome?.profile)} />}

      {results.length > 0 && !running && (
        <section class="panel" aria-labelledby="all-h">
          <h2 id="all-h">All results</h2>
          <BenchTable results={results} />
          {outcome?.output && (
            <>
              <h3 style={{ marginTop: 16 }}>Kernel self-checks</h3>
              <ul class="small">
                {outcome.output.checks.map((ch) => (
                  <li>
                    {ch.name}: {ch.ok ? "passed" : "FAILED"} (max relative error {ch.maxRelErr.toExponential(1)})
                  </li>
                ))}
              </ul>
              <p class="small muted">
                Bandwidth working set: {Math.round(outcome.output.streamBytes / 2 ** 20)} MiB.
                {outcome.output.errors.length > 0 && ` GPU errors reported: ${outcome.output.errors.join("; ")}`}
              </p>
            </>
          )}
        </section>
      )}

      {caps && (
        <details class="why">
          <summary>What the browser reports about this device</summary>
          <div class="body">
            <p class="small muted">Adapter strings are best effort; browsers may leave them empty on purpose.</p>
            <div class="table-wrap">
              <table>
                <tbody>
                  {(
                    [
                      ["Browser", `${caps.env.browser} ${caps.env.browserMajor ?? ""}`],
                      ["OS", caps.env.os + (caps.env.mobile ? " (mobile)" : "")],
                      ["GPU vendor", caps.env.gpuVendor || "(not exposed)"],
                      ["GPU architecture", caps.env.gpuArchitecture || "(not exposed)"],
                      ["GPU device", caps.env.gpuDevice || "(not exposed)"],
                      ["Description", caps.env.gpuDescription || "(not exposed)"],
                      ["Fallback adapter", caps.env.isFallbackAdapter ? "yes (software)" : "no"],
                      ["Device memory hint", caps.env.deviceMemoryGB ? `${caps.env.deviceMemoryGB} GB (capped by the browser)` : "(not exposed)"],
                      ...Object.entries(caps.env.limits).map(([k, v]) => [k, v >= 2 ** 20 ? `${(v / 2 ** 20).toFixed(0)} MiB` : String(v)]),
                    ] as [string, string][]
                  ).map(([k, v]) => (
                    <tr>
                      <th scope="row" class="wrap" style={{ fontWeight: 500 }}>
                        {k}
                      </th>
                      <td class="wrap">{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <h3 style={{ marginTop: 14 }}>Features</h3>
            <div class="row" style={{ gap: 6 }}>
              {caps.env.features.length ? caps.env.features.map((f) => <span class="tag">{f}</span>) : <span class="small faint">none</span>}
            </div>
          </div>
        </details>
      )}

      {caps && (
        <details class="why">
          <summary>Enter ceilings by hand instead</summary>
          <div class="body">
            <ManualCeilings env={caps.env} />
          </div>
        </details>
      )}
    </>
  );
}
