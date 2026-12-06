// Photo Triage: review UI, persistence, delete checklist, deleter-extension
// bridge and Google account handling. All data comes from the Takeout zips
// read in this tab; nothing is uploaded.
import { scan, readDates, attachEntries, type Photo } from "./takeout";
import { analyze, fullImage, fromRecord, type Analysis } from "./analysis";
import * as cache from "./cache";
import { groupDuplicates } from "./dedup";
import { initSignIn, signOut, fetchQuota, savedAccount, savedQuota, hasConsent, NeedsClick, CLIENT_ID, type Account, type SavedQuota } from "./auth";

interface Item {
  idx: number; key: string; name: string; album: string; bytes: number; ts?: number;
  counts: boolean; w: number; h: number; blur: number; mean: number; std: number;
  screenshot: boolean; dupe: number | null; thumb: string; photo: Photo;
  video: boolean; duration: number;
}
interface Group { id: number; items: Item[]; waste: number; ts: number; big: number }
interface Quota { email: string; used: number; limit: number }

const $ = (id: string) => document.getElementById(id) as any;
const PAGE = 240, GPAGE = 40;
// Photos taken before 1 June 2021 under the old "High quality" tier are quota-exempt.
const FREE_BEFORE = Date.UTC(2021, 5, 1) / 1000;

let DATA: { items: Item[]; blur_p10: number } | null = null;
let quota: Quota | null = null;
let view: Item[] = [], groups: Group[] = [], shown = 0, gshown = 0;
// Marks and export history are stored by photo identity (CRC32:size of the
// file, which is what the zip records), never by array position, and per
// Google account, so two accounts in one browser never mix.
const marked = new Set<number>();
const exported = new Set<number>();
// Confirmed deleted in Google Photos by the user (or the deleter extension).
const deleted = new Set<number>();
let exportRuns = 0;
let byIdx = new Map<number, Item>();
let account: Account | null = savedAccount();

const fmt = (b: number) => b >= 1073741824 ? (b / 1073741824).toFixed(2) + " GB"
  : b >= 1048576 ? (b / 1048576).toFixed(1) + " MB"
  : (b / 1024).toFixed(0) + " KB";

const FILTERS: Record<string, { label: string; grouped?: boolean; fn: (d: Item) => boolean }> = {
  dupe:       { label: "Duplicates", grouped: true, fn: d => d.dupe != null },
  marked:     { label: "Marked, not exported", fn: d => marked.has(d.idx) && !exported.has(d.idx) && !deleted.has(d.idx) },
  exported:   { label: "Exported", fn: d => exported.has(d.idx) },
  deleted:    { label: "Deleted", fn: d => deleted.has(d.idx) },
  all:        { label: "Everything", fn: () => true },
  video:      { label: "Videos", fn: d => d.video },
  blurry:     { label: "Softest 10%", fn: d => !d.video && d.blur < DATA!.blur_p10 },
  screenshot: { label: "Screenshots", fn: d => !d.video && d.screenshot },
  dark:       { label: "Dark", fn: d => !d.video && d.mean < 42 },
  flat:       { label: "Flat / document", fn: d => !d.video && d.std < 22 },
  big:        { label: "Largest files", fn: d => d.bytes > 6 * 1048576 },
};
const HINTS: Record<string, string> = {
  dupe: `<b>Each box is one group of similar photos — check them before deleting.</b>
        They are matched by visual similarity, so a group can hold genuinely different shots
        (the same scene with people facing a different way). The green-bordered photo is the
        largest file and the suggested keeper, which is a proxy for quality, not a judgement
        about which shot is best. Click any photo to mark or unmark it individually — you are
        never forced to delete a whole group.`,
  blurry: `These are the softest 10% <b>by measurement, not by verdict</b> — it is a ranking, so
        the sharpest items here may be perfectly fine. Worst first.`,
  marked: `<b>Your outstanding queue — marked for deletion but not yet on any exported list.</b>
        This is what a new export would contain. Review it here before exporting; unmarking
        leaves the photo visible until you change filters, so a mistake is easy to undo.`,
  exported: `<b>Already written to a deletion list.</b> Greyed out with a <b>✓ EXPORTED</b>
        badge wherever they appear. This history lives only in this browser's local storage
        for this site — not in any file, not synced. It records what was
        <i>exported</i>, not what you actually deleted in Google Photos, which cannot be read
        back. <button class="act" id="forget" style="margin-left:4px">Forget export history</button>`,
  deleted: `<b>Items you confirmed deleting in Google Photos.</b> They sit in Google Photos Trash for
        60 days and only free space once the Trash is emptied. This is this browser's record only —
        if you restored something from the Trash, click it here to unmark it.`,
  all: `Everything in the library, oldest first.`,
  video: `<b>Videos, largest first.</b> A single long video often frees more space than dozens of
        duplicate photos — check the top of this list first. Click <b>⤢</b> to play one before deciding.`,
  screenshot: `Detected from filename patterns and phone aspect ratios.`,
  dark: `Low average brightness — pocket shots and lens-cap frames.`,
  flat: `Low variation — blank frames, scans and documents.`,
  big: `Largest files first.`,
};
let active = "dupe";

