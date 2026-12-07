// Optional, opt-in "smart" matching: a CLIP model runs in this browser (via
// transformers.js) to give every thumbnail an embedding. Similar embeddings mean
// the same scene even when the pixels differ (a step to the side, a different
// moment), and a text query can be embedded the same way to search by content.
// The model is downloaded once from Hugging Face and cached by the browser;
// photos never leave the computer.
const MODEL = "Xenova/clip-vit-base-patch32";

type T = typeof import("@huggingface/transformers");
let ready: Promise<{ tf: T; processor: any; tokenizer: any; vision: any; text: any }> | null = null;

/** Load the model (downloads it the first time). `onProgress` gets 0..1 of the download. */
export function loadModel(onProgress: (frac: number) => void) {
  return ready ??= (async () => {
    const tf = await import("@huggingface/transformers");
    tf.env.allowLocalModels = false;
    const files = new Map<string, [number, number]>();
    const progress_callback = (p: any) => {
      if (p.status !== "progress" || !p.total) return;
      files.set(p.file, [p.loaded, p.total]);
      let l = 0, t = 0; for (const [a, b] of files.values()) { l += a; t += b; }
      onProgress(l / t);
    };
    const opts = { dtype: "q8" as const, device: "wasm" as const, progress_callback };
    const [processor, tokenizer, vision, text] = await Promise.all([
      tf.AutoProcessor.from_pretrained(MODEL, { progress_callback }),
      tf.AutoTokenizer.from_pretrained(MODEL, { progress_callback }),
      tf.CLIPVisionModelWithProjection.from_pretrained(MODEL, opts),
      tf.CLIPTextModelWithProjection.from_pretrained(MODEL, opts),
    ]);
    return { tf, processor, tokenizer, vision, text };
  })().catch(e => { ready = null; throw e; });
}

const unit = (v: Float32Array) => { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return v.map(x => x / n); };

/** Unit-length embeddings for a batch of image URLs (thumbnails). */
export async function embedImages(urls: string[]): Promise<Float32Array[]> {
  const m = await ready!;
  const imgs = await Promise.all(urls.map(u => m.tf.RawImage.fromURL(u)));
  const { image_embeds } = await m.vision(await m.processor(imgs));
  const [n, d] = image_embeds.dims, data = image_embeds.data as Float32Array;
  return Array.from({ length: n }, (_, i) => unit(data.slice(i * d, (i + 1) * d)));
}

/** Unit-length embedding of a text query, comparable with the image embeddings. */
export async function embedText(q: string): Promise<Float32Array> {
  const m = await ready!;
  const inputs = m.tokenizer([`a photo of ${q}`], { padding: true, truncation: true });
  const { text_embeds } = await m.text(inputs);
  return unit(text_embeds.data as Float32Array);
}

export const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
