/**
 * WebLLM runs in this dedicated worker so inference never blocks the UI thread.
 *
 * Instrumentation, installed before the engine loads:
 *  1. Counters: compute dispatches, queue submits, CPU->GPU buffer writes, readback maps and
 *     explicit GPU syncs, plus the time spent blocked on GPU promises (mapAsync,
 *     onSubmittedWorkDone). A few integer operations per call.
 *  2. Kernel profiler, OFF except during a separate profiling generation: every compute pass gets
 *     timestamp writes and is attributed to its kernel (WebLLM's TVM runtime names each pipeline's
 *     entry point after the kernel). Chrome quantizes timestamps to 100 µs, so single short
 *     kernels read as 0 or 100 µs, but sums over thousands of passes are unbiased. Profiled
 *     generations are never used as timing trials.
 * Results travel over a separate MessagePort so they never mix with WebLLM's message protocol.
 */
import { WebWorkerMLCEngineHandler } from "@mlc-ai/web-llm";

const counts = { dispatches: 0, submits: 0, writes: 0, maps: 0, syncs: 0, waitMs: 0 };
type CountKey = Exclude<keyof typeof counts, "waitMs">;
type Proto = Record<string, unknown>;

function wrapCount(proto: object | undefined, name: string, key: CountKey, timed = false) {
  if (!proto) return;
  const original = (proto as Proto)[name];
  if (typeof original !== "function") return;
  (proto as Proto)[name] = function (this: unknown, ...args: unknown[]) {
    counts[key]++;
    const result = (original as (...a: unknown[]) => unknown).apply(this, args);
    if (!timed) return result;
    const t0 = performance.now();
    return (result as Promise<unknown>).finally(() => {
      counts.waitMs += performance.now() - t0;
    });
  };
}

const g = globalThis as unknown as Record<string, { prototype: object } | undefined>;
wrapCount(g.GPUComputePassEncoder?.prototype, "dispatchWorkgroups", "dispatches");
wrapCount(g.GPUComputePassEncoder?.prototype, "dispatchWorkgroupsIndirect", "dispatches");
wrapCount(g.GPUQueue?.prototype, "submit", "submits");
wrapCount(g.GPUQueue?.prototype, "writeBuffer", "writes");
wrapCount(g.GPUQueue?.prototype, "onSubmittedWorkDone", "syncs", true);
wrapCount(g.GPUBuffer?.prototype, "mapAsync", "maps", true);

/* ------------------------------------------------------------------ kernel profiler */

const QUERY_CAPACITY = 2048; // 1024 passes per command encoder
const kernelName = new WeakMap<GPUComputePipeline, string>();
let profDevice: GPUDevice | null = null;
let profiling = false;
const encState = new WeakMap<GPUCommandEncoder, { qs: GPUQuerySet; used: number; names: string[] }>();
const passState = new WeakMap<GPUComputePassEncoder, { st: { names: string[] }; idx: number }>();
const pendingReads = new Map<GPUCommandBuffer, { read: GPUBuffer; resolve: GPUBuffer; qs: GPUQuerySet; names: string[] }>();
const pendingMaps: Promise<void>[] = [];
const perKernel = new Map<string, { passes: number; ns: number }>();
let profile = { passes: 0, busyNs: 0, spanNs: 0, encoders: 0 };

function patch<T extends object>(proto: T | undefined, name: string, make: (orig: (...a: unknown[]) => unknown) => (...a: never[]) => unknown) {
  if (!proto) return;
  const orig = (proto as Proto)[name];
  if (typeof orig === "function") (proto as Proto)[name] = make(orig as (...a: unknown[]) => unknown);
}

