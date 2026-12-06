import type { Photo } from "./takeout";

// Near-duplicate grouping: dhash + LSH + Hamming distance, then each group is
// split where its worst 8x8 tile differs (catches a pose change in a burst).
const POP = Array.from({ length: 256 }, (_, i) => { let n = 0; for (let v = i; v; v >>= 1) n += v & 1; return n; });
const hamming = (a: Uint8Array, b: Uint8Array) => { let d = 0; for (let i = 0; i < 8; i++) d += POP[a[i] ^ b[i]]; return d; };

class UF {
  p: Int32Array;
  constructor(n: number) { this.p = Int32Array.from({ length: n }, (_, i) => i); }
  find(x: number): number { while (this.p[x] !== x) { this.p[x] = this.p[this.p[x]]; x = this.p[x]; } return x; }
  union(a: number, b: number) { const ra = this.find(a), rb = this.find(b); if (ra !== rb) this.p[rb] = ra; }
}

function normalised(g: Uint8Array): Float32Array {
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

export function groupDuplicates(all: Photo[], dist = 4, thresh = 18): Photo[][] {
  const ps = all.filter(p => p.sig && !p.artifact);
  const n = ps.length;
  // Featureless images (blank / solid) are not meaningful duplicates of each other.
  const usable = ps.map(p => { let ones = 0; for (const v of p.sig!.hash) ones += POP[v]; return ones >= 12 && ones <= 52; });

  const uf = new UF(n);
  for (let band = 0; band < 4; band++) {
    const buckets = new Map<number, number[]>();
    ps.forEach((p, i) => {
      if (!usable[i]) return;
      const k = p.sig!.hash[band * 2] << 8 | p.sig!.hash[band * 2 + 1];
      (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(i);
    });
    for (const m of buckets.values()) {
      if (m.length < 2 || m.length > 200) continue;
      for (let i = 0; i < m.length; i++) for (let j = i + 1; j < m.length; j++)
        if (hamming(ps[m[i]].sig!.hash, ps[m[j]].sig!.hash) <= dist) uf.union(m[i], m[j]);
    }
  }
  const coarse = new Map<number, number[]>();
  for (let i = 0; i < n; i++) if (usable[i]) (coarse.get(uf.find(i)) ?? coarse.set(uf.find(i), []).get(uf.find(i))!).push(i);

  // Split each coarse cluster so only shots that match in EVERY region stay together.
  const groups: Photo[][] = [];
  for (const members of coarse.values()) {
    if (members.length < 2) continue;
    const maps = members.map(i => normalised(ps[i].sig!.grey));
    const sub = new UF(members.length);
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++)
      if (worstTile(maps[i], maps[j]) <= thresh) sub.union(i, j);
    const by = new Map<number, Photo[]>();
    members.forEach((idx, k) => (by.get(sub.find(k)) ?? by.set(sub.find(k), []).get(sub.find(k))!).push(ps[idx]));
    for (const g of by.values()) if (g.length > 1) groups.push(g.sort((a, b) => b.size - a.size)); // largest first = keeper
  }
  return groups;
}
