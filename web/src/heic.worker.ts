// Decodes HEIC/HEIF off the main thread and returns a JPEG blob.
// @ts-ignore - libheif-js ships no types
import libheif from "libheif-js/wasm-bundle";

const decoder = new libheif.HeifDecoder();

self.onmessage = async (ev: MessageEvent<{ id: number; buf: ArrayBuffer; maxWidth?: number }>) => {
  const { id, buf, maxWidth } = ev.data;
  try {
    const images = decoder.decode(new Uint8Array(buf));
    if (!images?.length) throw new Error("no HEIF image found");
    const img = images[0];
    const w: number = img.get_width(), h: number = img.get_height();
    const data = new ImageData(w, h);
    await new Promise<void>((res, rej) =>
      img.display(data, (d: unknown) => (d ? res() : rej(new Error("HEIF decode failed")))));
    img.free?.();

    let canvas = new OffscreenCanvas(w, h);
    canvas.getContext("2d")!.putImageData(data, 0, 0);
    if (maxWidth && w > maxWidth) {
      const s = maxWidth / w, small = new OffscreenCanvas(maxWidth, Math.round(h * s));
      small.getContext("2d")!.drawImage(canvas, 0, 0, small.width, small.height);
      canvas = small;
    }
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    (self as unknown as Worker).postMessage({ id, blob, w, h });
  } catch (e) {
    (self as unknown as Worker).postMessage({ id, error: e instanceof Error ? e.message : String(e) });
  }
};
