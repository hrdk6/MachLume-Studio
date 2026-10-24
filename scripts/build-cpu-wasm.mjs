// Compiles src/cpu/kernels.wat to src/cpu/kernels.wasm (the CPU benchmark kernels).
// The binary is committed so the app and the tests need no WebAssembly toolchain; `--check` fails
// when the committed binary does not match the source (run by `npm run check`).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import wabtInit from "wabt";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "src", "cpu", "kernels.wat");
const out = join(root, "src", "cpu", "kernels.wasm");

const wabt = await wabtInit();
const mod = wabt.parseWat("kernels.wat", readFileSync(src, "utf8"), { simd: true });
mod.validate();
const { buffer } = mod.toBinary({ write_debug_names: false });
mod.destroy();

if (process.argv.includes("--check")) {
  const current = existsSync(out) ? readFileSync(out) : Buffer.alloc(0);
  if (!current.equals(Buffer.from(buffer))) {
    console.error("src/cpu/kernels.wasm is out of date: run `node scripts/build-cpu-wasm.mjs`.");
    process.exit(1);
  }
  console.log(`kernels.wasm is up to date (${buffer.length} bytes).`);
} else {
  writeFileSync(out, buffer);
  console.log(`Wrote src/cpu/kernels.wasm (${buffer.length} bytes).`);
}
