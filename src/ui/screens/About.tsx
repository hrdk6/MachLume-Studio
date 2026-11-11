import { useEffect, useState } from "preact/hooks";
import { ENGINE_VERSION } from "../../model/catalog";
import { WLLAMA_VERSION } from "../../engine/wllama";
import { clearAllLocalData, setState, useAppState } from "../../state/store";
import { isDesktop } from "../../desktop/native";
import { checkForUpdate, installUpdate, packageInstall, progressText, releasePage, restartToFinish, updateErrorText, useUpdateStatus, type UpdateStatus } from "../../desktop/updates";
import { crashLogPath, useOs } from "../../desktop/platform";
import { useRoute } from "../router";
import { Notice } from "../components/bits";

const REPO = "https://github.com/hrdk6/MachLume-Studio";
/** Installers and the update feed live in a public repository of their own (src-tauri/tauri.conf.json). */
const RELEASES = "https://github.com/hrdk6/MachLume-Studio-releases/releases";

/** What the last update check found, and the download and install that follow (src/desktop/updates.ts). */
function UpdateState({ status: u, checked }: { status: UpdateStatus; checked: string | null }) {
  switch (u.kind) {
    case "idle":
      return checked ? <p class="small faint">Last checked {checked}.</p> : null;
    case "checking":
      return <p class="small faint">Asking GitHub Releases…</p>;
    case "current":
      return (
        <Notice kind="ok">
          <p class="small">
            {__APP_VERSION__} is the newest version. Checked {checked}.
          </p>
        </Notice>
      );
    case "available": {
      const date = u.date ? new Date(u.date) : null;
      return (
        <div class="update-offer">
          <h3>MachLume Studio {u.version} is out</h3>
          <p class="small faint">
            {date && !Number.isNaN(date.getTime()) ? `Published ${date.toLocaleDateString(undefined, { dateStyle: "long" })}. ` : ""}You have {u.current}.
          </p>
          {u.notes && (
            <p class="release-notes small" tabIndex={0} aria-label={`What changed in ${u.version}`}>
              {u.notes}
            </p>
          )}
          {u.way === "installer" && (
            <>
              <button class="btn" type="button" onClick={() => void installUpdate()}>
                Download and install {u.version}
              </button>
              <p class="small faint">
                The installer runs only if its signature matches this app's key. MachLume Studio then closes while it installs and opens again as {u.version},
                with your saved runs and settings. Finish any run first.
              </p>
            </>
          )}
          {u.way === "in-place" && (
            <>
              <button class="btn" type="button" onClick={() => void installUpdate()}>
                Download and install {u.version}
              </button>
              <p class="small faint">
                The new AppImage replaces this one only if its signature matches this app's key. MachLume Studio then asks you to restart it; your saved runs and
                settings stay. Finish any run first.
              </p>
            </>
          )}
          {u.way === "package" && <PackageUpdate bundle={u.bundle} version={u.version} />}
          {u.way === "none" && (
            <p class="small faint">
              This copy was not installed from a release package, so it cannot update itself. Get {u.version} from its <a href={releasePage(u.version)}>release page</a>.
            </p>
          )}
        </div>
      );
    }
    case "downloading": {
      const pct = u.total ? Math.min(100, (100 * u.got) / u.total) : null;
      return (
        <div class="update-offer">
          <p class="small">
            Downloading {u.version}: {progressText(u.got, u.total)}
          </p>
          {pct !== null && (
            <div class="progress" role="progressbar" aria-label={`Downloading ${u.version}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
              <span style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      );
    }
    case "installing":
      return u.way === "installer" ? (
        <p class="small">
          Checking the signature and starting the installer. MachLume Studio closes now, and opens again as {u.version} when the installer is done.
        </p>
      ) : (
        <p class="small">Checking the signature and replacing the AppImage with {u.version}…</p>
      );
    case "restart":
      return (
        <div class="update-offer">
          <p class="small">
            {u.version} is installed. This window still runs the version that was here before; restart MachLume Studio to use {u.version}.
          </p>
          <button class="btn" type="button" onClick={() => void restartToFinish()}>
            Restart to finish
          </button>
          {u.error && (
            <Notice kind="bad" title="MachLume Studio did not restart" role="status">
              <p class="small">
                {u.error} Close it and start it again: the new version is already in place.
              </p>
            </Notice>
          )}
        </div>
      );
    case "failed": {
      const title = u.during === "install" ? "The update was not installed" : u.daily ? `The daily check${checked ? ` on ${checked}` : ""} did not finish` : "Could not check for updates";
      return (
        <Notice kind={u.daily ? "warn" : "bad"} title={title} role="status">
          <p class="small">
            {updateErrorText(u.message, u.during)} <span class="faint">{u.message}</span>
          </p>
        </Notice>
      );
    }
  }
}

/**
 * A new version for a .deb or .rpm installation: those packages install with the system's package
 * manager, which needs administrator rights, and MachLume Studio never asks for them. So it shows where
 * the package is and the one line that installs it.
 */
function PackageUpdate({ bundle, version }: { bundle: string | null; version: string }) {
  const pkg = packageInstall(bundle, version);
  return (
    <div class="small">
      <p>
        This copy was installed as a {bundle === "rpm" ? ".rpm" : ".deb"} package, which your system's package manager updates. Download{" "}
        {pkg ? <code>{pkg.file}</code> : "the package"} from the <a href={releasePage(version)}>release page</a>, then install it from the folder you saved it in:
      </p>
      {pkg && (
        <pre class="code">
          <code>{pkg.command}</code>
        </pre>
      )}
      <p class="faint">Your saved runs and settings stay. Close MachLume Studio before you install, and finish any run first.</p>
    </div>
  );
}

/** Which version this is, the daily check, and a newer version when there is one. */
function Updates() {
  const s = useAppState();
  const u = useUpdateStatus();
  const busy = u.kind === "checking" || u.kind === "downloading" || u.kind === "installing" || u.kind === "restart";
  const checked = s.updateCheckedMs ? new Date(s.updateCheckedMs).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : null;
  return (
    <section class="panel" id="updates">
      <h2>Updates</h2>
      <p class="small">
        This is MachLume Studio {__APP_VERSION__}. New versions are published on <a href={RELEASES}>GitHub Releases</a>, and the app asks there
        whether one is out when you press Check for updates and, with the daily check on, at most once a day. A check fetches one small file: GitHub sees
        this PC's internet address and the time, as for any download, and the request carries nothing else about you or this PC. Nothing is downloaded
        until you choose to install.
      </p>
      <div class="row">
        <button class="btn secondary" type="button" disabled={busy} onClick={() => void checkForUpdate()}>
          {u.kind === "checking" ? "Checking…" : "Check for updates"}
        </button>
        <label class="check small">
          <input
            type="checkbox"
            checked={s.settings.updateCheck}
            onChange={(e) => {
              const on = (e.target as HTMLInputElement).checked;
              setState((st) => ({ ...st, settings: { ...st.settings, updateCheck: on } }));
            }}
          />
          Check once a day
        </label>
      </div>
      <UpdateState status={u} checked={checked} />
    </section>
  );
}

export function About() {
  const [cleared, setCleared] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const crashLog = crashLogPath(useOs());
  const focus = useRoute().params.get("focus");
  // The top bar's update key and the command palette open this screen at its Updates panel.
  useEffect(() => {
    if (focus) document.getElementById(focus)?.scrollIntoView({ block: "start" });
  }, [focus]);
  return (
    <>
      <div class="page-head">
        <h1>Methodology, privacy and limits</h1>
        <p>How the numbers are made, what leaves your device, how updates arrive, and what the model leaves out.</p>
      </div>
      <section class="panel">
        <h2>How it works</h2>
        <ol class="small">
          <li>
            <b>Measure.</b> On the GPU, WebGPU compute shaders time register-only FMAs, a tiled matmul, streaming reads and copies over a buffer far
            larger than any cache, matrix-vector products (the shape of decoding) in f32, f16 and 4-bit, and the cost of launching a kernel and of a
            GPU→CPU round trip. On the CPU (any device, including those without WebGPU), WebAssembly SIMD kernels time the same block dot products
            llama.cpp runs, in cache and from memory, on the number of threads the engine will use. Each number is the median of K runs after
            warm-up, with its spread. Kernels are checked against a reference before timing.
          </li>
          <li>
            <b>Predict.</b> A roofline model counts FLOPs and bytes for every operation class of a transformer (projections, FFN, attention, LM head,
            small ops), takes max(compute time, memory time) for each, and adds launch and round-trip overhead. No fitted constants.
          </li>
          <li>
            <b>Verify.</b> A real model runs on this device: WebLLM on the GPU, or llama.cpp (wllama) on the CPU. One warm-up, then three greedy
            generations of exactly 64 tokens. TTFT and decode speed come from the engine's own counters; on the GPU the worker also counts every
            WebGPU call and, in a separate profiled run, times every kernel.
          </li>
          <li>
            <b>Explain.</b> Each candidate cause of the error (slow kernels, launch overhead, latency, sampling, dequantization, context length,
            throttling) is checked against what was measured, and labelled supported, not supported, or not enough evidence.
          </li>
        </ol>
        <p class="small">
          Full derivations: <a href={`${REPO}/blob/main/docs/MODEL.md`}>MODEL.md</a>. Measurement rules:{" "}
          <a href={`${REPO}/blob/main/docs/METHODOLOGY.md`}>METHODOLOGY.md</a>. Engines: {ENGINE_VERSION} (GPU), @wllama/wllama@{WLLAMA_VERSION} (CPU).
        </p>
      </section>
      <section class="panel">
        <h2>Privacy</h2>
        <p class="small">
          Everything stays on this PC: recorded sessions in the app's data folder, settings and measurements in the window's local storage, and
          downloaded model weights in its cache and private file storage. The app talks to Ollama on this PC, downloads a model from Hugging Face
          only when you ask it to verify one, and asks GitHub Releases whether a newer version is out (Updates, below). Nothing is uploaded, and there are no accounts, analytics or trackers.
          {crashLog && (
            <>
              {" "}
              If something inside the app fails, it notes what and where in <code>{crashLog}</code>, on this PC only, for you to attach to a report if you
              choose.
            </>
          )}
        </p>
        {confirming ? (
          <div class="row" role="group" aria-label="Confirm clearing all local data">
            <p class="small">
              This removes your benchmark profiles, verify runs and settings from this window. Recorded profiler sessions stay on disk; delete them in the AI
              profiler. It cannot be undone.
            </p>
            <button
              class="btn danger small"
              type="button"
              onClick={() => {
                clearAllLocalData();
                setConfirming(false);
                setCleared(true);
              }}
            >
              Clear it all
            </button>
            <button class="btn secondary small" type="button" onClick={() => setConfirming(false)}>
              Keep everything
            </button>
          </div>
        ) : (
          <button
            class="btn danger small"
            type="button"
            onClick={() => {
              setCleared(false);
              setConfirming(true);
            }}
          >
            Clear all local data
          </button>
        )}
        {cleared && (
          <Notice kind="ok" role="status">
            <p class="small">Local profiles, runs and settings were removed. Downloaded model weights can be deleted on the Verify screen.</p>
          </Notice>
        )}
      </section>
      {isDesktop() && <Updates />}
      <section class="panel">
        <h2>What the model leaves out</h2>
        <ul class="small">
          <li>Cache effects: weights are assumed to stream from DRAM every token.</li>
          <li>Engine kernel quality: the model assumes the engine reaches the ceilings my benchmark kernels reach. On the development laptop it does not (see Verify).</li>
          <li>Latency-bound kernels such as batch-1 decode attention, whose time grows with context far faster than its memory traffic.</li>
          <li>CPU work other than launching kernels; pipelining between CPU and GPU.</li>
          <li>On the CPU: thread synchronisation per operation and the engine build's own overheads. The CPU model assumes the engine reaches the ceilings my kernels reach; on the development laptop it reaches about a quarter of them (see Verify).</li>
          <li>Quality effects of quantization: no published figures exist for the engine's 4-bit format.</li>
        </ul>
        <p class="small">
          MachLume Studio {__APP_VERSION__}. Source and issues: <a href={REPO}>{REPO.replace("https://", "")}</a>.
        </p>
      </section>
      <section class="panel">
        <h2>Credits</h2>
        <p class="small">
          Inference by WebLLM / MLC-LLM (Apache-2.0) and by llama.cpp through wllama (MIT). Typeface Archivo (SIL Open Font License). Model architectures and quality numbers from each
          model's official card or paper, linked where they are used. Built for the NPTEL course "Computer System Optimizations for ML" (IISc).
        </p>
      </section>
    </>
  );
}
