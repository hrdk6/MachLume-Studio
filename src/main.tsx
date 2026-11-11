import { render } from "preact";
import { App } from "./app";
import "./styles.css";

render(<App />, document.getElementById("app")!);

// A worker left by an earlier development build is removed: the app's web engine does not route a
// worker's own requests to the app's files, so it would keep serving the old build forever. An engine
// without service workers for the app's origin (WebKitGTK's tauri:// scheme) rejects the call: that is
// fine, there is nothing to remove then.
if ("serviceWorker" in navigator) {
  void navigator.serviceWorker
    .getRegistrations()
    .then(async (regs) => {
      if (!regs.length) return;
      await Promise.all(regs.map((r) => r.unregister()));
      const keys = await caches.keys().catch(() => []);
      await Promise.all(keys.filter((k) => k.startsWith("roofline-shell-")).map((k) => caches.delete(k)));
      if (navigator.serviceWorker.controller && !sessionStorage.getItem("rl-sw-removed")) {
        sessionStorage.setItem("rl-sw-removed", "1");
        location.reload();
      }
    })
    .catch(() => undefined);
}
