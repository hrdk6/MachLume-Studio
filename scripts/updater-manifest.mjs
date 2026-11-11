// Writes latest.json, the file the app's updater reads from the newest GitHub release, for the packages a
// release build just made (`npx tauri build --config src-tauri/tauri.release.conf.json`, with the update
// signing key in TAURI_SIGNING_PRIVATE_KEY), and SHA256SUMS for every file of the release when asked.
//
// It first checks each package's signature the way the app will: against the public key in
// src-tauri/tauri.conf.json, over the package's bytes, and naming this version (the app requires the
// signed version: `requireSignedVersion`). A release whose signature would fail in customers' apps is
// refused here, before anyone is offered it. One failed check refuses the whole release: nothing is written.
//
//   node scripts/updater-manifest.mjs [--notes notes.md] [--out latest.json]
//   node scripts/updater-manifest.mjs --asset <platform>=<file> [--asset ...] [--extra <file> ...]
//     [--sums SHA256SUMS] [--notes notes.md] [--out latest.json]
//
// Without --asset it writes what a Windows-only release needs: this version's NSIS installer under
// windows-x86_64. For a test feed, --installer and --url override the installer and its URL.
// --asset adds a package under a platform key. The updater plugin looks up "<os>-<arch>-<bundle>" first,
// then "<os>-<arch>" (linux-x86_64-deb, then linux-x86_64), so one file may serve two keys. Each package
// needs the .sig the bundler wrote beside it. --extra adds a file that the release carries but latest.json
// does not point at. --sums writes the SHA-256 of every file, under the name it is uploaded as, in the
// format `sha256sum --check` reads.
//
// It prints the name to upload each file under; latest.json points at those names in the release tagged
// desktop-v<version> of hrdk6/MachLume-Studio-releases, the public repository the app reads
// (DECISIONS.md, "Updates from GitHub Releases"). --config reads another tauri.conf.json, and --pubkey
// checks against another public key.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Installers and latest.json are published in a public repository of their own; the source stays private. */
const RELEASES_REPO = "https://github.com/hrdk6/MachLume-Studio-releases";
/** DER prefix of an Ed25519 public key (SubjectPublicKeyInfo); the 32 key bytes follow. */
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
/**
 * The platform keys of latest.json: "<os>-<arch>", which every bundle of that system reads, or
 * "<os>-<arch>-<bundle>", which only that bundle reads.
 */
export const PLATFORM_KEY = /^(windows|linux|darwin)-(x86_64|aarch64|i686|armv7)(-(nsis|msi|appimage|deb|rpm|app))?$/;
/** The bundles of each system, and how the file of each one ends. */
const BUNDLES = {
  windows: { nsis: ".exe", msi: ".msi" },
  linux: { appimage: ".AppImage", deb: ".deb", rpm: ".rpm" },
  darwin: { app: ".app.tar.gz" },
};
/** GitHub renames an uploaded file whose name has other characters, or starts or ends with a dot. */
const GITHUB_ASSET_NAME = /^[A-Za-z0-9_-](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/;
const OPTIONS = ["config", "installer", "url", "pubkey", "notes", "out", "sums"];
const REPEATED = ["asset", "extra"];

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

/** The name a file is uploaded under: GitHub would replace its spaces, so the release replaces them with '-' first. */
export function uploadName(file) {
  return basename(file).replaceAll(" ", "-");
}

/** An --asset value, <platform>=<file>, checked against the keys the updater reads and the file each bundle makes. */
export function parseAsset(value) {
  const at = value.indexOf("=");
  const key = at > 0 ? value.slice(0, at) : "";
  const file = at > 0 ? value.slice(at + 1) : "";
  if (!key || !file) throw new Error(`--asset ${value} is not <platform>=<file>`);
  const match = PLATFORM_KEY.exec(key);
  if (!match) throw new Error(`${key} is not a platform key of latest.json (<os>-<arch> or <os>-<arch>-<bundle>)`);
  const [, os, , , bundle] = match;
  if (bundle && !(bundle in BUNDLES[os])) throw new Error(`${key} names a ${bundle} bundle, which ${os} does not have`);
  const endings = bundle ? [BUNDLES[os][bundle]] : Object.values(BUNDLES[os]);
  if (!endings.some((e) => file.toLowerCase().endsWith(e.toLowerCase()))) throw new Error(`${key} names ${basename(file)}, which is not a ${endings.join(" or ")} file`);
  return { key, file };
}

function parseArgs(argv) {
  const opts = { asset: [], extra: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].startsWith("--") ? argv[i].slice(2) : "";
    if (!OPTIONS.includes(name) && !REPEATED.includes(name)) throw new Error(`${argv[i]} is not an option of this script`);
    if (i + 1 >= argv.length) throw new Error(`--${name} needs a value`);
    if (REPEATED.includes(name)) opts[name].push(argv[i + 1]);
    else if (name in opts) throw new Error(`--${name} is given twice`);
    else opts[name] = argv[i + 1];
  }
  return opts;
}

