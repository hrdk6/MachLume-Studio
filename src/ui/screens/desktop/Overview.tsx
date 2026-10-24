import { isStale, latest, metricIndex, useTelemetry } from "../../../desktop/telemetry";
import { bytes, rate, sig, watts } from "../../format";
import { href } from "../../router";
import { Notice } from "../../components/bits";
import { gpuLuids, metricById, metricsIn, Spark, Tile } from "./common";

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
  const collector = samples.slice(-20).map((s) => s.collectorUs / 1e3);
  const avgCost = collector.length ? collector.reduce((a, b) => a + b, 0) / collector.length : null;

  return (
    <>
      <div class="page-head">
        <h1>This PC, live</h1>
        <p>
          {hw ? (
            <>
              {hw.cpu.brand} with {hw.gpus.filter((g) => !g.software).map((g) => g.name).join(" and ")}, {bytes(hw.memory.totalBytes)} of RAM, {hw.os}.
            </>
          ) : (
            "Reading the hardware…"
          )}
        </p>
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

      <section class="tiles" aria-label="Live summary">
        <Tile
          label="CPU"
          value={latest(t, "cpu.util")}
          unit="%"
          sub={<>at {sig(latest(t, "cpu.freq") ?? NaN, 3)} GHz average</>}
          spark={spark("cpu.util", "var(--comp)", 100)}
          title={metricById(catalog, "cpu.util")?.source}
        />
        <Tile
          label="CPU package power"
          value={latest(t, "power.package")}
          unit="W"
          sub={<>cores {watts(latest(t, "power.cores"))}, integrated GPU {watts(latest(t, "power.igpu"))}</>}
          spark={spark("power.package", "var(--comp)")}
          unavailable={metricById(catalog, "power.package") ? undefined : unavailable("CPU package power")}
          title={metricById(catalog, "power.package")?.note ?? undefined}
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
        />
        {gpuLuids(catalog).map((luid) => {
          const util = metricById(catalog, `gpu.${luid}.util`);
          return (
            <Tile
              label={util?.label.replace(" busiest engine", "") ?? "GPU"}
              value={latest(t, `gpu.${luid}.util`)}
              unit="%"
              sub={
                <>
                  busiest engine, {sig(latest(t, `gpu.${luid}.mem.shared`) ?? NaN, 3)} GB shared
                  {(latest(t, `gpu.${luid}.mem.dedicated`) ?? 0) > 0.01 ? `, ${sig(latest(t, `gpu.${luid}.mem.dedicated`)!, 3)} GB dedicated` : ""}
                </>
              }
              spark={spark(`gpu.${luid}.util`, "var(--meas)", 100)}
              title={util?.note ?? undefined}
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
          />
        ))}
        <Tile
          label="Disk"
          value={(latest(t, "disk.read") ?? 0) + (latest(t, "disk.write") ?? 0)}
          unit="MB/s"
          sub={<>read {rate(latest(t, "disk.read"))}, write {rate(latest(t, "disk.write"))}</>}
          spark={spark("disk.read", "var(--mem)")}
        />
        <Tile
          label="Network"
          value={(latest(t, "net.rx") ?? 0) + (latest(t, "net.tx") ?? 0)}
          unit="MB/s"
          sub={<>in {rate(latest(t, "net.rx"))}, out {rate(latest(t, "net.tx"))}</>}
          spark={spark("net.rx", "var(--mem)")}
        />
      </section>

      {cores.length > 0 && last && (
        <section class="panel" aria-labelledby="cores-h" style={{ marginTop: 16 }}>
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
                  <span style={{ height: `${Math.min(100, Math.max(0, v))}%` }} />
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section class="panel" aria-labelledby="next-h">
        <h2 id="next-h">What next</h2>
        <ul class="small">
          <li>
            <a href={href("profiler")}>Profile a model</a>: run a local model in Ollama and see what the hardware did during loading, prefill and decode.
          </li>
          <li>
            <a href={href("monitor")}>Live monitor</a>: every metric as a time series, with the sampling interval and the collector's own cost.
          </li>
          <li>
            <a href={href("hardware")}>Hardware</a>: what this PC is, and which measurements it can and cannot provide, with the reason.
          </li>
          <li>
            <a href={href("measure")}>Measure</a> the GPU or CPU ceilings for the roofline model.
          </li>
        </ul>
        <p class="small faint">
          Sampling every {catalog?.intervalMs ?? "–"} ms. Collecting one sample takes {avgCost === null ? "–" : `${sig(avgCost, 2)} ms`} of Roofline Lab's own time. Nothing
          leaves this PC.
        </p>
      </section>
    </>
  );
}
