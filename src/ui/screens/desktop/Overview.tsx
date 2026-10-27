import type { JSX } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { SavedSession } from "../../../desktop/calibration";
import { native, type HardwareInfo, type OllamaStatus } from "../../../desktop/native";
import { cpuName, gpuIdentity, npuIdentity, prettyName } from "../../../desktop/vendors";
import { experiments, personalBests, type Best } from "../../../desktop/records";
import { isStale, latest, metricIndex, useTelemetry } from "../../../desktop/telemetry";
import { MIN_RUNS_FOR_CALIBRATION } from "../../../model/calibrate";
import type { DeviceProfile } from "../../../bench/types";
import { useAppState } from "../../../state/store";
import { bytes, rate, sig, watts } from "../../format";
import { href } from "../../router";
import { Notice } from "../../components/bits";
import { Glyph, type GlyphName } from "../../icons/Glyph";
import { HardwareMark } from "../../icons/VendorLogo";
import { Particles } from "../../components/Particles";
import { DISK_FULL, heat, NET_FULL, POWER_SPAN, share, throughput, withinRange } from "../../particles/load";
import { BADGE, CpuMark, GpuMark, gpuLuids, metricById, metricsIn, ModelName, NpuMark, npuLuids, PartName, rangeOf, Spark, Tile } from "./common";
import { nativeProfileOf, useOllamaCalibration, useSavedSessions } from "./useCalibration";

interface Step {
  done: boolean;
  title: string;
  detail: string;
  action?: { label: string; href: string };
}

/** Where a new user is on the way to a prediction they can trust, from the app's real state. */
function useSetup(): { steps: Step[]; next: Step | undefined; sessions: SavedSession[] | null; ollama: OllamaStatus | null; profile: DeviceProfile | undefined } {
  const app = useAppState();
  const profile = nativeProfileOf(app.profiles);
  const sessions = useSavedSessions();
  const cal = useOllamaCalibration(profile);
  const [ollama, setOllama] = useState<OllamaStatus | null>(null);
  useEffect(() => {
    void native.ollamaStatus().then(setOllama).catch(() => setOllama(null));
  }, []);
  const saved = sessions?.length ?? 0;
  const warm = cal?.runs.filter((r) => r.prefill).length ?? 0;
  const steps: Step[] = [
    {
      done: Boolean(ollama?.running && ollama.models.length),
      title: "Ollama with a model",
      detail: ollama?.running
        ? ollama.models.length
          ? `Ollama ${ollama.version ?? ""} is running with ${ollama.models.length} model${ollama.models.length === 1 ? "" : "s"}.`
          : "Ollama is running but has no models yet: in a terminal, ollama pull llama3.2:3b."
        : "Install Ollama from ollama.com and start it: the profiler runs your models through it.",
    },
    {
      done: Boolean(profile),
      title: "This PC's CPU, measured natively",
      detail: profile ? `Measured ${new Date(profile.createdAt).toLocaleDateString()}: ${profile.label}.` : "About 30 s with llama.cpp's own kernels. Every prediction starts here.",
      action: profile ? undefined : { label: "Measure the CPU", href: href("measure") },
    },
    {
      done: saved > 0,
      title: "A profiled run",
      detail: saved > 0 ? `${saved} saved run${saved === 1 ? "" : "s"}.` : "Run a model while the app records the hardware, then save the session.",
      action: saved > 0 ? undefined : { label: "Profile a model", href: href("profiler") },
    },
    {
      done: warm >= MIN_RUNS_FOR_CALIBRATION,
      title: "Predictions calibrated to this PC",
      detail:
        warm >= MIN_RUNS_FOR_CALIBRATION
          ? `Fitted on ${warm} warm runs and graded on runs it never saw.`
          : `${warm} of ${MIN_RUNS_FOR_CALIBRATION} warm runs saved. Profile a few prompt lengths without a cold start.`,
      action: warm >= MIN_RUNS_FOR_CALIBRATION ? undefined : { label: "Profile another run", href: href("profiler") },
    },
  ];
  return { steps, next: steps.find((s) => !s.done), sessions, ollama, profile };
}

