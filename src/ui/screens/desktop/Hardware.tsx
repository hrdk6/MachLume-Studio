import { useEffect } from "preact/hooks";
import { latest, useTelemetry } from "../../../desktop/telemetry";
import { cpuIdentity, gpuIdentity, MAKER, makersOf, prettyName, TRADEMARKS } from "../../../desktop/vendors";
import { useCaps } from "../../caps";
import { bytes, sig } from "../../format";
import { Notice } from "../../components/bits";
import { Particles } from "../../components/Particles";
import { Glyph, type GlyphName } from "../../icons/Glyph";
import { HardwareMark } from "../../icons/VendorLogo";
import { share } from "../../particles/load";
import { useRoute } from "../../router";
import { BADGE_HEAD, BRAND, CpuMark, GpuMark, gpuLuids, metricById, Spark, Tile } from "./common";
import { NpuSection } from "./NpuPanel";

const GROUP_LABEL: Record<string, string> = {
  cpu: "CPU",
  core: "CPU, per logical processor",
  memory: "Memory",
  power: "Power",
  thermal: "Thermal",
  gpu: "GPU activity",
  "gpu-memory": "GPU memory",
  "gpu-sensor": "GPU clock and power",
  npu: "NPU activity",
  "npu-memory": "NPU memory",
  disk: "Disk",
  network: "Network",
  app: "MachLume Studio itself",
};

const GROUP_GLYPH: Record<string, GlyphName> = {
  cpu: "cpu",
  core: "cpu",
  memory: "memory",
  power: "power",
  thermal: "thermal",
  gpu: "gpu",
  "gpu-memory": "gpu",
  "gpu-sensor": "gpu",
  npu: "npu",
  "npu-memory": "npu",
  disk: "storage",
  network: "network",
  app: "monitor",
};

