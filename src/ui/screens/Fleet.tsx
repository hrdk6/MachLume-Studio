import { useEffect, useState } from "preact/hooks";
import type { FleetSummary, Quartiles } from "../../../shared/fleet";
import { deviceClass } from "../../bench/capabilities";
import { profileCpuEngine, type Ceilings, type DeviceProfile } from "../../bench/types";
import { buildPayload, deleteSubmission, fetchFleet, FleetError, submit, validatePayload } from "../../fleet/client";
import { modelById } from "../../model/catalog";
import { activeProfile, newId, saveProfile, setState, useAppState } from "../../state/store";
import { useCaps, useOnline } from "../caps";
import { pct, sig } from "../format";
import { href } from "../router";
import { Notice, Why } from "../components/bits";

const q = (x: Quartiles | undefined | null, digits = 3) => (x ? `${sig(x.median, digits)} (IQR ${sig(x.q1, digits)}–${sig(x.q3, digits)})` : "–");
const qp = (x: Quartiles | null) => (x ? `${pct(x.median)} (IQR ${pct(x.q1)} to ${pct(x.q3)})` : "–");

export function Fleet() {
  const state = useAppState();
  const caps = useCaps();
  const online = useOnline();
  const profile = activeProfile(state);
  const [summary, setSummary] = useState<FleetSummary | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [includeRuns, setIncludeRuns] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "bad"; text: string } | null>(null);

  const load = () => {
    setLoadError(null);
    fetchFleet()
      .then((r) => setSummary(r.summary))
      .catch((e: FleetError) => setLoadError(e.message));
  };
  useEffect(load, []);

  // The fleet compares browser measurements; the desktop app's native ceilings stay on this PC.
  const nativeProfile = profile ? profileCpuEngine(profile) === "native" : false;
  const measured = profile?.source === "measured" && !nativeProfile ? profile : null;
  const runs = includeRuns && profile ? state.runs.filter((r) => r.profileId === profile.id) : [];
  const [idemKey] = useState(() => newId());
  const payload = buildPayload(measured, runs, idemKey, __APP_VERSION__);
  const problems = validatePayload(payload);
  const canSubmit = (measured || runs.length > 0) && problems.length === 0;

  const doSubmit = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await submit(payload);
      if (r.deleteToken) {
        setState((s) => ({
          ...s,
          submissions: [{ id: r.id, deleteToken: r.deleteToken!, createdAt: new Date().toISOString(), kind: runs.length ? "measure+verify" : "measure" }, ...s.submissions],
        }));
        setMsg({ kind: "ok", text: "Shared. The delete token is stored only in this browser; use it below to remove the submission at any time." });
      } else setMsg({ kind: "ok", text: "This exact submission was already received earlier; nothing new was stored." });
      load();
    } catch (e) {
      setMsg({ kind: "bad", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const useFleetProfile = (cls: FleetSummary["classes"][number]) => {
    const c = cls.ceilings;
    if (!c.gemmF32 || !c.peakF32 || !c.bwRead || !c.bwGemvF32 || !c.syncUs || c.dispatchUs === undefined || !caps) return;
    const med = (k: keyof Ceilings) => (c as Record<string, Quartiles | undefined>)[k]?.median;
    // CPU classes are named "cpu / <OS>" (shared/fleet.ts deviceClass).
    const cpu = cls.deviceClass.startsWith("cpu /");
    const p: DeviceProfile = {
      id: newId(),
      createdAt: new Date().toISOString(),
      source: "fleet",
      backend: cpu ? "cpu" : "webgpu",
      label: `Fleet median: ${cls.deviceClass}`,
      env: caps.env,
      fleetN: cls.n,
      ceilings: {
        peakF32: med("peakF32")!,
        gemmF32: med("gemmF32")!,
        gemmF16: med("gemmF16"),
        bwRead: med("bwRead")!,
        bwGemvF32: med("bwGemvF32")!,
        bwGemvF16: med("bwGemvF16"),
        bwGemvQ4: med("bwGemvQ4"),
        bwGemvQ8: med("bwGemvQ8"),
        dotQ8: med("dotQ8"),
        dotQ4: med("dotQ4"),
        dispatchUs: med("dispatchUs")!,
        syncUs: med("syncUs")!,
        syncWorkerUs: med("syncWorkerUs"),
      },
    };
    saveProfile(p);
    setMsg({ kind: "ok", text: `Saved "${p.label}" (n = ${cls.n}) as the active ceilings. Predictions made with it are labelled "estimated from fleet data".` });
  };

  return (
    <>
      <div class="page-head">
        <h1>Fleet</h1>
        <p>
          Opt-in, anonymous results from devices that ran MachLume Studio. Only aggregates are shown, and only for groups with at least{" "}
          {summary?.minGroupN ?? 3} submissions. Nothing is shared unless you press the button below.
        </p>
      </div>
      {!online && (
        <Notice kind="warn" title="Offline">
          <p class="small">Fleet data needs a connection. Everything else in the app works offline once loaded.</p>
        </Notice>
      )}

      <section class="panel" aria-labelledby="share-h">
        <h2 id="share-h">Share your results</h2>
        {nativeProfile ? (
          <p class="small">
            The active profile was measured natively by the desktop app. The fleet compares measurements made in the browser, so native ceilings are not
            shared and stay on this PC. To contribute, <a href={href("measure")}>measure</a> the GPU or the CPU through WebAssembly.
          </p>
        ) : !measured && runs.length === 0 ? (
          <p class="small">
            Nothing to share yet. <a href={href("measure")}>Measure this device</a> first.
          </p>
        ) : (
          <>
            <ul class="small">
              <li>{measured ? "Measured ceilings with their variance, timing method and thermal flag" : "No measured ceilings (the active profile is not measured)"}</li>
              <li>Browser name and major version, OS family, GPU vendor and architecture strings (when the browser exposes them)</li>
              <li>Whether shader-f16 and timestamp-query exist, and two buffer limits in MiB</li>
              {includeRuns && <li>{runs.length} verified runs: model, quantization, token counts, predicted and measured TTFT and decode speed</li>}
            </ul>
            <p class="small">
              Not sent: IP address (the server sees it but stores only a daily-salted keyed hash for rate limiting, deleted after two days), user
              agent string, GPU device or driver names, cookies, accounts, or anything you typed.
            </p>
            <label class="check small">
              <input type="checkbox" checked={includeRuns} onChange={(e) => setIncludeRuns((e.target as HTMLInputElement).checked)} />
              Include verified runs
            </label>
            <details class="why">
              <summary>Exactly what will be sent</summary>
              <div class="body">
                <pre class="small" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", margin: 0 }}>
                  {JSON.stringify(payload, null, 1)}
                </pre>
              </div>
            </details>
            {problems.length > 0 && (
              <Notice kind="bad" title="This payload would be rejected">
                <ul class="small">
                  {problems.map((p) => (
                    <li>{p}</li>
                  ))}
                </ul>
              </Notice>
            )}
            <button class="btn" type="button" disabled={!canSubmit || busy || !online} onClick={doSubmit}>
              {busy ? "Sharing…" : "Share anonymously"}
            </button>
          </>
        )}
        {msg && (
          <Notice kind={msg.kind} role="status">
            <p class="small">{msg.text}</p>
          </Notice>
        )}
      </section>

      {state.submissions.length > 0 && (
        <section class="panel" aria-labelledby="mine-h">
          <h2 id="mine-h">Your submissions</h2>
          <ul class="small">
            {state.submissions.map((s) => (
              <li class="row" style={{ justifyContent: "space-between" }}>
                <span>
                  {new Date(s.createdAt).toLocaleString()} ({s.kind})
                </span>
                <button
                  class="btn danger small"
                  type="button"
                  onClick={async () => {
                    try {
                      await deleteSubmission(s.id, s.deleteToken);
                      setState((st) => ({ ...st, submissions: st.submissions.filter((x) => x.id !== s.id) }));
                      setMsg({ kind: "ok", text: "Deleted from the fleet." });
                      load();
                    } catch (e) {
                      const err = e as FleetError;
                      if (err.status === 404) setState((st) => ({ ...st, submissions: st.submissions.filter((x) => x.id !== s.id) }));
                      setMsg({ kind: "bad", text: err.status === 404 ? "It was already gone." : err.message });
                    }
                  }}
                >
                  Delete
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section class="panel" aria-labelledby="agg-h">
        <h2 id="agg-h">What the fleet shows</h2>
        {loadError && (
          <Notice kind="warn" title="Fleet data unavailable">
            <p class="small">{loadError}</p>
            <button class="btn secondary small" type="button" onClick={load}>
              Try again
            </button>
          </Notice>
        )}
        {!summary && !loadError && <p class="small muted">Loading…</p>}
        {summary && (
          <>
            <p class="small">
              <b>{summary.total}</b> submissions ({summary.withMeasure} with measured ceilings, {summary.runs} verified runs).
              {summary.total < 10 && " That is too few to say much about devices in general; nothing here is padded with synthetic data."}
            </p>
            {summary.classes.length === 0 ? (
              <p class="small muted">
                No device class has {summary.minGroupN} or more submissions yet
                {summary.smallClasses.count > 0 && ` (${summary.smallClasses.submissions} submissions spread over ${summary.smallClasses.count} smaller classes are counted but not shown)`}.
              </p>
            ) : (
              <div class="table-wrap">
                <table>
                  <caption>Median and interquartile range per device class: GPU vendor / architecture / OS, or "cpu / OS" for CPU measurements (whose matmul column is the 4-bit dot rate and GEMV the 4-bit GEMV).</caption>
                  <thead>
                    <tr>
                      <th scope="col">Device class</th>
                      <th scope="col">n</th>
                      <th scope="col">Matmul GFLOP/s</th>
                      <th scope="col">GEMV GB/s</th>
                      <th scope="col">Round trip µs</th>
                      <th scope="col" />
                    </tr>
                  </thead>
                  <tbody>
                    {summary.classes.map((c) => (
                      <tr>
                        <th scope="row" class="wrap" style={{ fontWeight: 500 }}>
                          {c.deviceClass}
                          {caps && deviceClass(caps.env) === c.deviceClass && <span class="tag measured">your class</span>}
                        </th>
                        <td>{c.n}</td>
                        <td>{q(c.ceilings.dotQ4 ?? c.ceilings.gemmF16 ?? c.ceilings.gemmF32)}</td>
                        <td>{q(c.ceilings.bwGemvQ4 && c.deviceClass.startsWith("cpu /") ? c.ceilings.bwGemvQ4 : c.ceilings.bwGemvF32)}</td>
                        <td>{q(c.ceilings.syncWorkerUs ?? c.ceilings.syncUs)}</td>
                        <td>
                          <button class="btn secondary small" type="button" onClick={() => useFleetProfile(c)}>
                            Use for predictions
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {summary.vendors.length > 0 && (
              <>
                <h3 style={{ marginTop: 16 }}>Ceilings by GPU vendor</h3>
                <ul class="small">
                  {summary.vendors.map((v) => (
                    <li>
                      {v.vendor} (n = {v.n}): matmul {q(v.gemm)} GFLOP/s, GEMV {q(v.bwGemv)} GB/s
                    </li>
                  ))}
                </ul>
              </>
            )}
            <h3 style={{ marginTop: 16 }}>How wrong the pure prediction is, across the fleet</h3>
            {summary.errors.decode || summary.errors.ttft ? (
              <>
                <p class="small">
                  Error = (predicted − measured) / measured, over all {summary.runs} verified runs. TTFT: {qp(summary.errors.ttft)}. Decode speed:{" "}
                  {qp(summary.errors.decode)}.
                </p>
                {summary.errors.byModel.length > 0 && (
                  <ul class="small">
                    {summary.errors.byModel.map((b) => (
                      <li>
                        {modelById(b.modelId)?.name ?? b.modelId} {b.quant} (n = {b.n}): TTFT {qp(b.ttft)}, decode {qp(b.decode)}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : (
              <p class="small muted">Fewer than {summary.minGroupN} verified runs have been shared.</p>
            )}
          </>
        )}
        <Why title="How does the fleet stay private?">
          <p class="small">
            The server validates every field against a strict schema (unknown keys are rejected, numbers are range-checked, strings are short
            allow-listed tokens). It keeps no IP addresses: rate limiting uses a keyed hash of the IP with a salt that changes every day, and those
            hashes are deleted after two days. Results are shown only as medians of groups with at least {summary?.minGroupN ?? 3} submissions, so a
            single submission cannot be read back. You can delete your own submission with the token kept in this browser.
          </p>
        </Why>
      </section>
    </>
  );
}
