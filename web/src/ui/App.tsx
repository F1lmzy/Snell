import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { catalog } from '../presets/catalog';
import {
  applyRecipe,
  computeFrame,
  defaultSettings,
  exportSizeOptions,
  isCustomized,
  resolveLensOnly,
  resolveSettings,
  type ResolveContext,
} from '../presets/resolve';
import type { EditorSettings, OverrideKey } from '../presets/types';
import { DepthClient } from '../depth/depthClient';
import { RenderError, type ImageInfo } from '../render/clientApi';
import { RenderClient } from '../render/renderClient';
import { CompareCanvas } from './components/compare';
import {
  AdvancedControls,
  ExportDialog,
  FrameNote,
  LensPanel,
  QuickControls,
  RecipeStrip,
  Section,
  StockRow,
  type ExportChoice,
} from './components/controls';
import { errorCopy } from './errors';
import { makeSampleFile } from './sample';
import {
  commitLens,
  commitOverride,
  commitQuick,
  commitRecipe,
  commitReset,
  commitStock,
  useEditorHistory,
} from './state';

const renderClient = new RenderClient();

type ViewMode = 'after' | 'original' | 'lens' | 'depth';

interface PreviewScope {
  session: ImageInfo;
  imageId: number;
  viewMode: ViewMode;
  detail: boolean;
  lensEnabled: boolean;
  depthAvailable: boolean;
  depthRun: number;
  maskRev: number;
}

function samePreviewScope(a: PreviewScope | null, b: PreviewScope): boolean {
  return (
    a !== null &&
    a.session === b.session &&
    a.imageId === b.imageId &&
    a.viewMode === b.viewMode &&
    a.detail === b.detail &&
    a.lensEnabled === b.lensEnabled &&
    a.depthAvailable === b.depthAvailable &&
    a.depthRun === b.depthRun &&
    a.maskRev === b.maskRev
  );
}

