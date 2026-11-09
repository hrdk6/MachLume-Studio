import type { ComponentChildren } from "preact";
import { useErrorBoundary } from "preact/hooks";
import { Notice } from "./bits";

const ISSUES = "https://github.com/hrdk6/MachLume-Studio/issues/new";

/**
 * Catches a crash inside one screen so the rest of the app (navigation, other screens, saved data)
 * keeps working, and says what to do next. The error text is shown so it can be copied into a
 * report; nothing is sent anywhere automatically.
 */
export function ScreenBoundary(props: { name: string; children: ComponentChildren }) {
  const [error, reset] = useErrorBoundary();
  if (!error) return <>{props.children}</>;
  const message = String((error as Error)?.message ?? error).slice(0, 400);
  const title = encodeURIComponent(`Error on the ${props.name} screen`);
  // What a report needs to be acted on: the build, the screen and the error. The customer reads and
  // sends it themselves; nothing is sent from the app.
  const body = encodeURIComponent(`MachLume Studio ${__APP_VERSION__}, ${props.name} screen.\n\nWhat I was doing:\n\n\nThe error:\n${message}\n`);
  return (
    <Notice kind="bad" title={`The ${props.name} screen stopped with an error`} role="alert">
      <p class="small">Your saved profiles and runs are safe. Try the screen again; if it keeps failing, reloading the window usually helps.</p>
      <p class="small faint code">{message}</p>
      <div class="row">
        <button class="btn small" type="button" onClick={reset}>
          Try again
        </button>
        <button class="btn secondary small" type="button" onClick={() => location.reload()}>
          Reload the window
        </button>
        <a class="btn secondary small" href={`${ISSUES}?title=${title}&body=${body}`} target="_blank" rel="noopener noreferrer">
          Report the problem
        </a>
      </div>
    </Notice>
  );
}
