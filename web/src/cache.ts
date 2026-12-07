// Everything needed to reopen the review UI without the zip lives here, in the
// browser's own IndexedDB: the photo list (from the zip's directory + sidecar
// dates) and one record per analyzed photo (thumbnail, scores, signature).
// The zip itself is only needed again for full-size views; in Chromium its file
// handles are stored too, so it can be reopened without picking it again.

export interface PhotoMeta {
  key: string; path: string; name: string; album: string; year: string;
  size: number; crc: number; ts?: number; artifact: boolean; zipName: string; video?: boolean;
  url?: string;
  meta?: import("./takeout").Meta;
}
export interface Session {
  archiveId: string;
  files: { name: string; size: number; lastModified: number }[];
  handles?: any[];            // FileSystemFileHandle[] where supported
  photos: PhotoMeta[];
  analyzed: boolean;          // true once every photo has a record
  metaVersion?: number;       // META_VERSION the sidecars were read with
  newKeys?: string[];         // photo keys that weren't in the export opened before this one
  savedAt: number;
}
export interface Record_ {
  w: number; h: number; blur: number; mean: number; std: number; screenshot: boolean;
  hash: Uint8Array; gray: Uint8Array; thumb: Blob;
  video?: boolean; duration?: number;
}

const DB = "photo-triage", VER = 1;
let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  return dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("session");
      r.result.createObjectStore("analysis");
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const req = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function store(name: string, mode: IDBTransactionMode = "readonly") {
  return (await db()).transaction(name, mode).objectStore(name);
}

export const archiveIdOf = (files: File[]) =>
  files.map(f => `${f.name}:${f.size}:${f.lastModified}`).sort().join("|");

// Sessions and records saved before the field names switched to American
// spelling used "analysed" and "grey"; read either.
const fixSession = (s: any): Session | undefined => {
  if (s && s.analyzed === undefined && "analysed" in s) { s.analyzed = s.analysed; delete s.analysed; }
  return s;
};
const fixRecord = (r: any): Record_ | undefined => {
  if (r && r.gray === undefined && "grey" in r) { r.gray = r.grey; delete r.grey; }
  return r;
};
export async function getSession(): Promise<Session | undefined> {
  return fixSession(await req((await store("session")).get("current")));
}
export async function putSession(s: Session) {
  await req((await store("session", "readwrite")).put(s, "current"));
}

const akey = (archiveId: string, photoKey: string) => `${archiveId}#${photoKey}`;
export async function getRecord(archiveId: string, photoKey: string): Promise<Record_ | undefined> {
  return fixRecord(await req((await store("analysis")).get(akey(archiveId, photoKey))));
}
export async function putRecord(archiveId: string, photoKey: string, r: Record_) {
  await req((await store("analysis", "readwrite")).put(r, akey(archiveId, photoKey)));
}
// Smart-matching embeddings (see ai.ts) share the analysis store under their own
// prefix, so clearAll() forgets them with everything else.
const ekey = (archiveId: string, photoKey: string) => `emb:${archiveId}#${photoKey}`;
export async function allEmbeds(archiveId: string): Promise<Map<string, Float32Array>> {
  const s = await store("analysis");
  const p = `emb:${archiveId}#`, range = IDBKeyRange.bound(p, p + "\uffff");
  const [keys, vals] = await Promise.all([req(s.getAllKeys(range)), req(s.getAll(range))]);
  return new Map(keys.map((k, i) => [String(k).slice(p.length), vals[i]]));
}
export async function putEmbeds(archiveId: string, list: [string, Float32Array][]) {
  const t = (await db()).transaction("analysis", "readwrite"), s = t.objectStore("analysis");
  for (const [k, v] of list) s.put(v, ekey(archiveId, k));
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
}

/** Store many records at once (carrying analysis over to a newer export). */
export async function putRecords(archiveId: string, recs: [string, Record_][]) {
  const t = (await db()).transaction("analysis", "readwrite"), s = t.objectStore("analysis");
  for (const [k, r] of recs) s.put(r, akey(archiveId, k));
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
}
/** All records for one archive, keyed by photo key. */
export async function allRecords(archiveId: string): Promise<Map<string, Record_>> {
  const s = await store("analysis");
  const range = IDBKeyRange.bound(`${archiveId}#`, `${archiveId}#￿`);
  const [keys, vals] = await Promise.all([req(s.getAllKeys(range)), req(s.getAll(range))]);
  return new Map(keys.map((k, i) => [String(k).slice(archiveId.length + 1), fixRecord(vals[i])!]));
}

/** Forget the archive: session plus every analysis record. Marks are separate and kept. */
export async function clearAll() {
  const d = await db();
  const t = d.transaction(["session", "analysis"], "readwrite");
  t.objectStore("session").clear();
  t.objectStore("analysis").clear();
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); });
}

/** Ask the browser not to evict our storage under disk pressure. */
export const persist = () => navigator.storage?.persist?.().catch(() => false);

// ---- file handles (Chromium File System Access API) -------------------------
export const canPickHandles = () => typeof (window as any).showOpenFilePicker === "function";

export async function pickWithHandles(): Promise<{ files: File[]; handles: any[] } | null> {
  try {
    const handles = await (window as any).showOpenFilePicker({
      multiple: true, types: [{ description: "Takeout zip", accept: { "application/zip": [".zip"] } }],
    });
    return { files: await Promise.all(handles.map((h: any) => h.getFile())), handles };
  } catch { return null; }           // user canceled
}

/** Reopen stored handles; must be called from a click if permission needs re-granting. */
export async function reopen(s: Session): Promise<File[] | null> {
  if (!s.handles?.length) return null;
  for (const h of s.handles) {
    if ((await h.queryPermission?.({ mode: "read" })) === "granted") continue;
    if ((await h.requestPermission?.({ mode: "read" })) !== "granted") return null;
  }
  const files: File[] = await Promise.all(s.handles.map(h => h.getFile()));
  return archiveIdOf(files) === s.archiveId ? files : null;   // the zip changed on disk
}
