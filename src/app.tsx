import { useEffect, useMemo, useState } from "preact/hooks";
import { ScreenBoundary } from "./ui/components/ScreenBoundary";
import { CommandPalette, type Command } from "./ui/components/CommandPalette";
import { Toasts } from "./ui/components/Toasts";
import { UPDATE_EVENT } from "./ui/updates";
import { href, navigate, useRoute, type Route } from "./ui/router";
import { sig } from "./ui/format";
import { latest, useTelemetry } from "./desktop/telemetry";
import { native } from "./desktop/native";
import { gpuLuids, npuLuids } from "./ui/screens/desktop/common";
import { useCaps, useOnline } from "./ui/caps";
import { activeProfile, setState, useAppState } from "./state/store";
import { Home } from "./ui/screens/Home";
import { Measure } from "./ui/screens/Measure";
import { Predict } from "./ui/screens/Predict";
import { Verify } from "./ui/screens/Verify";
import { Recommend } from "./ui/screens/Recommend";
import { Fleet } from "./ui/screens/Fleet";
import { About } from "./ui/screens/About";
import { Demo } from "./ui/screens/Demo";
import { isDesktop } from "./desktop/native";
import { Overview } from "./ui/screens/desktop/Overview";
import { Hardware } from "./ui/screens/desktop/Hardware";
import { Monitor } from "./ui/screens/desktop/Monitor";
import { Profiler } from "./ui/screens/desktop/Profiler";
import { Models } from "./ui/screens/desktop/Models";

type Glyph = "overview" | "hardware" | "monitor" | "profiler" | "models" | "fleet" | "step" | "theme" | "search" | "info";

/** The desktop app's own screens, first in the nav when the native side is present. */
const DESKTOP_NAV: { route: Route; label: string; glyph: Glyph }[] = [
  { route: "home", label: "Overview", glyph: "overview" },
  { route: "hardware", label: "Hardware", glyph: "hardware" },
  { route: "monitor", label: "Live monitor", glyph: "monitor" },
  { route: "profiler", label: "AI profiler", glyph: "profiler" },
  { route: "models", label: "Your models", glyph: "models" },
];

function NavGlyph(props: { glyph: Glyph }) {
  const s = { fill: "none", stroke: "currentColor", "stroke-width": 1.6, "stroke-linecap": "square" as const, "stroke-linejoin": "miter" as const };
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      {props.glyph === "overview" && <path {...s} d="M3 3h6v6H3zM11 3h6v4h-6zM11 9h6v8h-6zM3 11h6v6H3z" />}
      {props.glyph === "hardware" && <path {...s} d="M6 6h8v8H6zM8 3v3M12 3v3M8 14v3M12 14v3M3 8h3M3 12h3M14 8h3M14 12h3" />}
      {props.glyph === "monitor" && <path {...s} d="M2 11h3l2-5 3 9 2-6 2 2h4" />}
      {props.glyph === "profiler" && <path {...s} d="M11 2 5 11h5l-1 7 6-9h-5z" />}
      {props.glyph === "models" && <path {...s} d="M3 4h14v3H3zM3 9h14v3H3zM3 14h14v3H3z" />}
      {props.glyph === "fleet" && <path d="M2.5 11.5h3v3h-3zM8.5 5.5h3v3h-3zM14.5 9.5h3v3h-3z" fill="currentColor" />}
      {props.glyph === "step" && <path {...s} d="M4 10h12M11 5l5 5-5 5" />}
      {props.glyph === "theme" && (
        <>
          <path {...s} d="M3 3h14v14H3z" />
          <path d="M10 3h7v14h-7z" fill="currentColor" />
        </>
      )}
      {props.glyph === "search" && <path {...s} d="M3 3h10v10H3zM13 13l4 4" />}
      {props.glyph === "info" && <path {...s} d="M3 3h14v14H3zM10 9v5M10 6v.5" />}
    </svg>
  );
}

/** Four instruments in the top bar, readable from any screen; it opens the Live monitor. */
function Ticker() {
  const t = useTelemetry();
  const gpu = gpuLuids(t.catalog)[0];
  const npu = npuLuids(t.catalog)[0];
  const cells: { label: string; id: string; unit: string }[] = [
    { label: "CPU", id: "cpu.util", unit: "%" },
    { label: "Package", id: "power.package", unit: "W" },
    { label: "Memory", id: "mem.used_pct", unit: "%" },
    ...(gpu ? [{ label: "GPU", id: `gpu.${gpu}.util`, unit: "%" }] : []),
    ...(npu ? [{ label: "NPU", id: `npu.${npu}.util`, unit: "%" }] : []),
  ];
  return (
    <a class="ticker" href={href("monitor")} title="Open the Live monitor" aria-label="Live readings: open the Live monitor">
      {cells.map((c) => {
        const v = latest(t, c.id);
        return (
          <span class="ticker-cell">
            <span class="ticker-label">{c.label}</span>
            <span class="ticker-value">
              {v === null ? "–" : sig(v, c.unit === "W" ? 3 : 2)}
              <small>{c.unit}</small>
            </span>
          </span>
        );
      })}
    </a>
  );
}

