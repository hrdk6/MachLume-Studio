import { phaseError, type OllamaCalibration, type PhaseCalibration } from "../../../desktop/calibration";
import { MIN_RUNS_FOR_CALIBRATION } from "../../../model/calibrate";
import { sig } from "../../format";
import { fitText } from "./RunPrediction";

/** A relative error as a percentage: one decimal below 10%, none above. */
const pctText = (x: number) => { const v = Math.abs(x) * 100; return v >= 10 ? v.toFixed(0) : v.toFixed(1); };
const pct = (x: number) => `${pctText(x)}%`;
const signed = (x: number) => `${x >= 0 ? "+" : "−"}${pctText(x)}%`;
const secs = (s: number) => (s >= 1 ? `${sig(s, 3)} s` : `${sig(s * 1e3, 3)} ms`);

/** One plain sentence on whether calibration earned its place, judged out of sample. */
function verdict(name: string, c: PhaseCalibration): string {
  if (c.calMedianAbs === null) return `${name}: too few runs to grade the fit out of sample yet.`;
  if (c.calMedianAbs < 0.8 * c.pureMedianAbs)
    return `${name}: calibration cuts the typical error from ${pct(c.pureMedianAbs)} to ${pct(c.calMedianAbs)} on runs it never saw.`;
  return `${name}: the pure prediction is already within the runs' own spread (${pct(c.pureMedianAbs)}); calibration does not improve on it (${pct(c.calMedianAbs)} on runs it never saw).`;
}

export function CalibrationPanel(props: { cal: OllamaCalibration }) {
  const { cal } = props;
  const pRows = new Map(cal.prefill?.rows.map((r) => [r.id, r]));
  const dRows = new Map(cal.decode?.rows.map((r) => [r.id, r]));
  const warm = cal.runs.filter((r) => r.prefill).length;
  const runs = [...cal.runs].sort((a, b) => (a.createdMs ?? 0) - (b.createdMs ?? 0));
  return (
    <section class="panel" aria-labelledby="cal-h">
      <h2 id="cal-h">Calibration from your saved runs</h2>
      <p class="small">
        Every saved run's pure prediction is recomputed with this PC's native profile ({cal.profileLabel}). Then each phase is fitted as measured = α ×
        roofline + τ, and every run is graded by a fit on the other runs only, so a good calibrated score has to be earned on unseen runs. Prefill uses
        warm runs, since the roofline describes steady state; a fixed τ is fitted only once the runs' lengths differ enough to tell it from α.
      </p>
      {cal.runs.length < MIN_RUNS_FOR_CALIBRATION ? (
        <p class="small muted">
          Calibration needs {MIN_RUNS_FOR_CALIBRATION} saved runs with a prediction; there {cal.runs.length === 1 ? "is" : "are"} {cal.runs.length} so far. Use "Save
          this session" after each run, ideally at several prompt lengths.
        </p>
      ) : (
        <>
          <div class="table-wrap">
            <table>
              <caption>The fits, and the median error of each prediction over the runs.</caption>
              <thead>
                <tr>
                  <th scope="col">Phase</th>
                  <th scope="col">Fit</th>
                  <th scope="col">Pure, median error</th>
                  <th scope="col">Calibrated, median error on unseen runs</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Prefill ({warm} warm runs)</th>
                  <td>{cal.prefill ? fitText(cal.prefill.fit, "s") : `needs ${MIN_RUNS_FOR_CALIBRATION} warm runs`}</td>
                  <td>{cal.prefill ? pct(cal.prefill.pureMedianAbs) : "–"}</td>
                  <td>{cal.prefill?.calMedianAbs != null ? pct(cal.prefill.calMedianAbs) : "–"}</td>
                </tr>
                <tr>
                  <th scope="row">Decode ({cal.runs.length} runs)</th>
                  <td>{cal.decode ? fitText(cal.decode.fit, "token") : "–"}</td>
                  <td>{cal.decode ? pct(cal.decode.pureMedianAbs) : "–"}</td>
                  <td>{cal.decode?.calMedianAbs != null ? pct(cal.decode.calMedianAbs) : "–"}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <ul class="small">
            {cal.prefill && <li>{verdict("Prefill", cal.prefill)}</li>}
            {cal.decode && <li>{verdict("Decode", cal.decode)}</li>}
            {cal.coldStart.runs > 0 && (
              <li>
                Cold starts: {cal.coldStart.runs} first prompt{cal.coldStart.runs === 1 ? "" : "s"} after Ollama loaded the model
                {cal.coldStart.medianExtra !== null
                  ? ` took ${signed(cal.coldStart.medianExtra)} longer than the warm calibrated prediction (median). Weights still arriving from the file cache and memory pressure both fit this; the readings show which applied in each session.`
                  : "; the penalty is measured once the warm fit exists."}
              </li>
            )}
            {cal.models.length > 1 && <li>The runs cover {cal.models.join(", ")}; one fit serves them all, and the grades show how well that holds.</li>}
          </ul>
          <details class="why">
            <summary>Every run, graded</summary>
            <div class="body">
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Run</th>
                      <th scope="col">Prefill, measured</th>
                      <th scope="col">Pure</th>
                      <th scope="col">Calibrated</th>
                      <th scope="col">Decode, measured</th>
                      <th scope="col">Pure</th>
                      <th scope="col">Calibrated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((r) => {
                      const p = pRows.get(r.id);
                      const d = dRows.get(r.id);
                      const meas = p?.measS ?? r.coldPrefill?.measS;
                      return (
                        <tr>
                          <th scope="row" style={{ fontWeight: 500 }} class="wrap">
                            {r.createdMs ? new Date(r.createdMs).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) : r.id}, {r.model}, {r.promptTokens}{" "}
                            tokens{r.coldStart ? ", cold start" : ""}
                            {r.prefillExcluded && <div class="small faint">Prefill not fitted: {r.prefillExcluded}.</div>}
                          </th>
                          <td>{meas !== undefined ? secs(meas) : "–"}</td>
                          <td>{p ? signed(phaseError("prefill", p.roofS, p.measS)) : r.coldPrefill ? signed(phaseError("prefill", r.coldPrefill.roofS, r.coldPrefill.measS)) : "–"}</td>
                          <td>{p?.calS != null ? signed(phaseError("prefill", p.calS, p.measS)) : "–"}</td>
                          <td>{sig(1 / r.decode.measS, 3)} tok/s</td>
                          <td>{d ? signed(phaseError("decode", d.roofS, d.measS)) : "–"}</td>
                          <td>{d?.calS != null ? signed(phaseError("decode", d.calS, d.measS)) : "–"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </details>
        </>
      )}
      {cal.skipped.length > 0 && (
        <p class="small faint">
          Not used: {cal.skipped.map((s) => `${s.label} (${s.reason})`).join("; ")}.
        </p>
      )}
    </section>
  );
}
