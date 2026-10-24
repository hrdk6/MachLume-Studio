# Phone test checklist

Nothing in this project has been run on a real phone yet. This checklist is for the first real test: what
to open, what to tap, what to write down, and what each outcome means. A failure is a result too. Record
it the same way as a success.

Site: https://roofline-lab.vercel.app. Feedback: https://github.com/hrdk6/RooflineLab/issues

## Before you start

- [ ] Charge the phone to at least 50% and **plug it in** if you can. Measure keeps the GPU at full load
      for up to 45 s, and Verify runs a model for a few minutes.
- [ ] Use Wi-Fi. Verify downloads a model of about 200–270 MB. The app asks before downloading on a
      cellular or unknown connection.
- [ ] Close other heavy apps and tabs. iOS in particular kills tabs that use too much memory.
- [ ] Let the phone cool down if it is warm. Don't test right after gaming or charging from empty.
- [ ] Write down the setup in the log at the bottom (device, OS, browser, battery, charging, room
      temperature). Results without it can't be compared.

Browser versions: in Chrome, open `chrome://version`. On iOS, the Safari version matches the iOS version
(Settings → General → About).

## Which phones and browsers

| Platform | Browser | Expected (see docs/ASSUMPTIONS.md A-2) |
|---|---|---|
| Android 12 or newer, Qualcomm (Adreno) or ARM (Mali) GPU | Chrome 121 or newer | WebGPU should work |
| iPhone with iOS 26 | Safari 26 | WebGPU should work; memory limits may stop Verify |
| Android | Firefox | WebGPU not shipped: "WebGPU is not available" is the expected result |
| Older Android or iOS | any | "WebGPU is not available" is the expected result |

Test at least one Android phone in Chrome and one iPhone in Safari if you have them.

## 1. Open the site

- [ ] Open https://roofline-lab.vercel.app.
- [ ] The home screen shows a roofline drawing itself on the instrument screen. Check that nothing is cut
      off or scrolls sideways in portrait.