const NAV: { route: Route; label: string; step?: number }[] = [
  { route: "measure", label: "Measure", step: 1 },
  { route: "predict", label: "Predict", step: 2 },
  { route: "verify", label: "Verify", step: 3 },
  { route: "recommend", label: "Recommend", step: 4 },
  { route: "fleet", label: "Fleet" },
];

function Logo() {
  return (
    <svg viewBox="0 0 512 512" aria-hidden="true">
      <rect width="512" height="512" fill="var(--ink)" />
      <path d="M96 404 L272 172 H420" fill="none" stroke="var(--paper)" stroke-width="40" stroke-linecap="square" stroke-linejoin="miter" />
      <rect x="244" y="144" width="56" height="56" fill="var(--comp)" />
    </svg>
  );
}

function ThemeToggle() {
  const s = useAppState();
  const order = ["system", "light", "dark"] as const;
  const next = order[(order.indexOf(s.settings.theme) + 1) % order.length]!;
  const label = { system: "Theme: system", light: "Theme: light", dark: "Theme: dark" }[s.settings.theme];
  return (
    <button
      type="button"
      class="icon-btn"
      aria-label={`${label}. Switch to ${next}.`}
      title={label}
      onClick={() => setState((st) => ({ ...st, settings: { ...st.settings, theme: next } }))}
    >
      <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
        <path d="M3 3h14v14H3z" fill="none" stroke="currentColor" stroke-width="1.6" />
        {s.settings.theme === "system" && <path d="M10 3h7v14h-7z" fill="currentColor" />}
        {s.settings.theme === "dark" && <path d="M3 3h14v14H3z" fill="currentColor" />}
      </svg>
    </button>
  );
}