// ---- persistence ------------------------------------------------------------
const store = (name: string) => `${account?.email ?? "anon"}:${name}`;
const toKeys = (s: Set<number>) => [...s].map(i => byIdx.get(i)?.key).filter(Boolean);
const save = () => localStorage.setItem(store("marked"), JSON.stringify(toKeys(marked)));
const saveDeleted = () => localStorage.setItem(store("deleted"), JSON.stringify(toKeys(deleted)));
const saveExported = () => {
  localStorage.setItem(store("exported"), JSON.stringify(toKeys(exported)));
  localStorage.setItem(store("exportRuns"), String(exportRuns));
};
function hydrate() {
  marked.clear(); exported.clear(); deleted.clear();
  if (!DATA) return;
  const byKey = new Map(DATA.items.map(x => [x.key, x.idx]));
  const load = (name: string, into: Set<number>) => {
    let raw: string[];
    try { raw = JSON.parse(localStorage.getItem(store(name)) || "[]"); } catch { raw = []; }
    for (const k of raw) { const i = byKey.get(k); if (i !== undefined) into.add(i); }
  };
  load("marked", marked);
  load("exported", exported);
  load("deleted", deleted);
  exportRuns = +(localStorage.getItem(store("exportRuns")) || 0);
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December"];
const SORTS: Record<string, string> = {
  recover: "Most recoverable", newest: "Newest first", oldest: "Oldest first", largest: "Largest files",
};
// Local time, not UTC: a photo taken at 9pm on the 31st should not land in the next month.
const ymOf = (d: Item) => { const t = new Date(d.ts! * 1000); return [t.getFullYear(), t.getMonth()]; };
const onlyCountsOn = () => $("onlyCounts").checked;

const stateOf = (idx: number) => deleted.has(idx) ? "deleted" : exported.has(idx) ? "exported" : (marked.has(idx) ? "pending" : "");
function paint(idx: number) {
  for (const el of document.querySelectorAll(`.cell[data-idx="${idx}"]`)) {
    el.classList.remove("pending", "exported", "deleted");
    const s = stateOf(idx);
    if (s) el.classList.add(s);
  }
}
function paintAll() { for (const el of document.querySelectorAll<HTMLElement>(".cell")) paint(+el.dataset.idx!); }

function buildDateControls() {
  const years = new Set<number>();
  for (const d of DATA!.items) if (d.ts) years.add(new Date(d.ts * 1000).getFullYear());
  const ys = [...years].sort((a, b) => b - a);
  $("year").innerHTML = '<option value="">All years</option>' + ys.map(y => `<option value="${y}">${y}</option>`).join("");
  $("month").innerHTML = '<option value="">All months</option>' + MONTHS.map((m, i) => `<option value="${i}">${m}</option>`).join("");
  $("sort").innerHTML = Object.entries(SORTS).map(([k, v]) => `<option value="${k}">${v}</option>`).join("");
}

function dateMatches(d: Item) {
  const y = $("year").value, m = $("month").value;
  if (!y && !m) return true;
  if (!d.ts) return false;
  const [dy, dm] = ymOf(d);
  if (y && dy !== +y) return false;
  if (m && dm !== +m) return false;
  return true;
}

function updateCounts() {
  if (!DATA) return;
  let real = 0, free = 0, nFree = 0, nLeft = 0, gone = 0;
  for (const d of DATA.items) {
    if (deleted.has(d.idx)) { if (d.counts) gone += d.bytes; continue; }
    if (!marked.has(d.idx)) continue;
    nLeft++;
    if (d.counts) real += d.bytes; else { free += d.bytes; nFree++; }
  }
  $("markCount").textContent = nLeft.toLocaleString();
  $("delState").textContent = deleted.size ? `${deleted.size.toLocaleString()} deleted (${fmt(gone)})` : "";
  const left = queue(true).filter(d => !deleted.has(d.idx)).length;
  $("delBtn").textContent = left ? `Delete in Google Photos (${left.toLocaleString()})` : "Delete in Google Photos";
  $("markSize").textContent = fmt(real);
  $("wasted").textContent = nFree ? `· ${nFree.toLocaleString()} marked (${fmt(free)}) free no space` : "";

  const pending = [...marked].filter(i => !exported.has(i) && !deleted.has(i)).length;
  let expBytes = 0;
  for (const d of DATA.items) if (exported.has(d.idx) && d.counts) expBytes += d.bytes;
  $("expState").textContent = exported.size
    ? `${exported.size.toLocaleString()} exported (${fmt(expBytes)})` + (pending ? ` · ${pending.toLocaleString()} new since` : "")
    : "";
  $("exportNew").hidden = !(exported.size && pending);

  const live = (set: Set<number>, extra = (_: number) => true) => [...set]
    .filter(i => { const d = byIdx.get(i); return d && extra(i) && (!onlyCountsOn() || d.counts) && dateMatches(d); })
    .length.toLocaleString();
  const mc = document.querySelector('#filters .chip[data-k="marked"] .n');
  if (mc) mc.textContent = live(marked, i => !exported.has(i) && !deleted.has(i));
  const dc = document.querySelector('#filters .chip[data-k="deleted"] .n');
  if (dc) dc.textContent = live(deleted);
  const ec = document.querySelector('#filters .chip[data-k="exported"] .n');
  if (ec) ec.textContent = live(exported);

  // A byte count means little without knowing what it does to the 15 GB ceiling.
  const q = quota, proj = $("projection");
  if (q) {
    const after = q.used - real;
    proj.innerHTML = real
      ? `Deleting these takes <b>${q.email}</b> from <b>${fmt(q.used)}</b> (${Math.round(100 * q.used / q.limit)}%) to ` +
        `<b>${fmt(after)}</b> of ${fmt(q.limit)} (<b>${Math.round(100 * after / q.limit)}%</b> full)`
      : `<b>${q.email}</b> is at ${fmt(q.used)} of ${fmt(q.limit)} (${Math.round(100 * q.used / q.limit)}% full)`;
  } else proj.textContent = "";
}

const dur = (s: number) => s >= 3600
  ? `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`
  : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as any)[c]);

function cellHTML(d: Item, keeper: boolean) {
  const date = d.ts ? new Date(d.ts * 1000).toISOString().slice(0, 10) : "—";
  let tag = "";
  if (d.video) tag = `▶ ${d.duration ? dur(d.duration) : "VIDEO"}`;
  else if (d.screenshot) tag = "SHOT";
  else if (d.blur < DATA!.blur_p10) tag = "SOFT";
  else if (d.std < 22) tag = "FLAT";
  else if (d.mean < 42) tag = "DARK";
  return `<div class="cell ${stateOf(d.idx)}${keeper ? " keeper" : ""}" data-idx="${d.idx}">
      <img loading="lazy" src="${d.thumb}" alt="">
      ${keeper ? '<span class="badge keep">KEEP</span>' : (tag ? `<span class="badge">${tag}</span>` : "")}
      ${d.counts ? "" : '<span class="nofree">free</span>'}
      <span class="zoom" data-zoom="${d.idx}" title="View full size">⤢</span>
      <div class="meta">${date} · ${fmt(d.bytes)} · ${d.w ? `${d.w}×${d.h}` : "video"}<br>${esc((d.album || "").slice(0, 22))}</div>
    </div>`;
}

