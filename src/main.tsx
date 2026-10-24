import { render } from "preact";
import { App } from "./app";
import { recoverFromStaleChunks, watchForUpdates } from "./ui/updates";
import "./styles.css";

recoverFromStaleChunks();
render(<App />, document.getElementById("app")!);

// The website's offline cache; the desktop app's files are already local, and a cached copy could
// outlive an app update, so it is not registered there.
if ("serviceWorker" in navigator && import.meta.env.PROD && !("__TAURI_INTERNALS__" in window)) {
  addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then(watchForUpdates)
      .catch(() => {
        // The app works without the service worker; offline mode is simply unavailable.
      });
  });
}
