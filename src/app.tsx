import type { ComponentType } from "preact";
import { useEffect, useErrorBoundary, useMemo, useRef, useState } from "preact/hooks";
import { ScreenBoundary } from "./ui/components/ScreenBoundary";
import { CommandPalette, type Command } from "./ui/components/CommandPalette";
import { Toasts } from "./ui/components/Toasts";
import { href, navigate, useRoute, type Route } from "./ui/router";
import { introSeen, markIntroSeen } from "./ui/intro/plan";
import { sig } from "./ui/format";
import { isStale, latest, metricIndex, useTelemetry } from "./desktop/telemetry";
import { native } from "./desktop/native";
import { startDailyCheck, updateAnnouncement, useUpdateStatus } from "./desktop/updates";
import { gpuKeys, npuKeys } from "./ui/screens/desktop/common";
import { activeProfile, setState, useAppState } from "./state/store";
import { Measure } from "./ui/screens/Measure";
import { Predict } from "./ui/screens/Predict";
import { Verify } from "./ui/screens/Verify";
import { Recommend } from "./ui/screens/Recommend";
import { About } from "./ui/screens/About";
import { Glyph, type GlyphName } from "./ui/icons/Glyph";
import { Overview } from "./ui/screens/desktop/Overview";
import { Hardware } from "./ui/screens/desktop/Hardware";
import { Monitor } from "./ui/screens/desktop/Monitor";
import { Profiler } from "./ui/screens/desktop/Profiler";
import { Models } from "./ui/screens/desktop/Models";

/** The screens that read this PC, first in the nav. */
const DESKTOP_NAV: { route: Route; label: string; glyph: GlyphName; group?: string }[] = [
  { route: "home", label: "Overview", glyph: "overview", group: "This PC" },
  { route: "hardware", label: "Hardware", glyph: "hardware" },
  { route: "monitor", label: "Live monitor", glyph: "monitor" },
  { route: "models", label: "Your models", glyph: "models", group: "Ollama" },
  { route: "profiler", label: "AI profiler", glyph: "profiler" },
];

/** Screens of charts and tiles, which use a large monitor's width; the others keep a reading measure. */
const WIDE_ROUTES: Route[] = ["home", "monitor", "models", "profiler"];


/**
 * The live readings in the top bar, readable from any screen; it opens the Live monitor. Each reading's
 * mark is its part's trace colour on the charts; package power belongs to no one part, so its mark is neutral.
 */
/**
 * The top bar sits outside the screens' error boundaries, so its readings get their own: a fault in
 * them steps the readings aside instead of blanking the window.
 */
function SafeTicker() {
  const [error] = useErrorBoundary();
  return error ? null : <Ticker />;
}