function renderGroups() {
  const host = $("groups");
  const slice = groups.slice(gshown, gshown + GPAGE);
  if (!slice.length) return;
  host.insertAdjacentHTML("beforeend", slice.map(g => {
    const total = g.items.reduce((a, d) => a + d.bytes, 0);
    const save = total - g.items[0].bytes;
    return `<div class="group" data-g="${g.id}">
      <div class="ghead">
        <span class="tag">SIMILAR</span>
        <b>${g.items.length} photos</b>
        <span class="stat">${fmt(total)} total · keep one, recover ${fmt(save)}</span>
        <span class="spacer"></span>
        <button class="act" data-mark-group="${g.id}">Mark all but the keeper</button>
      </div>
      <div class="gitems">${g.items.map((d, i) => cellHTML(d, i === 0)).join("")}</div>
    </div>`;
  }).join(""));
  gshown += slice.length;
}

function renderMore() {
  if (!DATA) return;
  if (FILTERS[active].grouped) return renderGroups();
  const slice = view.slice(shown, shown + PAGE);
  if (!slice.length) return;
  $("grid").insertAdjacentHTML("beforeend", slice.map(d => cellHTML(d, false)).join(""));
  shown += slice.length;
}

function applyFilter() {
  const onlyCounts = onlyCountsOn();
  const grouped = !!FILTERS[active].grouped;
  $("grid").innerHTML = ""; $("groups").innerHTML = "";
  shown = gshown = 0;
  $("autoDupes").hidden = !grouped;
  $("hint").innerHTML = HINTS[active] || "";

  const pass = (d: Item) => FILTERS[active].fn(d) && (!onlyCounts || d.counts) && dateMatches(d);
  const sort = $("sort").value;

  if (grouped) {
    const by: Record<number, Item[]> = {};
    for (const d of DATA!.items) if (pass(d)) (by[d.dupe!] ||= []).push(d);
    groups = Object.entries(by).filter(([, items]) => items.length > 1).map(([id, items]) => {
      items.sort((a, b) => b.bytes - a.bytes);
      return { id: +id, items, waste: items.slice(1).reduce((a, d) => a + d.bytes, 0),
               ts: Math.max(...items.map(x => x.ts || 0)), big: items[0].bytes };
    });
    if (sort === "newest") groups.sort((a, b) => b.ts - a.ts);
    else if (sort === "oldest") groups.sort((a, b) => a.ts - b.ts);
    else if (sort === "largest") groups.sort((a, b) => b.big - a.big);
    else groups.sort((a, b) => b.waste - a.waste);
    const n = groups.reduce((a, g) => a + g.items.length, 0);
    const w = groups.reduce((a, g) => a + g.waste, 0);
    $("summary").innerHTML = `<b>${groups.length.toLocaleString()}</b> groups · ${n.toLocaleString()} photos · <b>${fmt(w)}</b> recoverable`;
    $("empty").hidden = groups.length > 0;
  } else {
    view = DATA!.items.filter(pass);
    if (sort === "newest") view.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    else if (sort === "oldest") view.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    else if (sort === "largest") view.sort((a, b) => b.bytes - a.bytes);
    else if (active === "blurry") view.sort((a, b) => a.blur - b.blur);  // worst first
    else view.sort((a, b) => b.bytes - a.bytes);
    $("summary").innerHTML = `<b>${view.length.toLocaleString()}</b> shown of ${DATA!.items.length.toLocaleString()}`;
    $("empty").hidden = view.length > 0;
  }
  renderMore();
}

function buildFilters() {
  const bar = $("filters");
  const onlyCounts = onlyCountsOn();
  bar.innerHTML = Object.entries(FILTERS).map(([k, f]) => {
    const n = DATA!.items.filter(d => f.fn(d) && (!onlyCounts || d.counts) && dateMatches(d)).length;
    return `<span class="chip${k === active ? " on" : ""}" data-k="${k}">${f.label}<span class="n">${n.toLocaleString()}</span></span>`;
  }).join("");
  bar.onclick = (e: MouseEvent) => {
    const c = (e.target as HTMLElement).closest<HTMLElement>(".chip"); if (!c) return;
    active = c.dataset.k!;
    [...bar.children].forEach((x: Element) => x.classList.toggle("on", x === c));
    applyFilter(); document.querySelector("main")!.scrollTop = 0;
  };
}

// ---- lightbox ---------------------------------------------------------------
let lbOrder: Item[] = [], lbPos = -1, lbUrl = "", lbToken = 0;
const lbItems = () => FILTERS[active].grouped ? groups.flatMap(g => g.items) : view;

function openLB(idx: number) {
  lbOrder = lbItems();
  lbPos = lbOrder.findIndex(d => d.idx === idx);
  if (lbPos < 0) { lbOrder = DATA!.items; lbPos = lbOrder.findIndex(d => d.idx === idx); }
  showLB();
  $("lb").classList.add("open");
}

async function showLB() {
  const d = lbOrder[lbPos];
  if (!d) return;
  const img = $("lbimg"), vid = $("lbvid"), wait = $("lbwait"), token = ++lbToken;
  $("lbstage").classList.remove("zoomed");
  img.style.visibility = "hidden";
  vid.pause(); vid.hidden = true; img.hidden = false;
  wait.hidden = false; wait.textContent = "decoding…";
  $("lbname").textContent = d.name;
  const date = d.ts ? new Date(d.ts * 1000).toLocaleString() : "no date";
  $("lbmeta").textContent = `${date} · ${fmt(d.bytes)} · ` +
    (d.video ? `${d.duration ? dur(d.duration) : "video"}${d.w ? ` · ${d.w}×${d.h}` : ""}` : `${d.w}×${d.h}`) + ` · ${d.album || ""}` +
    (d.counts ? "" : " · deleting this frees nothing");
  $("lbmark").textContent = marked.has(d.idx) ? "Unmark" : "Mark for deletion";
  try {
    if (!d.photo.entry && !(await reconnect(false))) {
      if (token !== lbToken) return;
      wait.innerHTML = `Full-size view needs the Takeout zip.<br><br>
        <button class="act primary" id="reconnect">Choose ${esc(session?.files.map(f => f.name).join(", ") ?? "the zip")}</button>`;
      return;
    }
    const blob = await fullImage(d.photo);
    if (token !== lbToken) return;                  // user already moved on
    if (lbUrl) URL.revokeObjectURL(lbUrl);
    lbUrl = URL.createObjectURL(blob);
    if (d.video) {
      img.hidden = true; vid.hidden = false;
      vid.onloadeddata = () => { wait.hidden = true; };
      vid.onerror = () => { wait.textContent = "this browser can't play this video format"; };
      vid.src = lbUrl;
      return;
    }
    img.onload = () => { img.style.visibility = "visible"; wait.hidden = true; };
    img.onerror = () => { wait.textContent = "could not display this file"; };
    img.src = lbUrl;
  } catch { if (token === lbToken) wait.textContent = "could not decode this file"; }
}

