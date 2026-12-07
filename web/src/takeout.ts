import * as zip from "@zip.js/zip.js";

export interface Photo {
  zipName: string;
  path: string;
  name: string;
  size: number;
  crc: number;
  year: string;        // "Photos from YYYY" folder, else "Other"
  album: string;
  artifact: boolean;   // byte-identical to an earlier entry => album-export copy
  entry?: zip.FileEntry;  // absent for a restored session until the zip is reopened
  video: boolean;
  key: string;         // crc:size — identity of one distinct photo
  ts?: number;         // photoTakenTime (unix seconds) from the JSON sidecar
  url?: string;        // this item's own page on photos.google.com, from the sidecar
  meta?: Meta;         // more from the sidecar (see Meta)
  sig?: Sig;           // perceptual signature, filled in by analysis
}

/**
 * What Google's JSON sidecar says about an item beyond its date and link.
 * origin: "phone" (Google Photos app backup), "app" (a third-party app such as
 * Meta's), "drive" (Drive sync), "creation" (an animation/collage Google made),
 * "web" (uploaded in a browser).
 */
export interface Meta {
  fav?: true; archived?: true; people?: string[]; lat?: number; lng?: number;
  views?: number; origin?: "phone" | "app" | "drive" | "creation" | "web"; app?: string; device?: string;
}
/** Bump when readDates learns to read more, so stored sessions get re-read. */
export const META_VERSION = 1;

/** Perceptual signature: 64-bit dhash plus a 64x64 greyscale map. */
export interface Sig { hash: Uint8Array; grey: Uint8Array }

const IMG = /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?)$/i;
const VID = /\.(mp4|mov|m4v|avi|mkv|3gp|mpe?g|webm)$/i;

export interface ScanResult {
  photos: Photo[];
  sidecars: number;
  otherFiles: number;
  sidecarEntries: Map<string, zip.FileEntry>;   // media path -> its JSON sidecar
}

/**
 * Reads only each zip's central directory (a few MB even for a 22 GB archive),
 * so scanning is fast and uses almost no memory. CRC32 + size comes free from
 * the directory, which lets us spot Takeout's per-album duplicate files without
 * decompressing a single image.
 */
export async function scan(files: File[], onProgress: (m: string) => void): Promise<ScanResult> {
  const photos: Photo[] = [];
  const seen = new Set<string>();
  let sidecars = 0, otherFiles = 0;
  const sidecarEntries = new Map<string, zip.FileEntry>();

  for (const file of files) {
    onProgress(`Reading index of ${file.name}…`);
    const reader = new zip.ZipReader(new zip.BlobReader(file));
    const entries = await reader.getEntries();
    for (const e of entries) {
      if (e.directory) continue;
      if (e.filename.toLowerCase().endsWith(".json")) {
        sidecars++;
        sidecarEntries.set(sidecarTarget(e.filename), e as zip.FileEntry);
        continue;
      }
      if (!IMG.test(e.filename) && !VID.test(e.filename)) { otherFiles++; continue; }
      const parts = e.filename.split("/");
      const album = parts.length >= 2 ? parts[parts.length - 2] : "";
      const m = album.match(/(\d{4})$/);
      const crc = e.signature ?? 0;
      const key = `${crc}:${e.uncompressedSize}`;
      const artifact = seen.has(key);
      seen.add(key);
      photos.push({
        zipName: file.name, path: e.filename, name: parts[parts.length - 1],
        size: e.uncompressedSize, crc, album,
        year: /^Photos from \d{4}$/.test(album) && m ? m[1] : "Other",
        artifact, entry: e as zip.FileEntry, key, video: VID.test(e.filename),
      });
    }
    // Keep the reader open: entries are read lazily later.
  }
  return { photos, sidecars, otherFiles, sidecarEntries };
}

/**
 * The media path a sidecar describes. "IMG.jpg.json",
 * "IMG.jpg.supplemental-metadata.json" and Takeout's truncated
 * "IMG.jpg.supplemental-metad.json" all describe IMG.jpg; for a name Takeout
 * de-duplicated, "IMG.jpg.supplemental-metadata(2).json" describes IMG(2).jpg.
 */
export function sidecarTarget(name: string): string {
  const m = name.match(/^(.*?)(?:\.supp[a-z-]*)?(\(\d+\))?\.json$/i)!;
  let base = m[1];
  const n = m[2];
  if (n) {
    const dot = base.lastIndexOf(".");
    base = dot > base.lastIndexOf("/") ? base.slice(0, dot) + n + base.slice(dot) : base + n;
  }
  return base;
}

