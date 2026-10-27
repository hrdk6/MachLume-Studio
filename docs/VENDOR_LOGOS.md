# Vendor logos

The desktop app marks each CPU, GPU and NPU with its maker's logo when hardware discovery identifies
the maker, and with its product family's logo when the device's name says the family and the family
has one. This file records what each part shows and when, where every logo file came from, how the
app draws it, what was left out and why, and what each maker says about third-party use. **Read the
last section before a public release.**

## What each part shows

Two files decide it:

- [`src/desktop/vendors.ts`](../src/desktop/vendors.ts) reads each part's identity from discovery:
  - its **maker**: CPUID's vendor string for the processor (its name, as Windows reports it, when
    CPUID has none), the PCI or ACPI vendor ID for each GPU and NPU;
  - then its **product family**, from the device's own name, and only among that maker's families.
- [`src/ui/icons/logos.ts`](../src/ui/icons/logos.ts) maps the identity to artwork: the family's own
  logo if it has one, otherwise the maker's logo, otherwise none, and the UI draws the generic CPU,
  GPU or NPU glyph.

| Discovery finds | Example name | Shows |
|---|---|---|
| An Intel processor | Intel(R) Core(TM) Ultra 5 225H | **its badge** (Core Ultra 5) where there is room, otherwise the Intel logo; "Core™ Ultra" in text |
| An AMD processor | AMD Ryzen 9 7950X 16-Core Processor | AMD logo; "Ryzen™" in text |
| A Qualcomm processor | Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU | Qualcomm logo; "Snapdragon®" in text |
| An Intel Arc GPU | Intel(R) Arc(TM) 130T GPU (8GB) | **Intel Arc logo** |
| Another Intel GPU | Intel(R) Iris(R) Xe Graphics | Intel logo; "Iris® Xe" in text |
| An NVIDIA GeForce GPU | NVIDIA GeForce RTX 4080 | **GeForce badge** |
| Another NVIDIA GPU | NVIDIA RTX A2000 8GB Laptop GPU | NVIDIA logo; "RTX™" in text |
| An AMD GPU | AMD Radeon RX 7800 XT | AMD logo; "Radeon™" in text |
| A Qualcomm GPU | Qualcomm(R) Adreno(TM) X1-85 GPU | Qualcomm logo; "Adreno™" in text |
| An Intel NPU | Intel(R) AI Boost | Intel logo; "AI Boost" in text |
| An AMD NPU | NPU Compute Accelerator Device | AMD logo; "Ryzen™ AI NPU" in text |
| A Qualcomm NPU | … Qualcomm(R) Hexagon(TM) NPU | Qualcomm logo; "Hexagon™ NPU" in text |
| An unknown vendor ID, the software renderer, or CPUID and the name disagreeing | | the generic glyph |

In every case:

- **Each part is identified on its own.** A GPU's maker is never taken from the processor's.
- **Nothing is guessed.** A family is read only once the maker is known, and only from that maker's
  own families; a family's artwork is only ever its own maker's (checked again when the logo is
  chosen). Nothing is inferred from model numbers or device IDs.
- **Nothing breaks.** A family without artwork shows its maker's logo; a maker without one, a file
  that fails to load, or missing data show the glyph.

Where they appear:

- **Overview:** the sentence naming the PC's parts (including an NPU when one is identified), and the
  live tiles. The processor's tile is named after the processor and carries its badge (40 px).