function stepLB(n: number) {
  if (!lbOrder.length) return;
  lbPos = (lbPos + n + lbOrder.length) % lbOrder.length;
  showLB();
}
const closeLB = () => { $("lbvid").pause(); $("lb").classList.remove("open"); };

$("lbclose").onclick = closeLB;
$("lbprev").onclick = () => stepLB(-1);
$("lbnext").onclick = () => stepLB(1);
$("lbmark").onclick = () => {
  const d = lbOrder[lbPos]; if (!d) return;
  marked.has(d.idx) ? marked.delete(d.idx) : marked.add(d.idx);
  paint(d.idx); save(); updateCounts();
  $("lbmark").textContent = marked.has(d.idx) ? "Unmark" : "Mark for deletion";
};
$("lbstage").addEventListener("click", (e: MouseEvent) => {
  const t = e.target as HTMLElement;
  if (t.id === "lbimg") { $("lbstage").classList.toggle("zoomed"); return; }
  if (t.id === "lbstage") closeLB();
});
document.addEventListener("keydown", e => {
  if (!$("lb").classList.contains("open")) return;
  if (e.key === "Escape") closeLB();
  else if (e.key === "ArrowLeft") stepLB(-1);
  else if (e.key === "ArrowRight") stepLB(1);
  else if (e.key === "x" || e.key === " ") { e.preventDefault(); $("lbmark").click(); }
});

document.querySelector("main")!.addEventListener("click", e => {
  const t = e.target as HTMLElement;
  const z = t.closest<HTMLElement>("[data-zoom]");
  if (z) { e.stopPropagation(); openLB(+z.dataset.zoom!); return; }
  const gbtn = t.closest<HTMLElement>("[data-mark-group]");
  if (gbtn) {
    const g = groups.find(x => x.id === +gbtn.dataset.markGroup!)!;
    g.items.slice(1).forEach(d => { marked.add(d.idx); paint(d.idx); });
    save(); updateCounts(); return;
  }
  const cell = t.closest<HTMLElement>(".cell"); if (!cell) return;
  const idx = +cell.dataset.idx!;
  if (deleted.has(idx)) {
    if (!confirm("Mark this as NOT deleted?\n\nOnly do this if you restored it from Google Photos Trash or never deleted it.")) return;
    deleted.delete(idx); saveDeleted();
  } else marked.has(idx) ? marked.delete(idx) : marked.add(idx);
  paint(idx); save(); updateCounts();
});

$("autoDupes").onclick = () => {
  if (!confirm(`Mark every photo except the largest in each of the ${groups.length} groups?\n\nYou can still unmark individually afterwards.`)) return;
  groups.forEach(g => g.items.slice(1).forEach(d => marked.add(d.idx)));
  paintAll(); save(); updateCounts();
};
$("clearAll").onclick = () => {
  if (!confirm(`Clear all ${marked.size} marks?\n\nThis does NOT forget what you have already exported.`)) return;
  marked.clear(); paintAll(); save(); updateCounts();
};
const why = (n: number) => `Forget that ${n} item${n === 1 ? " was" : "s were"} exported?\n\n` +
  `This only clears this browser's record of what you exported. It does not ` +
  `un-delete anything, does not change your marks, and does not touch the ` +
  `.txt files already downloaded.`;
document.addEventListener("click", e => {
  if ((e.target as HTMLElement).id !== "forget") return;
  if (!confirm(why(exported.size))) return;
  exported.clear(); exportRuns = 0; saveExported();
  buildFilters(); applyFilter(); updateCounts();
});
$("onlyCounts").addEventListener("change", (e: Event) => {
  $("onlyCountsWrap").classList.toggle("on", (e.target as HTMLInputElement).checked);
  buildFilters(); applyFilter();
});
for (const id of ["year", "month", "sort"]) {
  $(id).addEventListener("change", (e: Event) => {
    const t = e.target as HTMLSelectElement;
    t.classList.toggle("active", !!t.value && id !== "sort");
    if (id !== "sort") buildFilters();
    applyFilter();
    document.querySelector("main")!.scrollTop = 0;
  });
}

function runExport(onlyNew: boolean) {
  const rows = DATA!.items.filter(d => marked.has(d.idx) && (!onlyNew || !exported.has(d.idx)));
  if (!rows.length) { alert("Nothing to export."); return; }
  let real = 0, free = 0;
  rows.forEach(d => d.counts ? real += d.bytes : free += d.bytes);
  const byDate: Record<string, Item[]> = {};
  for (const d of rows) {
    const k = d.ts ? new Date(d.ts * 1000).toISOString().slice(0, 10) : "unknown-date";
    (byDate[k] ||= []).push(d);
  }
  const dates = Object.keys(byDate).sort();
  const lines = [
    "# Google Photos deletion list",
    `# export #${exportRuns + 1} — ` + new Date().toISOString(),
    onlyNew ? "# CONTAINS ONLY items not included in any previous export."
      : (exported.size ? "# FULL list of everything currently marked, including items exported before." : "#"),
    `# ${rows.length} items across ${dates.length} dates`,
    `# ${fmt(real)} actually reclaimable` + (free ? `  (plus ${fmt(free)} of pre-2021 items that free nothing)` : ""),
    "#",
    "# Google Photos has no bulk delete by filename, so work date by date:",
    "# search the date in Google Photos, select the listed files, delete.",
    "# Deleted items sit in Photos Trash for 60 days.",
    "#",
    "# Nothing has been deleted by this tool. This is a list only.",
    "",
  ];
  for (const date of dates) {
    const its = byDate[date];
    lines.push(`## ${date}  —  ${its.length} file${its.length > 1 ? "s" : ""}, ${fmt(its.reduce((a, d) => a + d.bytes, 0))}`);
    its.forEach(d => lines.push(`   ${d.name}${d.counts ? "" : "   [frees nothing]"}`));
    lines.push("");
  }
  exportRuns++;
  rows.forEach(d => exported.add(d.idx));
  saveExported();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/plain" }));
  a.download = `photos-to-delete-${String(exportRuns).padStart(2, "0")}.txt`;
  a.click();
  applyFilter(); updateCounts();
}
$("export").onclick = () => runExport(false);
$("delBtn").onclick = () => openDel();
$("exportNew").onclick = () => runExport(true);

new IntersectionObserver(es => { if (es[0].isIntersecting) renderMore(); }).observe($("sentinel"));

