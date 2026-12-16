# Architecture and module contracts

This repo implements `film-camera-wasm-spec.md` (v1) plus the Lens addendum
(`film-camera-depth-lens-addendum.md`). Both specs are copied in `docs/spec/`.
Hosting: a Cloudflare Worker (`wrangler.jsonc` + `worker.ts`) serving the
static `dist/` through the `ASSETS` binding (`run_worker_first: true`, SPA
fallback). The edge shim stamps security headers only (CSP with
`'wasm-unsafe-eval'`, `worker-src 'self'`, etc.). No edge processing;
photos never leave the browser. Workers enforces a 5 MiB per-asset limit, so
`scripts/prepare-assets.mjs` splits the 14.8 MB ORT WASM binary and the
26 MB depth model into 4 MiB chunks with pinned SHA-256 manifests; the depth
worker reassembles them client-side and supplies the runtime via
`ort.env.wasm.wasmBinary`.

## Layout and ownership

| Path | Owner | What |
| --- | --- | --- |
| `crates/film-core/` | engine | Pure Rust kernels: color, tone, LUT, lens/bokeh, bloom, halation, grain, tiling. Native tests. |
| `crates/film-wasm/` | engine | wasm-bindgen `Engine` class. Surface = `EngineApi` in `web/src/engine/types.ts`. |
| `presets/` | engine | `cameras.json`, `stocks.json`, `recipes.json`, `lenses.json`, `luts/*.bin`, `CREDITS.md`. Schema = `web/src/presets/types.ts`. |
| `web/src/presets/` | engine | `types.ts`, `catalog.ts` (imports JSON + LUT URLs), `resolve.ts` (EditorSettings -> ResolvedSettings). |
| `scripts/` | engine | `build-wasm.sh`, `gen-luts.mjs`, `validate-presets.mjs`, `prepare-assets.mjs` (ORT runtime + depth model chunks into `web/public`). |
| `web/src/protocol.ts` | shared | Worker message types. Change only by agreement. |
| `web/src/render/` | IO | `render.worker.ts`, `renderClient.ts` (main-thread client), `imageIO.ts` (sniff/header/decode/encode), `mainThreadIO.ts` (Canvas fallback), `wasmLoader.ts` (SIMD detect + init). |
| `web/src/depth/` | IO | `depth.worker.ts` (ONNX Runtime Web, WASM EP, chunked `wasmBinary`), `depthClient.ts` (main-thread orchestration). |
| `web/src/ui/`, `web/src/main.tsx`, `web/src/App.tsx`, `web/src/styles.css` | UI | React editor, state/history, comparison, export dialog, Lens panel. |
| `tests/e2e/` | IO + UI | Playwright tests. |

## WASM loading

`npm run build:wasm` produces `web/src/wasm/pkg-scalar/` and `web/src/wasm/pkg-simd/`
(wasm-bindgen `--target web`, no TS). Each has `film_wasm.js` (default export `init(moduleOrPath)`,
named exports `Engine`, `version()`) and `film_wasm_bg.wasm`. Load in the worker with:

```ts
import initSimd, * as simd from '../wasm/pkg-simd/film_wasm.js';
import simdUrl from '../wasm/pkg-simd/film_wasm_bg.wasm?url';
// SIMD detection: WebAssembly.validate(<tiny v128 module bytes>); fall back to scalar on failure.
await initSimd({ module_or_path: simdUrl });
const engine = new simd.Engine();
```

A `// @ts-ignore` or a local `film_wasm.d.ts` shim typed with `EngineApi` is fine.

## Render worker rules (spec §5, §6)

* One module Worker owns: the File, the decoded fit-preview source (long edge <= 1600 px,
  oriented, sRGB, straight-alpha RGBA8 kept as ImageData/ImageBitmap), the LUT cache,
  the depth/mask (forwarded to `engine.setDepth/setMask`), and the active job.
* **OPEN**: sniff signature (JPEG/PNG/WebP; detect HEIC `ftyp` brands -> `HEIC_UNSUPPORTED`),
  parse bounded headers for dimensions (JPEG SOFn, PNG IHDR, WebP VP8/VP8L/VP8X), reject
  APNG (`acTL` before `IDAT`) and animated WebP (VP8X animation flag / `ANIM`) -> `ANIMATED_IMAGE`.
  Limits before decode: 30 MiB, 24 MP, 8192 px/side -> `IMAGE_TOO_LARGE`. Read EXIF orientation
  and FocalLengthIn35mmFilm from JPEG APP1 (bounded). Decode with
  `createImageBitmap(file, { imageOrientation: 'from-image', colorSpaceConversion: 'default', premultiplyAlpha: 'none' })`,
  verify oriented dims vs header (swap for orientations 5–8), draw to an sRGB OffscreenCanvas
  (`getContext('2d', { colorSpace: 'srgb', willReadFrequently: true })`). Promote the new image only
  after preview decode succeeds; otherwise keep the old one and send ERROR.
