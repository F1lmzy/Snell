import type { CSSProperties, ReactNode } from 'react';
import { catalog, findCamera } from '../../presets/catalog';
import {
  DEFAULT_VIRTUAL_NEAR_M,
  defaultValue,
  effectiveValue,
  equivalentFocal,
} from '../../presets/resolve';
import type { EditorSettings, OverrideKey, Rect } from '../../presets/types';

/* ---------- primitives ---------- */

export function Slider(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  display: string;
  hint?: string;
  disabled?: boolean;
  onLive: (v: number) => void;
  onCommit: (v: number) => void;
  onReset?: () => void;
}) {
  const { label, value, min, max, step = 1, display, hint, disabled, onLive, onCommit, onReset } = props;
  return (
    <label className="slider">
      <span className="slider-head">
        <span>{label}</span>
        <span className="slider-val" aria-live="off">{display}</span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onLive(Number(e.target.value))}
        onPointerUp={(e) => onCommit(Number((e.target as HTMLInputElement).value))}
        onTouchEnd={(e) => onCommit(Number((e.target as HTMLInputElement).value))}
        onBlur={(e) => onCommit(Number((e.target as HTMLInputElement).value))}
        onKeyUp={(e) => {
          if (e.key.startsWith('Arrow')) onCommit(Number((e.target as HTMLInputElement).value));
        }}
      />
      {(hint || onReset) && (
        <span className="slider-sub">
          {hint && <span className="muted">{hint}</span>}
          {onReset && (
            <button type="button" className="link" disabled={disabled} onClick={onReset}>
              Reset
            </button>
          )}
        </span>
      )}
    </label>
  );
}

/* ---------- recipes & stocks ---------- */

export function RecipeStrip(props: {
  activeId: string | null;
  thumbs: Record<string, string>;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="strip" role="group" aria-label="Camera recipes">
      {catalog.recipes.map((r) => (
        <button
          key={r.id}
          type="button"
          className={props.activeId === r.id ? 'thumb active' : 'thumb'}
          aria-pressed={props.activeId === r.id}
          onClick={() => props.onSelect(r.id)}
        >
          {props.thumbs[r.id] ? (
            <img src={props.thumbs[r.id]} alt="" width={96} height={96} />
          ) : (
            <span className="thumb-ph" aria-hidden="true" />
          )}
          <span className="thumb-name">{r.name}</span>
        </button>
      ))}
    </div>
  );
}

export function StockRow(props: {
  activeId: string | null;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="stockrow" role="group" aria-label="Film stocks">
      {catalog.stocks.map((s) => (
        <button
          key={s.id}
          type="button"
          className={props.activeId === s.id ? 'chip active' : 'chip'}
          aria-pressed={props.activeId === s.id}
          disabled={props.disabled}
          onClick={() => props.onSelect(s.id)}
        >
          {s.name}
        </button>
      ))}
    </div>
  );
}

/* ---------- quick + advanced controls ---------- */

export const OVERRIDE_META: { key: OverrideKey; label: string }[] = [
  { key: 'grain', label: 'Grain' },
  { key: 'halation', label: 'Halation' },
  { key: 'bloom', label: 'Bloom' },
  { key: 'vignette', label: 'Vignette' },
  { key: 'softness', label: 'Softness' },
];