export function mimeFor(name: string): string {
  const ext = name.split(".").pop()!.toLowerCase();
  return ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
    webp: "image/webp", heic: "image/heic", heif: "image/heif", avif: "image/avif",
    bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff",
    mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", "3gp": "video/3gpp",
    mkv: "video/x-matroska", avi: "video/x-msvideo", mpg: "video/mpeg", mpeg: "video/mpeg" } as Record<string, string>)[ext] ?? "application/octet-stream";
}

export async function readBlob(p: Photo): Promise<Blob> {
  if (!p.entry) throw new Error("archive not open");
  return p.entry.getData!(new zip.BlobWriter(mimeFor(p.name)));
}

/** Point restored photos back at their entries in a reopened archive. */
export async function attachEntries(photos: Photo[], files: File[]) {
  const fresh = await scan(files, () => {});
  const byPath = new Map(fresh.photos.map(p => [`${p.zipName}/${p.path}`, p.entry]));
  for (const p of photos) p.entry = byPath.get(`${p.zipName}/${p.path}`);
  return fresh.sidecarEntries;
}

/**
 * Fill in Photo.ts and Photo.url from the JSON sidecars. Bounded concurrency;
 * tiny reads. The url is the item's own page in Google Photos — the only way
 * to reach a specific item there, since Google offers no delete API.
 */
export async function readDates(photos: Photo[], sidecars: Map<string, zip.FileEntry>,
                                onProgress: (done: number, total: number) => void) {
  // Some files are part of another file's Google Photos item and have no sidecar
  // of their own: an "-edited" copy belongs to its original, and a Live Photo's
  // IMG_1234.MP4 belongs to IMG_1234.HEIC.
  const stem = (path: string) => path.replace(/\.[^./]+$/, "");
  const byStem = new Map<string, zip.FileEntry>();
  for (const [path, e] of sidecars) if (!byStem.has(stem(path))) byStem.set(stem(path), e);
  const sidecarOf = (p: Photo) => sidecars.get(p.path)
    ?? sidecars.get(p.path.replace(/-edited(\.[^./]+)$/i, "$1"))
    ?? byStem.get(stem(p.path));
  const todo = photos.filter(p => sidecarOf(p));
  let next = 0, done = 0;
  async function worker() {
    while (next < todo.length) {
      const p = todo[next++];
      try {
        const txt = await sidecarOf(p)!.getData!(new zip.TextWriter());
        const j = JSON.parse(txt);
        const ts = Number(j?.photoTakenTime?.timestamp);
        if (ts) p.ts = ts;
        if (typeof j?.url === "string" && j.url.startsWith("https://photos.google.com/")) p.url = j.url;
        p.meta = metaFrom(j);
      } catch { /* leave undated */ }
      if (++done % 200 === 0) onProgress(done, todo.length);
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
  // Album copies of one photo all point at the same item; share whatever was found.
  const urlOf = new Map<string, string>();
  for (const p of photos) if (p.url) urlOf.set(p.key, p.url);
  for (const p of photos) p.url ??= urlOf.get(p.key);
  const metaOf = new Map<string, Meta>();
  for (const p of photos) if (p.meta) metaOf.set(p.key, p.meta);
  for (const p of photos) p.meta ??= metaOf.get(p.key);
  onProgress(todo.length, todo.length);
}

function metaFrom(j: any): Meta {
  const m: Meta = {};
  if (j?.favorited) m.fav = true;
  if (j?.archived) m.archived = true;
  const people = Array.isArray(j?.people) ? j.people.map((x: any) => x?.name).filter((s: any) => typeof s === "string" && s) : [];
  if (people.length) m.people = people;
  // geoDataExif is the camera's own position; geoData can be Google's estimate.
  const g = (Number(j?.geoDataExif?.latitude) || Number(j?.geoDataExif?.longitude)) ? j.geoDataExif : j?.geoData;
  if (Number(g?.latitude) || Number(g?.longitude)) { m.lat = Number(g.latitude); m.lng = Number(g.longitude); }
  if (j?.imageViews != null) m.views = Number(j.imageViews) || 0;
  const o = j?.googlePhotosOrigin ?? {};
  if (o.thirdPartyApp) { m.origin = "app"; m.app = String(o.thirdPartyApp.appName || "another app"); }
  else if (o.composition) m.origin = "creation";
  else if (o.driveSync) m.origin = "drive";
  else if (o.mobileUpload) { m.origin = "phone"; if (o.mobileUpload.deviceType) m.device = String(o.mobileUpload.deviceType); }
  else if (o.webUpload) m.origin = "web";
  return m;
}
