import type { JSX } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { SavedSession } from "../../../desktop/calibration";
import { native, type HardwareInfo, type OllamaStatus } from "../../../desktop/native";
import { cpuName, prettyName } from "../../../desktop/vendors";
import { experiments, personalBests, type Best } from "../../../desktop/records";
import { isStale, latest, metricIndex, useTelemetry } from "../../../desktop/telemetry";
import { MIN_RUNS_FOR_CALIBRATION } from "../../../model/calibrate";
import type { DeviceProfile } from "../../../bench/types";
import { useAppState } from "../../../state/store";
import { bytes, rate, sig, watts } from "../../format";
import { href } from "../../router";
import { Literal, Notice } from "../../components/bits";
import { balancedColumns, useWidth } from "../../components/useWidth";
import { Glyph, type GlyphName } from "../../icons/Glyph";
import { gpuKeys, gpuNameOf, metricById, metricsIn, missingReason, ModelName, npuKeys, PartName, Spark, TelemetryProblem, Tile, utilWord } from "./common";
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
      // Ollama's own problem when it has one (a model list it could not give, an OLLAMA_HOST the app
      // cannot use); otherwise the next step.
      detail: ollama?.running
        ? (ollama.error ??
          (ollama.models.length
            ? `Ollama ${ollama.version ?? ""} is running with ${ollama.models.length} model${ollama.models.length === 1 ? "" : "s"}.`
            : "Ollama is running but has no models yet: in a terminal, ollama pull llama3.2:3b."))
        : ollama?.error?.startsWith("OLLAMA_HOST")
          ? ollama.error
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

/**
 * Setup as one strip above the live tiles, which are what this screen is for: where each step stands,
 * and what to do next. It goes away once every step is done.
 */
function GetStarted(props: { steps: Step[]; next: Step | undefined }) {
  const { steps, next } = props;
  if (!next) return null;
  // The next step may be one only the user can do (installing Ollama). What the app can do now still gets its button.
  const doable = steps.find((s) => !s.done && s.action);
  return (
    <section class="setup" aria-labelledby="start-h">
      <div class="setup-head">
        <h2 id="start-h">Get started</h2>
        <span class="small muted">
          {steps.filter((s) => s.done).length} of {steps.length} done
        </span>
      </div>
      <ol class="setup-steps">
        {steps.map((s) => (
          <li class={s === next ? "next" : undefined}>
            <span class="led" data-state={s.done ? "ok" : undefined} aria-hidden="true" />
            <span>
              {s.title}
              <span class="sr-only">{s.done ? " (done)" : " (to do)"}</span>
            </span>
          </li>
        ))}
      </ol>
      {[...new Set([next, doable])].map(
        (s) =>
          s && (
            <div class="setup-next">
              <p class="small muted">
                <Literal text={s.detail} />
              </p>
              {s.action && (
                <a class="btn small" href={s.action.href}>
                  {s.action.label}
                </a>
              )}
            </div>
          ),
      )}
    </section>
  );
}

/** "A, B and C": parts named in running text. */
function listed(parts: JSX.Element[]): (JSX.Element | string)[] {
  return parts.flatMap((p, i) => (i === 0 ? [p] : [i === parts.length - 1 ? " and " : ", ", p]));
}

/** What this PC is, in one sentence: each part discovery found, with its icon beside its name. */
function ThisPc(props: { hw: HardwareInfo }) {
  const { hw } = props;
  const gpus = hw.gpus.filter((g) => !g.software);
  // Only devices identified as NPUs: another compute accelerator is not named as one.
  const npus = hw.npus.filter((n) => n.kind === "npu");
  return (
    <>
      <PartName glyph="cpu" name={cpuName(hw.cpu.brand) || "An unnamed processor"} />
      {gpus.length > 0 && (
        <>
          {" with "}
          {listed(gpus.map((g) => <PartName glyph="gpu" name={prettyName(g.name) || "an unnamed graphics adapter"} />))}
        </>
      )}
      {npus.length > 0 && (
        <>
          {", "}
          {listed(npus.map((n) => <PartName glyph="npu" name={`${prettyName(n.name)}${/\bnpu\b/i.test(n.name) ? "" : " NPU"}`} />))}
        </>
      )}
      , {bytes(hw.memory.totalBytes)} of RAM, {hw.os}.
    </>
  );
}

