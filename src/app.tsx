import type { ComponentType } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ScreenBoundary } from "./ui/components/ScreenBoundary";
import { CommandPalette, type Command } from "./ui/components/CommandPalette";
import { Toasts } from "./ui/components/Toasts";
import { UPDATE_EVENT } from "./ui/updates";
import { href, navigate, parseHash, useRoute, type Route } from "./ui/router";
import { introSeen, markIntroSeen } from "./ui/intro/plan";
import { sig } from "./ui/format";
import { isStale, latest, useTelemetry } from "./desktop/telemetry";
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
import { Glyph, type GlyphName } from "./ui/icons/Glyph";
import { isDesktop } from "./desktop/native";
import { Overview } from "./ui/screens/desktop/Overview";
import { Hardware } from "./ui/screens/desktop/Hardware";
import { Monitor } from "./ui/screens/desktop/Monitor";
import { Profiler } from "./ui/screens/desktop/Profiler";
import { Models } from "./ui/screens/desktop/Models";

/** The desktop app's own screens, first in the nav when the native side is present. */
const DESKTOP_NAV: { route: Route; label: string; glyph: GlyphName; group?: string }[] = [
  { route: "home", label: "Overview", glyph: "overview", group: "This PC" },
  { route: "hardware", label: "Hardware", glyph: "hardware" },
  { route: "monitor", label: "Live monitor", glyph: "monitor" },
  { route: "models", label: "Your models", glyph: "models", group: "Ollama" },
  { route: "profiler", label: "AI profiler", glyph: "profiler" },
];

/** Screens of charts and tiles, which use a large monitor's width; the others keep a reading measure. */
const WIDE_ROUTES: Route[] = ["home", "monitor", "models", "profiler"];


