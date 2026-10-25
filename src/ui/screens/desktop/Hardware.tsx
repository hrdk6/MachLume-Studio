import { useEffect } from "preact/hooks";
import { latest, useTelemetry } from "../../../desktop/telemetry";
import { useCaps } from "../../caps";
import { bytes, sig } from "../../format";
import { Notice } from "../../components/bits";
import { useRoute } from "../../router";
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
  app: "Roofline Lab itself",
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
        <h2 id="cpu-h">{hw.cpu.brand || "CPU"}</h2>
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
        <h2 id="mem-h">Memory</h2>
        <p class="small">
          {bytes(hw.memory.totalBytes)} installed, {sig(latest(t, "mem.available") ?? hw.memory.availableBytes / 1e9, 3)} GB available now.
        </p>
      </section>

      <section class="panel" aria-labelledby="gpu-h">
        <h2 id="gpu-h">Graphics adapters</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Adapter</th>
                <th scope="col">Type</th>
                <th scope="col">Dedicated memory</th>
                <th scope="col">Shared system memory</th>
              </tr>
            </thead>
            <tbody>
              {hw.gpus.map((g) => (
                <tr class={g.software ? "faint" : ""}>
                  <th scope="row" class="wrap">
                    {g.name}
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
              <p class="small">
                <b>{GROUP_LABEL[g]}</b>: {ms.length} metrics from <span class="faint">{ms[0]?.source}</span>
              </p>
            );
          return (
            <details class="why" open={g === "cpu" || g === "power"}>
              <summary>
                {GROUP_LABEL[g] ?? g} ({ms.length})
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
    </>
  );
}
