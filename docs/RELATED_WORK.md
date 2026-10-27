# Related work

Read on 2026-10-24. Each entry states only what I read in the linked source: the README, the abstract and full text
where noted, or the project's own pages. Anything I could not confirm is marked as such.

## macel94/ai-roofline-lab: https://github.com/macel94/ai-roofline-lab (README)

- A static TypeScript and Vite site: an "architecture simulator and model-sizing calculator" covering CPU, GPU, TPU,
  NPU, and LPU systems, for models from 1B to 2T parameters.
- It has nine symbolic hardware layouts with red "hotspots" that mark RAM, bandwidth, bus, compute, or network limits,
  plus six open-weight model presets and a calculator for cache/state sizing, MoE, offload, and a tokens/s target search.
- **No backend.** The README says the site "requires no account, backend, API key, or runtime network service."
- **No on-device measurement.** Its numbers are modeled from documented assumptions and sourced specs.
- **No validation against real runs.** The README calls its outputs "optimistic resource estimates, not benchmarks or
  validated deployments" and says most effective matrix ceilings are "explicitly illustrative assumptions".
- One point it shares with this project: it states that "Q4 storage does not imply Q4 arithmetic." MachLume Studio
  separates bytes per weight (storage) from the dequantization and compute cost in the same way.

## RooflineBench, arXiv 2602.11506: https://arxiv.org/abs/2602.11506 (abstract + HTML full text)

- Bi et al., v1 February 2026, revised to v4 in August 2026. Subject: a roofline-based benchmarking framework for
  on-device small language models.
- Measured platforms (Appendix C.2): Apple M1 Pro, RTX 3070 Ti Laptop, Jetson Orin Nano Super, and Raspberry Pi 5.
  Inference uses `llama-bench` (llama.cpp) with Q8_0, Q4_K_M, and FP16.
- Ceilings come from **microbenchmarks** (large PyTorch matrix add and multiply on CUDA or MPS), reported next to
  datasheet values.
- Operational intensity is **analytical**. FLOPs follow a published formulation, and memory traffic is approximated as
  the parameter bytes plus the active KV-cache bytes per step. Performance is computed from measured end-to-end latency.
- It defines a "Relative Inference Potential" (the distance to the ridge point or to the compute roof). Its findings
  are that OI shifts with sequence length, OI drops as model depth grows, and MLA can unlock unused potential.
- **It does not predict and then verify.** It places measured runs on a measured roofline, and it runs natively, not in
  a browser. MachLume Studio borrows the same idea of measuring the ceilings rather than trusting datasheets.

## "Llamas on the Web" (LlamaWeb), arXiv 2605.20706: https://arxiv.org/abs/2605.20706 (abstract + HTML full text)

- Levine et al., May 2026. Introduces a WebGPU backend for llama.cpp with static memory planning, a tunable kernel
  library, and templated kernels that cover many quantization formats.
- It evaluates 16 GPUs from 8 vendors, **including phones**: iPhone 17 Pro Max on Safari, Galaxy S24 (Xclipse), and
  Adreno, Mali, and PowerVR devices. It compares against **WebLLM and Transformers.js**.
- It reports 29-33% less memory and 45-69% higher decode throughput on four GPUs, compared with the existing browser
  frameworks.
- Useful constraints for this project: low-power mobile GPUs ran about 4-17 tok/s decode, only the smallest models
  fit, and iOS Safari's tab memory limit is under 500 MB.
- **No roofline model, no bandwidth microbenchmarks, and no performance prediction.** It describes decode as
  memory-bound and reports a breakdown of time by kernel category.

## WebGPU Bench (Hugging Face static Space): https://abhijitramesh-webgpu-bench.static.hf.space/ (dashboard + methodology page)

- A dashboard of "Real-browser benchmarks for llama.cpp's WebGPU backend". llama.cpp is compiled to WASM with
  emdawnwebgpu, in JSPI and Asyncify builds, and GGUF models are downloaded in the browser.
- Playwright drives Chromium, Firefox, and WebKit. Decoding is greedy. Prefill and decode tok/s come from llama.cpp's
  `llama_perf_context()`. An optional consistency check compares WebGPU top-1 tokens against a CPU baseline.
- The methodology page notes that wall-clock time includes download and load, so it is not a pure inference measure.
- **No roofline, no ceiling microbenchmarks, and no prediction model.** I could not confirm from the pages whether
  results are crowd-sourced; the methodology describes runs made with the project's own tooling.
- The Space's author list overlaps with the LlamaWeb paper (A. Ramesh). I did not verify that it is the paper's
  official artifact.

## Also read (not required by the brief, but directly relevant)

- **Hugging Face `@huggingface/kernels` + Fleet** (blog, 2026-09-01): 207 WebGPU kernels, plus an in-browser Fleet
  tool that runs and scores kernels on the user's hardware and collects opt-in results. It works at the kernel level
  (MatMul, Softmax, and so on). The post describes no ceiling measurement and no whole-model prediction.
- **"Measuring and Reducing WebGPU Dispatch Overhead for LLM Inference"**, arXiv 2608.08730 (abstract): at batch
  size 1, per-dispatch overhead rather than kernel quality is the bottleneck, and naive single-operation timing
  conflates dispatch with synchronization. MachLume Studio's dispatch benchmark therefore fits a **slope over N
  dispatches** and reports the sync round-trip separately.
- **Roofline Labs** (roofline-labs.pages.dev, an unrelated company with a similar name): scores native serving runs
  as a percentage of a bandwidth roofline. It is not browser-based and does not predict and then verify.

## Where MachLume Studio fits

I did not find a tool or paper that does the whole loop **in the browser on the user's own device**: (1) measure
achievable compute, bandwidth, and dispatch ceilings, (2) predict TTFT and decode speed from those ceilings before
running, (3) run a real model on the same device, and (4) report predicted versus measured, with the error broken
down by phase and by candidate cause. Every individual piece exists elsewhere, as listed above. The honest claim is
**integration plus explained prediction error**, not a new measurement technique.
