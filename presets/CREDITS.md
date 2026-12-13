# Asset credits

All film recipes, stocks, cameras, lenses, LUTs and thumbnails in this project
are **original authored looks** owned by the project (MIT, same as the repo)
unless a file below says otherwise.

## Look direction references (not assets)

Manufacturer pages below informed the *look direction* only. No trademarks are
used in public preset names; hardware appears in provenance references:

- Fujifilm QuickSnap specifications — Disposable Flash spatial character
- Olympus μ-II announcement (1997) — Pocket 35 spatial character
- Leica M6 technical specification — Rangefinder Street handling
- Kodak Portra 400 — Portrait 400 color direction
- Kodak Gold 200 — Sunny 200 color direction
- Fujichrome Velvia 50 — Vivid Slide 50 color direction
- CineStill 800T — Tungsten Night 800 color direction
- Ilford HP5 Plus — Street Mono 400 tonality
- NIKKOR Z 50mm f/1.8 S — 50mm lens reference
- Canon RF 85mm f/1.2 L USM — 85mm lens reference

## Depth model (lazy-loaded, same origin)

- Depth Anything V2 Small INT8 ONNX (Apache-2.0), served from
  `/models/depth-anything-v2-small-int8/`. Pinned by version + SHA-256 in the
  model manifest written by `scripts/prepare-assets.mjs`.

## Sample photo

The in-app "Try a sample photo" image is generated procedurally at runtime
(gradient + shapes); no third-party photo is bundled. For release calibration,
collect owned or appropriately licensed digital/film pairs and record stock,
lens, lighting, processing, scanner and scan adjustments per pair.