function Ticker() {
  const t = useTelemetry();
  const gpu = gpuKeys(t.catalog)[0];
  const npu = npuKeys(t.catalog)[0];
  const cells: { label: string; id: string; unit: string; part: string }[] = [
    { label: "CPU", id: "cpu.util", unit: "%", part: "comp" },
    { label: "Power", id: "power.package", unit: "W", part: "none" },
    { label: "Memory", id: "mem.used_pct", unit: "%", part: "mem" },
    ...(gpu ? [{ label: "GPU", id: `gpu.${gpu}.util`, unit: "%", part: "meas" }] : []),
    ...(npu ? [{ label: "NPU", id: `npu.${npu}.util`, unit: "%", part: "meas" }] : []),
  ];
  // A reading this PC cannot supply (package power, on most Linux PCs) takes no space; the Overview and
  // the Hardware screen say why it is missing.
  const shown = t.catalog ? cells.filter((c) => metricIndex(t.catalog, c.id) >= 0) : cells;
  return (
    <a class="ticker" data-stale={isStale(t) || undefined} href={href("monitor")} title="Open the Live monitor" aria-label="Live readings: open the Live monitor">
      {shown.map((c) => {
        const v = latest(t, c.id);
        return (
          <span class="ticker-cell" data-part={c.part}>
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
      <rect width="512" height="512" rx="116" fill="var(--ink)" />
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
      {/* What the window follows now: the sun, the moon, or half of each for the system's choice. */}
      <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
        {s.settings.theme === "light" && (
          <>
            <circle cx="10" cy="10" r="3.4" />
            <path d="M10 1.8v1.9M10 16.3v1.9M1.8 10h1.9M16.3 10h1.9M4.2 4.2l1.35 1.35M14.45 14.45l1.35 1.35M4.2 15.8l1.35-1.35M14.45 5.55l1.35-1.35" />
          </>
        )}
        {s.settings.theme === "dark" && <path d="M16.6 12.4A7 7 0 0 1 7.6 3.4a7 7 0 1 0 9 9z" />}
        {s.settings.theme === "system" && (
          <>
            <circle cx="10" cy="10" r="7.2" />
            <path d="M10 2.8a7.2 7.2 0 0 1 0 14.4z" fill="currentColor" />
          </>
        )}
      </svg>
    </button>
  );
}

/**
 * A newer version, once a check has found one: a quiet key beside search that opens the About screen's
 * Updates panel. Its live region speaks what a check found, wherever the user is.
 */
function UpdateKey() {
  const u = useUpdateStatus();
  const next = u.kind === "available" || u.kind === "downloading" || u.kind === "installing" ? u.version : null;
  return (
    <>
      <span class="sr-only" role="status">
        {updateAnnouncement(u, __APP_VERSION__)}
      </span>
      {next && (
        <a class="update-key" href={href("about", { focus: "updates" })} title={`MachLume Studio ${next} is out`} aria-label={`MachLume Studio ${next} is out: see what changed and install it`}>
          <span class="led" data-state="info" aria-hidden="true" />
          <span class="update-key-text">Update to {next}</span>
        </a>
      )}
    </>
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
  const { route } = useRoute();
  const [intro, setIntro] = useState(() => !introSeen());
  const introOpen = useRef(intro);
  introOpen.current = intro;
  const state = useAppState();
  const profile = activeProfile(state);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [models, setModels] = useState<string[]>([]);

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

  // The palette offers each Ollama model to profile; the list is read when it opens.
  useEffect(() => {
    if (!paletteOpen) return;
    void native
      .ollamaStatus()
      .then((s) => setModels(s.models.map((m) => m.name)))
      .catch(() => setModels([]));
  }, [paletteOpen]);

  // New versions: at most one check a day while the daily check is on (src/desktop/updates.ts).
  useEffect(() => startDailyCheck(), []);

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
      go("home", "Overview", "overview", undefined, "home live tiles cores"),
      go("hardware", "Hardware", "hardware", undefined, "cpu gpu npu memory metrics sources"),
      go("monitor", "Live monitor", "monitor", undefined, "charts telemetry power clock"),
      go("models", "Your models", "models", undefined, "fit memory speed threads"),
      go("profiler", "AI profiler", "profiler", undefined, "ollama run record session"),
      go("measure", "Measure", "step", "Step 1", "benchmark ceilings bandwidth"),
      go("predict", "Predict", "step", "Step 2", "roofline model speed"),
      go("verify", "Verify", "step", "Step 3", "run model check"),
      go("recommend", "Recommend", "step", "Step 4", "choose model quantization"),
      go("about", "Methodology and privacy", "info", undefined, "about how it works"),
    ];
    out.push(
      { ...go("models", "Check which thread count is fastest", "models", "Your models", "threads num_thread"), id: "do-threads", group: "Do" },
      { ...go("profiler", "Compare saved runs", "profiler", "AI profiler", "sessions export report"), id: "do-compare", group: "Do" },
      {
        ...go("hardware", "Check the NPU and run work on it", "hardware", "Hardware", "npu neural processor ai boost openvino tops benchmark"),
        id: "do-npu",
        group: "Do",
        run: () => navigate("hardware", { focus: "npu" }),
      },
      {
        ...go("about", "Check for updates", "info", "About", "update upgrade new version release install download"),
        id: "do-update",
        group: "Do",
        run: () => navigate("about", { focus: "updates" }),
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
  }, [theme, models]);

  return (
    <>
    <div class="shell desktop" inert={intro}>
      <a class="skip-link" href="#main">
        Skip to content
      </a>
      <header class="topbar">
        <a class="brand" href={href("home")}>
          <Logo />
          MachLume Studio
        </a>
        <SafeTicker />
        <div class="topbar-actions">
          <UpdateKey />
          <button type="button" class="search-key" aria-label="Search screens and commands (Ctrl+K)" title="Search screens and commands (Ctrl+K)" onClick={() => setPaletteOpen(true)}>
            <Glyph name="search" size={18} />
            <span class="search-key-text">Search</span>
            <kbd>Ctrl K</kbd>
          </button>
          <ThemeToggle />
        </div>
      </header>
      <nav class="nav many" aria-label="Screens">
        <ul>
          {DESKTOP_NAV.map((n) => (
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
          <li class="nav-group" role="presentation">
            Roofline
          </li>
          {NAV.map((n) => (
            <li>
              <a href={href(n.route)} aria-current={route === n.route ? "page" : undefined}>
                {done[n.route] && <span class="led nav-led" data-state="ok" aria-hidden="true" />}
                <span class={`step ${done[n.route] ? "done" : ""}`} aria-hidden="true">
                  {n.step}
                </span>
                <span>{n.label}</span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" tabIndex={-1} class={WIDE_ROUTES.includes(route) ? "wide" : undefined}>
        {/* keyed on the route so each screen change gets exactly one entrance (and a fresh error boundary) */}
        <div class="route" key={route}>
          <ScreenBoundary name={[...DESKTOP_NAV, ...NAV].find((n) => n.route === route)?.label ?? route}>
            {route === "home" && <Overview />}
            {route === "hardware" && <Hardware />}
            {route === "monitor" && <Monitor />}
            {route === "profiler" && <Profiler />}
            {route === "models" && <Models />}
            {route === "measure" && <Measure />}
            {route === "predict" && <Predict />}
            {route === "verify" && <Verify />}
            {route === "recommend" && <Recommend />}
            {route === "about" && <About />}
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
