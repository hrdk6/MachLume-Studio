import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * scripts/updater-manifest.mjs, run as a release runs it, on packages signed in minisign's format by a key
 * made for the test (no key is stored anywhere). The format was also checked against the Tauri CLI's own
 * signatures on the development PC (PLAN.md, 2026-11-09 status notes).
 */
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64");
const RELEASE = "https://github.com/hrdk6/MachLume-Studio-releases/releases/download/desktop-v0.4.0";

interface Key {
  pubkey: string;
  id: Buffer;
  privateKey: KeyObject;
}

/** A key pair, with its public key as Tauri's config holds it: base64 of minisign's key file. */
function keyPair(): Key {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const id = randomBytes(8);
  const file = `untrusted comment: minisign public key: ${id.toString("hex").toUpperCase()}\n${b64(Buffer.concat([Buffer.from("Ed"), id, raw]))}\n`;
  return { pubkey: b64(file), id, privateKey };
}

/** A .sig file as the Tauri bundler writes it: prehashed ("ED"), with the file and the version in the trusted comment. */
function signature(data: Buffer, k: Key, version: string, file = "MachLume Studio_0.4.0_x64-setup.exe"): string {
  const sig = sign(null, createHash("blake2b512").update(data).digest(), k.privateKey);
  const trusted = `timestamp:1762700000\tfile:${file}\tversion:${version}`;
  const commentSig = sign(null, Buffer.concat([sig, Buffer.from(trusted)]), k.privateKey);
  return b64(`untrusted comment: signature from tauri secret key\n${b64(Buffer.concat([Buffer.from("ED"), k.id, sig]))}\ntrusted comment: ${trusted}\n${b64(commentSig)}\n`);
}

/** A folder with the app's config, for a key made for the test. */
function project(pubkey: string) {
  const dir = mkdtempSync(join(tmpdir(), "machlume-manifest-"));
  writeFileSync(join(dir, "tauri.conf.json"), JSON.stringify({ productName: "MachLume Studio", version: "0.4.0", plugins: { updater: { pubkey } } }));
  return dir;
}

/** Runs the script; returns what it printed and wrote, or what it printed when it refused. */
function script(dir: string, args: string[]) {
  const out = join(dir, "latest.json");
  try {
    const stdout = execFileSync(process.execPath, ["scripts/updater-manifest.mjs", "--config", join(dir, "tauri.conf.json"), ...args, "--out", out], { encoding: "utf8", stdio: "pipe" });
    return { ok: true, stdout, manifest: JSON.parse(readFileSync(out, "utf8")), stderr: "" };
  } catch (e) {
    return { ok: false, stdout: "", manifest: null, stderr: String((e as { stderr?: string }).stderr), wrote: existsSync(out) };
  }
}

function release(opts: { signedFor?: string; pubkey?: string; changed?: boolean; otherKey?: boolean } = {}) {
  const k = keyPair();
  const dir = project(opts.pubkey ?? k.pubkey);
  const installer = join(dir, "MachLume Studio_0.4.0_x64-setup.exe");
  const data = randomBytes(64 * 1024);
  writeFileSync(installer, opts.changed ? Buffer.concat([data, Buffer.from([0])]) : data);
  writeFileSync(`${installer}.sig`, signature(data, opts.otherKey ? keyPair() : k, opts.signedFor ?? "0.4.0"));
  return { ...script(dir, ["--installer", installer]), sig: readFileSync(`${installer}.sig`, "utf8") };
}

