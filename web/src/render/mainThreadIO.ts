/** Main-thread Canvas 2D fallback for IO_REQUESTs from the render worker. */
import { decodeRegion, encodePixels } from './imageIO';
import type { FromWorker, ToWorker } from '../protocol';

export function attachMainThreadIO(worker: Worker) {
  const onMessage = async (ev: MessageEvent<FromWorker>) => {
    const msg = ev.data;
    if (msg.type !== 'IO_REQUEST') return;
    try {
      if (msg.op === 'decode') {
        const d = await decodeRegion(
          msg.file, msg.sx, msg.sy, msg.sw, msg.sh, msg.targetW, msg.targetH,
        );
        const reply: ToWorker = {
          type: 'IO_RESULT', ioId: msg.ioId, ok: true,
          pixels: d.data, width: d.width, height: d.height,
        };
        worker.postMessage(reply, [d.data.buffer as ArrayBuffer]);
      } else {
        const blob = await encodePixels(msg.pixels, msg.width, msg.height, msg.format, msg.quality);
        const reply: ToWorker = { type: 'IO_RESULT', ioId: msg.ioId, ok: true, blob };
        worker.postMessage(reply);
      }
    } catch (e) {
      const reply: ToWorker = {
        type: 'IO_RESULT', ioId: msg.ioId, ok: false,
        message: e instanceof Error ? e.message : String(e),
      };
      worker.postMessage(reply);
    }
  };
  worker.addEventListener('message', onMessage);
  return () => worker.removeEventListener('message', onMessage);
}
