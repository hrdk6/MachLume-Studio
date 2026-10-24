import { useEffect, useState } from "preact/hooks";

export type Route = "home" | "measure" | "predict" | "verify" | "recommend" | "fleet" | "about" | "demo" | "hardware" | "monitor" | "profiler" | "models";

const ROUTES: readonly Route[] = ["home", "measure", "predict", "verify", "recommend", "fleet", "about", "demo", "hardware", "monitor", "profiler", "models"];

/** Hash routing keeps the app a single static file set that works offline and on any host. */
export function parseHash(hash: string): { route: Route; params: URLSearchParams } {
  const raw = hash.replace(/^#\/?/, "");
  const [path = "", query = ""] = raw.split("?");
  const route = (ROUTES as readonly string[]).includes(path) ? (path as Route) : "home";
  return { route, params: new URLSearchParams(query) };
}

export function href(route: Route, params?: Record<string, string>): string {
  const q = params ? `?${new URLSearchParams(params).toString()}` : "";
  return route === "home" ? `#/${q}` : `#/${route}${q}`;
}

export function navigate(route: Route, params?: Record<string, string>): void {
  location.hash = href(route, params);
}

export function useRoute(): { route: Route; params: URLSearchParams } {
  const [state, setState] = useState(() => parseHash(location.hash));
  useEffect(() => {
    const onHash = () => {
      setState(parseHash(location.hash));
      window.scrollTo(0, 0);
    };
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  return state;
}