// ---- loading, restoring and resuming an archive -------------------------------
let session: cache.Session | undefined;
let lastSidecars: Awaited<ReturnType<typeof attachEntries>> | null = null;
let lastFiles: File[] | null = null;

function progress(text: string, frac?: number) {
  $("progress").hidden = false;
  $("progressText").textContent = text;
  if (frac !== undefined) $("progressBar").style.width = `${Math.round(frac * 100)}%`;
}

const metaOf = (p: Photo): cache.PhotoMeta => ({
  key: p.key, path: p.path, name: p.name, album: p.album, year: p.year, size: p.size,
  crc: p.crc, ts: p.ts, artifact: p.artifact, zipName: p.zipName, video: p.video, url: p.url,
});
const photoOf = (m: cache.PhotoMeta): Photo => ({ ...m, video: !!m.video, entry: undefined });

/** Build the review UI's items from photos + their analyses, then show it. */
function showReview(photos: Photo[], analyses: Map<Photo, Analysis>) {
  // Several files can be one Google Photos item: an "-edited" copy and its
  // original, or a Live Photo's still and its motion clip. They share the
  // item's link, and deleting the item removes all of them — so they must be
  // one entry here, never a "duplicate" of each other where deleting one would
  // silently take the keeper with it. Represent each item by its still image
  // (else its largest file) and count every part's bytes.
  const parts = new Map<string, Photo[]>();
  for (const p of photos) if (!p.artifact && p.url && analyses.has(p)) {
    const l = parts.get(p.url); l ? l.push(p) : parts.set(p.url, [p]);
  }
  const rep_ = new Map<Photo, number>();       // representative -> total bytes
  const merged = new Set<Photo>();
  for (const l of parts.values()) {
    if (l.length < 2) continue;
    l.sort((a, b) => (+a.video - +b.video) || b.size - a.size);
    rep_.set(l[0], l.reduce((n, p) => n + p.size, 0));
    l.slice(1).forEach(p => merged.add(p));
  }
  const live = photos.filter(p => !merged.has(p));
  const gid = new Map<Photo, number>();
  groupDuplicates(live).forEach((g, i) => g.forEach(p => gid.set(p, i)));
  const items: Item[] = [];
  for (const p of live) {
    const a = analyses.get(p);
    if (!a || p.artifact) continue;
    items.push({
      idx: items.length, key: p.key, name: p.name, album: p.album, bytes: rep_.get(p) ?? p.size, ts: p.ts,
      counts: !p.ts || p.ts >= FREE_BEFORE, w: a.w, h: a.h, blur: a.blur, mean: a.mean, std: a.std,
      screenshot: a.screenshot, dupe: gid.get(p) ?? null, thumb: a.url, photo: p,
      video: !!a.video, duration: a.duration ?? 0,
    });
  }
  const blurs = items.filter(d => !d.video).map(d => d.blur).sort((a, b) => a - b);
  DATA = { items, blur_p10: blurs[Math.floor(blurs.length / 10)] ?? 0 };
  byIdx = new Map(items.map(x => [x.idx, x]));
  hydrate();
  $("intro").hidden = true;
  $("reviewControls").hidden = $("reviewActions").hidden = $("footer").hidden = false;
  buildDateControls(); buildFilters(); applyFilter(); updateCounts();
}

/** Open zip(s): scan, read dates, analyse (reusing anything already stored), review. */
async function load(files: File[], handles?: any[]) {
  files = files.filter(f => f.name.toLowerCase().endsWith(".zip"));
  if (!files.length) return;
  const archiveId = cache.archiveIdOf(files);
  // One archive at a time: a different archive replaces the stored one.
  if (session && session.archiveId !== archiveId) await cache.clearAll();
  $("drop").hidden = true; $("resume").hidden = true;
  try {
    const r = await scan(files, m => progress(m, 0));
    await readDates(r.photos, r.sidecarEntries, (d, t) => progress(`Reading dates ${d.toLocaleString()} / ${t.toLocaleString()}`, 0));
    session = { archiveId, files: files.map(f => ({ name: f.name, size: f.size, lastModified: f.lastModified })),
                handles: handles ?? (session?.archiveId === archiveId ? session.handles : undefined),
                photos: r.photos.map(metaOf), analysed: false, savedAt: Date.now() };
    await cache.putSession(session);
    cache.persist();

    // Album-export copies are the same photo written once per album: never analysed.
    const todo = r.photos.filter(p => !p.artifact);
    const t0 = Date.now(); let done = 0;
    const analyses = new Map<Photo, Analysis>();
    await Promise.all(todo.map(async p => {
      const a = await analyze(p, archiveId);
      if (a) analyses.set(p, a);
      if (++done % 20 === 0 || done === todo.length) {
        const rate = done / ((Date.now() - t0) / 1000), left = Math.round((todo.length - done) / rate);
        progress(`Analyzing ${done.toLocaleString()} / ${todo.length.toLocaleString()} photos — about ${Math.floor(left / 60)}m ${left % 60}s left`, done / todo.length);
      }
    }));
    progress("Grouping similar photos…", 1);
    await new Promise(res => setTimeout(res, 20));
    session.analysed = true; session.savedAt = Date.now();
    await cache.putSession(session);
    const failed = todo.length - analyses.size;
    if (failed) console.log(`${failed} images could not be decoded and are not shown`);
    showReview(r.photos, analyses);
  } catch (e) {
    progress(`Could not read archive: ${e instanceof Error ? e.message : e}`);
    $("drop").hidden = false;
  }
}

/** On a return visit: straight to the review UI from stored results, no zip needed. */
async function restore(s: cache.Session) {
  progress("Restoring your last session…");
  const records = await cache.allRecords(s.archiveId);
  const photos = s.photos.map(photoOf);
  const analyses = new Map<Photo, Analysis>();
  for (const p of photos) { const r = records.get(p.key); if (r) analyses.set(p, fromRecord(p, r)); }
  showReview(photos, analyses);
}

/**
 * Reattach the zip so full-size views work. With remembered handles this is at
 * most Chrome's one-click "allow"; otherwise (or if interactive) the user picks it.
 */
