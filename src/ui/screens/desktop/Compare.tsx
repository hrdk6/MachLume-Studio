import { stat } from "../../../desktop/analysis";
import type { SavedSession } from "../../../desktop/calibration";
import { COLD_LOAD_MS } from "../../../desktop/calibration";
import { sig } from "../../format";

interface Row {
  label: string;
  /** Formats one session's value; null when the session lacks it. */
  value: (s: SavedSession) => number | null;
  unit: string;
  digits?: number;
  /** A count, shown as a whole number. */
  integer?: boolean;
  /** Which way is better, to mark the best run. */
  better?: "higher" | "lower";
}

const decodeMean = (s: SavedSession, id: string) => stat(s.result, id, "decode").mean;

/** The first GPU's sensor metric of this kind (Intel driver), if the run recorded one. */
const gpuSensorMean = (s: SavedSession, kind: "clock" | "power") => {
  const m = s.result.catalog.metrics.find((x) => x.group === "gpu-sensor" && x.id.endsWith(`.${kind}`));
  return m ? decodeMean(s, m.id) : null;
};

const ROWS: Row[] = [
  { label: "Prompt tokens", value: (s) => s.result.engine.promptTokens, unit: "", integer: true },
  { label: "Prompt processing", value: (s) => s.result.engine.prefillTps || null, unit: "tok/s", better: "higher" },
  { label: "Generation", value: (s) => s.result.engine.decodeTps || null, unit: "tok/s", better: "higher" },
  { label: "Load", value: (s) => s.result.engine.loadMs / 1e3, unit: "s", digits: 2, better: "lower" },
  { label: "llama.cpp threads", value: (s) => s.result.engineConfig?.threads ?? null, unit: "", integer: true },
  { label: "Package power, generating", value: (s) => decodeMean(s, "power.package"), unit: "W", better: "lower" },
  {
    label: "Energy per token",
    value: (s) => {
      const w = decodeMean(s, "power.package");
      return w !== null && s.result.engine.decodeTps > 0 ? w / s.result.engine.decodeTps : null;
    },
    unit: "J",
    better: "lower",
  },
  { label: "CPU clock, generating", value: (s) => decodeMean(s, "cpu.freq"), unit: "GHz" },
  { label: "GPU clock, generating", value: (s) => gpuSensorMean(s, "clock"), unit: "MHz" },
  { label: "GPU power, generating", value: (s) => gpuSensorMean(s, "power"), unit: "W" },
  { label: "Memory free, generating", value: (s) => decodeMean(s, "mem.available"), unit: "GB" },
  { label: "Hard page faults, generating", value: (s) => decodeMean(s, "mem.hard_faults"), unit: "/s", better: "lower" },
];

/** Saved runs side by side, with the best value of each row marked. */
export function CompareSessions(props: { sessions: SavedSession[] }) {
  const { sessions } = props;
  return (
    <section class="panel" aria-labelledby="cmp-h">
      <h2 id="cmp-h">Comparing {sessions.length} runs</h2>
      <div class="table-wrap">
        <table class="compare">
          <thead>
            <tr>
              <th scope="col">Run</th>
              {sessions.map((s) => (
                <th scope="col" class="wrap">
                  {s.result.model}
                  <div class="small faint">
                    {s.createdMs ? new Date(s.createdMs).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) : ""}
                    {s.result.engine.loadMs > COLD_LOAD_MS ? ", cold start" : ""}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROWS.map((row) => {
              const vals = sessions.map((s) => row.value(s));
              const known = vals.filter((v): v is number => v !== null && Number.isFinite(v));
              // A row none of these runs recorded (GPU sensors in older sessions) says nothing.
              if (!known.length) return null;
              const best = row.better && known.length > 1 ? (row.better === "higher" ? Math.max(...known) : Math.min(...known)) : null;
              return (
                <tr>
                  <th scope="row" style={{ fontWeight: 500 }}>
                    {row.label}
                  </th>
                  {vals.map((v) => (
                    <td class={v !== null && v === best ? "best" : undefined}>
                      {v === null || !Number.isFinite(v) ? "–" : `${row.integer ? Math.round(v).toLocaleString("en-US") : sig(v, row.digits ?? 3)}${row.unit ? ` ${row.unit}` : ""}`}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p class="small faint">Means over each run's generation phase, from the telemetry recorded with it. The best value in a row is marked.</p>
    </section>
  );
}