export function QuickControls(props: {
  settings: EditorSettings;
  onLive: (patch: Partial<Pick<EditorSettings, 'exposureEv' | 'warmth' | 'strength'>>) => void;
  onCommit: (patch: Partial<Pick<EditorSettings, 'exposureEv' | 'warmth' | 'strength'>>) => void;
}) {
  const { settings, onLive, onCommit } = props;
  return (
    <div className="controls">
      <Slider
        label="Strength" value={Math.round(settings.strength)} min={0} max={100}
        display={`${Math.round(settings.strength)}%`}
        onLive={(v) => onLive({ strength: v })}
        onCommit={(v) => onCommit({ strength: v })}
      />
      <Slider
        label="Exposure" value={Number(settings.exposureEv.toFixed(2))} min={-2} max={2} step={0.05}
        display={`${settings.exposureEv > 0 ? '+' : ''}${settings.exposureEv.toFixed(2)} EV`}
        onLive={(v) => onLive({ exposureEv: v })}
        onCommit={(v) => onCommit({ exposureEv: v })}
      />
      <Slider
        label="Warmth" value={Math.round(settings.warmth)} min={-100} max={100}
        display={`${Math.round(settings.warmth)}`}
        onLive={(v) => onLive({ warmth: v })}
        onCommit={(v) => onCommit({ warmth: v })}
      />
    </div>
  );
}

export function AdvancedControls(props: {
  settings: EditorSettings;
  onLive: (key: OverrideKey, v: number) => void;
  onCommit: (key: OverrideKey, v: number) => void;
  onResetKey: (key: OverrideKey) => void;
}) {
  const { settings, onLive, onCommit, onResetKey } = props;
  return (
    <div className="controls">
      {OVERRIDE_META.map(({ key, label }) => {
        const eff = Math.round(effectiveValue(settings, key));
        const isDefault = settings.overrides[key] === undefined;
        return (
          <Slider
            key={key}
            label={label}
            value={eff}
            min={0}
            max={100}
            display={isDefault ? `${eff} (auto)` : `${eff}`}
            hint={isDefault ? `Auto ${Math.round(defaultValue(settings, key))}` : undefined}
            onLive={(v) => onLive(key, v)}
            onCommit={(v) => onCommit(key, v)}
            onReset={isDefault ? undefined : () => onResetKey(key)}
          />
        );
      })}
    </div>
  );
}

/* ---------- lens panel ---------- */

