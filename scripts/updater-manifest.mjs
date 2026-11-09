// Writes latest.json, the file the app's updater reads from the newest GitHub release, for the installer a
// release build just made (`npx tauri build --config src-tauri/tauri.release.conf.json`, with the update
// signing key in TAURI_SIGNING_PRIVATE_KEY).
//
// It first checks the installer's signature the way the app will: against the public key in
// src-tauri/tauri.conf.json, over the installer's bytes, and naming this version (the app requires the
// signed version: `requireSignedVersion`). A release whose signature would fail in customers' apps is
// refused here, before anyone is offered it.
//
//   node scripts/updater-manifest.mjs [--notes notes.md] [--out latest.json]
//
// It prints the name to upload the installer under; latest.json points at that name in the release
// tagged desktop-v<version> of hrdk6/MachLume-Studio-releases, the public repository the app reads
// (DECISIONS.md, "Updates from GitHub Releases"). For a test feed, --installer, --url and --pubkey
// override the defaults.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Installers and latest.json are published in a public repository of their own; the source stays private. */
const RELEASES_REPO = "https://github.com/hrdk6/MachLume-Studio-releases";
/** DER prefix of an Ed25519 public key (SubjectPublicKeyInfo); the 32 key bytes follow. */
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

const b64 = (s) => Buffer.from(String(s).trim(), "base64");

/** The public key as Tauri's config holds it: base64 of minisign's key file (a comment, then the key). */
export function parsePublicKey(configValue) {
  const line = b64(configValue)
    .toString("utf8")
    .split(/\r?\n/)
    .find((l) => l.trim() && !l.startsWith("untrusted comment:"));
  const raw = line ? b64(line) : Buffer.alloc(0);
  if (raw.length !== 42 || raw.subarray(0, 2).toString("latin1") !== "Ed") throw new Error("it is not a minisign Ed25519 public key");
  return { keyId: raw.subarray(2, 10), key: raw.subarray(10) };
}

/** A .sig file as the Tauri bundler writes it: base64 of minisign's signature, its trusted comment, and that comment's signature. */
export function parseSignature(sigFile) {
  const lines = b64(sigFile).toString("utf8").split(/\r?\n/);
  const raw = b64(lines[1] ?? "");
  const trusted = lines[2] ?? "";
  if (raw.length !== 74 || !trusted.startsWith("trusted comment: ")) throw new Error("it is not a minisign signature");
  return {
    algorithm: raw.subarray(0, 2).toString("latin1"),
    keyId: raw.subarray(2, 10),
    signature: raw.subarray(10),
    trustedComment: trusted.slice("trusted comment: ".length),
    commentSignature: b64(lines[3] ?? ""),
  };
}

/**
 * What the updater plugin checks before it runs an installer (minisign-verify, then the signed version):
 * the app's key made the signature, it covers the file (its BLAKE2b-512 for minisign's prehashed "ED"),
 * the trusted comment is signed too, and that comment names `version`. Returns what failed, or null.
 */
export function signatureProblem(data, sigFile, pubkeyConfig, version) {
  let pk;
  let sig;
  try {
    pk = parsePublicKey(pubkeyConfig);
  } catch (e) {
    return `the app's public key (plugins.updater.pubkey): ${e.message}`;
  }
  try {
    sig = parseSignature(sigFile);
  } catch (e) {
    return `the .sig file: ${e.message}`;
  }
  if (!sig.keyId.equals(pk.keyId)) return "the installer was signed with another key than the app's public key";
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, pk.key]), format: "der", type: "spki" });
  const message = sig.algorithm === "ED" ? createHash("blake2b512").update(data).digest() : sig.algorithm === "Ed" ? data : null;
  if (!message) return `the signature uses an unknown algorithm (${sig.algorithm})`;
  if (!verify(null, message, key, sig.signature)) return "the signature does not match the installer";
  const signedComment = Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, "utf8")]);
  if (sig.commentSignature.length !== 64 || !verify(null, signedComment, key, sig.commentSignature)) return "the signature's trusted comment is not signed by the key";
  const signed = sig.trustedComment
    .split("\t")
    .find((f) => f.startsWith("version:"))
    ?.slice("version:".length);
  if (signed !== version) return `the installer was signed for version ${signed ?? "(none)"}, not ${version}`;
  return null;
}

function main() {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : fallback;
  };
  const conf = JSON.parse(readFileSync(arg("config", join("src-tauri", "tauri.conf.json")), "utf8"));
  const version = conf.version;
  const installer = arg("installer", join("src-tauri", "target", "release", "bundle", "nsis", `${conf.productName}_${version}_x64-setup.exe`));
  // GitHub replaces spaces in asset names, so the release names the installer without them.
  const asset = `${conf.productName.replaceAll(" ", "-")}_${version}_x64-setup.exe`;
  const url = arg("url", `${RELEASES_REPO}/releases/download/desktop-v${version}/${asset}`);
  const pubkey = arg("pubkey", conf.plugins?.updater?.pubkey ?? "");
  const notes = arg("notes", null);
  const out = arg("out", "latest.json");

  const sigFile = readFileSync(`${installer}.sig`, "utf8");
  const problem = signatureProblem(readFileSync(installer), sigFile, pubkey, version);
  if (problem) {
    console.error(`Not writing ${out}: ${problem}.`);
    process.exit(1);
  }
  const manifest = {
    version,
    notes: notes ? readFileSync(notes, "utf8").trim() : "",
    pub_date: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    platforms: { "windows-x86_64": { signature: sigFile.trim(), url } },
  };
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Wrote ${out} for ${version}: the installer's signature matches the app's public key and names ${version}.`);
  console.log(`Upload the installer as ${basename(new URL(url).pathname)}, and ${basename(out)}, to the release tagged desktop-v${version}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
