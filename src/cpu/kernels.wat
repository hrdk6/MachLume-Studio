;; CPU microbenchmark kernels for MachLume Studio (WebAssembly SIMD, 128-bit).
;;
;; Compiled to kernels.wasm by scripts/build-cpu-wasm.mjs. Each kernel mirrors the inner loop that
;; llama.cpp's WebAssembly build (ggml-cpu, -msimd128, no relaxed SIMD) runs for the same work, so the
;; measured ceilings are what that engine can reach on this CPU:
;;   gemv_f32 ~ ggml_vec_dot_f32        (4 accumulators, 16 floats per step)
;;   gemv_q8  ~ ggml_vec_dot_q8_0_q8_0  (i8 -> i16 extend, i32x4.dot_i16x8_s, fp16 scales via a table)
;;   gemv_q4  ~ ggml_vec_dot_q4_0_q8_0  (nibble unpack, subtract 8, then as q8)
;; Block layouts (ggml): block_q8_0 = { fp16 d; int8 qs[32] } = 34 bytes,
;;                       block_q4_0 = { fp16 d; uint8 qs[16] } = 18 bytes, element j in the low nibble
;;                       of qs[j], element j + 16 in the high nibble, value = nibble - 8.
;; fp16 scales are converted through a 65536-entry f32 table, as ggml does on targets without F16C.
;; Every kernel returns a value that depends on all of its work, so nothing can be optimised away.
(module
  (import "env" "mem" (memory 1))

  ;; Register-only peak: 8 independent f32x4 chains, v = v * m + a (a mul and an add, as emscripten
  ;; emits without relaxed SIMD). Two steps per iteration: 2 x 8 x 4 lanes x 2 FLOPs = 128 FLOPs.
  (func (export "fma_f32") (param $iters i32) (param $m f32) (param $a f32) (result f32)
    (local $vm v128) (local $va v128)
    (local $v0 v128) (local $v1 v128) (local $v2 v128) (local $v3 v128)
    (local $v4 v128) (local $v5 v128) (local $v6 v128) (local $v7 v128)
    (local.set $vm (f32x4.splat (local.get $m)))
    (local.set $va (f32x4.splat (local.get $a)))
    (local.set $v0 (f32x4.splat (f32.const 1.0)))
    (local.set $v1 (f32x4.splat (f32.const 1.1)))
    (local.set $v2 (f32x4.splat (f32.const 1.2)))
    (local.set $v3 (f32x4.splat (f32.const 1.3)))
    (local.set $v4 (f32x4.splat (f32.const 1.4)))
    (local.set $v5 (f32x4.splat (f32.const 1.5)))
    (local.set $v6 (f32x4.splat (f32.const 1.6)))
    (local.set $v7 (f32x4.splat (f32.const 1.7)))
    (block $done
      (loop $loop
        (br_if $done (i32.eqz (local.get $iters)))
        (local.set $v0 (f32x4.add (f32x4.mul (local.get $v0) (local.get $vm)) (local.get $va)))
        (local.set $v1 (f32x4.add (f32x4.mul (local.get $v1) (local.get $vm)) (local.get $va)))
        (local.set $v2 (f32x4.add (f32x4.mul (local.get $v2) (local.get $vm)) (local.get $va)))
        (local.set $v3 (f32x4.add (f32x4.mul (local.get $v3) (local.get $vm)) (local.get $va)))
        (local.set $v4 (f32x4.add (f32x4.mul (local.get $v4) (local.get $vm)) (local.get $va)))
        (local.set $v5 (f32x4.add (f32x4.mul (local.get $v5) (local.get $vm)) (local.get $va)))
        (local.set $v6 (f32x4.add (f32x4.mul (local.get $v6) (local.get $vm)) (local.get $va)))
        (local.set $v7 (f32x4.add (f32x4.mul (local.get $v7) (local.get $vm)) (local.get $va)))
        (local.set $v0 (f32x4.add (f32x4.mul (local.get $v0) (local.get $vm)) (local.get $va)))
        (local.set $v1 (f32x4.add (f32x4.mul (local.get $v1) (local.get $vm)) (local.get $va)))
        (local.set $v2 (f32x4.add (f32x4.mul (local.get $v2) (local.get $vm)) (local.get $va)))
        (local.set $v3 (f32x4.add (f32x4.mul (local.get $v3) (local.get $vm)) (local.get $va)))
        (local.set $v4 (f32x4.add (f32x4.mul (local.get $v4) (local.get $vm)) (local.get $va)))
        (local.set $v5 (f32x4.add (f32x4.mul (local.get $v5) (local.get $vm)) (local.get $va)))
        (local.set $v6 (f32x4.add (f32x4.mul (local.get $v6) (local.get $vm)) (local.get $va)))
        (local.set $v7 (f32x4.add (f32x4.mul (local.get $v7) (local.get $vm)) (local.get $va)))
        (local.set $iters (i32.sub (local.get $iters) (i32.const 1)))
        (br $loop)))
    (local.set $v0
      (f32x4.add
        (f32x4.add (f32x4.add (local.get $v0) (local.get $v1)) (f32x4.add (local.get $v2) (local.get $v3)))
        (f32x4.add (f32x4.add (local.get $v4) (local.get $v5)) (f32x4.add (local.get $v6) (local.get $v7)))))
    (f32.add
      (f32.add (f32x4.extract_lane 0 (local.get $v0)) (f32x4.extract_lane 1 (local.get $v0)))
      (f32.add (f32x4.extract_lane 2 (local.get $v0)) (f32x4.extract_lane 3 (local.get $v0)))))

  ;; Streaming read: sum `bytes` (a multiple of 64) starting at `ptr`, `reps` times, 4 accumulators.
  (func (export "sum_f32") (param $ptr i32) (param $bytes i32) (param $reps i32) (result f32)
    (local $p i32) (local $end i32)
    (local $s0 v128) (local $s1 v128) (local $s2 v128) (local $s3 v128)
    (local.set $end (i32.add (local.get $ptr) (local.get $bytes)))
    (block $outer_done
      (loop $outer
        (br_if $outer_done (i32.eqz (local.get $reps)))
        (local.set $p (local.get $ptr))
        (block $done
          (loop $loop
            (br_if $done (i32.ge_u (local.get $p) (local.get $end)))
            (local.set $s0 (f32x4.add (local.get $s0) (v128.load offset=0 (local.get $p))))
            (local.set $s1 (f32x4.add (local.get $s1) (v128.load offset=16 (local.get $p))))
            (local.set $s2 (f32x4.add (local.get $s2) (v128.load offset=32 (local.get $p))))
            (local.set $s3 (f32x4.add (local.get $s3) (v128.load offset=48 (local.get $p))))
            (local.set $p (i32.add (local.get $p) (i32.const 64)))
            (br $loop)))
        (local.set $reps (i32.sub (local.get $reps) (i32.const 1)))
        (br $outer)))
    (local.set $s0 (f32x4.add (f32x4.add (local.get $s0) (local.get $s1)) (f32x4.add (local.get $s2) (local.get $s3))))
    (f32.add
      (f32.add (f32x4.extract_lane 0 (local.get $s0)) (f32x4.extract_lane 1 (local.get $s0)))
      (f32.add (f32x4.extract_lane 2 (local.get $s0)) (f32x4.extract_lane 3 (local.get $s0)))))

  ;; f32 matrix (rows x n, row-major at pw) times vector (n at px), `reps` times; returns the sum of
  ;; all outputs. n must be a multiple of 16.
  (func (export "gemv_f32") (param $pw i32) (param $px i32) (param $rows i32) (param $n i32) (param $reps i32) (result f32)
    (local $w i32) (local $x i32) (local $xend i32) (local $r i32)
    (local $a0 v128) (local $a1 v128) (local $a2 v128) (local $a3 v128) (local $tot v128)
    (local.set $xend (i32.add (local.get $px) (i32.shl (local.get $n) (i32.const 2))))
    (block $reps_done
      (loop $rep
        (br_if $reps_done (i32.eqz (local.get $reps)))
        (local.set $w (local.get $pw))
        (local.set $r (local.get $rows))
        (block $rows_done
          (loop $row
            (br_if $rows_done (i32.eqz (local.get $r)))
            (local.set $x (local.get $px))
            (local.set $a0 (v128.const i32x4 0 0 0 0))
            (local.set $a1 (v128.const i32x4 0 0 0 0))
            (local.set $a2 (v128.const i32x4 0 0 0 0))
            (local.set $a3 (v128.const i32x4 0 0 0 0))
            (block $k_done
              (loop $k
                (br_if $k_done (i32.ge_u (local.get $x) (local.get $xend)))
                (local.set $a0 (f32x4.add (local.get $a0) (f32x4.mul (v128.load offset=0 (local.get $w)) (v128.load offset=0 (local.get $x)))))
                (local.set $a1 (f32x4.add (local.get $a1) (f32x4.mul (v128.load offset=16 (local.get $w)) (v128.load offset=16 (local.get $x)))))
                (local.set $a2 (f32x4.add (local.get $a2) (f32x4.mul (v128.load offset=32 (local.get $w)) (v128.load offset=32 (local.get $x)))))
                (local.set $a3 (f32x4.add (local.get $a3) (f32x4.mul (v128.load offset=48 (local.get $w)) (v128.load offset=48 (local.get $x)))))
                (local.set $w (i32.add (local.get $w) (i32.const 64)))
                (local.set $x (i32.add (local.get $x) (i32.const 64)))
                (br $k)))
            (local.set $tot
              (f32x4.add (local.get $tot)
                (f32x4.add (f32x4.add (local.get $a0) (local.get $a1)) (f32x4.add (local.get $a2) (local.get $a3)))))
            (local.set $r (i32.sub (local.get $r) (i32.const 1)))
            (br $row)))
        (local.set $reps (i32.sub (local.get $reps) (i32.const 1)))
        (br $rep)))
    (f32.add
      (f32.add (f32x4.extract_lane 0 (local.get $tot)) (f32x4.extract_lane 1 (local.get $tot)))
      (f32.add (f32x4.extract_lane 2 (local.get $tot)) (f32x4.extract_lane 3 (local.get $tot)))))

  ;; fp16 bits at address `p` -> f32 through the table at `tab`.
  (func $h2f (param $tab i32) (param $p i32) (result f32)
    (f32.load (i32.add (local.get $tab) (i32.shl (i32.load16_u (local.get $p)) (i32.const 2)))))

  ;; q8_0 matrix (rows x nb blocks at pw) times a q8_0 vector (nb blocks at px), `reps` times.
  (func (export "gemv_q8") (param $pw i32) (param $px i32) (param $tab i32) (param $rows i32) (param $nb i32) (param $reps i32) (result f32)
    (local $w i32) (local $x i32) (local $b i32) (local $r i32)
    (local $w0 v128) (local $w1 v128) (local $y0 v128) (local $y1 v128)
    (local $sumv v128) (local $tot v128)
    (block $reps_done
      (loop $rep
        (br_if $reps_done (i32.eqz (local.get $reps)))
        (local.set $w (local.get $pw))
        (local.set $r (local.get $rows))
        (block $rows_done
          (loop $row
            (br_if $rows_done (i32.eqz (local.get $r)))
            (local.set $x (local.get $px))
            (local.set $b (local.get $nb))
            (local.set $sumv (v128.const i32x4 0 0 0 0))
            (block $blocks_done
              (loop $block
                (br_if $blocks_done (i32.eqz (local.get $b)))
                (local.set $w0 (v128.load offset=2 align=1 (local.get $w)))
                (local.set $w1 (v128.load offset=18 align=1 (local.get $w)))
                (local.set $y0 (v128.load offset=2 align=1 (local.get $x)))
                (local.set $y1 (v128.load offset=18 align=1 (local.get $x)))
                (local.set $sumv
                  (f32x4.add (local.get $sumv)
                    (f32x4.mul
                      (f32x4.convert_i32x4_s
                        (i32x4.add
                          (i32x4.add
                            (i32x4.dot_i16x8_s (i16x8.extend_low_i8x16_s (local.get $w0)) (i16x8.extend_low_i8x16_s (local.get $y0)))
                            (i32x4.dot_i16x8_s (i16x8.extend_high_i8x16_s (local.get $w0)) (i16x8.extend_high_i8x16_s (local.get $y0))))
                          (i32x4.add
                            (i32x4.dot_i16x8_s (i16x8.extend_low_i8x16_s (local.get $w1)) (i16x8.extend_low_i8x16_s (local.get $y1)))
                            (i32x4.dot_i16x8_s (i16x8.extend_high_i8x16_s (local.get $w1)) (i16x8.extend_high_i8x16_s (local.get $y1))))))
                      (f32x4.splat
                        (f32.mul (call $h2f (local.get $tab) (local.get $w)) (call $h2f (local.get $tab) (local.get $x)))))))
                (local.set $w (i32.add (local.get $w) (i32.const 34)))
                (local.set $x (i32.add (local.get $x) (i32.const 34)))
                (local.set $b (i32.sub (local.get $b) (i32.const 1)))
                (br $block)))
            (local.set $tot (f32x4.add (local.get $tot) (local.get $sumv)))
            (local.set $r (i32.sub (local.get $r) (i32.const 1)))
            (br $row)))
        (local.set $reps (i32.sub (local.get $reps) (i32.const 1)))
        (br $rep)))
    (f32.add
      (f32.add (f32x4.extract_lane 0 (local.get $tot)) (f32x4.extract_lane 1 (local.get $tot)))
      (f32.add (f32x4.extract_lane 2 (local.get $tot)) (f32x4.extract_lane 3 (local.get $tot)))))

  ;; q4_0 matrix (rows x nb blocks at pw) times a q8_0 vector (nb blocks at px), `reps` times.
  (func (export "gemv_q4") (param $pw i32) (param $px i32) (param $tab i32) (param $rows i32) (param $nb i32) (param $reps i32) (result f32)
    (local $w i32) (local $x i32) (local $b i32) (local $r i32)
    (local $v v128) (local $lo v128) (local $hi v128) (local $y0 v128) (local $y1 v128)
    (local $m4 v128) (local $s8 v128) (local $sumv v128) (local $tot v128)
    (local.set $m4 (i8x16.splat (i32.const 15)))
    (local.set $s8 (i8x16.splat (i32.const 8)))
    (block $reps_done
      (loop $rep
        (br_if $reps_done (i32.eqz (local.get $reps)))
        (local.set $w (local.get $pw))
        (local.set $r (local.get $rows))
        (block $rows_done
          (loop $row
            (br_if $rows_done (i32.eqz (local.get $r)))
            (local.set $x (local.get $px))
            (local.set $b (local.get $nb))
            (local.set $sumv (v128.const i32x4 0 0 0 0))
            (block $blocks_done
              (loop $block
                (br_if $blocks_done (i32.eqz (local.get $b)))
                (local.set $v (v128.load offset=2 align=1 (local.get $w)))
                (local.set $lo (i8x16.sub (v128.and (local.get $v) (local.get $m4)) (local.get $s8)))
                (local.set $hi (i8x16.sub (i8x16.shr_u (local.get $v) (i32.const 4)) (local.get $s8)))
                (local.set $y0 (v128.load offset=2 align=1 (local.get $x)))
                (local.set $y1 (v128.load offset=18 align=1 (local.get $x)))
                (local.set $sumv
                  (f32x4.add (local.get $sumv)
                    (f32x4.mul
                      (f32x4.convert_i32x4_s
                        (i32x4.add
                          (i32x4.add
                            (i32x4.dot_i16x8_s (i16x8.extend_low_i8x16_s (local.get $lo)) (i16x8.extend_low_i8x16_s (local.get $y0)))
                            (i32x4.dot_i16x8_s (i16x8.extend_high_i8x16_s (local.get $lo)) (i16x8.extend_high_i8x16_s (local.get $y0))))
                          (i32x4.add
                            (i32x4.dot_i16x8_s (i16x8.extend_low_i8x16_s (local.get $hi)) (i16x8.extend_low_i8x16_s (local.get $y1)))
                            (i32x4.dot_i16x8_s (i16x8.extend_high_i8x16_s (local.get $hi)) (i16x8.extend_high_i8x16_s (local.get $y1))))))
                      (f32x4.splat
                        (f32.mul (call $h2f (local.get $tab) (local.get $w)) (call $h2f (local.get $tab) (local.get $x)))))))
                (local.set $w (i32.add (local.get $w) (i32.const 18)))
                (local.set $x (i32.add (local.get $x) (i32.const 34)))
                (local.set $b (i32.sub (local.get $b) (i32.const 1)))
                (br $block)))
            (local.set $tot (f32x4.add (local.get $tot) (local.get $sumv)))
            (local.set $r (i32.sub (local.get $r) (i32.const 1)))
            (br $row)))
        (local.set $reps (i32.sub (local.get $reps) (i32.const 1)))
        (br $rep)))
    (f32.add
      (f32.add (f32x4.extract_lane 0 (local.get $tot)) (f32x4.extract_lane 1 (local.get $tot)))
      (f32.add (f32x4.extract_lane 2 (local.get $tot)) (f32x4.extract_lane 3 (local.get $tot)))))
)