export function LensPanel(props: {
  settings: EditorSettings;
  depthAvailable: boolean;
  analyzing: boolean;
  progress: string | null;
  modelSizeMB: number | null;
  retainedNote: string | null;
  onToggle: (on: boolean) => void;
  onAnalyze: () => void;
  onChange: (patch: Partial<EditorSettings['lens']>) => void;
  onCommitLens: (patch: Partial<EditorSettings['lens']>) => void;
}) {
  const { settings, depthAvailable } = props;
  const lens = settings.lens;
  const profile = catalog.lenses.find((l) => l.id === lens.profileId) ?? catalog.lenses[0];
  const isZoom = profile.focalRangeMm[0] !== profile.focalRangeMm[1];
  const isPhysical = profile.optics === 'thinLens';
  const pairedLens = catalog.recipes.find((r) => r.id === settings.recipeId)?.lens;
  const gate = findCamera(settings.cameraId)?.gateMm;
  const formatLabel =
    gate && Math.abs(gate.width - profile.sensorWidthMm) < 1e-6
      ? `${gate.width}×${gate.height} mm`
      : `${profile.sensorWidthMm} mm sensor width`;
  const nearFloor = Math.max(profile.minFocusM, (lens.focalMm * 1.05) / 1000);
  const nearM = Math.max(lens.nearM ?? DEFAULT_VIRTUAL_NEAR_M, nearFloor);
  const virtualFocus =
    lens.focus === null
      ? 'tap the photo'
      : lens.focus <= 0.01 || nearM / lens.focus > 50
        ? '∞'
        : `${(nearM / lens.focus).toFixed(1)} m`;
  return (
    <section className="panel" aria-label="Lens simulation">
      <div className="row">
        <label className="switch">
          <input
            type="checkbox"
            checked={lens.enabled}
            onChange={(e) => props.onToggle(e.target.checked)}
          />
          <span>Lens blur</span>
        </label>
        {lens.enabled && (
          <span className={depthAvailable ? 'pill ok' : 'pill'}>
            {depthAvailable ? 'Depth ready' : props.analyzing ? 'Analyzing…' : 'No depth'}
          </span>
        )}
      </div>
      {pairedLens && pairedLens.id === lens.profileId && !lens.enabled && (
        <p className="muted">
          Kit lens paired. Turn on Lens blur → Analyze depth to simulate its optics.
        </p>
      )}
      {lens.enabled && (
        <>
          {!depthAvailable && (
            <div className="lens-setup">
              <p className="muted">
                {props.modelSizeMB !== null
                  ? `Depth model: ~${props.modelSizeMB.toFixed(0)} MB download (once, cached). Photos stay on this device.`
                  : 'Depth model size unknown until fetched.'}
              </p>
              <p className="muted">
                Depth Pro 2 S derivative: single-image ONNX, INT8 matrix weights, no focal-length estimator.
                {' '}<a href="/depthpro2-license.txt" target="_blank" rel="noreferrer">Research only</a>.
                {' '}Apple Machine Learning Research Model is licensed under the Apple Machine Learning Research Model License Agreement.
              </p>
              <button type="button" className="btn" disabled={props.analyzing} onClick={props.onAnalyze}>
                {props.analyzing ? 'Analyzing…' : 'Analyze depth'}
              </button>
              {props.progress && <p className="muted">{props.progress}</p>}
            </div>
          )}
          <label className="field">
            <span>Lens profile</span>
            <select
              value={lens.profileId}
              onChange={(e) => {
                const p = catalog.lenses.find((l) => l.id === e.target.value)!;
                props.onCommitLens({
                  profileId: p.id,
                  focalMm: Math.min(Math.max(lens.focalMm, p.focalRangeMm[0]), p.focalRangeMm[1]),
                  aperture: Math.min(Math.max(lens.aperture, p.apertureRange[0]), p.apertureRange[1]),
                });
              }}
            >
              {catalog.lenses.map((l) => (
                <option key={l.id} value={l.id}>{l.name}</option>
              ))}
            </select>
          </label>
          {isPhysical && (
            <p className="muted">
              {`Format: ${formatLabel} · Actual focal length: ${Math.round(lens.focalMm)} mm · f-number: f/${lens.aperture.toFixed(1)}`}
            </p>
          )}
          {isZoom && (
            <Slider
              label="Focal length"
              value={Math.round(lens.focalMm)}
              min={profile.focalRangeMm[0]}
              max={profile.focalRangeMm[1]}
              display={`≈${Math.round(equivalentFocal(profile, lens.focalMm))}mm equiv`}
              onLive={(v) => props.onChange({ focalMm: v })}
              onCommit={(v) => props.onCommitLens({ focalMm: v })}
            />
          )}
          <Slider
            label="Aperture"
            value={Number(lens.aperture.toFixed(1))}
            min={profile.apertureRange[0]}
            max={profile.apertureRange[1]}
            step={0.1}
            display={`f/${lens.aperture.toFixed(1)}`}
            hint="Exposure is held fixed while aperture changes"
            onLive={(v) => props.onChange({ aperture: v })}
            onCommit={(v) => props.onCommitLens({ aperture: v })}
          />
          {isPhysical && (
            <Slider
              label="Virtual nearest distance"
              value={Number(nearM.toFixed(2))}
              min={Number(nearFloor.toFixed(2))}
              max={10}
              step={0.05}
              display={`${Number(nearM.toFixed(2))} m`}
              hint="Scale for relative depth, not a measured distance"
              onLive={(v) => props.onChange({ nearM: v })}
              onCommit={(v) => props.onCommitLens({ nearM: v })}
            />
          )}
          <div className="row" role="group" aria-label="Framing">
            {(['keep', 'match'] as const).map((f) => (
              <button
                key={f}
                type="button"
                className={lens.framing === f ? 'chip active' : 'chip'}
                aria-pressed={lens.framing === f}
                onClick={() => props.onCommitLens({ framing: f })}
              >
                {f === 'keep' ? 'Keep framing' : 'Match framing'}
              </button>
            ))}
          </div>
          {props.retainedNote && <p className="muted">{props.retainedNote}</p>}
          <p className="muted">
            {isPhysical
              ? `Depth is relative, not measured metres. Tap the photo to focus. Virtual focus: ${virtualFocus}.`
              : 'Tap the photo to focus. Focus distance is a relative simulation.'}
          </p>
          <label className="switch">
            <input
              type="checkbox"
              checked={lens.overlay}
              onChange={(e) => props.onCommitLens({ overlay: e.target.checked })}
            />
            <span>Depth overlay (green = in focus)</span>
          </label>
        </>
      )}
    </section>
  );
}

