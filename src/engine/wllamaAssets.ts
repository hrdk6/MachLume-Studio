/**
 * WebAssembly builds of llama.cpp, served from this site (no third-party CDN at run time).
 * The default build needs JSPI and Memory64; the compat build (Asyncify, 32-bit memory) is used on
 * browsers without them, mainly Safari. Imported only when the CPU engine starts.
 */
import wasm from "@wllama/wllama/esm/wasm/wllama.wasm?url";
import compatWasm from "@wllama/wllama-compat/wasm/wllama.wasm?url";
// The compat worker must be passed as code, not a URL (wllama-compat README: "?raw, NOT ?url").
import compatWorker from "@wllama/wllama-compat/wasm/wllama.js?raw";

export const WLLAMA_PATHS = { default: wasm };
export const WLLAMA_COMPAT = { wasm: compatWasm, worker: { code: compatWorker } };
