import { useEffect, useRef } from 'react';

/**
 * Canvas presentation for fit/detail previews. Bitmaps live in refs (owned by
 * App); `paint` bumps to trigger redraw. Split draws After full-frame with
 * Original clipped to the left portion. Original-only draws the original.
 *
 * Pointer input: tap reports bitmap coords; with a paint mode active, drags
 * collect stroke points (bitmap coords) reported on release.
 */
export interface CompareDraw {
  after: ImageBitmap | null;
  original: ImageBitmap | null;
  depth: ImageBitmap | null;
  detail: boolean;
  split: boolean;
  splitPos: number; // 0..100
  mode: 'after' | 'original' | 'lens' | 'depth';
}

export function CompareCanvas(props: {
  draw: CompareDraw;
  paint: number;
  paintMode: 1 | 2 | null;
  focusableLabel: string;
  onTap?: (x: number, y: number) => void;
  onStroke?: (points: { x: number; y: number }[], mode: 1 | 2) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const stroke = useRef<{ x: number; y: number }[] | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const { after, original, depth, detail, split, splitPos, mode } = props.draw;
    const main = mode === 'original' ? original : mode === 'depth' ? depth : after;
    if (!main) return;
    canvas.width = main.width;
    canvas.height = main.height;
    const ctx = canvas.getContext('2d')!;
    if (mode === 'original' || !split || !original) {
      ctx.drawImage(main, 0, 0);
    } else {
      ctx.drawImage(after!, 0, 0);
      const x = Math.round((main.width * splitPos) / 100);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, x, main.height);
      ctx.clip();
      ctx.drawImage(original, 0, 0);
      ctx.restore();
      // Divider line.
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fillRect(x - 1, 0, 2, main.height);
    }
    void detail;
  }, [props.paint, props.draw]);

  const toBitmap = (e: React.PointerEvent) => {
    const canvas = ref.current!;
    const r = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width) * canvas.width,
      y: ((e.clientY - r.top) / r.height) * canvas.height,
    };
  };

  return (
    <canvas
      ref={ref}
      className={props.paintMode ? 'photo painting' : 'photo'}
      aria-label={props.focusableLabel}
      onPointerDown={(e) => {
        if (!props.paintMode || !ref.current) return;
        ref.current.setPointerCapture(e.pointerId);
        stroke.current = [toBitmap(e)];
      }}
      onPointerMove={(e) => {
        if (!props.paintMode || !stroke.current) return;
        const p = toBitmap(e);
        const last = stroke.current[stroke.current.length - 1];
        if (Math.hypot(p.x - last.x, p.y - last.y) > 2) stroke.current.push(p);
      }}
      onPointerUp={(e) => {
        if (!props.paintMode) {
          if (ref.current && props.onTap) {
            const p = toBitmap(e);
            props.onTap(p.x, p.y);
          }
          return;
        }
        const pts = stroke.current ?? [];
        stroke.current = null;
        if (pts.length <= 2) {
          // Treat as a tap (recenter or focus).
          if (props.onTap && ref.current) {
            const p = toBitmap(e);
            props.onTap(p.x, p.y);
          }
          return;
        }
        props.onStroke?.(pts, props.paintMode);
      }}
      onPointerCancel={() => {
        stroke.current = null;
      }}
    />
  );
}
