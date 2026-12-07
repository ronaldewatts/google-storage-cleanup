import type { Photo } from "./takeout";

// Near-duplicate grouping: a difference hash per photo, LSH buckets + Hamming
// distance to find candidates, then each group is split where its worst 8x8
// tile differs (catches a pose change in a burst). Every photo is also compared
// rotated by 90/180/270 degrees, so a copy saved sideways still matches.
const POP = Array.from({ length: 256 }, (_, i) => { let n = 0; for (let v = i; v; v >>= 1) n += v & 1; return n; });
export const hamming = (a: Uint8Array, b: Uint8Array) => { let d = 0; for (let i = 0; i < 8; i++) d += POP[a[i] ^ b[i]]; return d; };

class UF {
  p: Int32Array;
  constructor(n: number) { this.p = Int32Array.from({ length: n }, (_, i) => i); }
  find(x: number): number { while (this.p[x] !== x) { this.p[x] = this.p[this.p[x]]; x = this.p[x]; } return x; }
  union(a: number, b: number) { const ra = this.find(a), rb = this.find(b); if (ra !== rb) this.p[rb] = ra; }
}

const N = 64;
/** The 64x64 gray map turned clockwise r quarter-turns. The map is the whole
 *  image squeezed to a square, so turning it equals squeezing the turned image. */
function rotate(g: Uint8Array, r: number): Uint8Array {
  if (r === 0) return g;
  const o = new Uint8Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const v = g[y * N + x];
    if (r === 1) o[x * N + (N - 1 - y)] = v;
    else if (r === 2) o[(N - 1 - y) * N + (N - 1 - x)] = v;
    else o[(N - 1 - x) * N + y] = v;
  }
  return o;
}

/** dhash (9x8 differences) from a 64x64 map, so rotated maps hash the same way. */
function hashOf(g: Uint8Array): Uint8Array {
  const s = new Float32Array(72);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 9; x++) {
    const x0 = Math.floor(x * N / 9), x1 = Math.floor((x + 1) * N / 9), y0 = y * 8, y1 = y0 + 8;
    let t = 0; for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) t += g[yy * N + xx];
    s[y * 9 + x] = t / ((x1 - x0) * (y1 - y0));
  }
  const out = new Uint8Array(8);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++)
    if (s[y * 9 + x + 1] > s[y * 9 + x]) { const bit = y * 8 + x; out[bit >> 3] |= 0x80 >> (bit & 7); }
  return out;
}

function normalized(g: Uint8Array): Float32Array {
  let m = 0; for (const v of g) m += v; m /= g.length;
  return Float32Array.from(g, v => v - m);
}

/** Largest per-tile mean abs difference on a 64x64 map split into 8x8 tiles. */
function worstTile(a: Float32Array, b: Float32Array): number {
  const t = new Float32Array(64);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++)
    t[(y >> 3) * 8 + (x >> 3)] += Math.abs(a[y * 64 + x] - b[y * 64 + x]);
  let max = 0; for (const v of t) if (v > max) max = v;
  return max / 64;
}

/**
 * Groups of near-identical photos (or videos). `compatible` vetoes a pair, e.g.
 * a photo never matches a video, and two videos must be about the same length.
 */
export function groupDuplicates(all: Photo[], compatible: (a: Photo, b: Photo) => boolean = () => true,
                                dist = 4, thresh = 18): Photo[][] {
  const ps = all.filter(p => p.sig && p.sig.gray.length === N * N && !p.artifact);
  const n = ps.length;
  const maps = ps.map(p => [0, 1, 2, 3].map(r => rotate(p.sig!.gray, r)));
  const hashes = maps.map(m => m.map(hashOf));
  // Featureless images (blank / solid) are not meaningful duplicates of each other.
  const usable = hashes.map(h => { let ones = 0; for (const v of h[0]) ones += POP[v]; return ones >= 12 && ones <= 52; });

  const uf = new UF(n);
  const tried = new Set<number>();
  for (let band = 0; band < 4; band++) {
    const buckets = new Map<number, number[]>();
    for (let i = 0; i < n; i++) if (usable[i]) {
      const h = hashes[i][0], k = h[band * 2] << 8 | h[band * 2 + 1];
      (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(i);
    }
    // Look each photo up under all four of its rotations.
    for (let j = 0; j < n; j++) if (usable[j]) for (let r = 0; r < 4; r++) {
      const h = hashes[j][r], m = buckets.get(h[band * 2] << 8 | h[band * 2 + 1]);
      if (!m || m.length > 200) continue;
      for (const i of m) {
        if (i === j) continue;
        const pair = i < j ? i * n + j : j * n + i;
        if (r === 0 && tried.has(pair)) continue;
        if (r === 0) tried.add(pair);
        if (hamming(hashes[i][0], h) <= dist && compatible(ps[i], ps[j])) uf.union(i, j);
      }
    }
  }
  const coarse = new Map<number, number[]>();
  for (let i = 0; i < n; i++) if (usable[i]) (coarse.get(uf.find(i)) ?? coarse.set(uf.find(i), []).get(uf.find(i))!).push(i);

  // Split each coarse cluster so only shots that match in EVERY region (at the
  // best of the four turns) stay together.
  const groups: Photo[][] = [];
  for (const members of coarse.values()) {
    if (members.length < 2) continue;
    const norm = members.map(i => maps[i].map(normalized));
    const sub = new UF(members.length);
    for (let a = 0; a < members.length; a++) for (let b = a + 1; b < members.length; b++) {
      if (!compatible(ps[members[a]], ps[members[b]])) continue;
      let best = Infinity;
      for (let r = 0; r < 4 && best > thresh; r++) best = Math.min(best, worstTile(norm[a][0], norm[b][r]));
      if (best <= thresh) sub.union(a, b);
    }
    const by = new Map<number, Photo[]>();
    members.forEach((idx, k) => (by.get(sub.find(k)) ?? by.set(sub.find(k), []).get(sub.find(k))!).push(ps[idx]));
    for (const g of by.values()) if (g.length > 1) groups.push(g);
  }
  return groups;
}

/**
 * Bursts: several tries at one shot — photos taken within `gap` seconds of the
 * one before, at the same dimensions, that also look like it (`similar`).
 * Timing alone isn't enough: two quick shots of different framings (the subject
 * turned, the phone moved) are separate photos, not a burst. Only runs of 3 or
 * more count; a dissimilar shot ends the run.
 */
export function groupBursts<T extends { ts?: number; w: number; h: number; video: boolean }>(
  items: T[], similar: (a: T, b: T) => boolean, gap = 2): T[][] {
  const ps = items.filter(d => d.ts && !d.video).sort((a, b) => a.ts! - b.ts!);
  const out: T[][] = [];
  let run: T[] = [];
  for (const d of ps) {
    const prev = run[run.length - 1];
    if (prev && d.ts! - prev.ts! <= gap && d.w * d.h === prev.w * prev.h && similar(prev, d)) run.push(d);
    else { if (run.length >= 3) out.push(run); run = [d]; }
  }
  if (run.length >= 3) out.push(run);
  return out;
}
