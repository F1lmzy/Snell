/**
 * Procedural sample photo (runtime-generated; no third-party asset).
 * A daylight-ish scene: sky gradient, sun glow, hills, foliage, a figure
 * and a neutral gray ramp for judging tone.
 */
export function paintSample(c: HTMLCanvasElement) {
  const width = c.width;
  const height = c.height;
  const ctx = c.getContext('2d')!;
  const sky = ctx.createLinearGradient(0, 0, 0, height * 0.62);
  sky.addColorStop(0, '#2f5d8a');
  sky.addColorStop(0.6, '#7ba7c7');
  sky.addColorStop(1, '#cfd9de');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height * 0.62);
  const sunX = width * 0.72;
  const sunY = height * 0.24;
  const glow = ctx.createRadialGradient(sunX, sunY, 4, sunX, sunY, width * 0.16);
  glow.addColorStop(0, 'rgba(255,250,235,1)');
  glow.addColorStop(0.12, 'rgba(255,244,214,1)');
  glow.addColorStop(1, 'rgba(255,244,214,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height * 0.62);
  ctx.fillStyle = '#5d7048';
  ctx.beginPath();
  ctx.moveTo(0, height * 0.62);
  ctx.quadraticCurveTo(width * 0.25, height * 0.44, width * 0.55, height * 0.6);
  ctx.quadraticCurveTo(width * 0.8, height * 0.7, width, height * 0.56);
  ctx.lineTo(width, height * 0.62);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#3d4c33';
  ctx.beginPath();
  ctx.moveTo(0, height * 0.62);
  ctx.quadraticCurveTo(width * 0.3, height * 0.58, width * 0.6, height * 0.66);
  ctx.quadraticCurveTo(width * 0.85, height * 0.72, width, height * 0.64);
  ctx.lineTo(width, height);
  ctx.lineTo(0, height);
  ctx.closePath();
  ctx.fill();
  let s = 1234567;
  const rnd = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  for (let i = 0; i < 260; i++) {
    const x = rnd() * width;
    const y = height * 0.6 + rnd() * height * 0.38;
    const r = 4 + rnd() * 16;
    const g = 60 + Math.floor(rnd() * 60);
    ctx.fillStyle = `rgba(${40 + Math.floor(rnd() * 40)},${g},${30 + Math.floor(rnd() * 30)},0.85)`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = '#8a5f4a';
  ctx.beginPath();
  ctx.arc(width * 0.32, height * 0.52, height * 0.045, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#31435c';
  ctx.fillRect(width * 0.285, height * 0.565, width * 0.07, height * 0.16);
  for (let i = 0; i < 12; i++) {
    const v = Math.round((i / 11) * 255);
    ctx.fillStyle = `rgb(${v},${v},${v})`;
    ctx.fillRect((width / 12) * i, height - height * 0.07, width / 12 + 1, height * 0.07);
  }
}

export async function makeSampleFile(): Promise<File> {
  const c = document.createElement('canvas');
  c.width = 1600;
  c.height = 1200;
  paintSample(c);
  const blob = await new Promise<Blob | null>((res) => c.toBlob(res, 'image/png'));
  if (!blob) throw new Error('sample encode failed');
  return new File([blob], 'sample-photo.png', { type: 'image/png' });
}