/* ---------- export dialog ---------- */

export interface ExportChoice {
  format: 'image/jpeg' | 'image/png';
  sizeId: string;
  quality: number;
}

export function ExportDialog(props: {
  sizes: { id: string; label: string; width: number; height: number }[];
  choice: ExportChoice;
  running: boolean;
  progress: string | null;
  download: { url: string; name: string; width: number; height: number; mime: string } | null;
  error: string | null;
  onChange: (c: ExportChoice) => void;
  onExport: () => void;
  onClose: () => void;
}) {
  const { sizes, choice, running, progress, download, error, onChange, onExport, onClose } = props;
  const size = sizes.find((s) => s.id === choice.sizeId) ?? sizes[0];
  const wrap = (style?: CSSProperties) => style;
  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Export photo"
        onClick={(e) => e.stopPropagation()}
        style={wrap()}
      >
        <h2>Export</h2>
        <div className="row" role="radiogroup" aria-label="Format">
          {(['image/jpeg', 'image/png'] as const).map((f) => (
            <label key={f} className="radio">
              <input
                type="radio"
                name="format"
                checked={choice.format === f}
                onChange={() => onChange({ ...choice, format: f })}
              />
              <span>{f === 'image/jpeg' ? 'JPEG' : 'PNG'}</span>
            </label>
          ))}
        </div>
        <label className="field">
          <span>Size</span>
          <select value={choice.sizeId} onChange={(e) => onChange({ ...choice, sizeId: e.target.value })}>
            {sizes.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label} — {s.width}×{s.height}
              </option>
            ))}
          </select>
        </label>
        {size && (
          <p className="muted">
            Output: {size.width}×{size.height} px. Never upscaled.
          </p>
        )}
        {choice.format === 'image/jpeg' && (
          <Slider
            label="JPEG quality"
            value={choice.quality}
            min={60}
            max={100}
            display={`${choice.quality}`}
            onLive={(v) => onChange({ ...choice, quality: v })}
            onCommit={(v) => onChange({ ...choice, quality: v })}
          />
        )}
        {progress && <p className="muted">{progress}</p>}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="row">
          <button type="button" className="btn primary" disabled={running} onClick={onExport}>
            {running ? 'Exporting…' : 'Export'}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>
        {download && (
          <p>
            <a className="btn primary" href={download.url} download={download.name}>
              Save {download.name} ({download.width}×{download.height})
            </a>
          </p>
        )}
      </div>
    </div>
  );
}

/* ---------- misc ---------- */

export function FrameNote(props: { frame: Rect | null; source: { width: number; height: number } }) {
  const { frame, source } = props;
  if (!frame) return null;
  const kept = ((frame.width * frame.height) / (source.width * source.height)) * 100;
  return (
    <p className="muted">
      Match framing crops to {frame.width}×{frame.height} px ({kept.toFixed(1)}% of pixels kept). No upscaling.
    </p>
  );
}

export function Section(props: { title: string; children: ReactNode }) {
  return (
    <section className="panel" aria-label={props.title}>
      <h2>{props.title}</h2>
      {props.children}
    </section>
  );
}