async function reconnect(interactive: boolean): Promise<boolean> {
  if (!session || !DATA) return false;
  let files = await cache.reopen(session).catch(() => null);
  if (!files && interactive) {
    const picked = cache.canPickHandles() ? await cache.pickWithHandles() : await pickWithInput();
    if (!picked) return false;
    if (cache.archiveIdOf(picked.files) !== session.archiveId) {
      alert("That isn't the same archive this review was built from. Use Start over to open a different one.");
      return false;
    }
    files = picked.files;
    if (picked.handles.length) { session.handles = picked.handles; await cache.putSession(session); }
  }
  if (!files) return false;
  lastSidecars = await attachEntries(DATA.items.map(d => d.photo), files);
  lastFiles = files;
  return true;
}

function pickWithInput(): Promise<{ files: File[]; handles: any[] } | null> {
  return new Promise(res => {
    const i = Object.assign(document.createElement("input"), { type: "file", accept: ".zip", multiple: true });
    i.onchange = () => res(i.files?.length ? { files: [...i.files], handles: [] } : null);
    i.click();
  });
}

document.addEventListener("click", async e => {
  if ((e.target as HTMLElement).id !== "reconnect") return;
  if (await reconnect(true)) showLB();
});

// Choosing files: prefer the picker that returns handles, so the zip can be
// reopened on later visits without asking.
$("file").onchange = () => load([...$("file").files]);
document.querySelector("#drop label")!.addEventListener("click", async e => {
  if (!cache.canPickHandles()) return;      // fall back to the plain file input
  e.preventDefault();
  const picked = await cache.pickWithHandles();
  if (picked) load(picked.files, picked.handles);
});
const drop = $("drop");
drop.ondragover = (e: DragEvent) => { e.preventDefault(); drop.classList.add("over"); };
drop.ondragleave = () => drop.classList.remove("over");
drop.ondrop = async (e: DragEvent) => {
  e.preventDefault(); drop.classList.remove("over");
  const items = [...e.dataTransfer!.items].filter(i => i.kind === "file");
  const files = [...e.dataTransfer!.files];
  const handles = (await Promise.all(items.map(i => (i as any).getAsFileSystemHandle?.() ?? null))).filter(Boolean);
  load(files, handles.length === files.length ? handles : undefined);
};

$("startOver").onclick = async () => {
  if (!confirm("Forget this archive and start over?\n\nThe saved thumbnails and analysis are deleted from this browser, " +
               "and you can open a different Takeout. Your marks and export history are kept.")) return;
  await cache.clearAll();
  location.reload();
};

(async () => {
  session = await cache.getSession().catch(() => undefined);
  if (!session) return;
  const names = session.files.map(f => f.name).join(", ");
  if (session.analysed) return restore(session);
  // Interrupted mid-analysis: offer to pick up where it stopped.
  const done = (await cache.allRecords(session.archiveId)).size;
  const total = session.photos.filter(p => !p.artifact).length;
  $("resume").hidden = false;
  $("resume").innerHTML = `<b>Analysis of ${esc(names)} stopped at ${done.toLocaleString()} of ${total.toLocaleString()} photos.</b>
    <button class="act primary" id="resumeBtn" style="margin-left:8px">Resume</button>
    <button class="act" id="discardBtn">Start over</button>`;
  $("resumeBtn").onclick = async () => {
    const files = await cache.reopen(session!).catch(() => null)
      ?? (cache.canPickHandles() ? (await cache.pickWithHandles())?.files : (await pickWithInput())?.files);
    if (files) load(files);
  };
  $("discardBtn").onclick = async () => { await cache.clearAll(); location.reload(); };
})();

// ---- delete checklist ----------------------------------------------------------
// Google offers no delete API, so deleting happens on photos.google.com. Each
// Takeout sidecar records the item's own page there, so this walks the marked
// items largest first and opens each one in a side window: the user presses
// Google's delete shortcut, comes back, and confirms. Largest first because a
// few items usually hold most of the space, so stopping early is fine.
const skipped = new Set<number>();
let delPos = 0, delOpened = -1;
let delWin: Window | null = null;

/** Marked items, largest first. `all` ignores the include-free toggle. */
function queue(all = false): Item[] {
  if (!DATA) return [];
  const free = !all && !$("delFree").checked;
  return DATA.items
    .filter(d => (marked.has(d.idx) || deleted.has(d.idx)) && (!free || d.counts))
    .sort((a, b) => b.bytes - a.bytes);
}
// authuser makes Google open the item in the signed-in account even when the
// browser has several Google accounts and another one is the default.
const linkOf = (d: Item) => (d.photo.url
  ?? `https://photos.google.com/search/${encodeURIComponent(d.name.replace(/\.[^.]+$/, ""))}`)
  + (account ? `?authuser=${encodeURIComponent(account.email)}` : "");

function nextOpen(q: Item[], from: number, dir = 1): number {
  for (let i = from; i >= 0 && i < q.length; i += dir)
    if (!deleted.has(q[i].idx) && !skipped.has(q[i].idx)) return i;
  return -1;
}

function openDel() {
  if (!DATA) return;
  const q = queue();
  delPos = Math.max(0, nextOpen(q, 0));
  $("del").classList.add("open");
  renderDel();
  if (!ext) detectExt().then(r => { if (r) { ext = r; renderDel(); } });
}
const closeDel = () => { $("del").classList.remove("open"); applyFilter(); updateCounts(); };

