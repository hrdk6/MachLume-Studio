import type { TimingSource } from "./types";

export class BenchError extends Error {
  constructor(
    message: string,
    readonly kind: "device-lost" | "oom" | "validation" | "cancelled" | "unsupported" | "internal" | "hidden",
  ) {
    super(message);
  }
}

export interface BenchDevice {
  device: GPUDevice;
  hasF16: boolean;
  hasTimestamp: boolean;
  lost: Promise<GPUDeviceLostInfo>;
  isLost: () => boolean;
  /** Validation errors reported asynchronously (uncaptured). */
  errors: string[];
}

/**
 * Request a device with the adapter's own buffer limits (the defaults are 256 MiB / 128 MiB,
 * which would cap the bandwidth test) and the optional features we can use.
 */
export async function createBenchDevice(adapter: GPUAdapter): Promise<BenchDevice> {
  const hasF16 = adapter.features.has("shader-f16");
  const hasTimestamp = adapter.features.has("timestamp-query");
  const requiredFeatures: GPUFeatureName[] = [];
  if (hasF16) requiredFeatures.push("shader-f16");
  if (hasTimestamp) requiredFeatures.push("timestamp-query");
  const lim = adapter.limits;
  const device = await adapter.requestDevice({
    requiredFeatures,
    requiredLimits: {
      maxBufferSize: lim.maxBufferSize,
      maxStorageBufferBindingSize: lim.maxStorageBufferBindingSize,
      maxComputeWorkgroupStorageSize: lim.maxComputeWorkgroupStorageSize,
    },
  });
  let lostFlag = false;
  const errors: string[] = [];
  device.addEventListener("uncapturederror", (ev) => {
    errors.push((ev as GPUUncapturedErrorEvent).error.message);
  });
  const lost = device.lost.then((info) => {
    lostFlag = true;
    return info;
  });
  return { device, hasF16, hasTimestamp, lost, isLost: () => lostFlag, errors };
}

/** Create a buffer inside an out-of-memory error scope so allocation failure is a readable error. */
export async function createBufferChecked(device: GPUDevice, size: number, usage: GPUBufferUsageFlags, label: string): Promise<GPUBuffer> {
  device.pushErrorScope("out-of-memory");
  device.pushErrorScope("validation");
  const buf = device.createBuffer({ size, usage, label });
  const validation = await device.popErrorScope();
  const oom = await device.popErrorScope();
  if (oom) {
    buf.destroy();
    throw new BenchError(`Out of GPU memory allocating ${label} (${(size / 2 ** 20).toFixed(0)} MiB)`, "oom");
  }
  if (validation) {
    buf.destroy();
    throw new BenchError(`Could not create ${label}: ${validation.message}`, "validation");
  }
  return buf;
}

export async function createPipelineChecked(device: GPUDevice, code: string, label: string): Promise<GPUComputePipeline> {
  device.pushErrorScope("validation");
  const module = device.createShaderModule({ code, label });
  let pipeline: GPUComputePipeline | null = null;
  let failure: string | null = null;
  try {
    pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" }, label });
  } catch (e) {
    failure = (e as Error).message;
  }
  const err = await device.popErrorScope();
  if (failure || err || !pipeline) throw new BenchError(`Shader ${label} failed: ${failure ?? err?.message ?? "unknown error"}`, "validation");
  return pipeline;
}

export function uniformBuffer(device: GPUDevice, data: ArrayBuffer, label: string): GPUBuffer {
  const buf = device.createBuffer({ size: Math.max(16, data.byteLength), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label });
  device.queue.writeBuffer(buf, 0, data);
  return buf;
}

export function u32x4(a: number, b = 0, c = 0, d = 0): ArrayBuffer {
  return new Uint32Array([a, b, c, d]).buffer;
}

/** Encodes one timed sample: a compute pass containing `reps` copies of the workload. */
export type EncodeFn = (pass: GPUComputePassEncoder) => void;

/**
 * GPU timer. With `timestamp-query` it brackets the compute pass with timestamp writes
 * (Chrome quantizes these to 100 µs, which is why every sample is sized to >= ~20 ms).
 * Without it, it uses wall-clock around submit + onSubmittedWorkDone(), sized to >= ~50 ms
 * so the coarse performance.now() resolution and the fixed submit latency are small.
 */
export class Timer {
  readonly source: TimingSource;
  private querySet?: GPUQuerySet;
  private resolveBuf?: GPUBuffer;
  private readBuf?: GPUBuffer;
  /** Set if timestamps came back unusable (0 or negative); then wall-clock is used instead. */
  private tsBroken = false;

  constructor(
    private readonly bd: BenchDevice,
    preferTimestamps = true,
  ) {
    const { device } = bd;
    if (bd.hasTimestamp && preferTimestamps) {
      this.querySet = device.createQuerySet({ type: "timestamp", count: 2 });
      this.resolveBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      this.readBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      this.source = "timestamp-query";
    } else {
      this.source = "wall-clock";
    }
  }

  get effectiveSource(): TimingSource {
    return this.tsBroken ? "wall-clock" : this.source;
  }

  /** Minimum duration a sample should take for this timer to be accurate (seconds). */
  get targetS(): number {
    return this.effectiveSource === "timestamp-query" ? 0.02 : 0.05;
  }

  /** Run one sample; returns seconds. */
  async time(encode: EncodeFn): Promise<number> {
    const { device } = this.bd;
    if (this.bd.isLost()) throw new BenchError("The GPU device was lost.", "device-lost");
    const enc = device.createCommandEncoder();
    const useTs = this.querySet && !this.tsBroken;
    const pass = enc.beginComputePass(
      useTs ? { timestampWrites: { querySet: this.querySet!, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {},
    );
    encode(pass);
    pass.end();
    if (useTs) {
      enc.resolveQuerySet(this.querySet!, 0, 2, this.resolveBuf!, 0);
      enc.copyBufferToBuffer(this.resolveBuf!, 0, this.readBuf!, 0, 16);
    }
    const t0 = performance.now();
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    const wall = (performance.now() - t0) / 1e3;
    if (this.bd.isLost()) throw new BenchError("The GPU device was lost during a benchmark.", "device-lost");
    if (!useTs) return wall;
    await this.readBuf!.mapAsync(GPUMapMode.READ);
    const ts = new BigUint64Array(this.readBuf!.getMappedRange().slice(0));
    this.readBuf!.unmap();
    const gpu = Number(ts[1]! - ts[0]!) / 1e9;
    // Some implementations return zeros or nonsense; fall back to wall-clock permanently.
    if (!(gpu > 0) || gpu > wall * 1.5 + 0.01) {
      this.tsBroken = true;
      return wall;
    }
    return gpu;
  }

  destroy(): void {
    this.querySet?.destroy();
    this.resolveBuf?.destroy();
    this.readBuf?.destroy();
  }
}