/** What this PC is, and which measurements it can provide: every metric with its source, or the reason it is missing. */
export function Hardware() {
  const t = useTelemetry();
  const caps = useCaps();
  const { hardware: hw, catalog } = t;
  const { params } = useRoute();
  const focus = params.get("focus");
  // Deep links (the command palette's "NPU") land on their section once it is drawn.
  useEffect(() => {
    if (focus && hw) document.getElementById(focus)?.scrollIntoView({ block: "start" });
  }, [focus, Boolean(hw)]);
  if (!hw || !catalog) return <p class="small muted">Reading the hardware…</p>;
  const hybrid = new Set(hw.cpu.logicalClasses).size > 1;
  const groups = [...new Set(catalog.metrics.map((m) => m.group))];
  const cpu = cpuIdentity(hw.cpu);
  // The makers whose names and logos this screen shows, for the trademark notice.
  const makers = makersOf(hw);
  return (
    <>
      <div class="page-head">
        <h1>Hardware</h1>
        <p>
          Read from the CPU (CPUID), Windows (processor topology, memory, DXGI graphics adapters, DXCore and Plug and Play for the NPU) and the browser engine inside this
          app (WebGPU). Nothing here needs administrator rights.
        </p>
      </div>
      {hw.notes.length > 0 && (
        <Notice kind="warn" title="Some hardware details could not be read">
          <ul class="small">
            {hw.notes.map((n) => (
              <li>{n}</li>
            ))}
          </ul>
        </Notice>
      )}

      <section class="panel" aria-labelledby="cpu-h">
        <header class="hw-head">
          <div>
            <span class="hw-brand">
              <CpuMark hw={hw} size={BRAND} badge={BADGE_HEAD} label />
              {cpu.line ?? "Processor"}
            </span>
            <h2 id="cpu-h">{prettyName(hw.cpu.brand) || "CPU"}</h2>
            <p class="small muted">
              Central processing unit
              {cpu.vendor
                ? `, made by ${MAKER[cpu.vendor]} according to ${cpu.from === "CPUID" ? "CPUID" : "its name, as Windows reports it"}`
                : hw.cpu.vendor
                  ? `, CPUID vendor ${hw.cpu.vendor}`
                  : ""}
              .
            </p>
          </div>
          <Tile
            class="hw-now"
            label="Busy now"
            value={latest(t, "cpu.util")}
            unit="%"
            sub={latest(t, "cpu.freq") !== null ? `at ${sig(latest(t, "cpu.freq")!, 3)} GHz average` : undefined}
            spark={<Spark samples={t.samples} catalog={catalog} id="cpu.util" color="var(--comp)" max={100} />}
            activity={<Particles seed="cpu" load={share(latest(t, "cpu.util"))} color="var(--comp)" />}
          />
        </header>
        <div class="table-wrap">
          <table>
            <tbody>
              <tr>
                <th scope="row">Cores</th>
                <td>
                  {hw.cpu.physicalCores} cores, {hw.cpu.logicalProcessors} logical processors
                  {hybrid &&
                    `: ${hw.cpu.coreClasses.map((c, i) => `${c.cores} ${i === 0 ? "performance" : "efficiency"} (class ${c.efficiencyClass})`).join(", ")}`}
                </td>
              </tr>
              {hw.cpu.caches.map((c) => (
                <tr>
                  <th scope="row">
                    L{c.level} {c.kind}
                  </th>
                  <td>
                    {bytes(c.sizeBytes)} × {c.count}
                  </td>
                </tr>
              ))}
              <tr>
                <th scope="row">Instruction sets</th>
                <td>
                  <div class="row" style={{ gap: 6 }}>
                    {hw.cpu.features.map((f) => (
                      <span class="tag">{f}</span>
                    ))}
                  </div>
                </td>
              </tr>
              <tr>
                <th scope="row">Vendor</th>
                <td>{hw.cpu.vendor}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="small muted" style={{ marginTop: 8 }}>
          AVX-VNNI and AVX2 are what llama.cpp (and so Ollama) uses for 8-bit and 4-bit dot products on x86 CPUs.
        </p>
      </section>

      <section class="panel" aria-labelledby="mem-h">
        <header class="hw-head">
          <div>
            <span class="hw-brand">
              <span class="mark">
                <Glyph name="memory" size={BRAND} />
              </span>
              Memory
            </span>
            <h2 id="mem-h">{bytes(hw.memory.totalBytes)} installed</h2>
            <p class="small muted">{sig(latest(t, "mem.available") ?? hw.memory.availableBytes / 1e9, 3)} GB available now.</p>
          </div>
          <Tile
            class="hw-now"
            label="In use now"
            value={latest(t, "mem.used_pct")}
            unit="%"
            sub={latest(t, "mem.hard_faults") !== null ? `${sig(latest(t, "mem.hard_faults")!, 3)} hard faults/s` : undefined}
            spark={<Spark samples={t.samples} catalog={catalog} id="mem.used_pct" color="var(--mem)" max={100} />}
            activity={<Particles seed="memory" load={share(latest(t, "mem.used_pct"))} color="var(--mem)" />}
          />
        </header>
      </section>

      <section class="panel" aria-labelledby="gpu-h">
        <h2 id="gpu-h">Graphics adapters</h2>
        {gpuLuids(catalog).length > 0 && (
          <div class="tiles hw-tiles">
            {gpuLuids(catalog).map((luid) => {
              const util = metricById(catalog, `gpu.${luid}.util`);
              return (
                <Tile
                  label={prettyName(util?.label.replace(" busiest engine", "")) || "GPU"}
                  value={latest(t, `gpu.${luid}.util`)}
                  unit="%"
                  sub="busiest engine, now"
                  icon={<GpuMark hw={hw} luid={luid} />}
                  spark={<Spark samples={t.samples} catalog={catalog} id={`gpu.${luid}.util`} color="var(--meas)" max={100} />}
                  activity={<Particles seed={`gpu.${luid}`} load={share(latest(t, `gpu.${luid}.util`))} color="var(--meas)" />}
                />
              );
            })}
          </div>
        )}
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col" colSpan={2}>
                  Adapter
                </th>
                <th scope="col">Type</th>
                <th scope="col">Dedicated memory</th>
                <th scope="col">Shared system memory</th>
              </tr>
            </thead>
            <tbody>
              {hw.gpus.map((g) => (
                <tr class={g.software ? "faint" : ""}>
                  {/* The marks have a column of their own, so the adapters' names line up whatever their logos' widths. */}
                  <td class="mark-cell">
                    <HardwareMark kind="gpu" id={gpuIdentity(g)} size={18} />
                  </td>
                  <th scope="row" class="wrap">
                    {prettyName(g.name) || "Unnamed adapter"}
                    <div class="small faint">
                      {g.vendor} {g.vendorId.toString(16).padStart(4, "0")}:{g.deviceId.toString(16).padStart(4, "0")}, {g.luid}
                    </div>
                  </th>
                  <td>{g.software ? "software renderer" : g.integrated ? "integrated" : "discrete"}</td>
                  <td>{bytes(g.dedicatedVideoMemory)}</td>
                  <td>{bytes(g.sharedSystemMemory)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {caps && (
          <p class="small muted" style={{ marginTop: 8 }}>
            WebGPU inside this app:{" "}
            {caps.gpu.kind === "ok"
              ? `${[caps.env.gpuVendor, caps.env.gpuArchitecture].filter(Boolean).join(" ") || "adapter available"}, ${caps.gpu.hasF16 ? "with" : "without"} shader-f16, ${caps.gpu.hasTimestamp ? "with" : "without"} timestamp queries.`
              : caps.gpu.reason}
          </p>
        )}
      </section>

      <NpuSection hw={hw} />

      <section class="panel" aria-labelledby="avail-h">
        <h2 id="avail-h">What this PC can measure</h2>
        <p class="small">
          {catalog.metrics.length} live metrics, sampled every {catalog.intervalMs} ms. Each comes from the source listed; values in the last column are the latest
          reading.
        </p>
        {groups.map((g) => {
          const ms = catalog.metrics.filter((m) => m.group === g);
          if (g === "core")
            return (
              <p class="small group-name">
                <Glyph name={GROUP_GLYPH[g] ?? "monitor"} size={16} />
                <span>
                  <b>{GROUP_LABEL[g]}</b>: {ms.length} metrics from <span class="faint">{ms[0]?.source}</span>
                </span>
              </p>
            );
          return (
            <details class="why" open={g === "cpu" || g === "power"}>
              <summary>
                <span class="group-name">
                  <Glyph name={GROUP_GLYPH[g] ?? "monitor"} size={16} />
                  {GROUP_LABEL[g] ?? g} ({ms.length})
                </span>
              </summary>
              <div class="body">
                <div class="table-wrap">
                  <table class="avail-table">
                    <thead>
                      <tr>
                        <th scope="col">Metric</th>
                        <th scope="col">Source</th>
                        <th scope="col">Now</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ms.map((m) => {
                        const v = latest(t, m.id);
                        return (
                          <tr>
                            <th scope="row" class="wrap" style={{ fontWeight: 500 }}>
                              {m.label}
                              {m.note && <div class="small faint">{m.note}</div>}
                            </th>
                            <td class="src">{m.source}</td>
                            <td>{v === null ? "no value yet" : `${sig(v, 3)} ${m.unit}`}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </details>
          );
        })}
        <h3 style={{ marginTop: 16 }}>Not available on this PC</h3>
        <div class="table-wrap">
          <table class="avail-table">
            <tbody>
              {catalog.unavailable.map((u) => (
                <tr>
                  <th scope="row" class="wrap" style={{ fontWeight: 500 }}>
                    {u.label}
                  </th>
                  <td class="wrap small">{u.reason}</td>
                  <td class="src">{u.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {makers.length > 0 && (
        <p class="small faint">
          {makers.map((v) => TRADEMARKS[v]).join(" ")} MachLume Studio shows these names and logos only to identify the hardware it detected on this PC; it is not affiliated
          with or endorsed by {makers.length === 1 ? MAKER[makers[0]!] : "their owners"}.
        </p>
      )}
    </>
  );
}
