import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * scripts/updater-manifest.mjs, run as a release runs it, on an installer signed in minisign's format by a
 * key made for the test (no key is stored anywhere). The format was also checked against the Tauri CLI's
 * own signatures on the development PC (PLAN.md, 2026-11-09 status notes).
 */
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64");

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

/** A .sig file as the Tauri bundler writes it: prehashed ("ED"), with the version in the trusted comment. */
function signature(data: Buffer, k: Key, version: string): string {
  const sig = sign(null, createHash("blake2b512").update(data).digest(), k.privateKey);
  const trusted = `timestamp:1762700000\tfile:MachLume Studio_${version}_x64-setup.exe\tversion:${version}`;
  const commentSig = sign(null, Buffer.concat([sig, Buffer.from(trusted)]), k.privateKey);
  return b64(`untrusted comment: signature from tauri secret key\n${b64(Buffer.concat([Buffer.from("ED"), k.id, sig]))}\ntrusted comment: ${trusted}\n${b64(commentSig)}\n`);
}

function release(opts: { signedFor?: string; pubkey?: string; changed?: boolean; otherKey?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "machlume-manifest-"));
  const k = keyPair();
  const installer = join(dir, "MachLume Studio_0.4.0_x64-setup.exe");
  const data = randomBytes(64 * 1024);
  writeFileSync(installer, opts.changed ? Buffer.concat([data, Buffer.from([0])]) : data);
  writeFileSync(`${installer}.sig`, signature(data, opts.otherKey ? keyPair() : k, opts.signedFor ?? "0.4.0"));
  writeFileSync(join(dir, "tauri.conf.json"), JSON.stringify({ productName: "MachLume Studio", version: "0.4.0", plugins: { updater: { pubkey: opts.pubkey ?? k.pubkey } } }));
  const out = join(dir, "latest.json");
  try {
    const stdout = execFileSync(process.execPath, ["scripts/updater-manifest.mjs", "--config", join(dir, "tauri.conf.json"), "--installer", installer, "--out", out], {
      encoding: "utf8",
      stdio: "pipe",
    });
    return { ok: true, stdout, manifest: JSON.parse(readFileSync(out, "utf8")), sig: readFileSync(`${installer}.sig`, "utf8") };
  } catch (e) {
    return { ok: false, stderr: String((e as { stderr?: string }).stderr) };
  }
}

describe("latest.json for a release", () => {
  it("is written for an installer the app will accept, pointing at the release's asset", () => {
    const r = release();
    expect(r.ok).toBe(true);
    expect(r.manifest.version).toBe("0.4.0");
    expect(r.manifest.pub_date).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(r.manifest.platforms["windows-x86_64"]).toEqual({
      signature: r.sig!.trim(),
      url: "https://github.com/hrdk6/MachLume-Studio-releases/releases/download/desktop-v0.4.0/MachLume-Studio_0.4.0_x64-setup.exe",
    });
    expect(r.stdout).toContain("Upload the installer as MachLume-Studio_0.4.0_x64-setup.exe");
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
