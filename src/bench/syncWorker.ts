/**
 * Measures the GPU round trip from inside a dedicated worker, which is where the Verify engine
 * runs. Two numbers: submit + onSubmittedWorkDone, and submit + copy + mapAsync (a readback, as
 * when an engine brings the sampled token back to the CPU). Medians in microseconds.
 */
import { tinyKernel } from "./kernels";
import { median } from "./stats";

self.onmessage = async (ev: MessageEvent<{ reps: number }>) => {
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("No WebGPU adapter in a worker");
    const device = await adapter.requestDevice();
    const module = device.createShaderModule({ code: tinyKernel });
    const pipe = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const out = device.createBuffer({ size: 256, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const uni = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const rb = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: out } },
        { binding: 1, resource: { buffer: uni } },
      ],
    });
    const encode = (withCopy: boolean) => {
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(1);
      pass.end();
      if (withCopy) enc.copyBufferToBuffer(out, 0, rb, 0, 256);
      return enc.finish();
    };
    const done: number[] = [];
    const map: number[] = [];
    for (let k = 0; k <= ev.data.reps; k++) {
      let t = performance.now();
      device.queue.submit([encode(false)]);
      await device.queue.onSubmittedWorkDone();
      if (k > 0) done.push((performance.now() - t) * 1e3);
      t = performance.now();
      device.queue.submit([encode(true)]);
      await rb.mapAsync(GPUMapMode.READ);
      rb.unmap();
      if (k > 0) map.push((performance.now() - t) * 1e3);
    }
    device.destroy();
    self.postMessage({ ok: true, doneUs: median(done), mapUs: median(map), mapSamples: map });
  } catch (e) {
    self.postMessage({ ok: false, error: String((e as Error)?.message ?? e) });
  }
};