/** The desktop app's home: what this PC is doing right now, from live measurements only. */
/** The sum of two readings; none when neither has one, so a missing reading is not shown as 0. */
function sum(a: number | null, b: number | null): number | null {
  return a === null && b === null ? null : (a ?? 0) + (b ?? 0);
}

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
  const [tilesBox, tilesWidth] = useWidth<HTMLElement>(1000);
  // The CPU, power and memory, each GPU and NPU, each thermal zone, disk and network.
  const tileCount = 5 + gpuKeys(catalog).length + npuKeys(catalog).length + zones.length;
  const collector = samples.slice(-20).map((s) => s.collectorUs / 1e3);
  const avgCost = collector.length ? collector.reduce((a, b) => a + b, 0) / collector.length : null;

  return (
    <>
      <div class="page-head">
        <h1>This PC, live</h1>
        <p>{hw ? <ThisPc hw={hw} /> : "Reading the hardware…"}</p>
      </div>
      {t.error && <TelemetryProblem error={t.error} />}
      {!t.error && stale && samples.length > 0 && (
        <Notice kind="warn" title="Readings are stale">
          <p class="small">No new sample for a few intervals. Collection may be paused (Live monitor) or the system is very busy.</p>
        </Notice>
      )}
      <GetStarted {...setup} />

      <section ref={tilesBox} class="tiles" aria-label="Live summary" style={{ gridTemplateColumns: `repeat(${balancedColumns(tileCount, tilesWidth, 220)}, minmax(0, 1fr))` }}>
        <Tile
          label={<ModelName name={cpuName(hw?.cpu.brand) || "CPU"} />}
          value={latest(t, "cpu.util")}
          unit="%"
          sub={<>at {sig(latest(t, "cpu.freq") ?? NaN, 3)} GHz average</>}
          spark={spark("cpu.util", "var(--comp)", 100)}
          title={metricById(catalog, "cpu.util")?.source}
          icon={<Glyph name="cpu" />}
        />
        <Tile
          label="CPU package power"
          value={latest(t, "power.package")}
          unit="W"
          sub={metricById(catalog, "power.package") ? <>cores {watts(latest(t, "power.cores"))}, integrated GPU {watts(latest(t, "power.igpu"))}</> : undefined}
          spark={spark("power.package", "var(--comp)")}
          unavailable={metricById(catalog, "power.package") ? undefined : unavailable("CPU package power")}
          title={metricById(catalog, "power.package")?.note ?? undefined}
          icon={<Glyph name="power" />}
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
        />
        {gpuKeys(catalog).map((luid) => {
          const util = metricById(catalog, `gpu.${luid}.util`);
          return (
            <Tile
              label={prettyName(gpuNameOf(util?.label)) || "GPU"}
              value={latest(t, `gpu.${luid}.util`)}
              unit="%"
              sub={
                <>
                  {utilWord(util?.label)}
                  {latest(t, `gpu.${luid}.clock`) !== null ? ` at ${sig(latest(t, `gpu.${luid}.clock`)!, 3)} MHz` : ""}, {sig(latest(t, `gpu.${luid}.mem.shared`) ?? NaN, 3)} GB
                  shared
                  {(latest(t, `gpu.${luid}.mem.dedicated`) ?? 0) > 0.01 ? `, ${sig(latest(t, `gpu.${luid}.mem.dedicated`)!, 3)} GB dedicated` : ""}
                </>
              }
              spark={spark(`gpu.${luid}.util`, "var(--meas)", 100)}
              title={util?.note ?? undefined}
              icon={<Glyph name="gpu" />}
            />
          );
        })}
        {npuKeys(catalog).map((luid) => {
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
              icon={<Glyph name="npu" />}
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
          />
        ))}
        <Tile
          label="Disk"
          value={sum(latest(t, "disk.read"), latest(t, "disk.write"))}
          unavailable={missingReason(catalog, ["disk.read", "disk.write"], ["Disk"], "disk")}
          unit="MB/s"
          sub={<>read {rate(latest(t, "disk.read"))}, write {rate(latest(t, "disk.write"))}</>}
          spark={spark("disk.read", "var(--ink-2)")}
          icon={<Glyph name="storage" />}
        />
        <Tile
          label="Network"
          value={sum(latest(t, "net.rx"), latest(t, "net.tx"))}
          unavailable={missingReason(catalog, ["net.rx", "net.tx"], ["Network"], "network")}
          unit="MB/s"
          sub={<>in {rate(latest(t, "net.rx"))}, out {rate(latest(t, "net.tx"))}</>}
          spark={spark("net.rx", "var(--ink-2)")}
          icon={<Glyph name="network" />}
        />
      </section>

      <div class="overview-grid">
        {setup.sessions && <Bests sessions={setup.sessions} ollama={setup.ollama} profile={setup.profile} hw={hw} />}

        {cores.length > 0 && last && (
          <section class="panel" aria-labelledby="cores-h">
            <h2 id="cores-h">Logical processors</h2>
            <div class="core-groups" role="img" aria-label={`Utilisation per logical processor: ${cores.map((m) => `${sig(last.values[metricIndex(catalog, m.id)] ?? NaN, 2)}%`).join(", ")}`}>
              {(hybrid
                ? [
                    { name: "Performance", list: cores.filter((_, i) => hw?.cpu.logicalClasses[i] === perf) },
                    { name: "Efficiency", list: cores.filter((_, i) => hw?.cpu.logicalClasses[i] !== perf) },
                  ]
                : [{ name: "", list: cores }]
              ).map((g) => (
                <div class="core-group" style={{ flexGrow: g.list.length }}>
                  {g.name && <p class="small muted">{g.name}</p>}
                  <div class="core-strip">
                    {g.list.map((m) => {
                      const v = last.values[metricIndex(catalog, m.id)] ?? 0;
                      return (
                        <div class="core" title={`${m.label}: ${sig(v, 3)}%`}>
                          <span style={{ transform: `scaleY(${(Math.min(100, Math.max(0, v)) / 100).toFixed(3)})` }} />
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>

      <p class="small faint">
        Sampling every {catalog?.intervalMs ?? "–"} ms. Collecting one sample takes {avgCost === null ? "–" : `${sig(avgCost, 2)} ms`} of MachLume Studio's own time. Nothing leaves
        this PC.
      </p>
    </>
  );
}
