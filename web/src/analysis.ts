import { readBlob, type Photo, type Sig } from "./takeout";
import { heicToJpeg } from "./heic";
import { getRecord, putRecord, type Record_ } from "./cache";

/** Everything the review UI needs about one photo, from a single decode. */
export interface Analysis {
  url: string;          // thumbnail object URL
  sig: Sig;             // duplicate-detection signature
  w: number; h: number; // original dimensions, as displayed (EXIF orientation applied)
  blur: number;         // variance of edge response — low = soft (Pillow FIND_EDGES variance)
  mean: number;         // mean luminance — low = dark
  std: number;          // luminance stdev — low = flat / document
  screenshot: boolean;
  video?: boolean;
  duration?: number;    // seconds, videos only
}

export const isHeic = (p: Photo) => /\.(heic|heif)$/i.test(p.name);
const SHOT_HINTS = ["screenshot", "screen shot", "screen_shot", "capture"];

const cache = new Map<Photo, Promise<Analysis | null>>();
let active = 0; const waiting: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= 4) await new Promise<void>(r => waiting.push(r));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}

function gray(bmp: ImageBitmap, w: number, h: number): Uint8Array {
  const c = new OffscreenCanvas(w, h), ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data, out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++)
    out[i] = Math.round(0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]);
  return out;
}

function dhash(g: Uint8Array): Uint8Array {
  const out = new Uint8Array(8);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++)
    if (g[y * 9 + x + 1] > g[y * 9 + x]) { const bit = y * 8 + x; out[bit >> 3] |= 0x80 >> (bit & 7); }
  return out;
}

/** blur/mean/std on a 256x256 gray copy, matching Pillow's FIND_EDGES kernel, clipped. */
function signals(g: Uint8Array) {
  const N = 256;
  let sum = 0, sq = 0;
  for (const v of g) { sum += v; sq += v * v; }
  const mean = sum / g.length, std = Math.sqrt(Math.max(0, sq / g.length - mean * mean));
  let es = 0, esq = 0, n = 0;
  for (let y = 1; y < N - 1; y++) for (let x = 1; x < N - 1; x++) {
    const i = y * N + x;
    let e = 8 * g[i] - g[i - N - 1] - g[i - N] - g[i - N + 1] - g[i - 1] - g[i + 1] - g[i + N - 1] - g[i + N] - g[i + N + 1];
    e = e < 0 ? 0 : e > 255 ? 255 : e;
    es += e; esq += e * e; n++;
  }
  const em = es / n;
  return { mean, std, blur: esq / n - em * em };
}

/** Original pixel dimensions from a JPEG SOF or PNG IHDR header, without decoding. */
async function headerDims(blob: Blob): Promise<[number, number] | null> {
  const b = new Uint8Array(await blob.slice(0, 262144).arrayBuffer());
  if (b[0] === 0x89 && b[1] === 0x50) {               // PNG
    const v = new DataView(b.buffer); return [v.getUint32(16), v.getUint32(20)];
  }
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;    // not JPEG
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
      return [(b[i + 7] << 8) | b[i + 8], (b[i + 5] << 8) | b[i + 6]];
    i += 2 + len;
  }
  return null;
}

/**
 * A duplicate signature for a video, from its stored poster frame. Not stored:
 * it's cheap, and older records have none. Skips videos the browser couldn't
 * open (they share one placeholder image, which must never "match").
 */
export async function videoSig(a: Analysis): Promise<Sig | null> {
  if (!a.video || !a.w || !a.duration) return null;
  try {
    const bmp = await createImageBitmap(await (await fetch(a.url)).blob());
    const sig = { hash: dhash(gray(bmp, 9, 8)), gray: gray(bmp, 64, 64) };
    bmp.close();
    return sig;
  } catch { return null; }
}

/** Rebuild an Analysis from a stored record (no decoding). */
export function fromRecord(p: Photo, r: Record_): Analysis {
  const sig = { hash: r.hash, gray: r.gray };
  if (!r.video) p.sig = sig;      // videos never join duplicate groups
  return { url: URL.createObjectURL(r.thumb), sig, w: r.w, h: r.h, blur: r.blur,
           mean: r.mean, std: r.std, screenshot: r.screenshot, video: r.video, duration: r.duration };
}

// ---- videos -------------------------------------------------------------------
// One at a time: a video is read out of the zip whole, and can be hundreds of MB.
let videoBusy: Promise<unknown> = Promise.resolve();
function oneVideoAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const run = videoBusy.then(fn, fn);
  videoBusy = run.catch(() => {});
  return run;
}

function once(el: HTMLMediaElement, ev: string, ms = 20000): Promise<void> {
  return new Promise((res, rej) => {
    const t = setTimeout(() => { cleanup(); rej(new Error(`${ev} timed out`)); }, ms);
    const ok = () => { cleanup(); res(); }, bad = () => { cleanup(); rej(new Error("cannot decode")); };
    const cleanup = () => { clearTimeout(t); el.removeEventListener(ev, ok); el.removeEventListener("error", bad); };
    el.addEventListener(ev, ok); el.addEventListener("error", bad);
  });
}