- [ ] Rotate to landscape and back. The layout should reflow without overlap.
- [ ] Toggle the theme button (system, light, dark). Charts should stay readable in each.
- [ ] If you see **"WebGPU is not available in this browser"** or **"No GPU adapter available"**, take a
      screenshot. Expand "What the browser reports about this GPU" on Measure. Then skip to
      [section 6](#6-share-and-report). This is a valid result, not a test failure.

## 2. Install as an app (optional)

- [ ] **Android Chrome:** menu ⋮ → *Add to home screen* (or *Install app*).
- [ ] **iOS Safari:** Share → *Add to Home Screen*.
- [ ] Open it from the home screen icon. It should open full screen with the Roofline Lab icon.
- [ ] Turn on airplane mode and reopen it. The app shell should still load. Measure, Predict and
      Recommend work offline; Verify and Fleet need the network.

## 3. Run the full demo (the main test)

The demo does it all in one go: Measure → Predict (shown before running) → Verify SmolLM2-360M at a
128-token prompt → result card.

- [ ] On Home, tap **Run the full demo**, then **Start the demo**.
- [ ] Keep the screen on and the tab in front for the whole run. Don't switch apps.
- [ ] Watch the roofline build live as each ceiling is measured.
- [ ] If it asks before downloading (it does on a cellular or unknown connection, which includes every
      iPhone), check the size it shows, then tap **Download and run**.
- [ ] Wait for the result card: predicted vs measured TTFT and decode speed, plus the error analysis.
- [ ] Tap **Share result card** and save the image.

Write down: how long each stage took, whether the phone got hot, and the battery % at the end.

## 4. Measure on its own (optional, more detail)

- [ ] Open **Measure** and tap **Start measuring** (or **Measure again**). The default is K = 7.
- [ ] Note every readout: matmul f32/f16, FMA peak f32/f16, stream read and copy, GEMV f32/f16/4-bit,
      dispatch overhead, round trip.
- [ ] If **"Likely thermal throttling"** appears, note it and let the phone cool for 5 minutes. Then run
      once more and note whether the numbers change.
- [ ] Expand **What the browser reports about this GPU** and screenshot it (vendor, architecture,
      features such as `shader-f16` and `timestamp-query`, limits).

## 5. Verify with more prompt lengths (optional)

- [ ] Open **Verify**. Keep the default model and build. If the phone has no `shader-f16`, the app
      picks an f32 build itself.
- [ ] Tap **Run 3 prompt lengths** (about 32, 128 and 512 tokens).
- [ ] If the tab reloads or closes during the run, reopen the site and go back to Verify. It should
      show **"The last run did not finish"**. On a phone this usually means the tab ran out of memory.
      Note it: that is useful data.
- [ ] Open each run card. Screenshot the per-token breakdown: kernel time by category, idle wait, CPU.
- [ ] After 3 runs a calibrated prediction appears. Note its leave-one-out error.
- [ ] Under Verify, the cached-model list shows what was downloaded. Tap **Delete** to free the space
      when you are done.

## 6. Share and report

- [ ] Open **Fleet**. Read the exact JSON shown, then tap **Share anonymously**. It contains ceilings,
      run numbers, the GPU vendor and architecture, the OS, and the browser family with its major
      version. It contains no user agent, device string, IP or client timestamp.
- [ ] Check that your submission appears in the list on that screen. Aggregates appear only once at
      least 3 distinct submissions share a group, so a new device type can show no aggregate yet. That is
      expected.
- [ ] Optional: tap **Delete** next to your submission to check that deleting works, then share again.
- [ ] Open an issue at https://github.com/hrdk6/RooflineLab/issues titled
      "Phone test: <device>, <browser>". Paste the log below and attach the screenshots.

## What to screenshot

1. Home on first load (portrait).
2. Any error or warning notice, full text visible.
3. Measure results, all readouts.
4. "What the browser reports about this GPU", expanded.
5. The demo result card and the saved share image.
6. A Verify run card's per-token breakdown.
7. Anything that looks broken: overlap, cut-off text, sideways scrolling, frozen animation.

## What the outcomes mean

| What you see | Meaning | Still useful? |
|---|---|---|
| "WebGPU is not available in this browser" | The browser or OS has no WebGPU. Expected on Firefox for Android and older systems. | Yes: record the device, OS and browser. |
| "No GPU adapter available" | WebGPU exists, but the browser refused a GPU adapter, for example because of a blocklisted driver or power saving. | Yes: record the GPU report. |
| Measure finishes, Verify shows "This build needs shader-f16" | The GPU has no f16 shaders. Choose an f32 build (`q4f32_1`). | Yes |
| "Will not fit" or "Large for a phone" | The memory estimate is over a device limit or a phone-size guideline. | Yes: try a smaller model such as SmolLM2-135M. |
| "The last run did not finish" after a reload | The tab was killed mid-run, almost always for memory on phones. | Yes: note the model, build and context length. |
| "Run failed" with an error message | An engine or WebGPU error. | Yes: copy the full message into the issue. |
| "Likely thermal throttling" | The first benchmark was slower when re-run at the end. | Yes: the measured ceilings are lower bounds. |
| Measured much slower than predicted | Expected: on the laptop the pure model is 2–3× too optimistic for decode. The breakdown shows why. | Yes: this is the main thing to compare with the laptop. |
| Measured faster than predicted | Unexpected. The benchmark kernels may be weak on this GPU, or the timing may be off. | Very: include the Measure screenshot. |

## Log (copy into the issue)

```text
Device model:
OS version:
Browser and version:
Installed as app? (yes/no):
Battery % at start / end:
Charging? (yes/no):
Room temperature (approx °C):
Phone warm before start? (yes/no):

WebGPU available? (yes/no, exact notice text if no):
GPU vendor / architecture (from the browser report):
shader-f16? timestamp-query?:

Matmul f16 (GFLOP/s):
Matmul f32 (GFLOP/s):
GEMV f16 / 4-bit (GB/s):
Stream read (GB/s):
Dispatch overhead (µs):
Round trip (ms):
Thermal warning? (yes/no):

Demo model and build:
Download size and time:
TTFT predicted / measured (ms):
Decode predicted / measured (tok/s):
Top causes listed in the error analysis:
Tab killed or run failed? (details):

Shared to fleet? (yes/no):
Anything broken in the layout:
```