/** Four instruments in the top bar, readable from any screen; it opens the Live monitor. */
function Ticker() {
  const t = useTelemetry();
  const gpu = gpuLuids(t.catalog)[0];
  const npu = npuLuids(t.catalog)[0];
  const cells: { label: string; id: string; unit: string }[] = [
    { label: "CPU", id: "cpu.util", unit: "%" },
    { label: "Power", id: "power.package", unit: "W" },
    { label: "Memory", id: "mem.used_pct", unit: "%" },
    ...(gpu ? [{ label: "GPU", id: `gpu.${gpu}.util`, unit: "%" }] : []),
    ...(npu ? [{ label: "NPU", id: `npu.${npu}.util`, unit: "%" }] : []),
  ];
  return (
    <a class="ticker" data-stale={isStale(t) || undefined} href={href("monitor")} title="Open the Live monitor" aria-label="Live readings: open the Live monitor">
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

/** The spider M's legs on one side, in the weight for small sizes; the other four are their mirror image. */
const LOGO_LEGS = [
  "M200.7 168.2C178.4 159.2 155.8 151 132.9 143.6C132.1 99.2 149.3 57.3 168 18C123.5 56.8 95 114.5 93.8 173.9C127.5 179.8 161.7 181.3 195.3 187.8Z",
  "M192.3 195.2C149.7 191 107.1 186.5 64.5 181.7C70.6 121.6 95.5 65.4 126 14C65 64.9 28.1 141.4 18.1 219.6C76 221.7 133.9 218.7 191.7 216.8Z",
  "M187.4 228.2C122 254.4 58.2 284.6 -3.6 318.5C2.9 406.7 37.6 493.4 96 560C63.3 490.7 38.4 415.9 38.7 338.5C86.8 312.6 142.6 275.6 196.6 247.8Z",
  "M190.6 290C160.2 290 129.7 294.3 100.8 303.9C100.4 407.6 123.5 512.2 172 604C148 515.2 132.3 423 138.7 330.7C156.4 322.6 174.6 315.4 193.4 310Z",
];

function Logo() {
  return (
    <svg viewBox="0 0 512 512" aria-hidden="true">
      <rect width="512" height="512" fill="var(--ink)" />
      <g transform="translate(82 46) scale(0.68)" fill="var(--paper)">
        {LOGO_LEGS.map((d) => (
          <path key={d} d={d} />
        ))}
        <g transform="matrix(-1 0 0 1 512 0)">
          {LOGO_LEGS.map((d, i) => (
            <path key={d} d={d} fill={i === 1 ? "var(--comp)" : undefined} />
          ))}
        </g>
        <path d="M171 150H219L256 248L293 150H341V414H301V266L256 353L211 266V414H171Z" />
      </g>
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

/** Cream from the first paint; the film and its engine load as their own chunk, for first visits only. */
function IntroGate(props: { onDone: () => void }) {
  const [View, setView] = useState<ComponentType<{ onDone: () => void }> | null>(null);
  useEffect(() => {
    import("./ui/intro/Intro").then((m) => setView(() => m.Intro)).catch(props.onDone);
  }, []);
  return View ? <View onDone={props.onDone} /> : <div class="intro" />;
}

export function App() {
  const { route, params } = useRoute();
  // A demo link starts measuring straight away, and a film must not run over a measurement.
  const [intro, setIntro] = useState(() => !introSeen() && parseHash(location.hash).route !== "demo");
  const introOpen = useRef(intro);
  introOpen.current = intro;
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
      if (introOpen.current) return;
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
    const go = (r: Route, label: string, glyph: GlyphName, hint?: string, keywords?: string): Command => ({
      id: `go-${r}`,
      group: "Go to",
      label,
      hint,
      keywords,
      icon: <Glyph name={glyph} />,
      run: () => navigate(r),
    });
    const out: Command[] = [
      ...(desktop
        ? [
            go("home", "Overview", "overview", undefined, "home live tiles cores"),
            go("hardware", "Hardware", "hardware", undefined, "cpu gpu npu memory metrics sources"),
            go("monitor", "Live monitor", "monitor", undefined, "charts telemetry power clock"),
            go("models", "Your models", "models", undefined, "fit memory speed threads"),
            go("profiler", "AI profiler", "profiler", undefined, "ollama run record session"),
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
          icon: <Glyph name="theme" />,
          run: () => setState((st) => ({ ...st, settings: { ...st.settings, theme: t } })),
        });
    out.push({
      id: "intro",
      group: "Do",
      label: "Play the intro again",
      keywords: "logo film animation welcome start",
      icon: <Glyph name="play" />,
      run: () => setIntro(true),
    });
    for (const m of models)
      out.push({
        id: `profile-${m}`,
        group: "Profile a model",
        label: `Profile ${m}`,
        hint: "AI profiler",
        keywords: "ollama run",
        icon: <Glyph name="profiler" />,
        run: () => navigate("profiler", { model: m }),
      });
    return out;
  }, [desktop, theme, models]);

  return (
    <>
    <div class={`shell${desktop ? " desktop" : ""}`} inert={intro}>
      <a class="skip-link" href="#main">
        Skip to content
      </a>
      <header class="topbar">
        <a class="brand" href={href("home")}>
          <Logo />
          MachLume Studio
        </a>
        {desktop && <Ticker />}
        <div class="topbar-actions">
          <button type="button" class="icon-btn palette-open" aria-label="Open the command palette (Ctrl+K)" title="Command palette (Ctrl+K)" onClick={() => setPaletteOpen(true)}>
            <Glyph name="search" />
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
      <nav class={`nav${desktop ? " many" : ""}`} aria-label={desktop ? "Screens" : "Steps"}>
        <ul>
          {desktop &&
            DESKTOP_NAV.map((n) => (
              <>
                {n.group && (
                  <li class="nav-group" role="presentation">
                    {n.group}
                  </li>
                )}
                <li>
                  <a href={href(n.route)} aria-current={route === n.route ? "page" : undefined}>
                    <span class="step" aria-hidden="true">
                      <Glyph name={n.glyph} />
                    </span>
                    <span>{n.label}</span>
                  </a>
                </li>
              </>
            ))}
          {desktop && (
            <li class="nav-group" role="presentation">
              Roofline
            </li>
          )}
          {NAV.map((n) => (
            <li>
              <a href={href(n.route)} aria-current={route === n.route ? "page" : undefined}>
                {done[n.route] && <span class="led nav-led" data-state="ok" aria-hidden="true" />}
                <span class={`step ${done[n.route] ? "done" : ""}`} aria-hidden="true">
                  {n.step ?? <Glyph name="fleet" />}
                </span>
                <span>{n.label}</span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" tabIndex={-1} class={desktop && WIDE_ROUTES.includes(route) ? "wide" : undefined}>
        {updateReady && (
          <div class="update-bar" role="status">
            <span>A new version of MachLume Studio is ready.</span>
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
    {intro && (
      <IntroGate
        onDone={() => {
          markIntroSeen();
          setIntro(false);
        }}
      />
    )}
    </>
  );
}