function run(argv) {
  const opts = parseArgs(argv);
  const conf = JSON.parse(readFileSync(opts.config ?? join("src-tauri", "tauri.conf.json"), "utf8"));
  const version = conf.version;
  const pubkey = opts.pubkey ?? conf.plugins?.updater?.pubkey ?? "";
  const out = opts.out ?? "latest.json";
  const release = `${RELEASES_REPO}/releases/download/desktop-v${version}`;
  const windowsOnly = opts.asset.length === 0;
  if (!windowsOnly && (opts.installer !== undefined || opts.url !== undefined)) throw new Error("--installer and --url apply only without --asset");

  // Without --asset: the NSIS installer, under the name earlier releases gave it.
  const entries = windowsOnly
    ? [
        {
          key: "windows-x86_64",
          file: opts.installer ?? join("src-tauri", "target", "release", "bundle", "nsis", `${conf.productName}_${version}_x64-setup.exe`),
          url: opts.url ?? `${release}/${conf.productName.replaceAll(" ", "-")}_${version}_x64-setup.exe`,
        },
      ]
    : opts.asset.map(parseAsset).map(({ key, file }) => ({ key, file, url: `${release}/${uploadName(file)}` }));

  // Each file of the release once, under the name it is uploaded as, with the keys that point at it.
  const files = new Map();
  const add = (file, name, key) => {
    const known = files.get(name);
    if (known && known.path !== resolve(file)) throw new Error(`${known.file} and ${file} would both be uploaded as ${name}`);
    if (known && (!key || known.keys.length === 0)) throw new Error(`${file} is named twice`);
    if (!windowsOnly && !GITHUB_ASSET_NAME.test(name)) throw new Error(`GitHub would rename ${name} on upload, so latest.json could not point at it`);
    if (known) known.keys.push(key);
    else files.set(name, { file, path: resolve(file), keys: key ? [key] : [] });
  };
  for (const [i, e] of entries.entries()) {
    if (entries.findIndex((other) => other.key === e.key) !== i) throw new Error(`${e.key} is given twice`);
    e.name = basename(new URL(e.url).pathname);
    add(e.file, e.name, e.key);
  }
  for (const file of opts.extra) add(file, uploadName(file), null);

  for (const [name, f] of files) {
    let data;
    try {
      data = readFileSync(f.file);
    } catch (e) {
      throw new Error(`${f.file} cannot be read (${e.code ?? e.message})`);
    }
    f.sha256 = createHash("sha256").update(data).digest("hex");
    if (f.keys.length === 0) continue;
    try {
      f.signature = readFileSync(`${f.file}.sig`, "utf8");
    } catch {
      throw new Error(`${f.file}.sig cannot be read: the bundler writes it beside each package when createUpdaterArtifacts is on`);
    }
    const problem = signatureProblem(data, f.signature, pubkey, version);
    if (problem) throw new Error(windowsOnly ? problem : `${name} (${f.keys.join(", ")}): ${problem}`);
  }

  const manifest = {
    version,
    notes: opts.notes ? readFileSync(opts.notes, "utf8").trim() : "",
    pub_date: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    platforms: Object.fromEntries(entries.map((e) => [e.key, { signature: files.get(e.name).signature.trim(), url: e.url }])),
  };
  const sums = [...files.keys()].sort().map((name) => `${files.get(name).sha256}  ${name}\n`);
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  if (opts.sums) writeFileSync(opts.sums, sums.join(""));

  if (windowsOnly) {
    console.log(`Wrote ${out} for ${version}: the installer's signature matches the app's public key and names ${version}.`);
    console.log(`Upload the installer as ${entries[0].name}, and ${basename(out)}, to the release tagged desktop-v${version}.`);
  } else {
    console.log(`Wrote ${out} for ${version}: every package's signature matches the app's public key and names ${version}.`);
  }
  for (const [name, f] of files) {
    if (windowsOnly && f.keys.length > 0) continue;
    console.log(`Upload ${f.file} as ${name} (${f.keys.length > 0 ? f.keys.join(", ") : "not in latest.json"}).`);
  }
  if (!windowsOnly) console.log(`Upload ${basename(out)}${opts.sums ? ` and ${basename(opts.sums)}` : ""} too, to the release tagged desktop-v${version}.`);
  if (opts.sums) console.log(`Wrote ${opts.sums}: the SHA-256 of ${sums.length} file${sums.length === 1 ? "" : "s"}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  try {
    run(argv);
  } catch (e) {
    const out = argv[argv.indexOf("--out") + 1];
    console.error(`Not writing ${argv.includes("--out") && out ? out : "latest.json"}: ${e.message}.`);
    process.exit(1);
  }
}
