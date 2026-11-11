import { useEffect, useState } from "preact/hooks";
import { native } from "../../../desktop/native";
import { isStale, metricIndex, refreshCatalog, seriesOf, useTelemetry } from "../../../desktop/telemetry";
import { prettyName } from "../../../desktop/vendors";
import { sig } from "../../format";
import { Notice, Segmented } from "../../components/bits";
import { TimeSeries, type Series } from "../../components/TimeSeries";
import { Glyph } from "../../icons/Glyph";
import { gpuKeys, gpuNameOf, metricById, metricsIn, missingReason, npuKeys } from "./common";
import { huesOf } from "./hues";

/** Chart icons sit in the caption, at its text size. */
const ICON = 16;

const WINDOWS = [
  { value: "60", label: "1 min" },
  { value: "300", label: "5 min" },
  { value: "600", label: "10 min" },
];
const INTERVALS = [
  { value: "250", label: "250 ms" },
  { value: "500", label: "500 ms" },
  { value: "1000", label: "1 s" },
  { value: "2000", label: "2 s" },
];

/** Every metric this PC provides, as time series on one clock. */
export function Monitor() {
  const t = useTelemetry();
  const { catalog, samples } = t;
  const [win, setWin] = useState("60");
  const [controlError, setControlError] = useState<string | null>(null);
  // The collector's own state, so the button is right after leaving this screen and coming back.
  const paused = catalog?.paused ?? false;
  useEffect(() => {
    // Fresh state on opening: pause, interval, and any source that has stopped since start-up.
    refreshCatalog().catch(() => {});
  }, []);
  const control = async (act: () => Promise<unknown>) => {
    setControlError(null);
    try {
      await act();
      await refreshCatalog();
    } catch (e) {
      setControlError(String((e as Error)?.message ?? e));
    }
  };
  const end = samples.at(-1)?.tMs ?? 0;
  const windowMs = Number(win) * 1000;
  const series = (ids: string[], labels?: string[]): Series[] => {
    const shown = ids.map((id, k) => ({ id, k })).filter(({ id }) => metricById(catalog, id));
    const hues = huesOf(shown.map((s) => s.id));
    return shown.map(({ id, k }, n) => ({ label: labels?.[k] ?? metricById(catalog, id)!.label, points: seriesOf(samples, metricIndex(catalog, id)), color: hues[n]! }));
  };
  const recent = samples.filter((s) => s.tMs >= end - windowMs);
  const cost = recent.map((s) => s.collectorUs / 1e3);
  const avg = cost.length ? cost.reduce((a, b) => a + b, 0) / cost.length : 0;
  const interval = catalog?.intervalMs ?? 500;
  const zones = metricsIn(catalog, "thermal").filter((m) => m.id.endsWith(".temp"));
  const gpus = gpuKeys(catalog);
  const gpuName = (luid: string) => prettyName(gpuNameOf(metricById(catalog, `gpu.${luid}.util`)?.label)) || "GPU";
  // With one GPU "GPU" says which; with several, each chart names its GPU.
  const gpuTitle = (luid: string) => (gpus.length > 1 ? gpuName(luid) : "GPU");

  return (
    <>
      <div class="page-head">
        <h1>Live monitor</h1>
        <p>Every metric on one clock. Point at any chart to read all of them at that moment. Watching adds almost no load; the cost is at the bottom.</p>
      </div>
      <section class="toolbar" aria-label="Controls">
        <div class="toolbar-group">
          <span aria-hidden="true">Show the last</span>
          <Segmented label="Time window" value={win} onChange={setWin} options={WINDOWS} />
        </div>
        <div class="toolbar-group">
          <span aria-hidden="true">Sample every</span>
          <Segmented
            label="Sampling interval"
            value={String(interval)}
            onChange={(v) => void control(() => native.telemetrySetInterval(Number(v)))}
            options={INTERVALS}
          />
        </div>
        <button class="btn secondary small" type="button" onClick={() => void control(() => native.telemetryPause(!paused))}>
          {paused ? "Resume collection" : "Pause collection"}
        </button>
        {(paused || isStale(t)) && samples.length > 0 && (
          <p class="small muted toolbar-note">{paused ? "Collection is paused: the charts stop at the last sample." : "No new samples: the readings shown are stale."}</p>
        )}
      </section>
      {t.error && (
        <Notice kind="bad" title="Telemetry is not running">
          <p class="small">{t.error}</p>
        </Notice>
      )}
      {controlError && (
        <Notice kind="bad" title="The collector did not take that setting">
          <p class="small">{controlError}</p>
        </Notice>
      )}
      {catalog?.errors?.map((e) => (
        <Notice kind="warn" title="A source stopped">
          <p class="small">{e}</p>
        </Notice>
      ))}

      <div class="charts-grid">
        <TimeSeries title="CPU utilisation" icon={<Glyph name="cpu" size={ICON} />} unit="%" yMax={100} endMs={end} windowMs={windowMs} series={series(["cpu.util"])} />
        <TimeSeries title="CPU clock (average over cores)" icon={<Glyph name="cpu" size={ICON} />} unit="GHz" endMs={end} windowMs={windowMs} series={series(["cpu.freq"], ["Effective frequency"])} />
        <TimeSeries
          title="Processor power (RAPL)"
          icon={<Glyph name="power" size={ICON} />}
          unit="W"
          endMs={end}
          windowMs={windowMs}
          series={series(["power.package", "power.cores", "power.igpu"], ["Package", "Cores", "Integrated GPU"])}
          unavailable={missingReason(catalog, ["power.package"], ["CPU package power"])}
          empty="This PC does not expose processor power."
        />
        <TimeSeries title="Memory in use" icon={<Glyph name="memory" size={ICON} />} unit="%" yMax={100} endMs={end} windowMs={windowMs} series={series(["mem.used_pct"])} />
        <TimeSeries
          title="Hard page faults (memory pressure)"
          icon={<Glyph name="memory" size={ICON} />}
          unit={metricById(catalog, "mem.hard_faults")?.unit ?? "pages/s"}
          endMs={end}
          windowMs={windowMs}
          series={series(["mem.hard_faults"], ["Hard faults"])}
        />
        {gpus.map((luid) => {
          const engines = metricsIn(catalog, "gpu").filter((m) => m.id.startsWith(`gpu.${luid}.`) && !m.id.endsWith(".util"));
          return (
            <TimeSeries
              title={`${gpuName(luid)} engines`}
              icon={<Glyph name="gpu" size={ICON} />}
              unit="%"
              yMax={100}
              endMs={end}
              windowMs={windowMs}
              series={series(
                engines.map((m) => m.id),
                engines.map((m) => m.id.split(".").at(-1)!),
              )}
            />
          );
        })}
        {gpus
          .filter((luid) => metricById(catalog, `gpu.${luid}.clock`))
          .map((luid) => (
            <TimeSeries
              title={`${gpuTitle(luid)} clock`}
              icon={<Glyph name="gpu" size={ICON} />}
              unit="MHz"
              endMs={end}
              windowMs={windowMs}
              series={series([`gpu.${luid}.clock`], ["Frequency"])}
            />
          ))}
        {gpus
          .filter((luid) => metricById(catalog, `gpu.${luid}.power`))
          .map((luid) => (
            <TimeSeries
              title={`${gpuTitle(luid)} power`}
              icon={<Glyph name="gpu" size={ICON} />}
              unit="W"
              endMs={end}
              windowMs={windowMs}
              series={series([`gpu.${luid}.power`, "power.igpu"], ["Reported by its driver", "RAPL integrated GPU"])}
            />
          ))}
        {gpus.map((luid) => (
          <TimeSeries
            title={`${gpuTitle(luid)} memory in use`}
            icon={<Glyph name="gpu" size={ICON} />}
            unit="GB"
            endMs={end}
            windowMs={windowMs}
            series={series([`gpu.${luid}.mem.shared`, `gpu.${luid}.mem.dedicated`], ["Shared (system RAM)", "Dedicated"])}
          />
        ))}
        {npuKeys(catalog).map((luid) => {
          const label = metricById(catalog, `npu.${luid}.util`)!.label.replace(/ busy$/, "");
          const name = prettyName(label);
          const engines = metricsIn(catalog, "npu").filter((m) => m.id.startsWith(`npu.${luid}.`) && !m.id.endsWith(".util") && !m.id.endsWith(".clock"));
          return (
            <>
              <TimeSeries
                title={`${name} (NPU) busy`}
                icon={<Glyph name="npu" size={ICON} />}
                unit="%"
                yMax={100}
                endMs={end}
                windowMs={windowMs}
                series={engines.length ? series(engines.map((m) => m.id), engines.map((m) => m.label.replace(`${label} `, ""))) : series([`npu.${luid}.util`], ["Engine running time"])}
              />
              <TimeSeries
                title={`${name} (NPU) memory in use`}
                icon={<Glyph name="npu" size={ICON} />}
                unit="GB"
                endMs={end}
                windowMs={windowMs}
                series={series([`npu.${luid}.mem.shared`, `npu.${luid}.mem.dedicated`], ["Shared (system RAM)", "Dedicated"])}
              />
              {metricById(catalog, `npu.${luid}.clock`) && <TimeSeries title={`${name} (NPU) clock`} icon={<Glyph name="npu" size={ICON} />} unit="MHz" endMs={end} windowMs={windowMs} series={series([`npu.${luid}.clock`], ["Frequency"])} />}
            </>
          );
        })}
        {zones.length > 0 && <TimeSeries title="Thermal zones" icon={<Glyph name="thermal" size={ICON} />} unit="°C" endMs={end} windowMs={windowMs} series={series(zones.map((z) => z.id))} />}
        <TimeSeries title="Disk" icon={<Glyph name="storage" size={ICON} />} unit="MB/s" endMs={end} windowMs={windowMs} series={series(["disk.read", "disk.write"], ["Read", "Write"])} />
        <TimeSeries title="Network" icon={<Glyph name="network" size={ICON} />} unit="MB/s" endMs={end} windowMs={windowMs} series={series(["net.rx", "net.tx"], ["Received", "Sent"])} />
      </div>

      <section class="panel" aria-labelledby="cost-h">
        <h2 id="cost-h">The cost of watching</h2>
        <p class="small">
          Each sample took on average <b>{sig(avg, 2)} ms</b> of MachLume Studio's time over this window, at one sample every {interval} ms: about{" "}
          <b>{sig((avg / interval) * 100, 2)}%</b> of one CPU core. Lower the interval only while you need the detail.
        </p>
        <TimeSeries title="Collector time per sample" icon={<Glyph name="monitor" size={ICON} />} unit="ms" endMs={end} windowMs={windowMs} height={110} series={series(["app.collector"], ["Collector"])} />
      </section>
    </>
  );
}