- **Hardware:** the CPU and NPU section headers (a little larger; the processor's badge at 60 px),
  the GPU tiles, and the adapter table, where the logos have a column of their own so the names
  line up.
- **Live monitor and AI profiler:** the caption of each device's first chart. Its other charts carry
  the part's glyph and name, so a logo is not repeated down the page.
- Memory, storage, power, network and temperatures keep the generic glyphs.

## Processor badges

A badge is the sticker on the PC: "intel CORE ULTRA 5", "intel CORE i7". The app shows one beside a
processor where there is room (its Overview tile, the head of its Hardware section) and the maker's
logo everywhere else. It shows a badge only when the processor's name gives everything the badge
says, read by Intel's own naming in `vendors.ts`:

| Badge | Shown for | Read from the name |
|---|---|---|
| Core Ultra 5, 7, 9 | Series 1 and 2 | "Core(TM) Ultra 5 225H": tier 5, Series 2 (the processor number's first digit) |
| Core Ultra 5, 7, 9, X7, X9 (Series 3) | Series 3 | "Core(TM) Ultra X9 388H": tier X9, Series 3 |
| Core i3, i5, i7, i9 | 11th to 14th generation | "13th Gen ... Core(TM) i7-13700K", or a five-digit number ("i7-14700K": 14) |
| Core 3, 5, 7 | Series 1 | "Core(TM) 5 120U": tier 5, Series 1 |
| Intel Inside (Intel Processor) | the N-series | "Intel(R) N100" |

Each of these is the badge Intel's own specification page shows for that kind of processor: the
page for the Core Ultra 5 225H shows the Core Ultra 5 badge, the one for the i7-14700K the Core i7
badge, and so on. `SOURCES.json` records, for each badge, those pages. Where Intel's pages show no
badge (10th-generation and earlier Core processors), or a badge was not found on them (the Core 3,
5 and 7 of Series 2, Xeon, Pentium, Celeron), the processor keeps the Intel logo.

The files are Intel's own images, as Intel's image service (`intelcorp.scene7.com`, the one its
pages load them from) serves them: each request crops the master image to the badge's solid edges
and renders it at 512 × 512 px, about ten times the largest size the app draws, so badges stay sharp
on high-density screens. The exact request is the file's `copy` in `SOURCES.json`; the file is what
it returned, byte for byte. Intel states no licence for them.

**AMD, Qualcomm and NVIDIA publish no badges anywhere they could be taken from.** amd.com shows no
Ryzen or Radeon badges, Qualcomm none for Snapdragon, and NVIDIA none for GeForce RTX; the copies
elsewhere come from sticker sellers and logo-collection sites. So AMD and Qualcomm processors show
their makers' logos with the family in text ("Ryzen™", "Snapdragon®"), and GPUs keep the Intel Arc
lockup and the GeForce badge. Adding a maker's badges later is one row each in `BADGES`
(`logos.ts`), plus the file and its record.

## What is bundled

Eight logo files and sixteen badges in [`src/ui/icons/vendor/`](../src/ui/icons/vendor). Each is an unchanged copy of the file
downloaded on 2026-10-27. [`SOURCES.json`](../src/ui/icons/vendor/SOURCES.json) beside them records,
for each file, the maker's own publication of the artwork, where the copy came from, its copyright
status and its SHA-256. `test/unit/vendor-logos.test.ts` fails if a file changes, or appears without
a record; `.gitattributes` stops Git rewriting their line endings.

| File | Mark | Used for | Artwork published by | Copyright status |
|---|---|---|---|---|
| `intel-on-light.svg` | Intel logo, Intel Blue | Intel parts, on white | Intel press kit | Public domain in the US (simple text logo) |
| `intel-on-dark.svg` | Intel logo, Energy Blue | Intel parts, on black | intel.com's home page | Public domain in the US |
| `intel-arc.svg` | Intel Arc lockup | Intel Arc GPUs | xehpg.intel.com | Public domain in the US |
| `nvidia-on-dark.svg` | NVIDIA logo, white wordmark | NVIDIA parts, on black | NVIDIA's own GitHub repository | Apache License 2.0 |
| `nvidia-on-light.svg` | NVIDIA logo, black wordmark | NVIDIA parts, on white | The same drawing (paths identical), wordmark in black | Apache License 2.0 |
| `geforce.svg` | GeForce badge (2022) | GeForce GPUs | NVIDIA (credited on Commons, no URL recorded) | Public domain in the US |
| `amd.svg` | AMD logo | AMD parts | amd.com's site header | Not stated by AMD; Commons treats it as public domain in the US |
| `qualcomm.svg` | Qualcomm logo, Qualcomm Blue | Qualcomm parts | A Qualcomm keynote PDF | Public domain in the US |
| `intel-badge-*.png` (16) | Intel processor badges, 512 px | Intel processors, where there is room | Intel's specification pages, through Intel's image service | Intel's artwork; no licence stated |

Six of the copies come from Wikimedia Commons, which hosts only files it considers free to reuse and
records where each came from: intel.com refuses scripted downloads, and Commons keeps the provenance
and licence review of each file. "Public domain in the US" is Commons' finding that the logo is too
simple to be protected by copyright there (PD-textlogo); other countries may differ. The NVIDIA files
are NVIDIA's own, published under Apache 2.0, whose section 6 grants no trademark rights. **Every
mark remains a trademark of its owner; no copyright status above changes that.**

## How the app draws them

- **In the owners' colours, in each owner's version for the surface.** Intel Blue on white and Energy
  Blue on black (the version intel.com uses on its own dark header); NVIDIA's green eye with a black
  wordmark on white and a white one on black; AMD's logo and the Intel Arc lockup in black on white
  and white on black; Qualcomm Blue on white and white on black (Qualcomm Blue is too dark to read on
  black). A one-colour version is the same file through a CSS filter that turns every colour black
  or white: the makers' own one-colour version, not a new colour.
- **Charts are black displays in both themes**, so logos in chart captions always use the version
  for black.
- **As images** (`<img>`), so a file's own styles never reach the page; cropped to the drawing's
  measured bounds (`getBBox`, recorded in `logos.ts`) and scaled without distortion; sized by eye so
  wordmarks, lockups and badges carry about the same weight as the 20-unit glyphs.
- **Offline:** bundled with the app, nothing is requested to draw a logo. Small files are inlined in
  the bundle; the GeForce badge is a file beside it.
- **Small, and only beside a name.** Elsewhere in this app colour carries meaning (blue is a
  measurement, teal memory-bound, amber compute-bound), so logos sit only next to the name of the
  part they identify, never on a reading or a chart trace.
- **Never** as MachLume Studio's own branding, never combined with other marks. The Hardware screen
  ends with each maker's own trademark notice, for the makers whose parts it shows.

## What is not bundled, and why

| Brand | Why not | Shown instead |
|---|---|---|
| Fan-wiki and Commons copies of Intel's badges | Replaced by the badges Intel's own pages use, from Intel's image service. | |
| AMD Ryzen and Ryzen AI, Snapdragon, GeForce RTX and Radeon badges | No source from the makers; the copies found come from sticker sellers and logo-collection sites. | The makers' logos and the family in text |
| Intel Iris Xe and UHD Graphics badges | The available copies record no source. | Intel logo and the family |
| Intel AI Boost | Intel publishes no separate logo for it. | Intel logo, "AI Boost" |
| AMD Ryzen, Ryzen AI, Radeon | The copies found were redrawn or traced by third parties, came from a fan wiki, or were outdated (the 2012 Radeon logo). amd.com's product pages show only the AMD logo, and AMD's brand library is an interactive portal. | AMD logo and the family |
| Snapdragon | The available SVG (and Simple Icons', taken from it) is a redrawing, not Qualcomm's file. | Qualcomm logo, "Snapdragon®" |
| Qualcomm Hexagon and Adreno | No public logo found. | Qualcomm logo and the family |
| NVIDIA's documentation-theme logos (`nvidia-sphinx-theme`) | NVIDIA's licence for them allows use only with NVIDIA's own products. | |
| Simple Icons (used until 2026-10-27) | One-colour redrawings, CC0 for the drawing only; replaced by the makers' own files. | |

## Adding a maker or a family

1. Take the artwork from the maker (press kit, brand site, or the maker's own repository), or a copy
   that records it as the source (Wikimedia Commons). Not from fan wikis, not redrawn, and no files
   that embed raster images.
2. Check that its copyright status allows redistribution: an explicit licence, or Commons' public
   domain finding. Note the trademark owner.
3. Add the file to `src/ui/icons/vendor/` unchanged, with its entry in `SOURCES.json` (`sha256sum`).
4. Measure the drawing's bounds (`getBBox` in a browser) and add it to `FILES` in `logos.ts`, with its
   versions for white and black surfaces and a height set by eye.
5. Map it: `VENDOR_LOGO` for a maker (with the vendor in `vendors.ts` and, for a new PCI ID,
   `vendor_name` in `hardware.rs`), `FAMILY_LOGO` for a family (with its name pattern in
   `vendors.ts`). No component changes.
6. `npm test` checks the file, its hash, its view box and its size;
   `npx playwright test test/e2e/desktop-brands.spec.ts --project=desktop-chromium` renders the
   Overview, Hardware and Live monitor for eight PCs (`BRAND_SHOTS=dir` saves screenshots).

## What the makers say (checked 2026-10-25 and 2026-10-27)

- **Intel.** [Intel's trademark guidelines](https://www.intel.com/content/www/us/en/trademarks/trademarks.html):
  - third-party use of Intel logos needs a licence or Intel's written permission;
  - referring to Intel products by their names is allowed if it is truthful and not misleading,
    with the trademark symbol and an ownership acknowledgement;
  - contact: trademarks.and.brands@intel.com.
- **AMD.** [AMD's brand-asset terms](https://www.amd.com/content/dam/amd/en/documents/newsroom/brand-assets-terms-conditions.pdf)
  license its logos only for advertising and selling products that contain an AMD processor. They
  rule out uses that imply AMD endorses you. Contact: amd.trademarks@amd.com.
- **NVIDIA.** [NVIDIA's logo and brand guidelines](https://www.nvidia.com/en-us/about-nvidia/legal-info/logo-brand-usage/)
  and its [Trademark and Logo Usage Guidelines](https://www.nvidia.com/content/dam/en-zz/Solutions/about-us/documents/NVIDIA-Trademark-and-Logo-Usage-Guidelines.pdf):
  - the logo may not be used in any way NVIDIA has not authorised in writing;
  - the eye mark and the wordmark must not be separated or scaled independently;
  - the full two-colour logo is preferred, with minimum contrast and clear space.

  The app now shows NVIDIA's full logo, eye and wordmark together in NVIDIA's colours, as those
  guidelines describe; the one-colour eye used before did not. The written permission still applies.
- **Qualcomm.** No public logo-usage guidelines turned up. Qualcomm's own documents attribute the
  names: Qualcomm, Snapdragon, Adreno and Hexagon are trademarks of Qualcomm Incorporated,
  registered in the United States and other countries.

## Before a public release

Identifying hardware by its maker's name is the kind of truthful reference Intel's guidelines
allow. Showing the makers' **logos** is different: Intel and NVIDIA ask for written permission for
any third-party use, and AMD's licence covers products that contain AMD processors. Intel's
processor badges are Intel logos too, licensed to PC makers through Intel's programmes. A file's
copyright status (above) does not grant that permission. So:

1. For a public release of the desktop app, either get written permission from each maker, or remove
   the logos.
2. Removing one is a one-line change: delete its entry from `VENDOR_LOGO` or `FAMILY_LOGO` in
   `logos.ts` (and its files, `FILES` and `SOURCES.json` entries). A family then falls back to its
   maker's logo, a maker to the generic CPU, GPU or NPU glyph, with names and product lines
   unchanged.
3. If permission comes with official artwork, replace the file, update its hash in `SOURCES.json`,
   re-measure its bounds, and update `FILES` in `logos.ts`. The tests check that every file parses,
   matches its record and sizes sensibly.

This is a summary of public pages, not legal advice; the makers' current terms decide.
