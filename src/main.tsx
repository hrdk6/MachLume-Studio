import { render } from "preact";
import { App } from "./app";
import { recoverFromStaleChunks, watchForUpdates } from "./ui/updates";
import "./styles.css";

recoverFromStaleChunks();
render(<App />, document.getElementById("app")!);

const desktop = "__TAURI_INTERNALS__" in window;

// The website's offline cache; the desktop app's files are already local, and a cached copy could
// outlive an app update, so it is not registered there. A worker left by an earlier development build
// is removed: WebView2 does not route a worker's own requests to the app's files, so it would keep
// serving the old build forever.
if ("serviceWorker" in navigator && desktop) {
  void navigator.serviceWorker.getRegistrations().then(async (regs) => {
    if (!regs.length) return;
    await Promise.all(regs.map((r) => r.unregister()));
    const keys = await caches.keys().catch(() => []);
    await Promise.all(keys.filter((k) => k.startsWith("roofline-shell-")).map((k) => caches.delete(k)));
    if (navigator.serviceWorker.controller && !sessionStorage.getItem("rl-sw-removed")) {
      sessionStorage.setItem("rl-sw-removed", "1");
      location.reload();
    }
  });
}
if ("serviceWorker" in navigator && import.meta.env.PROD && !desktop) {
  addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then(watchForUpdates)
      .catch(() => {
        // The app works without the service worker; offline mode is simply unavailable.
      });
  });
}
