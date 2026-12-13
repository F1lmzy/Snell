# Browser Film Camera Simulator

**Implementation specification · v1 · 13 December 2026**

## 1. Existing projects and product direction

The discovery pass covered GitHub, product documentation, Hacker News, Reddit, and photography forums. The search focused on browser film emulation, vintage camera filters, photo LUTs, grain and halation, and WebAssembly photo editors. The comparison is based on public documentation and author posts. Live rendering quality, mobile speed and source-to-export behavior were outside this research pass.

| Project | What already exists | Implication for this project |
| --- | --- | --- |
| Lumière | A browser darkroom built with Rust/WASM and WebGL2. Its README describes RAW development, film characteristic curves, modeled grain, printing, and scanned-negative development. | The closest technical precedent. Prioritize a shorter path for ordinary phone photos and a WASM renderer independent of graphics APIs. [GitHub](https://github.com/DatanoiseTV/lumiere) |
| Fujilab | A WebGL editor for Fujifilm looks and recipes. WASM decodes Fujifilm RAF files, while WebGL applies the looks. | WASM decoding already exists. Here, WASM owns the actual look and effects. [GitHub](https://github.com/MatthewGreenberg/fujilab) |
| GrainLab | An MIT-licensed browser editor with stock presets, grain, halation, split comparison, batch export, and IndexedDB persistence. | A close workflow benchmark. Stock presets and sliders alone give little reason to build a new editor. [GitHub](https://github.com/seamys/grainlab) |
| OldRoll Web | A browser editor offering disposable camera, film, digicam and other retro looks. Its Show HN thread includes feedback on an editor state where new settings were still pending. | Camera-style presets already exist. Fast feedback and clear preview state are product requirements. [Product](https://www.oldroll.io/) · [Show HN](https://news.ycombinator.com/item?id=50016840) |
| Negs | The author describes a browser port of Spektrafilm written in Rust and using WebGPU, with selectable film stocks and print papers. | Physical film simulation is already available. Treat spectral development and printing as a separate future project. [Show HN](https://news.ycombinator.com/item?id=50431764) · [Product](https://getnegs.com/) |
| Cineon | A browser editor whose documentation describes WebGPU effects, film LUTs, grain, halation, and full-resolution export. | A useful advanced-editor benchmark. WebGPU is optional for this project's core workflow. [Documentation](https://docs.cineon.app/docs) |
| filmsim | A free browser recipe simulator for JPEG, PNG and WebP with stock-inspired presets, local processing, and no account. | Local processing and easy import are baseline expectations in this category. [About](https://filmsim.app/about) |
| Kōra-Lab and Spektrafilm | A Reddit author post describes a free browser tool based on Spektrafilm. The original photography-forum write-up explains the spectral model. | Both discussions give context for evaluating film behavior. [Reddit](https://www.reddit.com/r/ColorGrading/comments/1yh5d4o/for_those_who_dont_know_spectral_film_post/) · [PIXLS.US](https://discuss.pixls.us/t/spectral-film-simulations-from-scratch/48209/) |

**Build decision.** Build a small, mobile-first editor where the user can choose a recognizable camera setup and then swap the film stock. The same Rust/WASM renderer powers preview and export on the supported desktop and phone browsers, including when WebGL and WebGPU are unavailable. The individual features have precedents. Test whether the combination makes it easier to find and export a convincing look on a phone.

## 2. Product and scope

A person opens the site, chooses a local photo, picks a look such as **Disposable Flash** or **Pocket 35**, compares it with the original, and saves a new image. The original file is read-only. The host serves the app, worker, WASM and preset assets. Image bytes, filenames and settings stay on the device. The workflow requires no account.

A recipe pairs a camera character profile with a film profile. Camera character controls spatial effects such as corner falloff and edge softness. Film controls color response, tone, grain and halation. The result approximates an aesthetic shaped by the camera setup, stock, lighting, processing and scanning. The tool starts from available pixels, so its effects are limited to the captured scene and tonal information.

| v1 scope | Later candidates |
| --- | --- |
| One photo at a time, local picker, desktop drag/drop, optional included sample | Batch processing, project library, video |
| Four camera recipes, five independently selectable film styles, three quick controls, five advanced overrides | Custom LUT and recipe import/export, a larger stock catalog |
| JPEG, PNG and still WebP input. JPEG and PNG output | HEIC, camera RAW, HDR, wide-gamut export, WebP export |
| Before/after, split view, reset, undo/redo, detail preview and local save | Crop, borders, date stamps, scratches |
| On-device processing after the page and required assets load | Offline reload via a versioned service worker, optional WebGPU acceleration |

## 3. User experience and functional requirements

| ID | Requirement | Acceptance |
| --- | --- | --- |
| F1 | Open a photo through a standard file picker or desktop drag/drop. Offer a licensed bundled sample through an explicit action. | A second valid import starts a fresh session. If import fails, keep the current edit. List supported formats beside the file picker. |
| F2 | Start with the unfiltered photo and no active recipe. A recipe applies its camera and stock defaults. Users can then swap the stock independently. | A swap keeps the camera and manual overrides. Mark the recipe as customized. Selecting a different recipe applies the new defaults in one undoable action. |
| F3 | Quick controls are Strength 0–100%, Exposure −2 to +2 EV, and Warmth −100 to +100. Advanced overrides are Grain, Halation, Bloom, Vignette and Softness, each 0–100. | Dragging a control creates one undo entry on commit. Each control displays its value and supports reset. |
| F4 | Desktop shows photo and controls side by side. Mobile shows the photo above a recipe strip, with an adjustments drawer and reachable Save action. | No horizontal page overflow at 360 CSS px. Recipe options show names and thumbnails. Scrolling the strip does not select a recipe. Touch targets are at least 44 × 44 CSS px. |
| F5 | Original toggle and split comparison share crop, orientation, scale and position. Detail view can render a 1:1 crop for judging texture. | Split position works by touch, pointer and keyboard. Zooming or changing comparison mode leaves the recipe settings intact. |
| F6 | Reset restores the current recipe defaults. Undo/redo applies to committed settings, resets and recipe selection. Keep up to 30 edits within one session. | Reset is undoable. A new edit after undo clears redo. Replacing or clearing an image clears history. |
| F7 | Export snapshots the latest settings. Offer JPEG or PNG, a size choice, and JPEG quality 60–100 with 92 as default. Show exact output dimensions first. | Commit pending slider input when Save is triggered. Prevent duplicate jobs. Report encoding failure and allow a retry. |
| F8 | Show import, preview update, export progress, completion and failure states. Keep the last complete preview visible during updates. | Stale work never replaces newer results. Clearing a photo cancels dependent work and releases image resources. Keyboard users can complete the workflow. |

Use a semantic file picker, canvas preview, native buttons or equivalent accessible controls, and a status region for meaningful state changes. Avoid announcing individual slider renders or thumbnails. Expose current value and range on the split control. Maintain predictable focus after file import, drawer dismissal and export.

## 4. Presets and visual calibration

### Camera recipes

The source links identify the camera type or hardware. The rendering choices define the app's interpretation of the look.

| Recipe | Reference and lighting | Default stock | Spatial character |
| --- | --- | --- | --- |
| Disposable Flash | QuickSnap-style disposable, with an example photographed under direct flash | Sunny 200 | Pronounced corner falloff and peripheral softness. A global tone treatment can suggest a snapshot. The preset does not relight faces. [Fujifilm QuickSnap specifications](https://quicksnap.fujifilm.com/en/spec.html) |
| Pocket 35 | Olympus μ-II-style compact, with daylight and indoor examples | Portrait 400 | Mild corner falloff, restrained edge softness and retained center detail. [Olympus μ-II announcement](https://olycojp.olympus-global.com/jp/news/1997a/nr970218mju2j.html) |
| Rangefinder Street | 35 mm rangefinder setup, with a lens and monochrome stock implied by the recipe | Street Mono 400 | Crisp center, subtle falloff and a high-contrast monochrome stock. [Leica M6 specifications](https://leica-camera.com/en-GB/photography/cameras/m/m6/technical-specification) |
| Night Compact | Original compact-camera setup with a tungsten-balanced stock and practical lights | Tungsten Night 800 | Mild lens bloom and softness. Highlight halation comes from the selected stock. |

### Film profiles

| Stock style | Look to tune | Reference |
| --- | --- | --- |
| Portrait 400 | Restrained saturation, soft highlight rolloff and fine grain. Keep changes in skin hue subtle. | [Kodak Portra 400](https://kodak.photosys.com/products/portra-400-4x5-in-10-sheets) |
| Sunny 200 | Warm daylight mids, clean color and fine-to-moderate grain. Protect neutral highlights from excessive yellow. | [Kodak Gold 200](https://www.kodak.com/en/still-film/product/consumer/gold-200-film/) |
| Vivid Slide 50 | Stronger contrast, more saturated greens and blues, and subdued grain. Keep tonal gradients smooth. | [Fujichrome Velvia 50](https://www.fujifilm.com/us/en/business/professional-photography/film/velvia-50) |
| Tungsten Night 800 | Cool shadow bias, red-orange halos around strong highlights and visible grain. | [CineStill 800T](https://cinestillfilm.com/blogs/news/cinestill-800t-in-your-toolbox) |
| Street Mono 400 | Channel-weighted grayscale with open midtones and visible achromatic grain. | [Ilford HP5 Plus technical sheet](https://www.ilfordphoto.com/amfile/file/download/file/1903/product/2252/) |

Keep camera profiles, stock profiles and recipe pairings in separate versioned JSON assets. All records contain an ID, revision, display name, defaults and provenance. A camera profile holds vignette, edge softness and bloom defaults. A stock holds a tone curve, color LUT or mono mixing weights, grain size and density response, and halation parameters. A recipe references a specific revision of each profile. CI checks references, asset hashes, finite numeric ranges, curve monotonicity and LUT dimensions. The runtime bounds-checks decoded preset data.

Represent each advanced override as an optional absolute value. An absent override follows the active camera or stock default. After a film swap an explicit override stays fixed and a default can change. Reset clears overrides and restores the canonical recipe pairing. Start new sessions at exposure 0 EV, warmth 0 and strength 100%. After a recipe is selected, the Original comparison bypasses the active rendering settings. It changes only the view. It never changes what Save will render. Before the first recipe selection, Save exports the normalized source.

Author and ship original curves, LUTs and thumbnails. Use owned or appropriately licensed digital/film pairs. Record stock, lens, lighting, processing, scanner and scan adjustments where known. Manufacturer references inform the look direction. Track rights for each third-party asset independently of any repository license. Use descriptive public preset names and keep hardware and stock references in credits and look documentation.

1. Assemble 24 tuning photos across skin tones, foliage, flash, neon, neutral gradients and mixed light. Use paired digital and film images when available.
2. Tune tone and color with spatial effects muted. Then tune grain on flat areas and skin, halation on isolated highlights, and camera effects on frame edges. Inspect both fitted and 1:1 views.
3. Set aside at least eight photos for evaluation. Two reviewers check hue shifts, clipping, halos on dim edges, repeated grain and crushed blacks. Save the approved fixture list with the profile revisions.

## 5. Architecture and runtime

~~~mermaid
flowchart TD
    A["Editor UI"] --> B["Render worker"]
    B --> C["Photo decode and normalization"]
    B --> D["Versioned presets"]
    C --> E["Rust WASM renderer"]
    D --> E
    E --> F["Preview bitmap"]
    E --> G["JPEG or PNG encoder"]
    F --> A
    G --> H["Local save"]
~~~

- **Frontend** uses Vite, TypeScript and React for one editor route. TypeScript owns the file dialog, settings and history, canvas presentation, capability checks and Blob download.
- **Render worker** is a browser module Worker. It owns the open File, decoded preview source, preset cache and active jobs. Browser bitmap decode and Canvas 2D IO run in the worker when its probe succeeds. If these APIs are unavailable there, use bounded main-thread Canvas 2D for decode or encode and transfer buffers. All look computation stays in worker WASM in both cases.
- **Engine** is a pure Rust library with a thin wasm-bindgen adapter targeting wasm32-unknown-unknown. Build scalar WASM and optional WASM SIMD from the same source. Detect SIMD through WebAssembly validation and fall back to scalar on failure. One worker owns one active render at a time. The single-threaded v1 works without cross-origin isolation. [WebAssembly validation](https://developer.mozilla.org/en-US/docs/WebAssembly/Reference/JavaScript_interface/validate_static) · [Cross-origin isolation](https://developer.mozilla.org/en-US/docs/Web/API/Window/crossOriginIsolated)
- **Hosting** uses a static HTTPS build. Cloudflare Pages is a suitable first host. The browser creates the render worker. Deployment needs no edge processing or image API. [Cloudflare Pages headers](https://developers.cloudflare.com/pages/configuration/headers/)

| Component | Suggested path |
| --- | --- |
| Editor, browser adapters and worker protocol | web/src/ |
| Filter kernels, color math and native tests | crates/film-core/ |
| WASM exports and working buffers | crates/film-wasm/ |
| Catalog, LUTs and provenance | presets/ |
| Build and generation scripts | scripts/ |
| Browser fixtures and acceptance tests | tests/e2e/ |

### Worker protocol

| Request and result | Required fields and behavior |
| --- | --- |
| OPEN → READY | requestId, imageId, file → oriented source dimensions and available preview size. Promote a new file only when its header and preview decode succeed. |
| PREVIEW → FRAME | requestId, imageId, settingsRevision, settings, outputWidth, outputHeight, crop → echoed IDs/revision, dimensions and transferable pixels or bitmap. Crop is absent for fit mode and uses oriented source coordinates for detail mode. |
| EXPORT → PROGRESS, EXPORTED | requestId, imageId, settingsRevision, settings, format, quality, outputWidth, outputHeight → phase and tile progress, then Blob, actual MIME type and dimensions. Export keeps its captured settings. |
| CANCEL / DISPOSE | Cancel a request or dispose an image session. Release request-specific buffers, bitmaps and canvas resources. |
| ERROR | Echo IDs. Return a stable code and recoverability. Map codes to UI copy, including UNSUPPORTED_FORMAT, ANIMATED_IMAGE, IMAGE_TOO_LARGE, DECODE_FAILED, OUT_OF_MEMORY, ENCODE_FAILED and WASM_UNAVAILABLE. |

Coalesce slider input to the latest queued revision. Yield between bounded tile batches so the worker receives cancellation. Discard stale previews and close their bitmaps. Queue the latest preview during export to avoid two full working sets. An export result remains valid for its own snapshot while the same image is open. If the worker crashes or a noninterruptible browser call has to be abandoned, discard the result and reinitialize once from the retained File and settings. Repeated export failures should expose a smaller size option.

The WASM adapter accepts top-down RGBA8 with straight alpha, checked dimensions and stride, a matching output descriptor, resolved settings, seed and tile origin. Make pixel coordinates and color domains explicit. Reuse scratch and validate integer offsets and allocation sizes. Batch calls per tile and reacquire typed-array views after WASM memory growth. Terminate the worker on clear or after replacing a session that reserved large WASM memory.

## 6. Image IO and rendering contract

### Import and export

- Sniff format from signatures and inspect bounded container headers before full decode. Accept still SDR JPEG, PNG and WebP. Reject APNG, animated WebP, malformed headers, out-of-range dimensions and unsupported files. Validate decoded dimensions against the header after orientation. Some phone pickers expose HEIC. Show a specific message to choose a supported format.
- Start with an input limit of 30 MiB compressed, 24 megapixels, and 8,192 pixels per side. Check all three before calling a decoder. Browser image APIs may allocate a full decoded source even when resize is requested. Sequence decode, render and encode so large surfaces overlap as little as possible. Treat a mobile decode or allocation failure as recoverable.
- Apply EXIF orientation once through the verified browser decode path. Draw into an sRGB Canvas 2D surface with browser profile conversion and pass straight-alpha sRGB RGBA8 to the engine. Assume sRGB for untagged inputs. Convert tagged wide-gamut images to SDR sRGB. Confirm behavior using ICC and orientation fixtures on each supported engine. [MDN bitmap decoding](https://developer.mozilla.org/en-US/docs/Web/API/Window/createImageBitmap)
- Keep aspect ratio. Give **Original size** when the oriented dimensions fit the export budget of 12 MP and 4,096 pixels per side. Give **Largest available** when they exceed it, and a **Web** option with a maximum 2,048-pixel long edge. Never upscale. Re-decode the File for export at source or target resolution, depending on capability and memory. Render to the chosen export scale from that decode. The interactive fit buffer is only a preview.
- Encode on a browser Canvas 2D surface. Verify the returned Blob MIME type, since unsupported encoder requests can produce PNG. PNG preserves alpha. For JPEG, composite onto white in linear light just before sRGB encoding. Re-encoding strips source EXIF, GPS, thumbnails and comments. ICC signaling remains encoder-owned and must match the sRGB contract. Use a generated filename like film-edit-pocket-35.jpg. Expose a ready-to-save link on mobile so the user can finish with a fresh gesture. [MDN canvas encoding](https://developer.mozilla.org/en-US/docs/Web/API/OffscreenCanvas/convertToBlob)

### Processing order

1. **Normalize and correct.** Decode sRGB code values to linear floats with the standard transfer function. Apply Exposure as a multiplier of 2 raised to EV and Warmth as bounded RGB gains. Preserve intermediate highlight headroom. This corrected image is the base for overall Strength. Before/after shows the normalized image before these corrections.
2. **Apply lens effects.** Use radial falloff for vignette. Interpolate the base with a locally blurred version using a smooth radial weight to soften edges. Compute radii using the full frame's shorter edge. Extract and blur a bright-region mask for neutral lens bloom.
3. **Compute film halation.** Build a soft-threshold luminance mask from the exposed, vignetted and softened image before adding bloom. Blur the mask and add a bounded red-orange contribution. The mono path uses an achromatic contribution and can default to zero. A dark flat field produces no halo.
4. **Apply stock response.** Color stocks compress luminance with a monotonic tone curve and rescale RGB by the resulting luminance ratio, with a guarded zero case. Encode to sRGB for the color LUT, sample with trilinear interpolation and decode back to linear. Use a 33³ RGB LUT with channel values in [0,1] and R fastest, then G, then B. Mono stocks compute a weighted sum of linear RGB, apply the mono tone curve and replicate to all channels.
5. **Generate grain.** Use a stable integer coordinate hash and a per-image random seed chosen at import. Anchor grain to the full image so it stays fixed across parameter changes, panning and tiling. Shape amplitude by luminance, with preset-specific shadow/midtone response and less visible grain in bright areas. Set grain size relative to a 3,000-pixel short edge. Use footprint-aware filtered sampling for downscaled previews. Mono grain is achromatic.
6. **Blend and encode.** Blend the processed result with the corrected base in linear RGB at the Strength setting. At 0%, Exposure and Warmth still apply. Clamp at the output boundary, apply the sRGB transfer function and quantize to RGBA8. Use alpha-weighted neighborhood filters to avoid bleed from transparent regions. Preserve alpha for PNG and zero the RGB of fully transparent output pixels. Neutral controls at zero Strength preserve visible normalized source pixels.

### Initial parameter bounds

Treat these as engineering defaults for the first working build. Calibrate the presets against the photo fixtures before release. Map each 0–100 control linearly to its range unless noted.

| Control or parameter | Initial range or formula |
| --- | --- |
| Vignette | Radius measured in units of half the shorter edge, starting at 0.55. Use a smooth ramp to 1.25 and maximum edge attenuation of 0.8 EV. |
| Softness | Radial blend from 0.55 to 1.25, using an alpha-weighted separable blur with sigma up to 0.0015 times the output short edge and finite support of three sigma. |
| Bloom | Neutral glow with gains up to 0.12. Use a smooth mask ramp from linear luminance 0.70 to 1.15, then blur at sigma 0.003 times the output short edge. |
| Halation | Use a soft mask from linear luminance 0.65 to 1.15, blur at sigma 0.005 times the short edge and add at most 0.18 times the blurred mask before the stock transform. Seed the RGB tint with a warm vector such as [1.0, 0.24, 0.07] in linear space. |
| Grain | Use characteristic cell sizes of 0.7–3.0 pixels on a 3,000-pixel short edge. The slider ranges from zero to the preset's calibrated maximum linear amplitude. Start with an amplitude cap of 0.04. |
| Warmth | Map −100 to +100 to −1 through +1. Multiply linear R by 2 raised to 0.25 times the setting and B by 2 raised to −0.25 times the setting, leaving G fixed. |

Skip effect stages when their strength is zero. Recompute the render scale and halo margins for each preview, detail crop or export.

### Preview, tiling and reproducibility

- Fit preview renders at up to 800 pixels on the long edge while dragging, then up to 1,600 pixels when settled, depending on viewport and device limits. Generate the four recipe thumbnails from a common 192-pixel source after the first frame. Original uses the same view transform as After. At detail scale, fetch the oriented source crop plus the kernel margin. Preview and export use the same shader-independent Rust kernels and coordinate system.
- Export uses 256- or 512-pixel tiles with overlapping input margins. Set the margin to the sum of the radii on the longest dependent chain of spatial filters. Use full-frame coordinates for vignette and grain, clamp sampling at the true image boundary, and write only each tile core into the final output surface. Derive scale-dependent radii from the full render size. Bound kernel support and avoid allocating full-frame float intermediates. Maintain a single output Canvas surface and verify its capacity at runtime before committing the render.
- A given engine revision, normalized input, output size and seed should yield the same appearance regardless of tiling. Guarantee exact alpha and a tolerance of one code value per RGB channel between scalar and SIMD or tiled and untiled output on fixed buffers. Native color conversion and encoding vary by browser. Compare raw pixels or decoded lossless output under specified tolerances.

## 7. Privacy, lifecycle and deployment

- Serve all executable and preset assets from the app origin. Use no third-party scripts, fonts or analytics. Once the app and required presets load, users can open, edit and save with networking disabled. Keep photos, filenames and recipe settings out of web storage and application logs. A session ends when the user clears the image or closes the page.
- Release File references, temporary canvases, bitmaps and Blob URLs on replacement and disposal. Keep the download URL alive for the user's save interaction. Cancel between tile batches. Discard any cancelled browser encoding result once the encoder returns.
- Serve WASM with application/wasm. Use CSP with same-origin scripts, workers and fetch requests, and allow WASM compilation with 'wasm-unsafe-eval' where enforced. Apply the policy to the route and the worker script response. Deploy atomically with content-hashed assets and retain the previous assets during rollout. [MDN streaming WASM](https://developer.mozilla.org/en-US/docs/WebAssembly/Reference/JavaScript_interface/instantiateStreaming_static) · [MDN script CSP](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/script-src)

## 8. Performance budgets and release verification

Measure on current stable Chrome and Firefox for desktop, Safari on macOS and iOS, and Chrome on Android. Use a real iPhone 13 or equivalent and a real midrange Android phone. Record hardware, browser version and fixture ID. Use the same typical 12 MP SDR JPEG, default recipe settings, at least 20 warm runs for latency percentiles and separate cold-load checks. Measure scalar and SIMD. Both must complete the editor workflow with WebGL and WebGPU disabled.

| Metric | Initial launch budget |
| --- | --- |
| Critical asset transfer | ≤ 1 MiB compressed for the shell, critical presets and one WASM build. Load the sample and noncritical assets separately. |
| First image | p95 ≤ 2 s from file selection to the first 800 px Original frame after app assets load. |
| First filtered frame | p95 ≤ 500 ms from the first recipe selection to its visible 800 px frame with a decoded preview already available. |
| Slider feedback | p95 ≤ 150 ms from the latest input in a coalesced batch to its visible drag preview at 800 px. If needed, lower the drag resolution on reference phones and record the actual cap. |
| Export | p95 ≤ 12 s for a 12 MP JPEG at default quality and ≤ 18 s for a 12 MP PNG on reference phones. |
| Working memory | Target ≤ 224 MiB of simultaneously live, app-owned decoded or working image surfaces and WASM scratch at 12 MP. Also measure browser memory where practical and test for tab termination. |
| Main thread | No renderer-attributed tasks over 50 ms on the standard worker path. Measure the Canvas IO fallback separately. |

A single 12 MP RGBA8 surface uses roughly 46 MiB. Budget decoded pixels, input and output surfaces, tile scratch and WASM reservations explicitly. Avoid staging separate full-size canvases for effects. Stress-test a 24 MP input, cancellation and repeated export. If reference devices miss the gates, reduce the effective export ceiling or drag resolution and show the resulting dimensions before export.

| Test area | Release acceptance |
| --- | --- |
| Rust unit and golden tests | Verify transfer functions, identity and known LUT samples, tone curve interpolation, mono channels, halo decay, zero-Strength visibility, transparent edges, repeatable grain and tile parity at several tile sizes. |
| Browser IO | Test all eight EXIF orientations, ICC-tagged Display P3 and untagged inputs, transparent PNG, still WebP, and malformed, oversized and animated inputs. Inspect output dimensions, MIME type, orientation, alpha, and stripped source metadata. |
| UX and cancellation | Test import, each recipe, stock swap with overrides, comparison, undo/redo and export. Check keyboard and mobile touch, real phone save, new input during preview, clear during export, and recovery from worker or encode failure. |
| Preview/export parity | Compare a 1:1 detail crop with the same section of a native-size export, holding seed and render scale fixed. Compare the fit preview with downsampled lossless output with grain disabled. Use matched image dimensions and a documented resize method. On smooth fixtures, require mean absolute RGB error ≤ 2 and p95 ≤ 5 code values on the same normalized source. Inspect hard edges separately for scaling differences. |
| Privacy and compatibility | Load the app and presets, block the network and complete the full edit flow. Assert that no request includes user bytes, filename or settings. Repeat with scalar WASM forced and graphics APIs disabled. |
| Visual acceptance | Both reviewers approve the eight holdout photos and a side-by-side recipe comparison. Confirm each default recipe is distinguishable in scenes suited to its use. |

## 9. Implementation order

| Milestone | Deliverable and exit condition |
| --- | --- |
| 1. Feasibility | Import an oriented JPEG and transparent PNG, apply a neutral pass and one LUT in scalar WASM inside a worker, compare and save. Run on real iOS and Android before committing to limits. Record timings, memory and Canvas support. |
| 2. Look engine | Implement tone, LUTs, film effects, seeded grain, tiling and profile schemas. Verify tile seams and tune two camera/stock pairs before expanding the catalog. |
| 3. Editor and presets | Deliver four camera recipes, five stock profiles, responsive controls, comparison, detail crop, undo/redo and export. Finish calibration and the holdout review. |
| 4. Release | Pass cross-browser, visual, privacy and performance gates. Deploy the static build, verify production WASM startup and headers, and publish asset credits. |
