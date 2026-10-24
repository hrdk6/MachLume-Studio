import { render } from "preact";
import { App } from "./app";
import { recoverFromStaleChunks, watchForUpdates } from "./ui/updates";
import "./styles.css";

recoverFromStaleChunks();
render(<App />, document.getElementById("app")!);

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then(watchForUpdates)
      .catch(() => {
        // The app works without the service worker; offline mode is simply unavailable.
      });
  });
}