describe("latest.json for a release", () => {
  it("is written for an installer the app will accept, pointing at the release's asset", () => {
    const r = release();
    expect(r.ok).toBe(true);
    expect(r.manifest.version).toBe("0.4.0");
    expect(r.manifest.pub_date).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(r.manifest.platforms).toEqual({
      "windows-x86_64": { signature: r.sig.trim(), url: `${RELEASE}/MachLume-Studio_0.4.0_x64-setup.exe` },
    });
    expect(r.stdout.trim().split("\n")[1]).toBe("Upload the installer as MachLume-Studio_0.4.0_x64-setup.exe, and latest.json, to the release tagged desktop-v0.4.0.");
  });

  it("is refused when the installer changed after it was signed", () => {
    expect(release({ changed: true }).stderr).toMatch(/does not match the installer/);
  });

  it("is refused when another key signed it", () => {
    expect(release({ otherKey: true }).stderr).toMatch(/another key than the app's public key/);
  });

  it("is refused when the signature names another version", () => {
    expect(release({ signedFor: "0.3.9" }).stderr).toMatch(/signed for version 0\.3\.9, not 0\.4\.0/);
  });

  it("is refused while the app has no public key", () => {
    expect(release({ pubkey: "" }).stderr).toMatch(/public key \(plugins\.updater\.pubkey\)/);
  });
});

/** The files of a release for Windows and Linux, named as the bundler names them; the rpm has no .sig. */
function packages(opts: { debSignedFor?: string } = {}) {
  const k = keyPair();
  const dir = project(k.pubkey);
  const file = (name: string, signedFor?: string) => {
    const path = join(dir, name);
    const data = randomBytes(32 * 1024);
    writeFileSync(path, data);
    if (signedFor) writeFileSync(`${path}.sig`, signature(data, k, signedFor, name));
    return path;
  };
  return {
    dir,
    exe: file("MachLume Studio_0.4.0_x64-setup.exe", "0.4.0"),
    appimage: file("MachLume Studio_0.4.0_amd64.AppImage", "0.4.0"),
    deb: file("MachLume Studio_0.4.0_amd64.deb", opts.debSignedFor ?? "0.4.0"),
    rpm: file("MachLume Studio-0.4.0-1.x86_64.rpm"),
  };
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("latest.json for Windows and Linux", () => {
  it("names each package under the keys installed copies look up, at the name it is uploaded as", () => {
    const p = packages();
    const sums = join(p.dir, "SHA256SUMS");
    const assets = { "windows-x86_64": p.exe, "linux-x86_64": p.appimage, "linux-x86_64-appimage": p.appimage, "linux-x86_64-deb": p.deb };
    const r = script(p.dir, [...Object.entries(assets).flatMap(([key, file]) => ["--asset", `${key}=${file}`]), "--extra", p.rpm, "--sums", sums]);
    expect(r.ok).toBe(true);
    const sig = (path: string) => readFileSync(`${path}.sig`, "utf8").trim();
    expect(r.manifest.platforms).toEqual({
      "windows-x86_64": { signature: sig(p.exe), url: `${RELEASE}/MachLume-Studio_0.4.0_x64-setup.exe` },
      "linux-x86_64": { signature: sig(p.appimage), url: `${RELEASE}/MachLume-Studio_0.4.0_amd64.AppImage` },
      "linux-x86_64-appimage": { signature: sig(p.appimage), url: `${RELEASE}/MachLume-Studio_0.4.0_amd64.AppImage` },
      "linux-x86_64-deb": { signature: sig(p.deb), url: `${RELEASE}/MachLume-Studio_0.4.0_amd64.deb` },
    });
    expect(readFileSync(sums, "utf8")).toBe(
      [
        `${sha256(p.rpm)}  MachLume-Studio-0.4.0-1.x86_64.rpm\n`,
        `${sha256(p.appimage)}  MachLume-Studio_0.4.0_amd64.AppImage\n`,
        `${sha256(p.deb)}  MachLume-Studio_0.4.0_amd64.deb\n`,
        `${sha256(p.exe)}  MachLume-Studio_0.4.0_x64-setup.exe\n`,
      ].join(""),
    );
    const lines = r.stdout.trim().split("\n");
    expect(lines).toContain(`Upload ${p.exe} as MachLume-Studio_0.4.0_x64-setup.exe (windows-x86_64).`);
    expect(lines).toContain(`Upload ${p.appimage} as MachLume-Studio_0.4.0_amd64.AppImage (linux-x86_64, linux-x86_64-appimage).`);
    expect(lines).toContain(`Upload ${p.deb} as MachLume-Studio_0.4.0_amd64.deb (linux-x86_64-deb).`);
    expect(lines).toContain(`Upload ${p.rpm} as MachLume-Studio-0.4.0-1.x86_64.rpm (not in latest.json).`);
    expect(lines.filter((l) => l.startsWith("Upload "))).toHaveLength(5);
  });

  it("is refused whole when one package's signature fails, and writes nothing", () => {
    const p = packages({ debSignedFor: "0.3.9" });
    const sums = join(p.dir, "SHA256SUMS");
    const r = script(p.dir, ["--asset", `windows-x86_64=${p.exe}`, "--asset", `linux-x86_64=${p.appimage}`, "--asset", `linux-x86_64-deb=${p.deb}`, "--sums", sums]);
    expect(r.ok).toBe(false);
    expect(r.stderr).toMatch(/MachLume-Studio_0\.4\.0_amd64\.deb \(linux-x86_64-deb\): the installer was signed for version 0\.3\.9, not 0\.4\.0/);
    expect(r.wrote).toBe(false);
    expect(existsSync(sums)).toBe(false);
  });

  it("is refused for a package without its .sig", () => {
    const p = packages();
    expect(script(p.dir, ["--asset", `linux-x86_64-rpm=${p.rpm}`]).stderr).toMatch(/\.rpm\.sig cannot be read/);
  });

  it("refuses keys the updater does not look up, and files that are not that bundle", () => {
    const p = packages();
    const refusal = (asset: string) => script(p.dir, ["--asset", asset]).stderr;
    expect(refusal(`linux-x64=${p.appimage}`)).toMatch(/linux-x64 is not a platform key/);
    expect(refusal(`linux-x86_64-snap=${p.appimage}`)).toMatch(/linux-x86_64-snap is not a platform key/);
    expect(refusal(`freebsd-x86_64=${p.appimage}`)).toMatch(/freebsd-x86_64 is not a platform key/);
    expect(refusal(`linux-x86_64-nsis=${p.exe}`)).toMatch(/names a nsis bundle, which linux does not have/);
    expect(refusal(`linux-x86_64-deb=${p.appimage}`)).toMatch(/names MachLume Studio_0\.4\.0_amd64\.AppImage, which is not a \.deb file/);
    expect(refusal(`windows-x86_64=${p.deb}`)).toMatch(/which is not a \.exe or \.msi file/);
    expect(refusal(p.appimage)).toMatch(/is not <platform>=<file>/);
  });

  it("refuses a key given twice, a file named twice, and two files uploaded under one name", () => {
    const p = packages();
    const twice = script(p.dir, ["--asset", `linux-x86_64=${p.appimage}`, "--asset", `linux-x86_64=${p.deb}`]);
    expect(twice.stderr).toMatch(/linux-x86_64 is given twice/);
    expect(script(p.dir, ["--asset", `linux-x86_64-deb=${p.deb}`, "--extra", p.deb]).stderr).toMatch(/is named twice/);
    const hyphenated = join(p.dir, basename(p.deb).replaceAll(" ", "-"));
    writeFileSync(hyphenated, "another file");
    expect(script(p.dir, ["--asset", `linux-x86_64-deb=${p.deb}`, "--extra", hyphenated]).stderr).toMatch(/would both be uploaded as MachLume-Studio_0\.4\.0_amd64\.deb/);
  });

  it("refuses options it does not know, and --installer beside --asset", () => {
    const p = packages();
    expect(script(p.dir, ["--assets", `linux-x86_64=${p.appimage}`]).stderr).toMatch(/--assets is not an option/);
    expect(script(p.dir, ["--asset", `linux-x86_64=${p.appimage}`, "--installer", p.exe]).stderr).toMatch(/--installer and --url apply only without --asset/);
  });
});