function renderDel() {
  const q = queue();
  const total = q.reduce((n, d) => n + (d.counts ? d.bytes : 0), 0);
  const gone = q.reduce((n, d) => n + (deleted.has(d.idx) && d.counts ? d.bytes : 0), 0);
  const nDone = q.filter(d => deleted.has(d.idx)).length;
  $("delProgress").innerHTML = `<b>${nDone.toLocaleString()}</b> of ${q.length.toLocaleString()} deleted · ` +
    `<b>${fmt(gone)}</b> of ${fmt(total)} freed` + (skipped.size ? ` · ${skipped.size} skipped` : "");
  $("delBar").style.width = total ? `${(100 * gone / total).toFixed(1)}%` : "0";
  const noLinks = q.length > 0 && q.every(d => !d.photo.url);
  $("delNoLinks").hidden = !noLinks;

  const d = q[delPos];
  $("delEmpty").hidden = !!q.length;
  $("delCard").hidden = !d;
  if (d) {
    const done = deleted.has(d.idx);
    $("delThumb").src = d.thumb;
    $("delName").textContent = d.name;
    const date = d.ts ? new Date(d.ts * 1000).toLocaleDateString(undefined, { dateStyle: "medium" }) : "no date";
    $("delMeta").textContent = `${date} · ${fmt(d.bytes)}` + (d.video ? ` · video ${d.duration ? dur(d.duration) : ""}` : "") +
      (d.album ? ` · ${d.album}` : "") + (d.counts ? "" : " · frees nothing (pre-June-2021)");
    $("delPos").textContent = `${delPos + 1} of ${q.length}`;
    $("delOpen").textContent = d.photo.url ? "Open in Google Photos ↗" : "Search Google Photos for it ↗";
    $("delOpen").title = d.photo.url ? "" : "No direct link in the Takeout for this file — searching by its file name instead";
    $("delDone").hidden = done;
    $("delUndo").hidden = !done;
    $("delNote").textContent = done ? "✓ Deleted" : (delOpened === d.idx ? "Deleted it there? Press D." : "");
    $("delCard").classList.toggle("done", done);
  }

  // Queue, with a line where the running total passes 80% of the space.
  let run = 0, line = false;
  $("delList").innerHTML = q.map((x, i) => {
    run += x.counts ? x.bytes : 0;
    const pct = total ? Math.round(100 * run / total) : 0;
    let h = `<div class="drow${i === delPos ? " cur" : ""}${deleted.has(x.idx) ? " done" : ""}${skipped.has(x.idx) ? " skip" : ""}" data-i="${i}">
      <img loading="lazy" src="${x.thumb}" alt=""><span class="dname">${esc(x.name)}</span>
      <span class="stat">${fmt(x.bytes)}</span><span class="stat dpct">${pct}%</span></div>`;
    if (!line && pct >= 80 && i < q.length - 1) {
      line = true;
      h += `<div class="dline">The ${i + 1} item${i ? "s" : ""} above hold 80% of the space</div>`;
    }
    return h;
  }).join("");
  $("delList").querySelector(".cur")?.scrollIntoView({ block: "nearest" });
  renderExt();
  updateCounts();
}

function delOpen() {
  const d = queue()[delPos]; if (!d) return;
  const w = Math.min(1100, Math.round(screen.availWidth * 0.6)), h = screen.availHeight;
  const left = (screen as any).availLeft + screen.availWidth - w;
  delWin = window.open(linkOf(d), "gphotos-delete", `popup,width=${w},height=${h},left=${left},top=0`);
  delWin?.focus();
  delOpened = d.idx;
  renderDel();
}
function delMark(isDone: boolean) {
  const q = queue(), d = q[delPos]; if (!d) return;
  if (isDone) { deleted.add(d.idx); skipped.delete(d.idx); } else deleted.delete(d.idx);
  saveDeleted(); paint(d.idx);
  if (isDone) delAdvance(true); else renderDel();
}
function delAdvance(open: boolean) {
  const q = queue();
  const n = nextOpen(q, delPos + 1);
  if (n < 0) { delOpened = -1; renderDel(); return; }
  delPos = n;
  if (open && $("delAuto").checked && delWin && !delWin.closed) delOpen(); else renderDel();
}