/** A neutral tile for videos the browser cannot decode (e.g. some HEVC files). */
async function placeholderThumb(): Promise<Blob> {
  const c = new OffscreenCanvas(320, 240), g = c.getContext("2d")!;
  g.fillStyle = "#1d222a"; g.fillRect(0, 0, 320, 240);
  g.fillStyle = "#8b95a3"; g.font = "64px sans-serif"; g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText("▶", 160, 120);
  return c.convertToBlob({ type: "image/jpeg", quality: 0.8 });
}

async function analyzeVideo(p: Photo, archiveId: string): Promise<Analysis> {
  return oneVideoAtATime(async () => {
    const src = URL.createObjectURL(await readBlob(p));
    const v = document.createElement("video");
    v.muted = true; v.preload = "auto"; v.src = src;
    let w = 0, h = 0, duration = 0, thumb: Blob;
    try {
      await once(v, "loadedmetadata");
      w = v.videoWidth; h = v.videoHeight; duration = Number.isFinite(v.duration) ? v.duration : 0;
      v.currentTime = Math.min(1, duration / 10);       // skip a black first frame
      await once(v, "seeked");
      const bmp = await createImageBitmap(v, { resizeWidth: 320, resizeQuality: "medium" });
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      c.getContext("2d")!.drawImage(bmp, 0, 0); bmp.close();
      thumb = await c.convertToBlob({ type: "image/jpeg", quality: 0.8 });
    } catch {
      thumb = await placeholderThumb();
    } finally {
      v.removeAttribute("src"); v.load(); URL.revokeObjectURL(src);
    }
    const empty = new Uint8Array(0);
    const rec = { w, h, blur: Infinity, mean: 128, std: 64, screenshot: false,
                  hash: empty, gray: empty, thumb, video: true, duration };
    await putRecord(archiveId, p.key, rec);
    return fromRecord(p, rec);
  });
}

/** Analyze one photo, reusing a stored result so an interrupted run resumes. */
export function analyze(p: Photo, archiveId: string): Promise<Analysis | null> {
  let hit = cache.get(p);
  if (!hit && p.video) {
    // Videos have their own one-at-a-time queue, so they never hold up photos.
    hit = (async () => {
      try {
        const stored = await getRecord(archiveId, p.key);
        return stored ? fromRecord(p, stored) : await analyzeVideo(p, archiveId);
      } catch { return null; }
    })();
    cache.set(p, hit);
  }
  if (!hit) {
    hit = slot(async () => {
      try {
        const stored = await getRecord(archiveId, p.key);
        if (stored) return fromRecord(p, stored);
        const raw = await readBlob(p);
        let bmp: ImageBitmap, dims: [number, number] | null;
        if (isHeic(p)) {
          const d = await heicToJpeg(raw, 320);
          bmp = await createImageBitmap(d.blob); dims = [d.w, d.h];
        } else {
          dims = await headerDims(raw);
          bmp = await createImageBitmap(raw, { resizeWidth: 320, resizeQuality: "medium" });
        }
        let [w, h] = dims ?? [bmp.width, bmp.height];
        // EXIF rotation is applied to the bitmap; make the reported size agree.
        if ((w > h) !== (bmp.width > bmp.height) && w !== h) [w, h] = [h, w];

        const c = new OffscreenCanvas(bmp.width, bmp.height);
        c.getContext("2d")!.drawImage(bmp, 0, 0);
        const thumb = await c.convertToBlob({ type: "image/jpeg", quality: 0.8 });
        const url = URL.createObjectURL(thumb);
        const sig = { hash: dhash(gray(bmp, 9, 8)), gray: gray(bmp, 64, 64) };
        const s = signals(gray(bmp, 256, 256));
        bmp.close();
        p.sig = sig;

        const base = p.name.toLowerCase();
        let screenshot = SHOT_HINTS.some(k => base.includes(k));
        if (!screenshot && base.endsWith(".png")) {
          const ar = Math.max(w, h) / Math.min(w, h);
          screenshot = ar >= 1.7 && ar <= 2.4;
        }
        await putRecord(archiveId, p.key, { w, h, ...s, screenshot, hash: sig.hash, gray: sig.gray, thumb });
        return { url, sig, w, h, ...s, screenshot };
      } catch { return null; }
    });
    cache.set(p, hit);
  }
  return hit;
}

/** Full-size image for the lightbox (HEIC converted to JPEG). */
export async function fullImage(p: Photo): Promise<Blob> {
  const raw = await readBlob(p);
  return isHeic(p) ? (await heicToJpeg(raw)).blob : raw;
}
