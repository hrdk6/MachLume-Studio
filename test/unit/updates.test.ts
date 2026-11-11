import { describe, expect, it } from "vitest";
import { DAY_MS, dailyCheckDue, installWay, packageInstall, plainNotes, progressText, releasePage, updateAnnouncement, updateErrorText } from "../../src/desktop/updates";

const NOW = Date.UTC(2026, 10, 9, 12);

describe("the daily update check", () => {
  it("asks at most once a day, and only while it is on", () => {
    expect(dailyCheckDue(NOW, null, true)).toBe(true);
    expect(dailyCheckDue(NOW, NOW - DAY_MS, true)).toBe(true);
    expect(dailyCheckDue(NOW, NOW - DAY_MS + 60_000, true)).toBe(false);
    expect(dailyCheckDue(NOW, NOW - 3_600_000, true)).toBe(false);
    expect(dailyCheckDue(NOW, null, false)).toBe(false);
    expect(dailyCheckDue(NOW, NOW - 30 * DAY_MS, false)).toBe(false);
  });

  it("asks again when the clock was set back past the last check", () => {
    expect(dailyCheckDue(NOW, NOW + 3_600_000, true)).toBe(true);
  });
});

describe("release notes", () => {
  it("are shown as their words, never as markup", () => {
    const md = "## New\r\n\r\n- **The NPU, found.** See [docs/NPU.md](https://example.com/NPU.md).\n* Uses `num_thread`.\n\n\n\n## Fixed\n+ A crash.";
    expect(plainNotes(md)).toBe("New\n\n• The NPU, found. See docs/NPU.md.\n• Uses num_thread.\n\nFixed\n• A crash.");
  });

  it("keep text that only looks like markup", () => {
    expect(plainNotes("3 * 4 = 12, and 2*3 too")).toBe("3 * 4 = 12, and 2*3 too");
    expect(plainNotes("<script>alert(1)</script>")).toBe("<script>alert(1)</script>");
  });
});

describe("download progress", () => {
  it("counts megabytes, against the total when the server sent one", () => {
    expect(progressText(12_345_678, 37_212_853)).toBe("12.3 of 37.2 MB");
    expect(progressText(500_000, null)).toBe("0.5 MB");
  });
});

describe("what went wrong", () => {
  it("names the cause in plain words", () => {
    expect(updateErrorText("Could not fetch a valid release JSON from the remote", "check")).toMatch(/no update information/);
    expect(updateErrorText("error sending request for url (https://github.com/hrdk6/MachLume-Studio/releases/latest/download/latest.json)", "check")).toBe(
      "GitHub could not be reached.",
    );
    expect(updateErrorText("The signature verification failed", "install")).toMatch(/could not be verified/);
    expect(updateErrorText("The signature was created with a different key than the one provided", "install")).toMatch(/could not be verified/);
    expect(updateErrorText("Invalid encoding in minisign data", "install")).toMatch(/could not be verified/);
    expect(
      updateErrorText(
        "The update was signed for version 0.3.1 but the update endpoint announced version 0.3.2. The endpoint response may have been tampered with to force installing a different release.",
        "install",
      ),
    ).toMatch(/signed for another version/);
    expect(updateErrorText("something new", "install")).toBe("The update was not installed.");
  });

  it("says when the feed has nothing for this kind of installation", () => {
    const pick = "This release has no update for this kind of installation; download it from the release page.";
    expect(updateErrorText("the platform `linux-x86_64` was not found in the response `platforms` object", "check")).toBe(pick);
    expect(updateErrorText('None of the fallback platforms `["linux-x86_64-deb", "linux-x86_64"]` were found in the response `platforms` object', "check")).toBe(pick);
  });
});

describe("what installing means, by how the app was installed", () => {
  it("runs the installer on Windows, replaces an AppImage, and leaves packages to the package manager", () => {
    expect(installWay("nsis")).toBe("installer");
    expect(installWay("msi")).toBe("installer");
    expect(installWay("appimage")).toBe("in-place");
    expect(installWay("deb")).toBe("package");
    expect(installWay("rpm")).toBe("package");
    // A development build, and macOS, which has no release: checking only.
    expect(installWay(null)).toBe("none");
    expect(installWay("app")).toBe("none");
  });

  it("names a package's release page and the one line that installs it", () => {
    expect(releasePage("0.5.0")).toBe("https://github.com/hrdk6/MachLume-Studio-releases/releases/tag/desktop-v0.5.0");
    expect(packageInstall("deb", "0.5.0")).toEqual({ file: "machlume-studio_0.5.0_amd64.deb", command: "sudo apt install ./machlume-studio_0.5.0_amd64.deb" });
    expect(packageInstall("rpm", "0.5.0")).toEqual({ file: "machlume-studio-0.5.0-1.x86_64.rpm", command: "sudo dnf install ./machlume-studio-0.5.0-1.x86_64.rpm" });
    expect(packageInstall("appimage", "0.5.0")).toBeNull();
    expect(packageInstall("nsis", "0.5.0")).toBeNull();
  });

  it("puts only a real version into a link or a command", () => {
    expect(releasePage("0.5.0-beta.1")).toBe("https://github.com/hrdk6/MachLume-Studio-releases/releases/tag/desktop-v0.5.0-beta.1");
    expect(releasePage("0.5.0/../../evil")).toBe("https://github.com/hrdk6/MachLume-Studio-releases/releases");
    expect(packageInstall("deb", "0.5.0; rm -rf ~")).toBeNull();
  });
});

describe("what a screen reader hears", () => {
  it("from the daily check, only a new version", () => {
    expect(updateAnnouncement({ kind: "checking", daily: true }, "0.3.0")).toBe("");
    expect(updateAnnouncement({ kind: "current", daily: true }, "0.3.0")).toBe("");
    expect(updateAnnouncement({ kind: "failed", during: "check", daily: true, message: "x" }, "0.3.0")).toBe("");
    expect(updateAnnouncement({ kind: "available", version: "0.4.0", current: "0.3.0", date: null, notes: "", way: "installer", bundle: "nsis" }, "0.3.0")).toBe("MachLume Studio 0.4.0 is out.");
  });

  it("from a check the user asked for, every answer", () => {
    expect(updateAnnouncement({ kind: "checking", daily: false }, "0.3.0")).toBe("Checking for updates.");
    expect(updateAnnouncement({ kind: "current", daily: false }, "0.3.0")).toBe("0.3.0 is the newest version.");
    expect(updateAnnouncement({ kind: "failed", during: "check", daily: false, message: "x" }, "0.3.0")).toBe("Could not check for updates.");
    expect(updateAnnouncement({ kind: "failed", during: "install", daily: false, message: "x" }, "0.3.0")).toBe("The update was not installed.");
  });

  it("while installing, what happens to the app on this kind of installation", () => {
    expect(updateAnnouncement({ kind: "installing", version: "0.4.0", way: "installer" }, "0.3.0")).toBe("Starting the installer. MachLume Studio closes now.");
    expect(updateAnnouncement({ kind: "installing", version: "0.4.0", way: "in-place" }, "0.3.0")).toBe("Checking the signature and replacing this AppImage.");
    expect(updateAnnouncement({ kind: "restart", version: "0.4.0", error: null }, "0.3.0")).toBe("MachLume Studio 0.4.0 is installed. Restart it to finish.");
    expect(updateAnnouncement({ kind: "restart", version: "0.4.0", error: "no" }, "0.3.0")).toBe("MachLume Studio could not restart itself.");
  });
});