const day = (ms?: number) => (ms ? new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "");

function Record(props: { label: string; glyph: GlyphName; best: Best | null; unit: string; digits?: number; empty: string }) {
  const b = props.best;
  return (
    <div class="record">
      <span class="record-label">
        <Glyph name={props.glyph} size={18} />
        {props.label}
      </span>
      <span class="record-value">
        {b ? sig(b.value, props.digits ?? 3) : "–"}
        <small>{props.unit}</small>
      </span>
      <span class="record-sub">
        {b ? `${day(b.createdMs)}, ${b.promptTokens.toLocaleString("en-US")}-token prompt${b.threads ? `, ${b.threads} threads` : ""}` : props.empty}
      </span>
    </div>
  );
}

/** The user's own bests, and one experiment that could beat them; "Another idea" cycles through the rest. */
function Bests(props: { sessions: SavedSession[]; ollama: OllamaStatus | null; profile: DeviceProfile | undefined; hw: HardwareInfo | null }) {
  const [k, setK] = useState(0);
  // The Overview re-renders on every sample; the records only change with the saved runs.
  const { bests, ideas } = useMemo(
    () => ({
      bests: personalBests(props.sessions),
      ideas: experiments({
        sessions: props.sessions,
        models: props.ollama?.models.map((m) => m.name) ?? [],
        profileAgeDays: props.profile ? (Date.now() - Date.parse(props.profile.createdAt)) / 864e5 : null,
        logical: props.hw?.cpu.logicalProcessors ?? 1,
        performanceCores: props.hw && props.hw.cpu.coreClasses.length > 1 ? props.hw.cpu.coreClasses[0]!.cores : 0,
      }),
    }),
    [props.sessions, props.ollama, props.profile?.id, props.hw],
  );
  const idea = ideas.length ? ideas[k % ideas.length]! : null;
  if (!bests && !idea) return null;
  return (
    <section class="panel" aria-labelledby="bests-h">
      <h2 id="bests-h">{bests ? `Your bests on ${bests.model}` : "Next experiment"}</h2>
      {bests && (
        <>
          <p class="small muted">From {bests.runs} saved runs on this PC. Each counts only runs of this model, so they compare like with like.</p>
          <div class="records">
            <Record label="Fastest generation" glyph="decode" best={bests.decode} unit="tok/s" empty="No runs yet" />
            <Record label="Fastest prompt processing" glyph="prefill" best={bests.prefill} unit="tok/s" empty="Needs a run with the model already loaded" />
            <Record label="Least energy per token" glyph="power" best={bests.energy} unit="J" empty="Needs package power" />
          </div>
        </>
      )}
      {idea && (
        <div class="experiment" key={idea.id}>
          <div>
            <b>{idea.title}</b>
            <p class="small muted">{idea.body}</p>
          </div>
          <div class="row" style={{ gap: 8 }}>
            <a class="btn small" href={href(idea.action.route, idea.action.params)}>
              {idea.action.label}
            </a>
            {ideas.length > 1 && (
              <button class="btn secondary small" type="button" onClick={() => setK((n) => n + 1)}>
                Another idea
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/** The setup checklist: first on the page while a step is left, at the end once all are done. */
function GetStarted(props: { steps: Step[]; next: Step | undefined }) {
  const { steps, next } = props;
  return (
    <section class="panel" aria-labelledby="start-h">
      <h2 id="start-h">{next ? "Get started" : "Set up"}</h2>
      <ol class="checklist">
        {steps.map((s) => (
          <li class={s.done ? "done" : s === next ? "next" : ""}>
            <span class="led" data-state={s.done ? "ok" : undefined} aria-hidden="true" />
            <div>
              <b>{s.title}</b>
              <span class="sr-only">{s.done ? " (done)" : " (to do)"}</span>
              <p class="small muted">{s.detail}</p>
            </div>
            {s.action && s === next && (
              <a class="btn small" href={s.action.href}>
                {s.action.label}
              </a>
            )}
          </li>
        ))}
      </ol>
      <p class="small">
        <a href={href("models")}>Your models</a>: what fits in this PC's memory, how fast each answers, and what would make it faster.
      </p>
    </section>
  );
}

/** "A, B and C": parts named in running text. */
function listed(parts: JSX.Element[]): (JSX.Element | string)[] {
  return parts.flatMap((p, i) => (i === 0 ? [p] : [i === parts.length - 1 ? " and " : ", ", p]));
}

/** What this PC is, in one sentence: each part discovery found, with its maker's mark beside its name. */
function ThisPc(props: { hw: HardwareInfo }) {
  const { hw } = props;
  const gpus = hw.gpus.filter((g) => !g.software);
  // Only devices identified as NPUs: another compute accelerator is not named as one.
  const npus = hw.npus.filter((n) => n.kind === "npu");
  return (
    <>
      <PartName mark={<CpuMark hw={hw} size={18} />} name={cpuName(hw.cpu.brand) || "An unnamed processor"} />
      {gpus.length > 0 && (
        <>
          {" with "}
          {listed(gpus.map((g) => <PartName mark={<HardwareMark kind="gpu" id={gpuIdentity(g)} size={18} />} name={prettyName(g.name) || "an unnamed graphics adapter"} />))}
        </>
      )}
      {npus.length > 0 && (
        <>
          {", "}
          {listed(npus.map((n) => <PartName mark={<HardwareMark kind="npu" id={npuIdentity(n)} size={18} />} name={`${prettyName(n.name)}${/\bnpu\b/i.test(n.name) ? "" : " NPU"}`} />))}
        </>
      )}
      , {bytes(hw.memory.totalBytes)} of RAM, {hw.os}.
    </>
  );
}

/** The desktop app's home: what this PC is doing right now, from live measurements only. */
export function Overview() {
  const t = useTelemetry();
  const { hardware: hw, catalog, samples } = t;
  const stale = isStale(t);
  const unavailable = (label: string) => catalog?.unavailable.find((u) => u.label.startsWith(label))?.reason;
  const spark = (id: string, color: string, max?: number) => <Spark samples={samples} catalog={catalog} id={id} color={color} max={max} />;
  const cores = metricsIn(catalog, "core");
  const last = samples.at(-1);
  const perf = hw ? Math.max(...hw.cpu.logicalClasses, 0) : 0;
  const hybrid = hw ? new Set(hw.cpu.logicalClasses).size > 1 : false;
  const zones = metricsIn(catalog, "thermal").filter((m) => m.id.endsWith(".temp"));
  const throttling = metricsIn(catalog, "thermal")
    .filter((m) => m.id.endsWith(".throttle"))
    .some((m) => (latest(t, m.id) ?? 0) > 0);
  const setup = useSetup();
  const collector = samples.slice(-20).map((s) => s.collectorUs / 1e3);
  const power = rangeOf(samples, metricIndex(catalog, "power.package"));
  const avgCost = collector.length ? collector.reduce((a, b) => a + b, 0) / collector.length : null;

  return (
    <>
      <div class="page-head">
        <h1>This PC, live</h1>
        <p>{hw ? <ThisPc hw={hw} /> : "Reading the hardware…"}</p>
      </div>
      {t.error && (
        <Notice kind="bad" title="Telemetry is not running">
          <p class="small">{t.error}</p>
        </Notice>
      )}
      {!t.error && stale && samples.length > 0 && (
        <Notice kind="warn" title="Readings are stale">
          <p class="small">No new sample for a few intervals. Collection may be paused (Live monitor) or the system is very busy.</p>
        </Notice>
      )}
      {setup.next && <GetStarted {...setup} />}

      <section class="tiles" aria-label="Live summary">
        <Tile
          label={<ModelName name={cpuName(hw?.cpu.brand) || "CPU"} />}
          value={latest(t, "cpu.util")}
          unit="%"
          sub={<>at {sig(latest(t, "cpu.freq") ?? NaN, 3)} GHz average</>}
          spark={spark("cpu.util", "var(--comp)", 100)}
          title={metricById(catalog, "cpu.util")?.source}
          icon={<CpuMark hw={hw} badge={BADGE} />}
          activity={<Particles seed="cpu" load={share(latest(t, "cpu.util"))} color="var(--comp)" />}
        />
        <Tile
          label="CPU package power"
          value={latest(t, "power.package")}
          unit="W"
          sub={<>cores {watts(latest(t, "power.cores"))}, integrated GPU {watts(latest(t, "power.igpu"))}</>}
          spark={spark("power.package", "var(--comp)")}
          unavailable={metricById(catalog, "power.package") ? undefined : unavailable("CPU package power")}
          title={metricById(catalog, "power.package")?.note ?? undefined}
          icon={<Glyph name="power" />}
          activity={
            metricById(catalog, "power.package") && (
              <Particles
                seed="power"
                load={withinRange(latest(t, "power.package"), power?.[0], power?.[1], POWER_SPAN)}
                color="var(--comp)"
              />
            )
          }
        />
        <Tile
          label="Memory in use"
          value={latest(t, "mem.used_pct")}
          unit="%"
          sub={
            <>
              {sig(latest(t, "mem.available") ?? NaN, 3)} GB free, {sig(latest(t, "mem.hard_faults") ?? NaN, 3)} hard faults/s
            </>
          }
          spark={spark("mem.used_pct", "var(--mem)", 100)}
          icon={<Glyph name="memory" />}
          activity={<Particles seed="memory" load={share(latest(t, "mem.used_pct"))} color="var(--mem)" />}
        />
        {gpuLuids(catalog).map((luid) => {
          const util = metricById(catalog, `gpu.${luid}.util`);
          return (
            <Tile
              label={prettyName(util?.label.replace(" busiest engine", "")) || "GPU"}
              value={latest(t, `gpu.${luid}.util`)}
              unit="%"
              sub={
                <>
                  busiest engine
                  {latest(t, `gpu.${luid}.clock`) !== null ? ` at ${sig(latest(t, `gpu.${luid}.clock`)!, 3)} MHz` : ""}, {sig(latest(t, `gpu.${luid}.mem.shared`) ?? NaN, 3)} GB
                  shared
                  {(latest(t, `gpu.${luid}.mem.dedicated`) ?? 0) > 0.01 ? `, ${sig(latest(t, `gpu.${luid}.mem.dedicated`)!, 3)} GB dedicated` : ""}
                </>
              }
              spark={spark(`gpu.${luid}.util`, "var(--meas)", 100)}
              title={util?.note ?? undefined}
              icon={<GpuMark hw={hw} luid={luid} />}
              activity={<Particles seed={`gpu.${luid}`} load={share(latest(t, `gpu.${luid}.util`))} color="var(--meas)" />}
            />
          );
        })}
        {npuLuids(catalog).map((luid) => {
          const util = metricById(catalog, `npu.${luid}.util`);
          const shared = latest(t, `npu.${luid}.mem.shared`);
          return (
            <Tile
              label={`${prettyName(util?.label.replace(/ busy$/, "")) || "NPU"} (NPU)`}
              value={latest(t, `npu.${luid}.util`)}
              unit="%"
              sub={
                <>
                  engine busy{shared !== null ? `, ${bytes(shared * 1e9)} shared memory` : ""}. <a href={href("hardware", { focus: "npu" })}>Run work on it</a>
                </>
              }
              spark={spark(`npu.${luid}.util`, "var(--meas)", 100)}
              title={util?.note ?? undefined}
              icon={<NpuMark hw={hw} luid={luid} />}
              activity={<Particles seed={`npu.${luid}`} load={share(latest(t, `npu.${luid}.util`))} color="var(--meas)" />}
            />
          );
        })}
        {zones.map((z) => (
          <Tile
            label={z.label.replace(" temperature", "")}
            value={latest(t, z.id)}
            unit="°C"
            sub={throttling ? "Throttling reported by the firmware" : "No throttling reported"}
            spark={spark(z.id, "var(--bad)")}
            title={z.note ?? undefined}
            icon={<Glyph name="thermal" />}
            activity={<Particles seed={z.id} load={heat(latest(t, z.id))} color="var(--bad)" />}
          />
        ))}
        <Tile
          label="Disk"
          value={(latest(t, "disk.read") ?? 0) + (latest(t, "disk.write") ?? 0)}
          unit="MB/s"
          sub={<>read {rate(latest(t, "disk.read"))}, write {rate(latest(t, "disk.write"))}</>}
          spark={spark("disk.read", "var(--mem)")}
          icon={<Glyph name="storage" />}
          activity={
            <Particles
              seed="disk"
              load={throughput((latest(t, "disk.read") ?? 0) + (latest(t, "disk.write") ?? 0), DISK_FULL)}
              color="var(--mem)"
            />
          }
        />
        <Tile
          label="Network"
          value={(latest(t, "net.rx") ?? 0) + (latest(t, "net.tx") ?? 0)}
          unit="MB/s"
          sub={<>in {rate(latest(t, "net.rx"))}, out {rate(latest(t, "net.tx"))}</>}
          spark={spark("net.rx", "var(--mem)")}
          icon={<Glyph name="network" />}
          activity={
            <Particles
              seed="network"
              load={throughput((latest(t, "net.rx") ?? 0) + (latest(t, "net.tx") ?? 0), NET_FULL)}
              color="var(--mem)"
            />
          }
        />
      </section>

      {setup.sessions && <Bests sessions={setup.sessions} ollama={setup.ollama} profile={setup.profile} hw={hw} />}

      {cores.length > 0 && last && (
        <section class="panel" aria-labelledby="cores-h">
          <h2 id="cores-h">Logical processors</h2>
          <p class="small muted">
            {hw?.cpu.coreClasses.map((c, i) => `${c.cores} ${hybrid ? (i === 0 ? "performance" : "efficiency") : ""} core${c.cores === 1 ? "" : "s"}`).join(" + ")}
            {hybrid ? ". Performance cores are drawn in the memory colour." : "."}
          </p>
          <div class="core-strip" role="img" aria-label={`Utilisation per logical processor: ${cores.map((m) => `${sig(last.values[metricIndex(catalog, m.id)] ?? NaN, 2)}%`).join(", ")}`}>
            {cores.map((m, i) => {
              const v = last.values[metricIndex(catalog, m.id)] ?? 0;
              const isPerf = hybrid && hw?.cpu.logicalClasses[i] === perf;
              return (
                <div class={`core${isPerf ? " perf" : ""}`} title={`${m.label}: ${sig(v, 3)}%`}>
                  <span style={{ transform: `scaleY(${(Math.min(100, Math.max(0, v)) / 100).toFixed(3)})` }} />
                </div>
              );
            })}
          </div>
        </section>
      )}

      {!setup.next && <GetStarted {...setup} />}

      <section class="panel" aria-labelledby="next-h">
        <h2 id="next-h">Explore</h2>
        <ul class="small">
          <li>
            <a href={href("monitor")}>Live monitor</a>: every metric as a time series, with the sampling interval and the collector's own cost.
          </li>
          <li>
            <a href={href("hardware")}>Hardware</a>: what this PC is, and which measurements it can and cannot provide, with the reason.
          </li>
          <li>
            <a href={href("predict")}>Predict</a> any model in the catalogue from this PC's ceilings, op by op.
          </li>
        </ul>
        <p class="small faint">
          Sampling every {catalog?.intervalMs ?? "–"} ms. Collecting one sample takes {avgCost === null ? "–" : `${sig(avgCost, 2)} ms`} of MachLume Studio's own time. Nothing
          leaves this PC.
        </p>
        <p class="small faint">
          The particles behind each reading come in from the tile's left edge and follow its load: the busier the part, the more of them, the faster and
          brighter they move and the further across they reach. Drawing them uses some CPU and power, which shows in these readings: they stop while a
          benchmark or profiled run is measuring, and the command palette (Ctrl K) turns them off.
        </p>
      </section>
    </>
  );
}
