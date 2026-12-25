# Depth-aware lens simulation for the browser film editor

**Specification addendum · 13 December 2026**

Extends the Browser Film Camera Simulator specification with a Lens panel. The editor estimates depth from one phone photo, uses that depth to simulate optical defocus, and then applies the selected film look. Users can adjust lens, aperture, focus and framing independently. Depth inference and the Rust/WASM renderer run locally in the browser.

## 1. Decision and evidence

**Depth Pro 2 Small runs on CPU/WASM.** I verified the two single-image paths in the public community demo using its bundled sample and a 640 × 480 input in desktop Chrome. The page reported the WASM backend for both. Its timer starts immediately before creating inference tensors and calling the session, after the model download, session creation, source crop and pixel packing.

| Path tested | Graph transfer size reported by the demo | Observed run |
| --- | ---: | ---: |
| Depth Pro 2 Small with supplied horizontal field of view | 51 MB, mixed FP16/FP32 ONNX | 4.783 s |
| Depth Pro 2 Small with Apple's field-of-view estimator | 104 MB, mixed FP16/FP32 ONNX | 8.692 s |

These are single runs in the same hosted desktop Chrome session. They establish that both graphs can execute in WASM. They provide no mobile latency, peak memory, cold-start or broad image-quality measurements. The manually supplied field of view was 65.6°, close to the model's estimate for this sample. The similar results check the two demo paths on that image, rather than validating the depth against measurements. [Live demo](https://christianengel-depthpro2-onnx.static.hf.space/index.html) · [Community export and parity results](https://huggingface.co/christianengel/DepthPro2-S-ONNX)

**Use Depth Anything V2 Small for a first product build.** Apple's released Depth Pro 2 model terms restrict use and derivatives to non-commercial scientific research and academic development. The terms expressly exclude product development. Converting the weights to ONNX, quantizing them, or delivering them through the browser retains those terms. Use Apple weights only in a benchmark whose purpose qualifies under the license, or with a separate grant from Apple. Depth Anything V2 Small is published under Apache 2.0, and the available community INT8 ONNX asset is 27.3 MB. Its standard checkpoint produces **relative depth**, which is sufficient for tap-to-focus and convincing defocus. Meter-based optics require a separately validated metric source. [Apple model license](https://github.com/apple-aiml-research/ml-depth-pro-2/blob/main/LICENSE_MODEL) · [Depth Anything V2 license](https://github.com/DepthAnything/Depth-Anything-V2#license) · [ONNX asset list](https://huggingface.co/onnx-community/depth-anything-v2-small/tree/main/onnx)

### Depth Pro 2 engineering assessment

| Configuration | Viability |
| --- | --- |
| **S, single photo, calibrated focal length** | Proven on the demo's 640 × 480 path. Apple publishes an approximately 97 MB depth checkpoint. The third-party export lists approximately 99 MB FP32, 51 MB mixed FP16, and 38 MB weight-only INT8 for the single-frame graph at this resolution. Use the FP32 graph as the parity reference. |
| **S plus field-of-view estimator** | Proven with the demo's combined graph. The official checkpoints add a separate 23.5M-parameter, 94 MB focal estimator. Run it only if calibrated input intrinsics are missing and meter depth is required. |
| **B, L, H+** | Outside the CPU/WASM product baseline. Official depth-only checkpoints are 386 MB, 1.3 GB, and 3.5 GB respectively. Activation memory, model-loading copies, and runtime workspaces add to those sizes. ONNX Runtime Web documents a 4 GB WASM32 memory ceiling, and phone browser limits can be much lower. |
| **Native phone-photo resolution** | Outside the browser depth budget. Estimate depth at roughly VGA resolution, then refine and align the result for the output size. Evaluate the edge and scale penalty on real photos. Never assume Apple’s CUDA or Core ML figures predict browser performance. |