* **PREVIEW**: coalesce — if a newer PREVIEW for the same image is queued, drop older ones. Fit mode:
  draw preview source (or the `frame` sub-rect) scaled to outputWidth x outputHeight, call
  `engine.render(json, W, H, 0, 0, W, H, px, 0, 0, W, H)`. Detail mode: decode the needed
  source region at native res (cache a full-res bitmap while detail is active; close it on
  DISPOSE), expand crop by `engine.margin(...)` clamped to the frame, render the crop.
  `mode: 'original'` skips the engine (normalized source, same geometry). Return an
  ImageBitmap (transfer). Stale results (older revision than one already sent) are discarded/closed.
* **Seed** comes from OPEN; the worker writes it into `settings.engine.seed`. The worker fetches
  `settings.lut.url` (cache by key), checks byte length = size^3*3*2 and SHA-256, calls
  `engine.registerLut(id, size, new Uint16Array(buf))`, sets `engine.stock.lutId = id`.
* **EXPORT**: snapshot settings. Re-decode the File at export scale (or full res and draw scaled).
  Tile 512 px cores with `margin` overlap, write cores into one output OffscreenCanvas (check
  it can be allocated first), PROGRESS per tile batch, yield (`await new Promise(r => setTimeout(r))`)
  between batches so CANCEL is seen. Encode via `convertToBlob({ type, quality })`; verify
  `blob.type`. JPEG: composite onto white before encode (engine output is straight alpha; for
  JPEG blend `out = a*c + (1-a)*1` in linear light then re-encode sRGB — do it in TS on the tile).
  A PREVIEW arriving during export is queued (latest only) and run after.
* **Fallback**: if `createImageBitmap`/`OffscreenCanvas` 2D are unavailable in the worker, send
  IO_REQUEST to the main thread (`mainThreadIO.ts` performs bounded Canvas 2D decode/encode and
  replies IO_RESULT with transferable buffers). Engine compute stays in the worker.
* **Errors**: stable codes from `ErrorCode`; map to UI copy in `web/src/ui/errors.ts`.
* **DEPTH_INPUT**: return the oriented full source (respecting no frame) resized to fit `maxSide`
  with both dims rounded to `multipleOf` (aspect may change slightly; depth map always covers the full
  oriented source).
* **DEPTH_SAMPLE**: `engine.sampleDepth(u, v, radius)` -> DEPTH_VALUE.

## Depth (Lens mode)

* Research only: review [Apple's license](../web/public/depthpro2-license.txt) before
  running `npm run prepare:depth` once (requires git, curl, uv and network access).
  This stages a Depth Pro 2 S derivative at `/models/depthpro2-s-v1/manifest.json`
  in 4 MiB chunks. The export uses INT8 MatMul weights with float32 activations and
  checks inverse depth against PyTorch on Apple's example image. No focal-length
  estimator or metric distances. Regular builds reuse the ignored local assets;
  do not deploy them for product development or commercial use.
  ORT runtime files are served from `/ort/1.31.1/` (`ort-wasm-simd-threaded.mjs/.wasm`).
* `depth.worker.ts`: `import * as ort from 'onnxruntime-web/wasm'`; `ort.env.wasm.wasmPaths = ortBaseUrl`;
  `ort.env.wasm.numThreads = 1` (unless `crossOriginIsolated`); executionProviders `['wasm']`.
  Fetch parts with progress, verify sha256, cache in CacheStorage keyed by model version, concat,
  create session. INFER: input NCHW float32, ImageNet mean/std normalization, up to 384px long side,
  edge-padded to 384×384 and cropped back before normalization. Output = relative inverse depth (bigger = nearer). Normalize with 2nd/98th
  percentiles to 0..1 (clamped), NaN for non-finite. RELEASE frees the session.
* `depthClient.ts`: lazy — created only when the user enables Lens. Flow: LOAD -> DEPTH_INPUT
  (render worker) -> INFER -> SET_DEPTH (render worker). Reject stale imageIds; terminate the
  depth worker on cancel/new image if inference is in flight.

## UI rules (spec §3)

* `EditorSettings` (presets/types.ts) is the undoable state; `resolveSettings()` turns it into
  `ResolvedSettings` for the worker. History: up to 30 committed entries; slider drags commit once
  on release; reset/recipe selection are single entries; new image clears history.
* Preview sizes: 800 px long edge while dragging, up to 1600 px (viewport * DPR bounded) when settled.
* Recipe strip thumbnails: THUMBNAILS request at 192 px after first frame.
* Before first recipe: no recipe, `resolveSettings` yields stock null + neutral camera effects.
* Export dialog: format JPEG/PNG, size option (Original size if <= 12 MP and <= 4096/side, else
  Largest available scaled to fit those; Web = 2048 long edge; never upscale), JPEG quality 60–100
  (default 92), shows exact output dims. Filename `film-edit-<recipe-id|original>.jpg`.
  After export, show a "Save" link (Blob URL, `download` attr) so mobile can finish with a gesture;
  revoke on replace/close.
