// Small worker pool. Each worker holds its own wasm instance (~few MB), and
// HEIC decoding is CPU-heavy, so two is a sane default for a thumbnail grid.
const SIZE = Math.min(2, Math.max(1, (navigator.hardwareConcurrency ?? 4) - 2));
interface Slot { w: Worker; busy: boolean }
const slots: Slot[] = [];
const waiting: (() => void)[] = [];
export interface Decoded { blob: Blob; w: number; h: number }
const pending = new Map<number, { res: (d: Decoded) => void; rej: (e: Error) => void; slot: Slot }>();
let nextId = 1;

function slotFor(): Promise<Slot> {
  const free = slots.find(s => !s.busy);
  if (free) { free.busy = true; return Promise.resolve(free); }
  if (slots.length < SIZE) {
    const w = new Worker(new URL("./heic.worker.ts", import.meta.url), { type: "module" });
    const slot: Slot = { w, busy: true };
    w.onmessage = e => {
      const p = pending.get(e.data.id); if (!p) return;
      pending.delete(e.data.id);
      p.slot.busy = false; waiting.shift()?.();
      e.data.error ? p.rej(new Error(e.data.error)) : p.res({ blob: e.data.blob, w: e.data.w, h: e.data.h });
    };
    slots.push(slot);
    return Promise.resolve(slot);
  }
  return new Promise(r => waiting.push(() => r(slotFor())));
}

/** Decode a HEIC/HEIF blob to JPEG. maxWidth shrinks it (for thumbnails). */
export async function heicToJpeg(src: Blob, maxWidth?: number): Promise<Decoded> {
  const buf = await src.arrayBuffer();
  const slot = await slotFor();
  const id = nextId++;
  return new Promise((res, rej) => {
    pending.set(id, { res, rej, slot });
    slot.w.postMessage({ id, buf, maxWidth }, [buf]);
  });
}