$("delOpen").onclick = delOpen;
$("delDone").onclick = () => delMark(true);
$("delUndo").onclick = () => delMark(false);
$("delSkip").onclick = () => { const d = queue()[delPos]; if (d) skipped.add(d.idx); delAdvance(false); };
$("delKeep").onclick = () => {
  const d = queue()[delPos]; if (!d) return;
  marked.delete(d.idx); deleted.delete(d.idx); save(); saveDeleted(); paint(d.idx);
  const q = queue(); delPos = Math.min(delPos, q.length - 1); renderDel();
};
$("delClose").onclick = closeDel;
$("delFree").onchange = () => { delPos = Math.max(0, nextOpen(queue(), 0)); renderDel(); };
$("delList").onclick = (e: MouseEvent) => {
  const r = (e.target as HTMLElement).closest<HTMLElement>(".drow"); if (!r) return;
  delPos = +r.dataset.i!; renderDel();
};
$("delRead").onclick = () => readLinks();
document.addEventListener("keydown", e => {
  if (!$("del").classList.contains("open") || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase(), q = queue();
  if (k === "escape") closeDel();
  else if (k === "enter" || k === "o") { e.preventDefault(); delOpen(); }
  else if (k === "d") delMark(true);
  else if (k === "u") delMark(false);
  else if (k === "s") $("delSkip").click();
  else if (k === "k") $("delKeep").click();
  else if (k === "arrowdown" || k === "arrowright") { delPos = Math.min(q.length - 1, delPos + 1); renderDel(); }
  else if (k === "arrowup" || k === "arrowleft") { delPos = Math.max(0, delPos - 1); renderDel(); }
  else return;
  e.preventDefault();
});
// Coming back from the Google Photos window: make the next step obvious.
window.addEventListener("focus", () => { if ($("del").classList.contains("open")) renderDel(); });

// ---- deleter extension ---------------------------------------------------------
// Optional. When installed, it does the clicking: opens each item in a tab it
// controls, clicks Move to trash and confirms, and reports back per item.
const EXT_ID: string = import.meta.env.VITE_EXTENSION_ID || "eondgmohlephehgbkablkpmlncngmpha";
const rt = () => (window as any).chrome?.runtime;
let ext: { version: string } | null = null;
let extPort: any = null;
let extStatus = "";

function detectExt(): Promise<{ version: string } | null> {
  return new Promise(res => {
    if (!rt()?.sendMessage) return res(null);
    try {
      rt().sendMessage(EXT_ID, { type: "ping" }, (r: any) => { void rt().lastError; res(r?.ok ? r : null); });
    } catch { res(null); }
  });
}

function renderExt() {
  const todo = queue().filter(d => !deleted.has(d.idx) && !skipped.has(d.idx) && d.photo.url);
  $("extGet").hidden = !!ext;
  $("extRun").hidden = !ext || !!extPort;
  $("extTest").hidden = !ext || !!extPort;
  $("extStop").hidden = !extPort;
  $("extRun").textContent = `Delete ${todo.length.toLocaleString()} automatically`;
  $("extRun").disabled = $("extTest").disabled = !todo.length;
  $("extStatus").textContent = extStatus;
}

function runExt(dryRun: boolean) {
  const todo = queue().filter(d => !deleted.has(d.idx) && !skipped.has(d.idx) && d.photo.url);
  const items = (dryRun ? todo.slice(0, 3) : todo);
  if (!items.length) return;
  const bytes = items.reduce((n, d) => n + (d.counts ? d.bytes : 0), 0);
  if (!dryRun && !confirm(`Move ${items.length.toLocaleString()} item${items.length > 1 ? "s" : ""} (${fmt(bytes)}) to Google Photos Trash?\n\n` +
      `The extension opens each one in a new tab and clicks Move to trash, largest first. You can stop at any time.\n` +
      `Items stay restorable in Google Photos Trash for 60 days.`)) return;
  const byKey = new Map(items.map(d => [d.key, d]));
  let done = 0, failedRow = 0, nDel = 0, nFail = 0, lastReason = "";
  extPort = rt().connect(EXT_ID);
  extStatus = dryRun ? "Checking the first 3 links — nothing is deleted…" : "Starting…";
  extPort.onMessage.addListener((m: any) => {
    const d = m.key ? byKey.get(m.key) : undefined;
    if (m.type === "item" && d) {
      const i = queue().indexOf(d);
      if (i >= 0) delPos = i;
      if (m.status === "working") { extStatus = `${dryRun ? "Checking" : "Deleting"} ${d.name}…`; }
      else {
        done++;
        if (m.status === "deleted") { deleted.add(d.idx); saveDeleted(); paint(d.idx); failedRow = 0; nDel++; }
        else if (m.status === "checked") failedRow = 0;
        else {
          skipped.add(d.idx); failedRow++; nFail++; lastReason = `${d.name}: ${m.reason}`;
          console.warn("deleter:", d.name, m.status, m.reason);
        }
        extStatus = `${done} of ${items.length}` + (m.reason ? ` · ${d.name}: ${m.reason}` : "");
        // Something systematic (wrong account, Google changed its page): stop rather than skip everything.
        if (failedRow >= 3) { extPort?.postMessage({ type: "stop" }); extStatus += " · stopped after 3 failures in a row"; }
      }
    } else if (m.type === "done") {
      extStatus = dryRun
        ? (nFail ? `Test: ${nFail} of ${items.length} failed — ${lastReason}` : `Test passed: ${done} items open and show Move to trash. Nothing was deleted.`)
        : `${m.stopped ? "Stopped" : "Finished"}: ${nDel} moved to trash` + (nFail ? `, ${nFail} skipped (last: ${lastReason})` : "");
      if (dryRun) for (const x of items) skipped.delete(x.idx);
      extPort?.disconnect(); extPort = null;
    }
    renderDel();
  });
  extPort.onDisconnect.addListener(() => { void rt().lastError; extPort = null; renderDel(); });
  extPort.postMessage({ type: "run", dryRun, items: items.map(d => ({ key: d.key, url: linkOf(d), name: d.name })) });
  renderDel();
}
$("extRun").onclick = () => runExt(false);
$("extTest").onclick = () => runExt(true);
$("extStop").onclick = () => { extPort?.postMessage({ type: "stop" }); extStatus = "Stopping after the current item…"; renderExt(); };
detectExt().then(r => {
  ext = r;
  if (r) { $("extLink").hidden = true; $("extIntro").textContent = `Photo Triage extension ${r.version} is installed: the delete screen can move photos to Google Photos Trash for you.`; }
  if ($("del").classList.contains("open")) renderDel();
});

/** For sessions analysed before links were read: get them from the zip's sidecars. */
async function readLinks() {
  if (!session) return;
  const btn = $("delRead");
  btn.disabled = true; btn.textContent = "Reading…";
  try {
    if (!lastSidecars && !(await reconnect(true))) return;
    const photos = session.photos.map(photoOf);
    await readDates(photos, lastSidecars!, () => {});
    session.photos = photos.map(metaOf);
    await cache.putSession(session);
    const files = lastFiles;
    await restore(session);
    if (files) await attachEntries(DATA!.items.map(d => d.photo), files);
    openDel();
  } finally { btn.disabled = false; btn.textContent = "Read links from the Takeout zip"; }
}

// ---- Google account ----------------------------------------------------------
function setTakeoutLinks(email: string) {
  const q = email ? `?authuser=${encodeURIComponent(email)}` : "";
  $("takeoutLink").href = "https://takeout.google.com/settings/takeout/custom/photos" + q;
  $("manageLink").href = "https://takeout.google.com/manage" + q;
}
$("acct").oninput = () => setTakeoutLinks($("acct").validity.valid ? $("acct").value : "");

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

function showQuota(q: SavedQuota | null) {
  const btn = $("quotaBtn");
  if (!account) return;
  quota = q ? { email: account.email, used: q.usage, limit: q.limit } : null;
  btn.textContent = q
    ? `${fmt(q.usage)} of ${fmt(q.limit)} used · ${ago(q.at)}`
    : (hasConsent(account.email) ? "Refresh storage" : "Check my storage");
  btn.title = q ? "Click to refresh" : (hasConsent(account.email) ? "" : "First time: Google asks you to allow read access to your storage total");
  updateCounts();
}

async function checkQuota(interactive: boolean) {
  if (!account) return;
  const email = account.email, btn = $("quotaBtn");
  btn.disabled = true;
  if (interactive) btn.textContent = "Checking…";
  try {
    const q = await fetchQuota(email, interactive);
    if (account?.email === email) showQuota(q);
  } catch (e) {
    if (account?.email !== email) return;
    showQuota(savedQuota(email));                 // keep the last good reading
    if (!(e instanceof NeedsClick) && interactive) alert(`Couldn't read storage: ${e instanceof Error ? e.message : e}`);
  } finally { btn.disabled = false; }
}

function showAccount(a: Account | null) {
  const changed = a?.email !== account?.email;
  account = a;
  $("gsi").hidden = !!a; $("who").hidden = !a; $("acctRow").hidden = !!a;
  setTakeoutLinks(a?.email ?? ($("acct").validity.valid ? $("acct").value : ""));
  if (a) { $("avatar").src = a.picture; $("whoName").textContent = a.email; }
  if (changed) {
    quota = null;
    if (DATA) { hydrate(); buildFilters(); applyFilter(); }
    if (a) {
      showQuota(savedQuota(a.email));             // last reading, instantly
      checkQuota(false);                          // then refresh if it can without asking
    }
    updateCounts();
  }
}
$("signOut").onclick = () => signOut(showAccount);
$("quotaBtn").onclick = () => checkQuota(true);
{ const a = account; account = null; showAccount(a); }   // first paint for a returning user
if (!CLIENT_ID) $("gsi").innerHTML = `<span class="stat">Sign-in not configured</span>`;
initSignIn($("gsi"), showAccount).catch(e => ($("gsi").textContent = String(e)));
