import type { DeviceProfile } from "../../bench/types";
import { setState, useAppState, activeProfile } from "../../state/store";
import { href } from "../router";
import { Notice } from "./bits";

const SOURCE_TEXT: Record<DeviceProfile["source"], string> = {
  measured: "measured on this device",
  manual: "entered by hand",
  fleet: "fleet median",
};

/** Chooses which ceilings predictions use, and always says where they came from. */
export function ProfilePicker() {
  const state = useAppState();
  const profile = activeProfile(state);
  if (!profile)
    return (
      <Notice kind="warn" title="No ceilings yet">
        <p class="small">
          Predictions need this device's ceilings. <a href={href("measure")}>Measure this device</a> (about 10–45 s), enter ceilings by hand on the
          Measure page, or use a <a href={href("fleet")}>fleet median</a> for a similar device.
        </p>
      </Notice>
    );
  return (
    <div class="row" style={{ marginBottom: 12 }}>
      <label for="profile-select" class="small muted" style={{ fontWeight: 600 }}>
        Ceilings
      </label>
      <select
        id="profile-select"
        style={{ flex: "1 1 220px", minWidth: 0, maxWidth: "100%" }}
        value={profile.id}
        onChange={(e) => {
          const id = (e.target as HTMLSelectElement).value;
          setState((s) => ({ ...s, activeProfileId: id }));
        }}
      >
        {state.profiles.map((p) => (
          <option value={p.id}>
            {p.label}, {SOURCE_TEXT[p.source]}, {new Date(p.createdAt).toLocaleDateString()}
          </option>
        ))}
      </select>
      <span class={`tag ${profile.source === "measured" ? "measured" : "estimate"}`}>
        {profile.source === "measured" ? "measured" : profile.source === "manual" ? "estimated from manual data" : "estimated from fleet data"}
      </span>
    </div>
  );
}