WASM dispatch is provided by ONNX Runtime Web. Pin the graph revision and runtime together. Test the weight-only INT8 graph separately. The exporter reported that the smaller INT8 graph ran slower than FP32 on its native CPU benchmark, and that blanket FP16 and dynamic activation INT8 could degrade or break the model. Artifact size alone cannot establish browser speed or numerical stability. [Apple checkpoints](https://github.com/apple-aiml-research/ml-depth-pro-2#models) · [Export variants and numerical notes](https://huggingface.co/christianengel/DepthPro2-S-ONNX) · [ONNX Runtime model limits](https://onnxruntime.ai/docs/tutorials/web/large-models.html)

## 2. Lens controls and camera behavior

| Control | Behavior |
| --- | --- |
| **Lens profile** | Choose a versioned lens preset with sensor format, focal length, aperture range, diaphragm shape, focus limits and calibrated optional effects. A prime's focal length is fixed. A zoom exposes the range defined by its profile. |
| **Aperture** | Controls depth-of-field strength and aperture shape. Hold exposure fixed while changing this setting. Apply exposure separately through the existing editor control. |
| **Focus** | Tap a subject or adjust a focus range. Show near/far direction for relative depth and approximate distance only for calibrated metric depth. Provide a depth overlay and a brush to protect or blur missed edges. |
| **Framing** | Default to keeping the source frame. Optionally crop and reposition the same view to approximate the framing of a longer focal length. Show real retained pixel dimensions before export. |
| **Lens character** | Use diaphragm shape for highlight bokeh. Optionally add calibrated vignetting, edge softness, lateral chromatic aberration and distortion. Leave uncalibrated effects at neutral and keep them adjustable. |

There are two ways to use focal length. **Keep framing** applies the preset's virtual blur and bokeh while retaining composition. Its output is a creative lens look. **Match framing** crops to the target lens's field of view at the original viewpoint and applies the virtual depth effect. Compute that crop from the actual source field of view and the selected simulated sensor area. The crop can discard substantial resolution. For example, with equivalent focal lengths measured on the same axis and matched aspect ratios, cropping 24 mm to 85 mm retains about 28% of each dimension and about 8% of the pixels. A 12 MP photo then has about 0.96 MP of native crop detail. Show this before saving. Do not silently upscale.

Moving the original viewpoint is outside scope. A crop maintains source perspective, so it cannot produce the perspective of a photographer who moved farther away to match framing. A shorter lens cannot widen beyond the captured image. Existing phone portrait blur, clipped highlights, hidden background behind a foreground subject, and detail lost to focus or phone processing constrain the result.

| Initial profile | Published parameters or defaults | Visual goal |
| --- | --- | --- |
| 35 mm f/1.4 | Generic full-frame prime. Use an authored diaphragm with disclosed defaults. | Environmental portraits and low-light subjects. |
| 50 mm f/1.8 | NIKKOR Z 50 mm f/1.8 S reference. Rounded nine-blade diaphragm, 0.4 m minimum focus. | Moderate subject separation. [Nikon specifications](https://imaging.nikon.com/imaging/lineup/lens/z-mount/z_50mmf18s/index.html) |
| 85 mm f/1.2 | Canon RF 85 mm f/1.2 L USM reference. Circular nine-blade diaphragm, 0.85 m minimum focus. | Strong portrait separation and larger highlights at wide apertures. [Canon specifications](https://global.canon/en/c-museum/product/rf482.html) |
| 24–70 mm f/2.8 | Generic full-frame constant-aperture zoom. Use an authored diaphragm and interpolate only documented or measured coefficients. | Demonstrates variable focal length and explicit framing tradeoffs. |

Diaphragm shape is an approximation. Start with a disk near wide open and a rounded polygon as the lens stops down. Establish lens-specific off-axis cat-eye behavior, vignetting and full blur kernels from controlled reference photographs. Focal length, f-number and blade count alone cannot characterize a real lens's point spread function. Public names can describe the effect and list the reference lens in the documentation.

## 3. Depth-to-render contract

1. **Normalize the photo once.** Reuse the existing upright sRGB decode. Estimate from the original oriented image instead of a graded, cropped or already blurred preview. Preserve the coordinate transform used by the model, including actual resize, crop and any padding. If a graph requires a fixed shape, either supply a validated landscape/portrait variant or apply a documented fit strategy and mark pixels beyond model coverage. Check the effect of padding and downscaling against references.
2. **Return typed depth.** A provider returns the raw Float32 depth field, dimensions, near/far ordering, a validity mask, depth kind, an image-to-depth transform, model revision and optional source intrinsics. Never infer values from a false-color map or an 8-bit preview. Metric depth is axial z-depth in meters. Keep positive infinity valid for sky when the model reports it, and distinguish it from NaN, invalid predictions and uncovered pixels.
3. **Calibrate source intrinsics.** Prefer a calibrated focal length in pixels. When using EXIF, distinguish optical millimeters from 35 mm-equivalent focal length. Use the camera calibration or equivalent focal convention with matching axes and aspect ratio. Account for orientation, resize, digital crop and lens switching. A pure crop changes the principal point without scaling focal length in pixels. If source focal length is unknown, use estimated intrinsics only as approximate, or expose relative-depth controls. The target lens setting must never replace the source intrinsics used by the depth model.
4. **Refine and anchor depth.** Upsample using RGB-guided refinement that preserves depth discontinuities. Keep the transform explicit for comparison, focus taps, crops and export. On a tap, choose a robust local depth estimate from samples in the same surface region, avoiding a median across a foreground/background edge. Protect hair, glasses and thin foreground features with a manual correction mask or an optional independently licensed subject mask. Use the mask as a modification of the depth-based result.
5. **Compute signed defocus.** For trusted metric depth, use a thin-lens circle of confusion as the starting point. For relative providers, map signed distance from the chosen focus value to a bounded radius. Preserve the provider's near/far ordering and use a robust percentile range. Label the aperture control as a simulation in relative mode. Use the same depth field for all aperture and film changes. [Thin-lens optics](https://wandell.github.io/FISE-git/chapters/optics-03-thinlens.html)
6. **Render with visibility.** Split focused, near and far regions by signed depth of field. Render premultiplied color and coverage with variable-radius disk or polygon kernels in linear light, then composite from far to near. Prevent sharp near subjects from being blurred into the far layer. Estimate a small amount of missing background behind the silhouette and reduce the radius where the missing area is substantial. Let blurred foreground appropriately cover background. Test cutout halos, background bleeding and translucent edges. A single Gaussian keyed to a depth map cannot handle those visibility cases. [Single-camera synthetic depth of field](https://research.google/pubs/synthetic-depth-of-field-with-a-single-camera-mobile-phone/) · [Lightroom lens blur and refinements](https://helpx.adobe.com/lightroom/mobile/adjust-light-and-color/apply-lens-blur.html)
7. **Apply the film stage.** Assign vignette and softness to Lens when Lens mode is enabled so the existing camera recipe does not apply those effects twice. Render scene-referred corrections and lens effects before the stock response. Then apply stock halation, tone, LUT and grain, keeping lens bokeh separate from film halation. Give comparison modes for Original, Lens only, and Lens + Film. Preserve the existing editor flow when Lens mode is inactive.

### Thin-lens approximation

For focal length f, f-number N, focus distance zf, axial object distance z and active sensor width s, use the same units for f, zf, z and s. Require zf greater than f, plus any lens profile minimum-focus constraint.

~~~text
Circle diameter on sensor = f² / (N × (zf − f)) × abs(1 − zf / z)
Circle radius in output pixels = 0.5 × diameter × output_width_px / s
~~~

Use the effective virtual sensor width for the chosen framing and aspect ratio. Retain the sign of inverse-depth difference separately for foreground/background compositing. At the focus plane radius is zero. At infinity the term inside the absolute value is one. At 85 mm with a focus plane 2 m away, a point at 5 m gives approximately 105 px of radius at f/1.2 and 31 px at f/4 on a 4,000 px image across a 36 mm frame. These are uncapped geometric values and assume a matched full-frame composition. They explain why full-resolution blur needs a separate performance budget and a multiscale implementation.

## 4. Runtime and product rollout

- **Model is optional and lazy.** Show the film editor immediately. Fetch version-pinned model and runtime assets only when the user enables Lens mode. Display the download size, progress, analysis state, and a fall-back to the active film edit if inference fails. Cache model assets by version. Keep image content and derived depth in memory, with no upload.
- **Separate depth analysis from repeated rendering.** Run ONNX Runtime Web in a dedicated browser worker with the WASM execution provider explicitly selected. Use one thread as the baseline. Benchmark two to four only on cross-origin isolated pages with working WASM thread support. Return the depth buffer to the Rust renderer, release the inference session on memory-constrained devices before full-size export, and avoid concurrent export and model allocation. Changing aperture, stock, lens profile or crop reuses the analyzed map. Reject stale results after a new photo and terminate the inference worker if cancellation needs to interrupt a non-yielding graph. [ONNX Runtime Web provider documentation](https://onnxruntime.ai/docs/tutorials/web/) · [Thread configuration](https://onnxruntime.ai/docs/tutorials/web/env-flags-and-session-options.html)
- **Use bounded rendering.** First ship a resolution-limited preview with a gather kernel and a small number of ordered depth bands. Use a lower-resolution premultiplied intermediate for very large radii, guided recomposition at the output size, and a full-resolution protected focus layer. Cap tile margins based on actual filter support and test seams. If the device cannot meet the v1 size ceiling with Lens enabled, disclose the smaller maximum before export.
- **Start with JPEG, PNG and still WebP.** The existing film workflow stays available when model initialization, EXIF parsing or depth quality is insufficient. HEIC, HDR lens rendering, depth video, view synthesis and exact replication of lens optics are beyond this release.

| Gate | Evidence required before release |
| --- | --- |
| **WASM-only** | Force WASM with GPU providers disabled and verify the entire flow on desktop Chrome, Firefox and Safari, plus real iOS Safari and Android Chrome. After loading the required assets, repeat with network blocked. |
| **Timing and memory** | On documented reference phones, measure cold download, session creation, warm inference, preview rerender, and export separately. For the production model, begin with p95 ≤ 5 s cached depth analysis and p95 ≤ 200 ms 800 px drag preview after depth is available. Treat targets as proposed. Record memory and repeat import/export to check for tab reloads. |
| **Optical correctness** | Synthetic scene with measured near, focus and far planes. Check zero at focus, aperture scaling, increasing radius as inverse depth separates, near/far occlusion, alpha handling, and identical alignment across EXIF rotations, crop and export. |
| **Visual quality** | Compare against real paired phone and camera reference photos with documented framing and focus. Cover portraits, hair, glasses, plant edges, night lights, light sources near frame edges and reflective surfaces. Inspect before/after at 1:1 and with an independent film stock applied. |
| **Model swap** | Run the same fixture set through the Apache-licensed relative depth backend and a metric benchmark when permitted. Compare final defocus and edge quality as well as numerical depth. Expose distance controls only after metric calibration succeeds. |

## 5. Build sequence

1. Implement Lens mode with a synthetic depth fixture and a disk-aperture renderer in Rust/WASM. Test focus location and edge handling before introducing model error.
2. Integrate the licensed small depth model in a dedicated worker. Add tap-to-focus, one portrait preset, edge correction, a depth overlay and both framing modes.
3. Validate the phone latency and memory budgets, then ship the other primes, zoom controls, shaped highlight kernels and film integration.
4. Add metered focus distance or individually calibrated lens profiles after the benchmark and visual comparisons justify them.

## 6. Local verification, measured budgets and limitations

**Local-only setup.** After reviewing `web/public/depthpro2-license.txt`, run `npm run prepare:depth` only when the local research assets are absent. The script fetches Apple's pinned revision and `depthpro2-s` checkpoint, exports the single-image ONNX off-tree, and stages the model and ONNX Runtime under git-ignored `web/public/models` and `web/public/ort`; neither artifacts nor a deploy belong in the diff. Build with `npm run build`. The deterministic e2e fixtures cover aperture isolation, tile/overlay export and depth session races without the Apple model. The real-model e2e check is explicitly blocked and skipped when the local model manifest is absent; it never substitutes a mock. Unit, preset and e2e checks: `npm run test:rust`, `node --test tests/kit-validation.test.mjs`, `npm run test:e2e`.

**Hardware measured (desktop only).** Intel Core i5-7300U (2 cores / 4 threads, 2.60 GHz), 14 GiB RAM, Ubuntu 26.04 x86_64; Playwright 1.66.0 headless Chromium 160.0.8195.19; WASM SIMD, single ORT thread (`crossOriginIsolated` false), no GPU. This is not a phone or reference-device measurement.

**Local results (24 December 2026).**

- **Real Depth Pro 2 S inference:** real locally exported model + ORT WASM on the 1600×1200 sample ran once; analysis wall time was 5.4 s on the first local load and the worker reported 2.7 s inference. The e2e flow then switched kits, tapped focus, inspected Lens only and 1:1 detail, and exported a nonblank 1600×1200 PNG. This is a single local observation, not a p95.
- **Warm 800 px drag preview:** 24 drag preview frames on the 800×600 canvas after depth was ready measured **p95 478.5 ms** (median 436 ms, max 519.5 ms) from `PREVIEW` post to `FRAME` receipt, alternating Exposure slider input on the Rangefinder 35 Kit. This **exceeds the proposed 200 ms target** on the measured laptop; no phone claim is made.
- **Maximum expanded RGBA tile input:** with the 24 MP / 8192 px source cap, maximum short edge is 4898 px (square). The detail preview crop (560 px) plus the maximum margin gives the largest preview tile. With the authored 0.04 lens radius cap and maximum softness/bloom/halation supports, margin is 474 px: 1508×1508×4 = **9,096,256 B (8.67 MiB, 13.6% of the 64 MiB WASM cap)**. Using the sanitizer's 0.05 ceiling gives margin 523 px: 1606×1606×4 = **10,316,944 B (9.84 MiB, 15.4% of the cap)**. The untiled 1600×1600 settled fit preview sends 1600×1600×4 = **10,240,000 B (9.77 MiB, 15.3%)**, which exceeds the 0.04 detail tile. For exports, `exportSizeOptions` caps output at 12,000,000 px and 4096 px per side, so the maximum short edge is the 3464×3464 square: margin 339 px gives 1190×1190×4 = **5,664,400 B (5.40 MiB, 8.4% of the cap)** at 0.04, and margin 374 px gives 1260×1260×4 = **6,350,400 B (6.06 MiB, 9.5%)** at the 0.05 ceiling. All remain far below 64 MiB.

**Untested devices and limitations.** Firefox, desktop Safari, real iOS Safari and Android Chrome are untested; no phone cold download, memory, repeated import/export, or warm phone latency was measured. The local laptop misses the proposed 200 ms drag target and needs optimization before a phone release claim. Depth is relative, not metered; visual quality was checked on a procedural sample and synthetic fixtures, not paired phone/camera reference photos. Apple's model terms remain research-only and exclude commercial product development. No deploy was performed.