export function App() {
  const { route, params } = useRoute();
  const caps = useCaps();
  const online = useOnline();
  const state = useAppState();
  const profile = activeProfile(state);
  const [updateReady, setUpdateReady] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [models, setModels] = useState<string[]>([]);

  useEffect(() => {
    const on = () => setUpdateReady(true);
    addEventListener(UPDATE_EVENT, on);
    return () => removeEventListener(UPDATE_EVENT, on);
  }, []);

  // Ctrl+K (Cmd+K) anywhere, or "/" when not typing, opens the command palette.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setPaletteOpen(true);
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  // The desktop palette offers each Ollama model to profile; the list is read when it opens.
  useEffect(() => {
    if (!paletteOpen || !isDesktop()) return;
    void native
      .ollamaStatus()
      .then((s) => setModels(s.models.map((m) => m.name)))
      .catch(() => setModels([]));
  }, [paletteOpen]);

  useEffect(() => {
    const t = state.settings.theme;
    const root = document.documentElement;
    // The whole page changes theme in one frame: without this, controls with colour transitions would
    // fade while everything else snaps.
    root.classList.add("theme-switch");
    if (t === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", t);
    const raf = requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("theme-switch")));
    return () => cancelAnimationFrame(raf);
  }, [state.settings.theme]);

  // Without WebGPU the app still works on the CPU, so that is a notice, not an error.
  const desktop = isDesktop();
  const gpuState = !caps ? "" : caps.gpu.kind === "ok" ? "ok" : "warn";
  const gpuText = !caps ? "Checking WebGPU" : caps.gpu.kind === "ok" ? "WebGPU ready" : "No WebGPU: CPU mode";
  const done: Partial<Record<Route, boolean>> = {
    measure: profile?.source === "measured",
    verify: state.runs.length > 0,
  };

  const theme = state.settings.theme;
  const commands = useMemo((): Command[] => {
    const go = (r: Route, label: string, glyph: Glyph, hint?: string, keywords?: string): Command => ({
      id: `go-${r}`,
      group: "Go to",
      label,
      hint,
      keywords,
      icon: <NavGlyph glyph={glyph} />,
      run: () => navigate(r),
    });
    const out: Command[] = [
      ...(desktop
        ? [
            go("home", "Overview", "overview", undefined, "home live tiles cores"),
            go("hardware", "Hardware", "hardware", undefined, "cpu gpu npu memory metrics sources"),
            go("monitor", "Live monitor", "monitor", undefined, "charts telemetry power clock"),
            go("profiler", "AI profiler", "profiler", undefined, "ollama run record session"),
            go("models", "Your models", "models", undefined, "fit memory speed threads"),
          ]
        : [go("home", "Home", "overview")]),
      go("measure", "Measure", "step", "Step 1", "benchmark ceilings bandwidth"),
      go("predict", "Predict", "step", "Step 2", "roofline model speed"),
      go("verify", "Verify", "step", "Step 3", "run model check"),
      go("recommend", "Recommend", "step", "Step 4", "choose model quantization"),
      go("fleet", "Fleet", "fleet", undefined, "share compare devices"),
      go("about", "Methodology and privacy", "info", undefined, "about how it works"),
    ];
    if (!desktop) out.push({ ...go("demo", "Run the full demo", "step", "About 2 min"), group: "Do" });
    if (desktop)
      out.push(
        { ...go("models", "Check which thread count is fastest", "models", "Your models", "threads num_thread"), id: "do-threads", group: "Do" },
        { ...go("profiler", "Compare saved runs", "profiler", "AI profiler", "sessions export report"), id: "do-compare", group: "Do" },
        {
          ...go("hardware", "Check the NPU and run work on it", "hardware", "Hardware", "npu neural processor ai boost openvino tops benchmark"),
          id: "do-npu",
          group: "Do",
          run: () => navigate("hardware", { focus: "npu" }),
        },
      );
    for (const t of ["light", "dark", "system"] as const)
      if (t !== theme)
        out.push({
          id: `theme-${t}`,
          group: "Do",
          label: t === "system" ? "Follow the system theme" : `Switch to the ${t} theme`,
          keywords: "theme appearance mode colour",
          icon: <NavGlyph glyph="theme" />,
          run: () => setState((st) => ({ ...st, settings: { ...st.settings, theme: t } })),
        });
    for (const m of models)
      out.push({
        id: `profile-${m}`,
        group: "Profile a model",
        label: `Profile ${m}`,
        hint: "AI profiler",
        keywords: "ollama run",
        icon: <NavGlyph glyph="profiler" />,
        run: () => navigate("profiler", { model: m }),
      });
    return out;
  }, [desktop, theme, models]);

  return (
    <div class="shell">
      <a class="skip-link" href="#main">
        Skip to content
      </a>
      <header class="topbar">
        <a class="brand" href={href("home")}>
          <Logo />
          Roofline Lab
        </a>
        {desktop && <Ticker />}
        <div class="topbar-actions">
          <button type="button" class="icon-btn palette-open" aria-label="Open the command palette (Ctrl+K)" title="Command palette (Ctrl+K)" onClick={() => setPaletteOpen(true)}>
            <NavGlyph glyph="search" />
            <span class="label">
              <kbd>Ctrl K</kbd>
            </span>
          </button>
          {!online && (
            <span class="status-dot" data-state="warn" role="status" title="Offline">
              <span class="status-text">Offline</span>
            </span>
          )}
          <span class="status-dot" data-state={gpuState} role="status" title={gpuText}>
            <span class="status-text">{gpuText}</span>
          </span>
          <ThemeToggle />
        </div>
      </header>
      <nav class={`nav${desktop ? " many" : ""}`} aria-label="Steps">
        <ul>
          {desktop &&
            DESKTOP_NAV.map((n) => (
              <li>
                <a href={href(n.route)} aria-current={route === n.route ? "page" : undefined}>
                  <span class="step" aria-hidden="true">
                    <NavGlyph glyph={n.glyph} />
                  </span>
                  <span>{n.label}</span>
                </a>
              </li>
            ))}
          {desktop && <li class="nav-sep" aria-hidden="true" />}
          {NAV.map((n) => (
            <li>
              <a href={href(n.route)} aria-current={route === n.route ? "page" : undefined}>
                {n.step && <span class="led nav-led" data-state={done[n.route] ? "ok" : undefined} aria-hidden="true" />}
                <span class={`step ${done[n.route] ? "done" : ""}`} aria-hidden="true">
                  {n.step ?? <NavGlyph glyph="fleet" />}
                </span>
                <span>{n.label}</span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" tabIndex={-1}>
        {updateReady && (
          <div class="update-bar" role="status">
            <span>A new version of Roofline Lab is ready.</span>
            <button class="btn small" type="button" onClick={() => location.reload()}>
              Reload
            </button>
          </div>
        )}
        {/* keyed on the route so each screen change gets exactly one entrance (and a fresh error boundary) */}
        <div class="route" key={route}>
          <ScreenBoundary name={[...DESKTOP_NAV, ...NAV].find((n) => n.route === route)?.label ?? route}>
            {route === "home" && (desktop ? <Overview /> : <Home />)}
            {route === "hardware" && (desktop ? <Hardware /> : <Home />)}
            {route === "monitor" && (desktop ? <Monitor /> : <Home />)}
            {route === "profiler" && (desktop ? <Profiler /> : <Home />)}
            {route === "models" && (desktop ? <Models /> : <Home />)}
            {route === "measure" && <Measure />}
            {route === "predict" && <Predict />}
            {route === "verify" && <Verify />}
            {route === "recommend" && <Recommend />}
            {route === "fleet" && <Fleet />}
            {route === "about" && <About />}
            {route === "demo" && <Demo autostart={params.get("start") === "1"} />}
          </ScreenBoundary>
        </div>
      </main>
      {paletteOpen && <CommandPalette commands={commands} onClose={() => setPaletteOpen(false)} />}
      <Toasts />
    </div>
  );
}