export default function App() {
  const history = useEditorHistory(isCustomized);
  const { settings, revision } = history;
  const [session, setSession] = useState<ImageInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [caps, setCaps] = useState<string | null>(null);
  const [announce, setAnnounce] = useState('No photo open. Choose a photo to begin.');
  const [error, setError] = useState<{ title: string; body: string } | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('after');
  const [split, setSplit] = useState(false);
  const [splitPos, setSplitPos] = useState(50);
  const [detail, setDetail] = useState(false);
  const [detailCenter, setDetailCenter] = useState<{ x: number; y: number } | null>(null);
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [dialogOpen, setDialogOpen] = useState(false);
  const [choice, setChoice] = useState<ExportChoice>({ format: 'image/jpeg', sizeId: 'original', quality: 92 });
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [download, setDownload] = useState<{ url: string; name: string; width: number; height: number; mime: string } | null>(null);
  const [depthAvailable, setDepthAvailable] = useState(false);
  const [paintMode, setPaintMode] = useState<1 | 2 | null>(null);
  const [maskRev, setMaskRev] = useState(0);
  const maskStore = useRef<{ w: number; h: number; px: Uint8Array } | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [depthProgress, setDepthProgress] = useState<string | null>(null);
  const [modelSizeMB, setModelSizeMB] = useState<number | null>(null);

  const afterRef = useRef<ImageBitmap | null>(null);
  const origRef = useRef<ImageBitmap | null>(null);
  const depthBmpRef = useRef<ImageBitmap | null>(null);
  const [paint, setPaint] = useState(0);
  const photoBox = useRef<HTMLDivElement>(null);
  const depthRef = useRef<DepthClient | null>(null);
  const depthRunRef = useRef(0);
  const tapSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const lensWasEnabled = useRef(settings.lens.enabled);
  const sessionRef = useRef<ImageInfo | null>(null);
  sessionRef.current = session;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const showError = useCallback((e: unknown) => {
    if (e instanceof RenderError && e.code === 'CANCELLED') return;
    const code = e instanceof RenderError ? e.code : 'INTERNAL';
    const copy = errorCopy(code);
    setError({ title: copy.title, body: e instanceof Error ? `${copy.body} (${e.message})`.trim() : copy.body });
    setAnnounce(`${copy.title}. ${copy.body}`);
  }, []);

  const cancelDepthWork = useCallback(() => {
    depthRunRef.current++;
    tapSeqRef.current++;
    previewSeqRef.current++;
    depthRef.current?.cancel();
    renderClient.clearDepth();
    renderClient.clearMask();
    maskStore.current = null;
    depthBmpRef.current?.close();
    depthBmpRef.current = null;
    setMaskRev((r) => r + 1);
    setDepthAvailable(false);
    setAnalyzing(false);
    setDepthProgress(null);
    setPaintMode(null);
    setViewMode((v) => (v === 'lens' || v === 'depth' ? 'after' : v));
  }, []);

  // Lens off via checkbox, undo/redo or reset: cancel work and forget the map.
  useEffect(() => {
    const was = lensWasEnabled.current;
    lensWasEnabled.current = settings.lens.enabled;
    if (was && !settings.lens.enabled) cancelDepthWork();
  }, [settings.lens.enabled, cancelDepthWork]);

  // Never leave a comparison mode that is no longer valid.
  useEffect(() => {
    if (viewMode === 'lens' && (!settings.lens.enabled || !depthAvailable)) setViewMode('after');
    else if (viewMode === 'depth' && !depthAvailable) setViewMode('after');
    if (paintMode !== null && (!settings.lens.enabled || !depthAvailable)) setPaintMode(null);
  }, [viewMode, settings.lens.enabled, depthAvailable, paintMode]);

  // Engine capabilities probe.
  useEffect(() => {
    renderClient.capabilities.then(
      (c) => setCaps(`WASM ${c.simd ? 'SIMD' : 'scalar'} · engine ${c.engineVersion}`),
      (e) => showError(e),
    );
    const off = renderClient.onRestart(() => {
      // Worker crashed: re-open the retained file into a fresh session.
      void (async () => {
        cancelDepthWork();
        setThumbs({});
        try {
          const info = await renderClient.reopenAfterCrash();
          if (info && sessionRef.current) {
            setSession(info);
            setAnnounce('Render worker restarted and the photo was reopened.');
          }
        } catch (e) {
          showError(e);
        }
      })();
    });
    return off;
  }, [showError, cancelDepthWork]);

  const ctx: ResolveContext = useMemo(
    () => ({
      sourceWidth: session?.width ?? 0,
      sourceHeight: session?.height ?? 0,
      focal35mm: session?.focal35mm ?? null,
      depthAvailable,
    }),
    [session, depthAvailable],
  );

  const frame = useMemo(
    () => (session ? computeFrame(settings, ctx) ?? { x: 0, y: 0, width: session.width, height: session.height } : null),
    [settings, session, ctx],
  );
  const frameRef = useRef({ x: 0, y: 0, width: 1, height: 1 });
  if (frame) frameRef.current = frame;

  const lastDepthOk = useRef(false);
  useEffect(() => {
    lastDepthOk.current = depthAvailable;
  }, [depthAvailable]);
  const splitRef = useRef(false);
  splitRef.current = split;

  const fitSizeFor = (
    fr: { width: number; height: number },
    purpose: 'drag' | 'settled',
  ) => {
    const el = photoBox.current;
    const dispLong = el ? Math.max(el.clientWidth, 400) : 800;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const longEdge = purpose === 'drag' ? 800 : Math.min(1600, Math.max(800, Math.round(dispLong * dpr)));
    const k = Math.min(1, longEdge / Math.max(fr.width, fr.height));
    return { w: Math.max(1, Math.round(fr.width * k)), h: Math.max(1, Math.round(fr.height * k)) };
  };

  const storeAfter = useCallback((bmp: ImageBitmap) => {
    afterRef.current?.close();
    afterRef.current = bmp;
    setPaint((p) => p + 1);
  }, []);

  const storeOrig = useCallback((bmp: ImageBitmap) => {
    origRef.current?.close();
    origRef.current = bmp;
    setPaint((p) => p + 1);
  }, []);

  const runPreview = useCallback(
    async (purpose: 'drag' | 'settled', st: EditorSettings, rev: number, vm: ViewMode, det: boolean, center: { x: number; y: number } | null) => {
      const sess = sessionRef.current;
      if (!sess) return;
      const sessionImageId = renderClient.imageId;
      const seq = ++previewSeqRef.current;
      const current = () =>
        previewSeqRef.current === seq && sessionRef.current === sess && renderClient.imageId === sessionImageId;
      const take = (bitmap: ImageBitmap) => {
        if (!current()) {
          bitmap.close();
          return false;
        }
        return true;
      };
      const c: ResolveContext = {
        sourceWidth: sess.width,
        sourceHeight: sess.height,
        focal35mm: sess.focal35mm,
        depthAvailable: false,
      };
      // depthAvailable is read from a ref to avoid stale closures.
      (c as { depthAvailable: boolean }).depthAvailable = depthRef.current !== null && lastDepthOk.current;
      const s = vm === 'lens' ? resolveLensOnly(st, c) : resolveSettings(st, c);
      const fr = computeFrame(st, c) ?? {
        x: 0, y: 0, width: sess.width, height: sess.height,
      };
      try {
        if (det) {
          const size = Math.min(560, fr.width, fr.height);
          const cx = Math.min(Math.max(center?.x ?? fr.width / 2, size / 2), fr.width - size / 2);
          const cy = Math.min(Math.max(center?.y ?? fr.height / 2, size / 2), fr.height - size / 2);
          const crop = { x: Math.round(cx - size / 2), y: Math.round(cy - size / 2), width: size, height: size };
          const modes = vm === 'original' ? (['original'] as const) : (['after'] as const);
          for (const m of modes) {
            const res = await renderClient.preview({
              settings: s, settingsRevision: rev,
              outputWidth: size, outputHeight: size, crop,
              mode: m === 'original' ? 'original' : 'after', purpose,
            });
            if (!res) return;
            if (!take(res.bitmap)) return;
            if (m === 'original') storeOrig(res.bitmap);
            else storeAfter(res.bitmap);
          }
        } else {
          const { w, h } = fitSizeFor(fr, purpose);
          const needOrig = vm === 'original' || splitRef.current;
          if (vm !== 'original') {
            const res = await renderClient.preview({
              settings: s, settingsRevision: rev, outputWidth: w, outputHeight: h,
              mode: 'after', purpose,
            });
            if (!res) return;
            if (!take(res.bitmap)) return;
            storeAfter(res.bitmap);
          }
          if (needOrig) {
            const res = await renderClient.preview({
              settings: s, settingsRevision: rev, outputWidth: w, outputHeight: h,
              mode: 'original', purpose,
            });
            if (!res) return;
            if (!take(res.bitmap)) return;
            storeOrig(res.bitmap);
          }
        }
      } catch (e) {
        if (current()) showError(e);
      }
    },
    [showError, storeAfter, storeOrig],
  );

  // Preview scheduling: immediate throttled drag + debounced settled.
  const dragAt = useRef(0);
  const previewScopeRef = useRef<PreviewScope | null>(null);
  useEffect(() => {
    if (!session) {
      if (previewScopeRef.current) {
        previewScopeRef.current = null;
        previewSeqRef.current++;
      }
      return;
    }
    let dead = false;
    const st = settings;
    const rev = revision;
    const vm: ViewMode =
      viewMode === 'lens' && (!settings.lens.enabled || !depthAvailable)
        ? 'after'
        : viewMode === 'depth' && (!depthAvailable || !settings.lens.enabled)
          ? 'after'
          : viewMode;
    const det = detail;
    const center = detailCenter;
    const scope: PreviewScope = {
      session,
      imageId: renderClient.imageId,
      viewMode: vm,
      detail: det,
      lensEnabled: settings.lens.enabled,
      depthAvailable,
      depthRun: depthRunRef.current,
      maskRev,
    };
    if (!samePreviewScope(previewScopeRef.current, scope)) {
      previewScopeRef.current = scope;
      // Scope changed (photo, mode, depth/mask/lens state): discard any in-flight
      // preview from the previous scope. Settings-only changes (live slider drag)
      // keep earlier previews valid until a newer runPreview supersedes them.
      previewSeqRef.current++;
    }
    const now = performance.now();
    let timer = 0;
    if (now - dragAt.current > 120) {
      dragAt.current = now;
      void runPreview('drag', st, rev, vm, det, center).then(() => {
        if (!dead) timer = window.setTimeout(() => void runPreview('settled', st, rev, vm, det, center), 220);
      });
    } else {
      timer = window.setTimeout(() => {
        if (!dead) void runPreview('settled', st, rev, vm, det, center);
      }, 200);
    }
    return () => {
      dead = true;
      window.clearTimeout(timer);
    };
  }, [settings, revision, session, viewMode, detail, detailCenter, depthAvailable, maskRev, runPreview]);

  /* ----- import ----- */

  const openFile = useCallback(
    async (file: File) => {
      setBusy(true);
      setError(null);
      setDownload(null);
      setAnnounce(`Opening ${file.name}…`);
      try {
        await renderClient.ensureWorker();
        const info = await renderClient.open(file);
        // Photo changed: cancel old depth work and drop its cached map.
        cancelDepthWork();
        setMaskRev(0);
        afterRef.current?.close();
        origRef.current?.close();
        afterRef.current = null;
        origRef.current = null;
        setSession(info);
        history.replaceAll(defaultSettings());
        setViewMode('after');
        setSplit(false);
        setDetail(false);
        setDetailCenter(null);
        setThumbs({});
        setAnnounce(`Opened ${file.name}, ${info.width} by ${info.height} pixels. No recipe selected.`);
      } catch (e) {
        showError(e);
      } finally {
        setBusy(false);
      }
    },
    [history, showError, cancelDepthWork],
  );

  const clearPhoto = useCallback(() => {
    afterRef.current?.close();
    origRef.current?.close();
    afterRef.current = origRef.current = null;
    if (download) URL.revokeObjectURL(download.url);
    setDownload(null);
    cancelDepthWork();
    renderClient.clear();
    depthRef.current = null;
    setSession(null);
    setViewMode('after');
    setThumbs({});
    setDialogOpen(false);
    setAnnounce('Photo cleared. Choose a photo to begin.');
  }, [download, cancelDepthWork]);

  /* ----- thumbnails (canonical recipe defaults, after first frame) ----- */

  useEffect(() => {
    if (!session || !afterRef.current || Object.keys(thumbs).length > 0) return;
    let dead = false;
    void (async () => {
      const c: ResolveContext = {
        sourceWidth: session.width, sourceHeight: session.height,
        focal35mm: session.focal35mm, depthAvailable: false,
      };
      const items = catalog.recipes.map((r) => {
        const base = defaultSettings();
        const s = applyRecipe({ ...base, lens: { ...base.lens, enabled: false } }, r.id);
        return { key: r.id, settings: resolveSettings(s, c) };
      });
      const urls: Record<string, string> = {};
      try {
        await renderClient.thumbnails(192, items, (key, bmp) => {
          if (dead) {
            bmp.close();
            return;
          }
          const cv = document.createElement('canvas');
          cv.width = bmp.width;
          cv.height = bmp.height;
          cv.getContext('2d')!.drawImage(bmp, 0, 0);
          urls[key] = cv.toDataURL('image/png');
          bmp.close();
          setThumbs({ ...urls });
        });
      } catch (e) {
        if (!dead) showError(e);
      }
    })();
    return () => {
      dead = true;
    };
  }, [session, paint, thumbs, showError]);

  /* ----- lens ----- */

  const getDepth = useCallback(() => {
    if (!depthRef.current) depthRef.current = new DepthClient(renderClient);
    return depthRef.current;
  }, []);

  const onAnalyze = useCallback(async () => {
    const sess = sessionRef.current;
    if (!sess) return;
    const imageId = renderClient.imageId;
    const run = ++depthRunRef.current;
    tapSeqRef.current++;
    const isCurrent = () =>
      depthRunRef.current === run &&
      sessionRef.current === sess &&
      renderClient.imageId === imageId &&
      settingsRef.current.lens.enabled;
    setAnalyzing(true);
    setDepthProgress('Preparing…');
    setError(null);
    depthBmpRef.current?.close();
    depthBmpRef.current = null;
    try {
      const d = getDepth();
      if (modelSizeMB === null) {
        try {
          const size = await d.modelSize();
          if (isCurrent()) setModelSizeMB(size / 1048576);
        } catch { /* size display is best-effort */ }
      }
      if (!isCurrent()) return;
      const { inferMs } = await d.analyze((p) => {
        if (!isCurrent()) return;
        if (p.phase === 'download') setDepthProgress(`Downloading depth model… ${p.loaded} / ${p.total} bytes`);
        else if (p.phase === 'init') setDepthProgress('Starting depth model…');
        else setDepthProgress('Analyzing depth…');
      });
      if (!isCurrent()) return;
      setDepthAvailable(true);
      setDepthProgress(null);
      setAnnounce(`Depth ready in ${(inferMs / 1000).toFixed(1)} seconds. Tap the photo to focus.`);
    } catch (e) {
      if (!isCurrent()) return;
      setDepthProgress(null);
      showError(e);
    } finally {
      if (depthRunRef.current === run) setAnalyzing(false);
    }
  }, [getDepth, modelSizeMB, showError]);

  const onLensToggle = useCallback(
    (on: boolean) => {
      commitLens(history, { enabled: on });
      if (!on) cancelDepthWork();
    },
    [history, cancelDepthWork],
  );

  const onTapPhoto = useCallback(
    async (x: number, y: number) => {
      if (!session || !frame || viewMode === 'depth') return;
      const tap = ++tapSeqRef.current;
      if (detail) {
        // Recenter the 1:1 crop.
        const bmp = afterRef.current ?? origRef.current;
        if (!bmp) return;
        const fx = (x / bmp.width) * frame.width;
        const fy = (y / bmp.height) * frame.height;
        setDetailCenter({ x: fx, y: fy });
        return;
      }
      if (!settings.lens.enabled || !depthAvailable) return;
      const bmp = afterRef.current;
      if (!bmp) return;
      const fx = (x / bmp.width) * frame.width;
      const fy = (y / bmp.height) * frame.height;
      const u = (frame.x + fx) / session.width;
      const v = (frame.y + fy) / session.height;
      const sess = session;
      const imageId = renderClient.imageId;
      const depthGen = depthRunRef.current;
      const current = () =>
        tapSeqRef.current === tap &&
        depthRunRef.current === depthGen &&
        sessionRef.current === sess &&
        renderClient.imageId === imageId &&
        settingsRef.current.lens.enabled &&
        lastDepthOk.current;
      try {
        const f = await renderClient.sampleDepth(u, v, 0.02);
        if (!current()) return;
        if (Number.isFinite(f)) {
          commitLens(history, { focus: Math.min(1, Math.max(0, f)) });
          setAnnounce('Focus updated.');
        } else {
          setAnnounce('No depth at that point. Try another spot.');
        }
      } catch (e) {
        if (current()) showError(e);
      }
    },
    [session, frame, detail, viewMode, settings.lens.enabled, depthAvailable, history, showError],
  );

  /* ----- lens correction brush ----- */

  const onStroke = useCallback((points: { x: number; y: number }[], mode: 1 | 2) => {
    const sess = sessionRef.current;
    const bmp = afterRef.current ?? origRef.current;
    if (!sess || !bmp || !points.length) return;
    let store = maskStore.current;
    if (!store) {
      const k = 256 / Math.max(sess.width, sess.height);
      const w = Math.max(1, Math.round(sess.width * k));
      const h = Math.max(1, Math.round(sess.height * k));
      store = { w, h, px: new Uint8Array(w * h) };
      maskStore.current = store;
    }
    // Bitmap covers the frame; map to full-source mask coords.
    const fr = frameRef.current;
    const R = 10;
    const st = store;
    const dab = (mx: number, my: number) => {
      for (let dy = -R; dy <= R; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          if (dx * dx + dy * dy > R * R) continue;
          const x = mx + dx;
          const y = my + dy;
          if (x < 0 || y < 0 || x >= st.w || y >= st.h) continue;
          const i = y * st.w + x;
          if (mode > st.px[i]) st.px[i] = mode;
        }
      }
    };
    for (const p of points) {
      const fx = (p.x / bmp.width) * fr.width;
      const fy = (p.y / bmp.height) * fr.height;
      dab(Math.round(((fr.x + fx) / sess.width) * st.w), Math.round(((fr.y + fy) / sess.height) * st.h));
    }
    renderClient.setMask(st.w, st.h, new Uint8Array(st.px));
    setMaskRev((r) => r + 1);
    setAnnounce(mode === 1 ? 'Protected area kept sharp.' : 'Marked area will blur.');
  }, []);

  const clearMask = useCallback(() => {
    maskStore.current = null;
    renderClient.clearMask();
    setMaskRev((r) => r + 1);
    setAnnounce('Lens correction cleared.');
  }, []);

  /* ----- depth-map preview ----- */

  useEffect(() => {
    if (viewMode !== 'depth' || !depthAvailable || depthBmpRef.current) return;
    let dead = false;
    const sess = session;
    const imageId = renderClient.imageId;
    const run = depthRunRef.current;
    void (async () => {
      const prev = getDepth().depthPreview();
      if (!prev || dead) return;
      const bmp = await createImageBitmap(new ImageData(prev.pixels, prev.width, prev.height));
      if (
        dead ||
        depthRunRef.current !== run ||
        !settingsRef.current.lens.enabled ||
        sessionRef.current !== sess ||
        renderClient.imageId !== imageId
      ) {
        bmp.close();
        return;
      }
      depthBmpRef.current?.close();
      depthBmpRef.current = bmp;
      setPaint((p) => p + 1);
    })();
    return () => {
      dead = true;
    };
  }, [viewMode, depthAvailable, paint, session, getDepth]);

  /* ----- export ----- */

  const sizes = useMemo(() => (frame ? exportSizeOptions(frame.width, frame.height) : []), [frame]);
  useEffect(() => {
    if (sizes.length && !sizes.some((s) => s.id === choice.sizeId)) {
      setChoice((c) => ({ ...c, sizeId: sizes[0].id }));
    }
  }, [sizes, choice.sizeId]);

  const doExport = useCallback(async () => {
    if (!session || !frame) return;
    const size = sizes.find((s) => s.id === choice.sizeId) ?? sizes[0];
    if (!size) return;
    setExporting(true);
    setExportError(null);
    setExportProgress('Rendering…');
    if (download) URL.revokeObjectURL(download.url);
    setDownload(null);
    try {
      const s = resolveSettings(settingsRef.current, ctx);
      const job = renderClient.export(
        {
          settings: s,
          settingsRevision: revision,
          format: choice.format,
          quality: choice.quality / 100,
          outputWidth: size.width,
          outputHeight: size.height,
        },
        (phase, done, total) =>
          setExportProgress(
            phase === 'render' ? `Rendering tile ${done} of ${total}…` : phase === 'encode' ? 'Encoding…' : 'Decoding…',
          ),
      );
      const res = await job.promise;
      const ext = res.mime === 'image/png' ? 'png' : 'jpg';
      const name = `film-edit-${settingsRef.current.recipeId ?? 'original'}.${ext}`;
      setDownload({ url: URL.createObjectURL(res.blob), name, width: res.width, height: res.height, mime: res.mime });
      setExportProgress(null);
      setAnnounce(`Exported ${res.width} by ${res.height} ${res.mime}. Use the Save link to download.`);
    } catch (e) {
      if (e instanceof RenderError && e.code === 'CANCELLED') {
        setExportProgress(null);
      } else {
        const copy = e instanceof RenderError ? errorCopy(e.code) : errorCopy('INTERNAL');
        setExportError(`${copy.title}. ${copy.body}`);
      }
    } finally {
      setExporting(false);
    }
  }, [session, frame, sizes, choice, ctx, revision, download]);

  /* ----- render ----- */

  // Getters read the refs when the canvas effect runs, so a pending paint can
  // never draw a bitmap that was already replaced and closed.
  const draw = useMemo(
    () => ({
      get after() { return afterRef.current; },
      get original() { return origRef.current; },
      get depth() { return depthBmpRef.current; },
      detail,
      split: split && !detail && viewMode !== 'depth',
      splitPos,
      mode: viewMode,
    }),
    [paint, detail, split, splitPos, viewMode],
  );

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1 title={caps ?? undefined}>Snell <span>Film Camera</span></h1>
        </div>
        <div className="row">
          {!session && <span className="privacy">On-device processing</span>}
          {session && (
            <>
              <button type="button" className="btn primary" onClick={() => setDialogOpen(true)}>
                Save
              </button>
              <button type="button" className="btn ghost" onClick={clearPhoto}>
                Clear
              </button>
            </>
          )}
        </div>
      </header>

      <p role="status" className="sr-only">
        {announce}
      </p>
      {error && (
        <div className="error-banner" role="alert">
          <strong>{error.title}</strong>
          {error.body && <span> {error.body}</span>}
          <button type="button" className="link" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {!session ? (
        <main className="empty">
          <figure aria-hidden="true">
            <img src="/ridgeline.jpg" alt="" />
            <figcaption>SNELL 400 <span>35 MM　 ▸ 01</span></figcaption>
          </figure>
          <div className="intro">
            <h2>Digital photos.<br /><em>Film character.</em></h2>
            <p>Pair a camera recipe with a film stock, then fine-tune the grain, color and focus. Your photos stay on this device.</p>
            <div className="row">
              <label className="btn primary file-label">
                Choose a photo
                <input
                  type="file"
                  className="sr-only"
                  accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                  disabled={busy}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void openFile(f);
                  }}
                />
              </label>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void makeSampleFile().then(openFile, showError)}
              >
                {busy ? 'Opening…' : 'Try a sample photo'}
              </button>
            </div>
            <p className="muted">JPEG, PNG or still WebP · Up to 30 MB / 24 MP</p>
          </div>
        </main>
      ) : (
        <main
          className="editor"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const f = e.dataTransfer.files?.[0];
            if (f) void openFile(f);
          }}
        >
          <div className="photo-col">
            <div className="photo-box" ref={photoBox}>
              <CompareCanvas
                draw={draw}
                paint={paint}
                paintMode={detail || viewMode === 'depth' ? null : paintMode}
                focusableLabel={viewMode === 'depth' ? 'Depth map' : viewMode === 'original' ? 'Original photo' : 'Filtered photo'}
                onTap={onTapPhoto}
                onStroke={onStroke}
              />
            </div>
            <div className="row wrap" role="group" aria-label="Comparison">
              {(['after', 'lens', 'depth', 'original'] as const).map((m) => {
                if (m === 'lens' && (!settings.lens.enabled || !depthAvailable)) return null;
                if (m === 'depth' && !depthAvailable) return null;
                return (
                  <button
                    key={m}
                    type="button"
                    className={viewMode === m ? 'chip active' : 'chip'}
                    aria-pressed={viewMode === m}
                    onClick={() => setViewMode(m)}
                  >
                    {m === 'after' ? 'After' : m === 'lens' ? 'Lens only' : m === 'depth' ? 'Depth map' : 'Original'}
                  </button>
                );
              })}
              <button
                type="button"
                className={split && !detail ? 'chip active' : 'chip'}
                aria-pressed={split && !detail}
                disabled={detail || viewMode === 'depth'}
                onClick={() => setSplit((v) => !v)}
              >
                Split
              </button>
              <label className="switch">
                <input type="checkbox" checked={detail} disabled={viewMode === 'depth'} onChange={(e) => setDetail(e.target.checked)} />
                <span>1:1 detail</span>
              </label>
            </div>
            {settings.lens.enabled && depthAvailable && !detail && (
              <div className="row" role="group" aria-label="Lens correction brush">
                <button
                  type="button"
                  className={paintMode === 1 ? 'chip active' : 'chip'}
                  aria-pressed={paintMode === 1}
                  onClick={() => setPaintMode((m) => (m === 1 ? null : 1))}
                >
                  Protect
                </button>
                <button
                  type="button"
                  className={paintMode === 2 ? 'chip active' : 'chip'}
                  aria-pressed={paintMode === 2}
                  onClick={() => setPaintMode((m) => (m === 2 ? null : 2))}
                >
                  Blur extra
                </button>
                <button type="button" className="link" onClick={clearMask}>
                  Clear correction
                </button>
              </div>
            )}
            {split && !detail && (
              <label className="slider">
                <span className="slider-head">
                  <span>Split position</span>
                  <span className="slider-val">{splitPos}%</span>
                </span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={splitPos}
                  aria-label="Split position"
                  onChange={(e) => setSplitPos(Number(e.target.value))}
                />
              </label>
            )}
            <p className="muted">
              {viewMode === 'depth'
                ? 'Depth map from a Depth Pro 2 S research derivative, on-device. Bright areas are nearer.'
                : `${frame ? `${frame.width}×${frame.height} in view` : ''} · tap photo to ${detail ? 'move the detail crop' : settings.lens.enabled && depthAvailable ? 'focus or move detail' : 'move the detail crop (enable it above)'}.`}
            </p>
          </div>

          <div className="side-col">
            <Section title="Camera recipe">
              <RecipeStrip activeId={settings.recipeId} thumbs={thumbs} onSelect={(id) => commitRecipe(history, id)} />
              {settings.recipeId && history.customized && <p className="muted">Customized — overrides differ from the recipe.</p>}
            </Section>

            <Section title="Film stock">
              <StockRow activeId={settings.stockId} disabled={!settings.recipeId} onSelect={(id) => commitStock(history, id)} />
              {!settings.recipeId && <p className="muted">Pick a recipe first, then swap the stock freely.</p>}
            </Section>

            <Section title="Adjustments">
              <QuickControls
                settings={settings}
                onLive={(p) => history.nudge((s) => ({ ...s, ...p }))}
                onCommit={(p) => commitQuick(history, p)}
              />
              <AdvancedControls
                settings={settings}
                onLive={(key, v) => history.nudge((s) => ({ ...s, overrides: { ...s.overrides, [key]: v } }))}
                onCommit={(key, v) => commitOverride(history, key, v)}
                onResetKey={(key) =>
                  history.commit((s) => {
                    const overrides: Partial<Record<OverrideKey, number>> = { ...s.overrides };
                    delete overrides[key];
                    return { ...s, overrides };
                  })
                }
              />
              <div className="row">
                <button type="button" className="btn ghost" disabled={!history.canUndo} onClick={history.undo}>
                  Undo
                </button>
                <button type="button" className="btn ghost" disabled={!history.canRedo} onClick={history.redo}>
                  Redo
                </button>
                <button type="button" className="btn ghost" disabled={!settings.recipeId} onClick={() => commitReset(history)}>
                  Reset
                </button>
              </div>
            </Section>

            <LensPanel
              settings={settings}
              depthAvailable={depthAvailable}
              analyzing={analyzing}
              progress={depthProgress}
              modelSizeMB={modelSizeMB}
              retainedNote={
                frame && settings.lens.enabled && settings.lens.framing === 'match' && session
                  ? `Match framing keeps ${frame.width}×${frame.height} px of ${session.width}×${session.height}.`
                  : null
              }
              onToggle={onLensToggle}
              onAnalyze={onAnalyze}
              onChange={(p) => history.nudge((s) => ({ ...s, lens: { ...s.lens, ...p } }))}
              onCommitLens={(p) => commitLens(history, p)}
            />
            {frame && settings.lens.enabled && settings.lens.framing === 'match' && (
              <FrameNote frame={computeFrame(settings, ctx)} source={{ width: session.width, height: session.height }} />
            )}
          </div>
        </main>
      )}

      {dialogOpen && session && (
        <ExportDialog
          sizes={sizes}
          choice={choice}
          running={exporting}
          progress={exportProgress}
          download={download}
          error={exportError}
          onChange={setChoice}
          onExport={() => void doExport()}
          onClose={() => setDialogOpen(false)}
        />
      )}
    </div>
  );
}