// Ask for timestamp-query on the engine's device when the adapter offers it (adds a capability only).
patch(g.GPUAdapter?.prototype, "requestDevice", (orig) =>
  function (this: GPUAdapter, desc?: GPUDeviceDescriptor) {
    const want = this.features.has("timestamp-query") ? { ...desc, requiredFeatures: [...(desc?.requiredFeatures ?? []), "timestamp-query" as GPUFeatureName] } : desc;
    return (orig.call(this, want) as Promise<GPUDevice>).then((d) => {
      if (this.features.has("timestamp-query")) profDevice = d;
      return d;
    });
  },
);
patch(g.GPUDevice?.prototype, "createComputePipelineAsync", (orig) =>
  function (this: GPUDevice, desc: GPUComputePipelineDescriptor) {
    return (orig.call(this, desc) as Promise<GPUComputePipeline>).then((p) => {
      kernelName.set(p, desc.compute.entryPoint ?? "main");
      return p;
    });
  },
);
patch(g.GPUDevice?.prototype, "createComputePipeline", (orig) =>
  function (this: GPUDevice, desc: GPUComputePipelineDescriptor) {
    const p = orig.call(this, desc) as GPUComputePipeline;
    kernelName.set(p, desc.compute.entryPoint ?? "main");
    return p;
  },
);
patch(g.GPUCommandEncoder?.prototype, "beginComputePass", (orig) =>
  function (this: GPUCommandEncoder, desc?: GPUComputePassDescriptor) {
    if (!profiling || !profDevice || desc?.timestampWrites) return orig.call(this, desc);
    let st = encState.get(this);
    if (!st) {
      st = { qs: profDevice.createQuerySet({ type: "timestamp", count: QUERY_CAPACITY }), used: 0, names: [] };
      encState.set(this, st);
    }
    if (st.used + 2 > QUERY_CAPACITY) return orig.call(this, desc);
    const idx = st.used;
    st.used += 2;
    st.names.push("unknown");
    const pass = orig.call(this, { ...desc, timestampWrites: { querySet: st.qs, beginningOfPassWriteIndex: idx, endOfPassWriteIndex: idx + 1 } }) as GPUComputePassEncoder;
    passState.set(pass, { st, idx: idx / 2 });
    return pass;
  },
);
patch(g.GPUComputePassEncoder?.prototype, "setPipeline", (orig) =>
  function (this: GPUComputePassEncoder, pipeline: GPUComputePipeline) {
    const ps = passState.get(this);
    if (ps) ps.st.names[ps.idx] = kernelName.get(pipeline) ?? "unknown";
    return orig.call(this, pipeline);
  },
);
patch(g.GPUCommandEncoder?.prototype, "finish", (orig) =>
  function (this: GPUCommandEncoder, ...args: unknown[]) {
    const st = encState.get(this);
    if (!st || st.used === 0 || !profDevice) return orig.apply(this, args);
    const bytes = st.used * 8;
    const resolve = profDevice.createBuffer({ size: bytes, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const read = profDevice.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    this.resolveQuerySet(st.qs, 0, st.used, resolve, 0);
    this.copyBufferToBuffer(resolve, 0, read, 0, bytes);
    const cb = orig.apply(this, args) as GPUCommandBuffer;
    pendingReads.set(cb, { read, resolve, qs: st.qs, names: st.names });
    encState.delete(this);
    return cb;
  },
);
patch(g.GPUQueue?.prototype, "submit", (orig) =>
  function (this: GPUQueue, cbs: GPUCommandBuffer[]) {
    const r = orig.call(this, cbs);
    for (const cb of cbs) {
      const p = pendingReads.get(cb);
      if (!p) continue;
      pendingReads.delete(cb);
      pendingMaps.push(
        p.read.mapAsync(GPUMapMode.READ).then(() => {
          const ts = new BigUint64Array(p.read.getMappedRange().slice(0));
          p.read.unmap();
          let first = Infinity;
          let last = 0;
          for (let i = 0; i < p.names.length; i++) {
            const a = Number(ts[2 * i]!);
            const b = Number(ts[2 * i + 1]!);
            if (!(b >= a) || a === 0) continue;
            const k = perKernel.get(p.names[i]!) ?? { passes: 0, ns: 0 };
            k.passes++;
            k.ns += b - a;
            perKernel.set(p.names[i]!, k);
            profile.passes++;
            profile.busyNs += b - a;
            first = Math.min(first, a);
            last = Math.max(last, b);
          }
          if (last > first) profile.spanNs += last - first;
          profile.encoders++;
          p.read.destroy();
          p.resolve.destroy();
          p.qs.destroy();
        }),
      );
    }
    return r;
  },
);

/* ------------------------------------------------------------------ messaging */

const handler = new WebWorkerMLCEngineHandler();

self.onmessage = (msg: MessageEvent) => {
  const data = msg.data as { kind?: string } | undefined;
  if (data?.kind === "roofline-counter-port") {
    const port = msg.ports[0]!;
    port.onmessage = async (ev: MessageEvent) => {
      const op = (ev.data as { op: string }).op;
      if (op === "reset") for (const k of Object.keys(counts) as (keyof typeof counts)[]) counts[k] = 0;
      if (op === "profile-start") {
        perKernel.clear();
        profile = { passes: 0, busyNs: 0, spanNs: 0, encoders: 0 };
        profiling = Boolean(profDevice);
      }
      if (op === "profile-stop") {
        profiling = false;
        await Promise.all(pendingMaps.splice(0));
        port.postMessage({
          available: Boolean(profDevice),
          ...profile,
          kernels: [...perKernel.entries()].map(([name, v]) => ({ name, ...v })),
        });
        return;
      }
      port.postMessage({ ...counts });
    };
    return;
  }
  handler.onmessage(msg);
};
