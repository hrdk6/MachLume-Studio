import { useEffect, useState } from "preact/hooks";
import { ScreenBoundary } from "./ui/components/ScreenBoundary";
import { UPDATE_EVENT } from "./ui/updates";
import { href, useRoute, type Route } from "./ui/router";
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

type Glyph = "overview" | "hardware" | "monitor" | "profiler" | "models" | "fleet";

/** The desktop app's own screens, first in the nav when the native side is present. */
const DESKTOP_NAV: { route: Route; label: string; glyph: Glyph }[] = [
  { route: "home", label: "Overview", glyph: "overview" },
  { route: "hardware", label: "Hardware", glyph: "hardware" },
  { route: "monitor", label: "Live monitor", glyph: "monitor" },
  { route: "profiler", label: "AI profiler", glyph: "profiler" },
  { route: "models", label: "Your models", glyph: "models" },
];

function NavGlyph(props: { glyph: Glyph }) {
  const s = { fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round" as const, "stroke-linejoin": "round" as const };
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      {props.glyph === "overview" && <path {...s} d="M3 14a7 7 0 0 1 14 0M10 14l3.5-4.5" />}
      {props.glyph === "hardware" && <path {...s} d="M6 6h8v8H6zM8 3v3M12 3v3M8 14v3M12 14v3M3 8h3M3 12h3M14 8h3M14 12h3" />}
      {props.glyph === "monitor" && <path {...s} d="M2 11h3l2-5 3 9 2-6 2 2h4" />}
      {props.glyph === "profiler" && <path {...s} d="M11 2 5 11h5l-1 7 6-9h-5z" />}
      {props.glyph === "models" && <path {...s} d="M10 2.5 17 6l-7 3.5L3 6zM3 10l7 3.5 7-3.5M3 14l7 3.5 7-3.5" />}
      {props.glyph === "fleet" && (
        <>
          <circle cx="4" cy="13" r="2.4" fill="currentColor" />
          <circle cx="10" cy="7" r="2.4" fill="currentColor" />
          <circle cx="16" cy="11" r="2.4" fill="currentColor" />
        </>
      )}
    </svg>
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
      <rect width="512" height="512" rx="96" fill="var(--panel-2)" />
      <path d="M96 400 L272 168 H424" fill="none" stroke="var(--ink)" stroke-width="34" stroke-linecap="round" stroke-linejoin="round" />
      <circle cx="272" cy="168" r="30" fill="var(--comp)" />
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
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" stroke-width="1.6" />
        {s.settings.theme === "system" && <path d="M10 2.5a7.5 7.5 0 0 1 0 15z" fill="currentColor" />}
        {s.settings.theme === "dark" && <circle cx="10" cy="10" r="7.5" fill="currentColor" />}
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

  useEffect(() => {
    const on = () => setUpdateReady(true);
    addEventListener(UPDATE_EVENT, on);
    return () => removeEventListener(UPDATE_EVENT, on);
  }, []);

  useEffect(() => {
    const t = state.settings.theme;
    if (t === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", t);
  }, [state.settings.theme]);

  // Without WebGPU the app still works on the CPU, so that is a notice, not an error.
  const desktop = isDesktop();
  const gpuState = !caps ? "" : caps.gpu.kind === "ok" ? "ok" : "warn";
  const gpuText = !caps ? "Checking WebGPU" : caps.gpu.kind === "ok" ? "WebGPU ready" : "No WebGPU: CPU mode";
  const done: Partial<Record<Route, boolean>> = {
    measure: profile?.source === "measured",
    verify: state.runs.length > 0,
  };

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
        <div class="topbar-actions">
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
    </div>
  );
}
