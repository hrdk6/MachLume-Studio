# Vendor logos

The desktop app shows a hardware maker's logo next to a CPU, GPU or NPU when hardware discovery
identifies the maker. This file records where each logo came from, how the app uses it, and what
each maker says about third-party use. **Read the last section before a public release.**

## What is bundled

Four files in [`src/ui/icons/vendor/`](../src/ui/icons/vendor). Each is an unchanged copy from
[Simple Icons](https://simpleicons.org) **16.35.0** (npm package `simple-icons`, downloaded
2026-10-25):

| File | Mark | Simple Icons' recorded source | SHA-256 |
|---|---|---|---|
| `intel.svg` | Intel wordmark | [Intel press kit](https://www.intel.com/content/www/us/en/newsroom/resources/press-kits-intel-overview.html) | `25d0d4387af0999eb5dc79b165ecfd7b972ff43047406da533f3207ac92c0a57` |
| `amd.svg` | AMD wordmark with arrow | [amd.com](https://www.amd.com) | `c4c2f985dc1427aa7a54e3f80ef5ca35dba911bbed184a0dc6def148c1dfa420` |
| `nvidia.svg` | NVIDIA eye mark (symbol only, no wordmark) | [nvidia.com](https://www.nvidia.com/en-us) | `b0e4cfc12712c840d4d630c9a717200fbd09aeeadbd3faeac13bda2e2ed050b0` |
| `qualcomm.svg` | Qualcomm "Q" mark | [qualcomm.com](https://www.qualcomm.com) | `9c061b0000cfdf73bf32964c36976b041509816f991fb9385b2b6f4cca6088e5` |

Simple Icons is released under CC0 1.0, and lists no separate licence for these four icons. CC0
covers copyright only: **the marks remain trademarks of their owners**, and Simple Icons'
disclaimer asks users to get the right permissions themselves. None of the four entries links
brand guidelines, so the makers' own pages are summarised below.

The drawings are not edited. The app reads each file's path and crops the view box to the
drawing's measured bounds (`getBBox`, recorded in `LOGOS` in
[`src/ui/icons/VendorLogo.tsx`](../src/ui/icons/VendorLogo.tsx)), so padding does not shrink it.

## How the app uses them

- **Only for detected hardware.** [`src/desktop/vendors.ts`](../src/desktop/vendors.ts) identifies
  each part independently:
  - the CPU from CPUID's vendor string, or from its name when CPUID has none;
  - each GPU from its PCI vendor ID;
  - each NPU from its PCI or ACPI vendor ID.

  An unknown vendor, a software renderer, or sources that disagree all get a generic icon, never a
  guessed logo. Product lines ("Core™ Ultra", "GeForce RTX™", "Radeon™") are shown as text, and
  only when the device's own name contains them.
- **Where:** tiles on the Overview, the CPU, GPU and NPU sections of Hardware, chart captions on the
  Live monitor and in the AI profiler.
- **How:** in one colour, the colour of the surrounding text, at the logo's own proportions. In
  this app colour carries meaning (blue is a measurement, teal memory-bound, amber compute-bound),
  so brand colours would read as data. Each logo is sized by eye to match the 20-unit icon set.
- **Never** as MachLume Studio's own branding, never combined with other marks, and always next to the
  device's own name. The Hardware screen ends with a trademark notice naming the makers shown.

## What the makers say (checked 2026-10-25)

- **Intel.** [Intel's trademark guidelines](https://www.intel.com/content/www/us/en/trademarks/trademarks.html):
  - third-party use of Intel logos needs a licence or Intel's written permission;
  - referring to Intel products by their names is allowed if it is truthful and not misleading,
    with the trademark symbol and an ownership acknowledgement;
  - contact: trademarks.and.brands@intel.com.
- **AMD.** [AMD's brand-asset terms](https://www.amd.com/content/dam/amd/en/documents/newsroom/brand-assets-terms-conditions.pdf)
  license its logos only for advertising and selling products that contain an AMD processor. They
  rule out uses that imply AMD endorses you. Contact: amd.trademarks@amd.com.
- **NVIDIA.** [NVIDIA's logo and brand guidelines](https://www.nvidia.com/en-us/about-nvidia/legal-info/logo-brand-usage/):
  - the logo may not be used in any way NVIDIA has not authorised in writing;
  - the eye mark and the wordmark must not be separated or scaled independently;
  - the full two-colour logo is preferred, with minimum contrast and clear space.

  **The bundled NVIDIA mark (eye only, one colour) does not follow these guidelines as written.**
- **Qualcomm.** No public logo-usage guidelines turned up. Qualcomm's own documents attribute the
  names: Qualcomm, Snapdragon, Adreno and Hexagon are trademarks of Qualcomm Incorporated,
  registered in the United States and other countries.

## Before a public release

Identifying hardware by its maker's name is the kind of truthful reference Intel's guidelines
allow. Showing the makers' **logos** is different: Intel and NVIDIA ask for written permission for
any third-party use, and AMD's licence covers products that contain AMD processors. So:

1. For the GitHub release and the website, either get written permission from each maker, or
   remove the logos.
2. Removing one is a one-line change: delete its entry from `LOGOS` in `VendorLogo.tsx` (and its
   file). Every part from that maker then shows the generic CPU, GPU or NPU icon, with its name and
   product line unchanged.
3. If permission comes with official artwork (for example NVIDIA's full logo), replace the file,
   re-measure its bounds, and update the box and height in `LOGOS`. `test/unit/vendor-logos.test.ts`
   checks that every file parses and sizes sensibly.

This is a summary of public pages, not legal advice; the makers' current terms decide.
