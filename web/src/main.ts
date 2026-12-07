// Photo Triage: setup, review, viewers, delete page, deleter-extension bridge
// and Google account handling. All data comes from the Takeout zips read in
// this tab; nothing is uploaded.
//
// Every screen is a hash route (#/setup/2, #/review/dupe, #/view/<key>,
// #/compare/<group>, #/delete), so the browser's Back button always does the
// obvious thing — including closing a full-screen viewer.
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

// ---- in-app modal (instead of the browser's confirm/alert) ----------------------
interface Ask { title: string; body?: string; ok?: string; cancel?: string | null; danger?: boolean }
function ask(o: Ask): Promise<boolean> {
  const d = $("modal") as HTMLDialogElement;
  if (d.open) d.close("");
  $("mTitle").textContent = o.title;
  $("mBody").textContent = o.body ?? ""; $("mBody").hidden = !o.body;
  $("mOk").textContent = o.ok ?? "OK";
  $("mOk").className = "btn " + (o.danger ? "dangerfill" : "primary");
  $("mCancel").hidden = o.cancel === null; $("mCancel").textContent = o.cancel ?? "Cancel";
  d.returnValue = "";
  d.showModal();
  (o.danger ? $("mCancel") : $("mOk")).focus();   // a risky choice is never the default
  return new Promise(res => d.addEventListener("close", () => res(d.returnValue === "ok"), { once: true }));
}
const tell = (title: string, body?: string) => ask({ title, body, cancel: null }).then(() => {});
const modalOpen = () => ($("modal") as HTMLDialogElement | null)?.open ?? false;
// A click on the backdrop (outside the box, not just on its padding) cancels.
$("modal").addEventListener("click", (e: MouseEvent) => {
  if (e.target !== $("modal")) return;             // a button inside (incl. keyboard Enter, which has no coordinates)
  const r = ($("modal") as HTMLElement).getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) $("modal").close("");
});
const PAGE = 240, GPAGE = 40;
// Photos taken before 1 June 2021 under the old "High quality" tier are quota-exempt.
const FREE_BEFORE = Date.UTC(2021, 5, 1) / 1000;

let DATA: { items: Item[]; blur_p10: number } | null = null;
let quota: Quota | null = null;
let view: Item[] = [], groups: Group[] = [], shown = 0, gshown = 0;
// The delete queue ("marked") and deleted state are stored by photo identity
// (CRC32:size of the file, which is what the zip records), never by array
// position, and per Google account, so two accounts in one browser never mix.
const marked = new Set<number>();
// Confirmed deleted in Google Photos by the user (or the deleter extension).
const deleted = new Set<number>();
let byIdx = new Map<number, Item>();
let byKey = new Map<string, Item>();
let account: Account | null = savedAccount();

const fmt = (b: number) => b >= 1073741824 ? (b / 1073741824).toFixed(2) + " GB"
  : b >= 1048576 ? (b / 1048576).toFixed(1) + " MB"
  : (b / 1024).toFixed(0) + " KB";
const dur = (s: number) => s >= 3600
  ? `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`
  : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as any)[c]);
const enc = encodeURIComponent;
const plural = (n: number, w: string) => `${n.toLocaleString()} ${w}${n === 1 ? "" : "s"}`;

const FILTERS: Record<string, { label: string; grouped?: boolean; fn: (d: Item) => boolean }> = {
  dupe:       { label: "Duplicates", grouped: true, fn: d => d.dupe != null },
  video:      { label: "Videos", fn: d => d.video },
  big:        { label: "Large files", fn: d => d.bytes > 6 * 1048576 },
  blurry:     { label: "Blurry", fn: d => !d.video && d.blur < DATA!.blur_p10 },
  screenshot: { label: "Screenshots", fn: d => !d.video && d.screenshot },
  dark:       { label: "Too dark", fn: d => !d.video && d.mean < 42 },
  flat:       { label: "Documents & blank", fn: d => !d.video && d.std < 22 },
  all:        { label: "Everything", fn: () => true },
  marked:     { label: "Queued", fn: d => marked.has(d.idx) && !deleted.has(d.idx) },
  deleted:    { label: "Deleted", fn: d => deleted.has(d.idx) },
};
const REVIEW_NAV = ["dupe", "video", "big", "blurry", "screenshot", "dark", "flat", "all"];
const LIST_NAV = ["marked", "deleted"];
const HINTS: Record<string, string> = {
  dupe: `<b>Each group is photos that look alike — check before deleting.</b> They are matched by
        visual similarity, so a group can hold genuinely different shots. The green photo is the largest
        file and the suggested keeper. Click a photo to queue it, <b>⤢</b> to see it full screen, or
        <b>Compare side by side</b> to go through a group copy by copy.`,
  blurry: `The softest 10% <b>by measurement, not by verdict</b> — the sharpest ones here may be fine. Worst first.`,
  marked: `<b>Queued for delete.</b> Click a photo to take it out of the queue.`,
  deleted: `<b>Items moved to Google Photos Trash.</b> They stay there for 30 days and free space once the Trash
        is emptied. If you restored one, click it here to unmark it.`,
  all: `Everything in the library, largest first.`,
  video: `<b>Videos, largest first.</b> One long video often frees more space than dozens of duplicate photos.
        Open one with <b>⤢</b> to watch it before deciding.`,
  big: `Files over 6 MB, largest first.`,
  screenshot: `Detected from file names and phone screen shapes.`,
  dark: `Very low brightness — pocket shots and lens-cap frames.`,
  flat: `Very little detail — blank frames, scans and documents.`,
};
let active = "dupe";

// ---- persistence ------------------------------------------------------------
const store = (name: string) => `${account?.email ?? "anon"}:${name}`;
const toKeys = (s: Set<number>) => [...s].map(i => byIdx.get(i)?.key).filter(Boolean);
const save = () => localStorage.setItem(store("marked"), JSON.stringify(toKeys(marked)));
const saveDeleted = () => localStorage.setItem(store("deleted"), JSON.stringify(toKeys(deleted)));
function hydrate() {
  marked.clear(); deleted.clear();
  if (!DATA) return;
  const load = (name: string, into: Set<number>) => {
    let raw: string[];
    try { raw = JSON.parse(localStorage.getItem(store(name)) || "[]"); } catch { raw = []; }
    for (const k of raw) { const d = byKey.get(k); if (d) into.add(d.idx); }
  };
  load("marked", marked);
  load("deleted", deleted);
  // The exported-list feature was removed; drop its leftover history.
  localStorage.removeItem(store("exported")); localStorage.removeItem(store("exportRuns"));
}
function toggleQueue(idx: number, on = !marked.has(idx)) {
  on ? marked.add(idx) : marked.delete(idx);
  paint(idx); save(); updateCounts();
}

// ---- setup progress -------------------------------------------------------------
// Three steps; the sidebar checklist shows them until all are done or skipped.
const flag = (k: string) => localStorage.getItem("pt:" + k) === "1";
const setFlag = (k: string) => localStorage.setItem("pt:" + k, "1");
const step1Done = () => flag("exported") || !!session || !!DATA;
const step2Done = () => !!DATA;
const step3Done = () => !!ext;
const setupFinished = () => step1Done() && step2Done() && (step3Done() || flag("extSkip"));
const firstStep = () => !step1Done() ? 1 : !step2Done() ? 2 : (!step3Done() && !flag("extSkip")) ? 3 : 0;

function renderSetupBox(cur = 0) {
  if (setupFinished() && cur === 0) { $("setupBox").innerHTML = ""; return; }
  const done = [step1Done(), step2Done(), step3Done()];
  const labels = ["Export from Takeout", "Open your export", "Delete helper"];
  const next = firstStep();
  $("setupBox").innerHTML = `<div class="setup"><div class="row spread"><b>Get set up</b><span class="stat">${done.filter(Boolean).length} of 3</span></div>
    <div class="bar" style="margin:-2px 0 6px"><i style="width:${Math.round(done.filter(Boolean).length * 100 / 3)}%"></i></div>
    <ol>${labels.map((l, i) => {
      const n = i + 1, st = done[i] ? "done" : (n === (cur || next) ? "cur" : "");
      return `<li><a href="#/setup/${n}" class="${st}"${n === cur ? ' aria-current="step"' : ""}><span class="o">${done[i] ? "✓" : ""}</span>
        <span>${l}${n === 3 ? ' <span class="opt">optional</span>' : ""}</span></a></li>`;
    }).join("")}</ol></div>`;
}

// ---- sidebar ----------------------------------------------------------------------
const onlyCountsOn = () => $("onlyCounts").checked;
function renderNav() {
  const cur = location.hash;
  const link = (href: string, label: string, n = "") =>
    `<a class="navl" href="${href}"${cur === href || (href === "#/delete" && cur.startsWith("#/delete")) ? ' aria-current="page"' : ""}>` +
    `<span>${label}</span><span class="n">${n}</span></a>`;
  let html = "";
  if (DATA) {
    const counts: Record<string, number> = {};
    const keys = [...REVIEW_NAV, ...LIST_NAV];
    for (const k of keys) counts[k] = 0;
    const oc = onlyCountsOn();
    for (const d of DATA.items) {
      if ((oc && !d.counts) || !dateMatches(d)) continue;
      for (const k of keys) if (FILTERS[k].fn(d)) counts[k]++;
    }
    html += `<p class="navh">Review</p>` + REVIEW_NAV.map(k => link(`#/review/${k}`, FILTERS[k].label, counts[k].toLocaleString())).join("");
    html += `<p class="navh">Your lists</p>` + LIST_NAV.map(k => link(`#/review/${k}`, FILTERS[k].label, counts[k].toLocaleString())).join("");
    const left = queue(true).filter(d => !deleted.has(d.idx)).length;
    html += `<p class="navh">Finish</p>` + link("#/delete", "Delete queue", left ? left.toLocaleString() : "");
  }
  html += link(`#/setup/${firstStep() || 3}`, "Setup &amp; extension");
  $("sideNav").innerHTML = html;
}

// ---- review -----------------------------------------------------------------------
const MONTHS = ["January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December"];
const SORTS: Record<string, string> = {
  recover: "Most space first", newest: "Newest first", oldest: "Oldest first", largest: "Largest files",
};
// Local time, not UTC: a photo taken at 9pm on the 31st should not land in the next month.
const ymOf = (d: Item) => { const t = new Date(d.ts! * 1000); return [t.getFullYear(), t.getMonth()]; };

const stateOf = (idx: number) => deleted.has(idx) ? "deleted" : marked.has(idx) ? "pending" : "";
function paint(idx: number) {
  for (const el of document.querySelectorAll(`.cell[data-idx="${idx}"]`)) {
    el.classList.remove("pending", "deleted");
    const s = stateOf(idx);
    if (s) el.classList.add(s);
  }
}
function paintAll() { for (const el of document.querySelectorAll<HTMLElement>(".cell")) paint(+el.dataset.idx!); }

function buildDateControls() {
  const years = new Set<number>();
  for (const d of DATA!.items) if (d.ts) years.add(new Date(d.ts * 1000).getFullYear());
  const ys = [...years].sort((a, b) => b - a);
  $("year").innerHTML = '<option value="">All</option>' + ys.map(y => `<option value="${y}">${y}</option>`).join("");
  $("month").innerHTML = '<option value="">All</option>' + MONTHS.map((m, i) => `<option value="${i}">${m}</option>`).join("");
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
  if (!DATA) { renderNav(); return; }
  let real = 0, nLeft = 0;
  for (const d of DATA.items) {
    if (deleted.has(d.idx) || !marked.has(d.idx)) continue;
    nLeft++;
    if (d.counts) real += d.bytes;
  }
  $("queueBtn").classList.toggle("primary", nLeft > 0);
  $("queueN").textContent = nLeft.toLocaleString();
  $("markSize").textContent = nLeft ? `· ${fmt(real)}` : "";
  $("clearAll").hidden = !nLeft;

  // A byte count means little without knowing what it does to the 15 GB ceiling:
  // the queue's share is drawn hatched at the end of the used part of the bar.
  const q = quota;
  if (q) {
    const pct = (n: number) => Math.min(100, Math.max(0, 100 * n / q.limit));
    const frees = Math.min(real, q.used);
    $("mKeep").style.width = pct(q.used - frees) + "%";
    $("mFrees").style.width = pct(frees) + "%";
    $("mBar").classList.toggle("high", q.used / q.limit > .9);
    $("mBar").setAttribute("aria-label", `${Math.round(pct(q.used))}% of storage used`);
    $("mPct").textContent = `${Math.round(pct(q.used))}%`;
    $("projection").textContent = frees ? `Deleting the queue frees ${fmt(frees)}` : "";
  }
  renderNav();
}

function reasonOf(d: Item): string {
  if (d.dupe != null && groupItems(d.dupe).length > 1) return `duplicate (${groupItems(d.dupe).length} similar photos)`;
  if (d.video) return "video";
  if (d.screenshot) return "screenshot";
  if (d.blur < DATA!.blur_p10) return "blurry";
  if (d.std < 22) return "document or blank";
  if (d.mean < 42) return "too dark";
  if (d.bytes > 6 * 1048576) return "large file";
  return "";
}

function cellHTML(d: Item, keeper: boolean) {
  const date = d.ts ? new Date(d.ts * 1000).toISOString().slice(0, 10) : "—";
  let tag = "";
  if (d.video) tag = `▶ ${d.duration ? dur(d.duration) : "VIDEO"}`;
  else if (d.screenshot) tag = "SHOT";
  else if (d.blur < DATA!.blur_p10) tag = "SOFT";
  else if (d.std < 22) tag = "FLAT";
  else if (d.mean < 42) tag = "DARK";
  return `<div class="cell ${stateOf(d.idx)}${keeper ? " keeper" : ""}" data-idx="${d.idx}" title="Click to queue or unqueue">
      <img loading="lazy" src="${d.thumb}" alt="">
      ${keeper ? '<span class="badge keep">Keep</span>' : (tag ? `<span class="badge">${tag}</span>` : "")}
      ${d.counts ? "" : '<span class="nofree" title="Taken before June 2021: uses no storage">free</span>'}
      <a class="zoom" href="#/view/${enc(d.key)}" aria-label="Open ${esc(d.name)} full screen">⤢</a>
      <div class="meta">${date} · ${fmt(d.bytes)} · ${d.w ? `${d.w}×${d.h}` : "video"}<br>${esc((d.album || "").slice(0, 22))}</div>
    </div>`;
}

function renderGroups() {
  const host = $("groups");
  const slice = groups.slice(gshown, gshown + GPAGE);
  if (!slice.length) return;
  host.insertAdjacentHTML("beforeend", slice.map(g => {
    const total = g.items.reduce((a, d) => a + d.bytes, 0);
    const date = g.ts ? new Date(g.ts * 1000).toLocaleDateString(undefined, { month: "short", year: "numeric" }) : "";
    return `<section class="group" data-g="${g.id}">
      <div class="ghead">
        <b>${g.items.length} similar photos</b>
        <span class="stat">${date ? date + " · " : ""}${fmt(total)} total · ${fmt(g.waste)} can be freed</span>
        <a class="btn" href="#/compare/${g.id}">⤢ Compare side by side</a>
        <button class="btn" data-mark-group="${g.id}">Queue all but the keeper</button>
      </div>
      <div class="gitems">${g.items.map((d, i) => cellHTML(d, i === 0)).join("")}</div>
    </section>`;
  }).join(""));
  gshown += slice.length;
}

function renderMore() {
  if (!DATA || $("pReview").hidden) return;
  if (FILTERS[active].grouped) return renderGroups();
  const slice = view.slice(shown, shown + PAGE);
  if (!slice.length) return;
  $("grid").insertAdjacentHTML("beforeend", slice.map(d => cellHTML(d, false)).join(""));
  shown += slice.length;
}

/** Recompute the current category's items/groups (no rendering). */
function computeView() {
  const onlyCounts = onlyCountsOn();
  const pass = (d: Item) => FILTERS[active].fn(d) && (!onlyCounts || d.counts) && dateMatches(d);
  const sort = $("sort").value;
  if (FILTERS[active].grouped) {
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
    view = groups.flatMap(g => g.items);
  } else {
    view = DATA!.items.filter(pass);
    if (sort === "newest") view.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    else if (sort === "oldest") view.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    else if (active === "blurry" && sort === "recover") view.sort((a, b) => a.blur - b.blur);  // worst first
    else view.sort((a, b) => b.bytes - a.bytes);
  }
}

let rendered = "";   // which category/filters the grid currently shows
function applyFilter() {
  computeView();
  $("grid").innerHTML = ""; $("groups").innerHTML = "";
  shown = gshown = 0;
  const grouped = !!FILTERS[active].grouped;
  $("rTitle").textContent = FILTERS[active].label;
  $("autoDupes").hidden = !grouped;
  $("hint").innerHTML = HINTS[active] || "";
  if (grouped) {
    const w = groups.reduce((a, g) => a + g.waste, 0);
    $("summary").innerHTML = `${plural(groups.length, "group")} · ${view.length.toLocaleString()} photos · <b>${fmt(w)}</b> can be freed`;
    $("empty").hidden = groups.length > 0;
  } else {
    const b = view.reduce((a, d) => a + d.bytes, 0);
    $("summary").innerHTML = `${plural(view.length, "item")} · ${fmt(b)}`;
    $("empty").hidden = view.length > 0;
  }
  rendered = reviewKey();
  renderMore();
}
const reviewKey = () => [active, onlyCountsOn(), $("year").value, $("month").value, $("sort").value].join("|");

document.getElementById("pReview")!.addEventListener("click", e => {
  const t = e.target as HTMLElement;
  if (t.closest("a")) return;                          // ⤢ and Compare are links
  const gbtn = t.closest<HTMLElement>("[data-mark-group]");
  if (gbtn) {
    const g = groups.find(x => x.id === +gbtn.dataset.markGroup!)!;
    g.items.slice(1).forEach(d => { marked.add(d.idx); paint(d.idx); });
    save(); updateCounts(); return;
  }
  const cell = t.closest<HTMLElement>(".cell"); if (!cell) return;
  const idx = +cell.dataset.idx!;
  if (deleted.has(idx)) {
    ask({ title: "Mark this as not deleted?", body: "Only do this if you restored it from Google Photos Trash or never deleted it.", ok: "Mark not deleted" })
      .then(ok => { if (ok) { deleted.delete(idx); saveDeleted(); paint(idx); updateCounts(); } });
  } else toggleQueue(idx);
});

$("autoDupes").onclick = async () => {
  if (!await ask({ title: `Queue all but the keeper in ${plural(groups.length, "group")}?`,
    body: "Every photo except the suggested keeper goes into the delete queue. You can still take any of them out afterwards.",
    ok: "Queue them" })) return;
  groups.forEach(g => g.items.slice(1).forEach(d => marked.add(d.idx)));
  paintAll(); save(); updateCounts();
};
$("clearAll").onclick = async () => {
  if (!await ask({ title: `Clear the delete queue?`, body: `All ${plural(marked.size, "item")} are taken out of the queue. Nothing is deleted.`, ok: "Clear queue", danger: true })) return;
  marked.clear(); paintAll(); save(); updateCounts();
};
$("onlyCounts").addEventListener("change", () => { applyFilter(); updateCounts(); });
for (const id of ["year", "month", "sort"]) {
  $(id).addEventListener("change", (e: Event) => {
    const t = e.target as HTMLSelectElement;
    t.classList.toggle("active", !!t.value && id !== "sort");
    applyFilter(); updateCounts();
    window.scrollTo(0, 0);
  });
}
new IntersectionObserver(es => { if (es[0].isIntersecting) renderMore(); }).observe($("sentinel"));


// ---- full-size media (shared by both viewers) ----------------------------------------
interface Slot { img: HTMLImageElement; vid?: HTMLVideoElement; wait: HTMLElement; stage: HTMLElement; token: number; url: string }
const slot = (img: string, wait: string, stage: string, vid?: string): Slot =>
  ({ img: $(img), vid: vid ? $(vid) : undefined, wait: $(wait), stage: $(stage), token: 0, url: "" });
const vSlot = slot("vImg", "vWait", "vStage", "vVid");
const cKeepSlot = slot("cKeepImg", "cKeepWait", "cKeepStage");
const cSlot = slot("cImg", "cWait", "cStage");

/** Show the thumbnail at once, then the full-size file from the zip. */
async function showMedia(s: Slot, d: Item) {
  const token = ++s.token;
  s.stage.classList.remove("zoomed");
  s.vid?.pause(); if (s.vid) s.vid.hidden = true;
  s.img.hidden = false; s.img.onload = null; s.img.src = d.thumb;
  s.wait.hidden = true;
  try {
    if (!d.photo.entry && !(await reconnect(false))) {
      if (token !== s.token) return;
      s.wait.hidden = false;
      s.wait.innerHTML = `Showing a preview. Full size needs the Takeout zip.<br><br>
        <button class="btn primary" data-reconnect>Choose ${esc(session?.files.map(f => f.name).join(", ") ?? "the zip")}</button>`;
      return;
    }
    const blob = await fullImage(d.photo);
    if (token !== s.token) return;                   // already moved on
    if (s.url) URL.revokeObjectURL(s.url);
    s.url = URL.createObjectURL(blob);
    if (d.video && s.vid) {
      s.img.hidden = true; s.vid.hidden = false;
      s.vid.onerror = () => { s.wait.hidden = false; s.wait.textContent = "This browser can't play this video format."; };
      s.vid.src = s.url;
      return;
    }
    s.img.onerror = () => { s.wait.hidden = false; s.wait.textContent = "Could not display this file."; };
    s.img.src = s.url;
  } catch { if (token === s.token) { s.wait.hidden = false; s.wait.textContent = "Could not decode this file."; } }
}
document.addEventListener("click", async e => {
  if (!(e.target as HTMLElement).closest("[data-reconnect]")) return;
  if (await reconnect(true)) route();
});
$("vImg").onclick = () => $("vStage").classList.toggle("zoomed");

// ---- single viewer: any photo or video ---------------------------------------------------
let vList: Item[] = [], vPos = 0;
const vItem = () => vList[vPos];

function openViewer(key: string) {
  const d = byKey.get(key);
  if (!d) return go(lastReview, true);
  let list = view.includes(d) ? view : DATA!.items;
  vList = list; vPos = list.indexOf(d);
  renderViewer();
}
function renderViewer() {
  const d = vItem(); if (!d) return;
  const inList = vList === view;
  $("vWhere").textContent = `${inList ? FILTERS[active].label : "All items"} · ${(vPos + 1).toLocaleString()} of ${vList.length.toLocaleString()}`;
  const g = d.dupe != null ? groupItems(d.dupe) : [];
  $("vModes").hidden = $("vCompare").hidden = g.length < 2;
  if (g.length > 1) {
    $("vCompare").href = $("vToCompare").href = `#/compare/${d.dupe}/${enc(d.key)}`;
    $("vCompare").textContent = `⤢ Compare with its ${g.length - 1} similar photo${g.length > 2 ? "s" : ""}`;
  }
  $("vName").textContent = d.name;
  const r = reasonOf(d);
  $("vWhy").textContent = r ? `Flagged: ${r}` : "";
  const date = d.ts ? new Date(d.ts * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "unknown";
  const facts: [string, string][] = [
    ["Size", fmt(d.bytes)],
    d.video ? ["Length", d.duration ? dur(d.duration) : "—"] : ["Dimensions", d.w ? `${d.w} × ${d.h}` : "—"],
    ["Taken", date],
    ["Album", d.album || "—"],
    ["Uses storage", d.counts ? "Yes" : "No — free (before June 2021)"],
  ];
  $("vFacts").innerHTML = facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("");
  paintViewerQueue();
  $("vOpen").hidden = !d.photo.url;
  if (d.photo.url) $("vOpen").href = linkOf(d);
  // A strip of neighbours, to see where you are and jump.
  const from = Math.max(0, Math.min(vPos - 4, vList.length - 9));
  $("vStrip").innerHTML = vList.slice(from, from + 9).map((x, i) =>
    `<button type="button" data-vpos="${from + i}" class="${from + i === vPos ? "cur" : marked.has(x.idx) ? "q" : ""}" aria-label="${esc(x.name)}"><img src="${x.thumb}" alt=""></button>`).join("");
  showMedia(vSlot, d);
}
function paintViewerQueue() {
  const d = vItem(); if (!d) return;
  const b = $("vQueue");
  if (deleted.has(d.idx)) { b.textContent = "✓ Deleted in Google Photos"; b.disabled = true; b.classList.remove("q"); return; }
  b.disabled = false;
  const q = marked.has(d.idx);
  b.classList.toggle("q", q);
  b.innerHTML = q ? "Queued for delete — undo <kbd>D</kbd>" : "Add to delete queue <kbd>D</kbd>";
  for (const el of $("vStrip").querySelectorAll("button")) {
    const x = vList[+el.dataset.vpos];
    if (x && !el.classList.contains("cur")) el.classList.toggle("q", marked.has(x.idx));
  }
}
const stepViewer = (n: number) => {
  if (!vList.length) return;
  vPos = (vPos + n + vList.length) % vList.length;
  go(`#/view/${enc(vItem().key)}`, true);
};
$("vPrev").onclick = () => stepViewer(-1);
$("vNext").onclick = () => stepViewer(1);
$("vQueue").onclick = () => { const d = vItem(); if (d && !deleted.has(d.idx)) { toggleQueue(d.idx); paintViewerQueue(); } };
$("vKeepNext").onclick = () => { const d = vItem(); if (d && marked.has(d.idx)) toggleQueue(d.idx, false); stepViewer(1); };
$("vStrip").onclick = (e: MouseEvent) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-vpos]"); if (!b) return;
  vPos = +b.dataset.vpos!; go(`#/view/${enc(vItem().key)}`, true);
};
$("vClose").onclick = () => closeFull();
// Mode switches replace the history entry, so Back still goes straight to the grid.
for (const id of ["vToCompare", "vCompare", "cToSingle"]) $(id).addEventListener("click", (e: MouseEvent) => {
  e.preventDefault(); go((e.currentTarget as HTMLAnchorElement).getAttribute("href")!, true);
});

// ---- compare viewer: a duplicate group, the keeper beside each other copy ------------------
let cGid = -1, cItems: Item[] = [], cPos = 1;

/** Every item of a duplicate group (whatever the filters), largest — the suggested keeper — first. */
function groupItems(gid: number): Item[] {
  return DATA!.items.filter(d => d.dupe === gid).sort((a, b) => b.bytes - a.bytes);
}
/** Group order for previous/next: the review's order when it shows duplicates. */
function groupOrder(): number[] {
  if (active === "dupe" && groups.length) return groups.map(g => g.id);
  const by = new Map<number, Item[]>();
  for (const d of DATA!.items) if (d.dupe != null) { const l = by.get(d.dupe); l ? l.push(d) : by.set(d.dupe, [d]); }
  return [...by.entries()].filter(([, l]) => l.length > 1)
    .map(([id, l]) => { const b = l.map(x => x.bytes).sort((x, y) => y - x); return { id, w: b.slice(1).reduce((s, x) => s + x, 0) }; })
    .sort((a, b) => b.w - a.w).map(g => g.id);
}
function openCompare(gid: number, key?: string) {
  const items = groupItems(gid);
  if (items.length < 2) return go(lastReview, true);
  const reload = gid !== cGid;
  cGid = gid; cItems = items;
  const i = key ? items.findIndex(d => d.key === key) : -1;
  cPos = i >= 1 ? i : (reload || cPos >= items.length ? 1 : cPos);
  const order = groupOrder(), gi = order.indexOf(gid);
  const waste = items.slice(1).reduce((s, d) => s + d.bytes, 0);
  $("cTitle").textContent = `${items.length} similar photos`;
  $("cWhere").textContent = (gi >= 0 ? `· group ${gi + 1} of ${order.length} ` : "") + `· ${fmt(waste)} can be freed`;
  $("cPrevG").disabled = gi <= 0; $("cNextG").disabled = gi < 0 || gi >= order.length - 1;
  const k = items[0];
  $("cKeepMeta").textContent = `${k.name} · ${fmt(k.bytes)}` + (marked.has(k.idx) ? " · queued too!" : "");
  if (reload || cKeepSlot.img.dataset.key !== k.key) { cKeepSlot.img.dataset.key = k.key; showMedia(cKeepSlot, k); }
  renderCandidate();
}
function renderCandidate() {
  const d = cItems[cPos]; if (!d) return;
  $("cPos").textContent = `Copy ${cPos} of ${cItems.length - 1}`;
  const date = d.ts ? new Date(d.ts * 1000).toLocaleDateString(undefined, { dateStyle: "medium" }) : "";
  $("cMeta").textContent = `${d.name} · ${fmt(d.bytes)}${date ? " · " + date : ""}${d.counts ? "" : " · free"}`;
  $("cToSingle").href = `#/view/${enc(d.key)}`;
  paintCandidate();
  if (cSlot.img.dataset.key !== d.key) { cSlot.img.dataset.key = d.key; showMedia(cSlot, d); }
}
function paintCandidate() {
  const d = cItems[cPos]; if (!d) return;
  const del = marked.has(d.idx) || deleted.has(d.idx);
  $("cKeep").classList.toggle("on", !del); $("cDel").classList.toggle("on", del);
  $("cKeep").setAttribute("aria-pressed", String(!del)); $("cDel").setAttribute("aria-pressed", String(del));
  $("cStage").classList.toggle("del", del); $("cStage").classList.toggle("keep", !del);
}
const stepCandidate = (n: number) => {
  const m = cItems.length - 1; if (m < 1) return;
  cPos = ((cPos - 1 + n + m) % m) + 1;
  history.replaceState(null, "", `#/compare/${cGid}/${enc(cItems[cPos].key)}`);
  renderCandidate();
};
function decide(del: boolean) {
  const d = cItems[cPos]; if (!d || deleted.has(d.idx)) return;
  toggleQueue(d.idx, del); paintCandidate();
  // Delete stays on the photo so the choice can be seen and undone; Keep moves on.
  if (!del && cPos < cItems.length - 1) setTimeout(() => stepCandidate(1), 180);
}
const stepGroup = (n: number) => {
  const order = groupOrder(), gi = order.indexOf(cGid), next = order[gi + n];
  if (next !== undefined) go(`#/compare/${next}`, true);
};
$("cPrev").onclick = () => stepCandidate(-1);
$("cNext").onclick = () => stepCandidate(1);
$("cKeep").onclick = () => decide(false);
$("cDel").onclick = () => decide(true);
$("cPrevG").onclick = () => stepGroup(-1);
$("cNextG").onclick = () => stepGroup(1);
$("cClose").onclick = () => closeFull();

document.addEventListener("keydown", e => {
  if (e.metaKey || e.ctrlKey || e.altKey || modalOpen()) return;
  const r = parse().name, k = e.key;
  if (r === "view") {
    if (k === "Escape") closeFull();
    else if (k === "ArrowLeft") stepViewer(-1);
    else if (k === "ArrowRight") stepViewer(1);
    else if (k === "d" || k === "x" || k === " ") $("vQueue").click();
    else if (k === "k") $("vKeepNext").click();
    else return;
    e.preventDefault();
  } else if (r === "compare") {
    if (k === "Escape") closeFull();
    else if (k === "ArrowLeft") stepCandidate(-1);
    else if (k === "ArrowRight") stepCandidate(1);
    else if (k === "d") decide(true);
    else if (k === "k") decide(false);
    else if (k === "[") stepGroup(-1);
    else if (k === "]") stepGroup(1);
    else return;
    e.preventDefault();
  }
});

// ---- routing ------------------------------------------------------------------------
type RouteName = "root" | "setup" | "review" | "view" | "compare" | "delete";
function parse(): { name: RouteName; a?: string; b?: string } {
  const [name, a, b] = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  return ["setup", "review", "view", "compare", "delete"].includes(name)
    ? { name: name as RouteName, a, b } : { name: "root" };
}
let delFromApp = false;
let booted = false, lastReview = "#/review/dupe", fullPushed = false, prevName: RouteName | "" = "";

/** Navigate. replace=true swaps the current history entry (no extra Back step). */
function go(hash: string, replace = false) {
  if (replace) { history.replaceState(null, "", hash); route(); }
  else location.hash = hash;
}
/** Leave a full-screen viewer: Back if we came from inside the app, else to the review. */
function closeFull() {
  if (fullPushed) history.back(); else go(lastReview, true);
}
function show(page: "pSetup" | "pReview" | "pDelete") {
  for (const p of ["pSetup", "pReview", "pDelete"]) $(p).hidden = p !== page;
}

function route() {
  if (!booted) return;
  const r = parse();
  const full = r.name === "view" || r.name === "compare";
  if (r.name === "root") return go(DATA ? lastReview : `#/setup/${firstStep() || 1}`, true);
  if (!DATA && r.name !== "setup") return go(`#/setup/${firstStep() || 2}`, true);

  if (full && prevName && prevName !== "view" && prevName !== "compare") fullPushed = true;
  if (!full) fullPushed = false;
  $("viewer").hidden = r.name !== "view";
  $("compare").hidden = r.name !== "compare";
  document.body.style.overflow = full ? "hidden" : "";
  if (!full) { vSlot.vid?.pause(); }

  let setupStep = 0;
  if (r.name === "setup") {
    setupStep = Math.min(3, Math.max(1, +(r.a ?? 1) || 1));
    show("pSetup"); renderSetup(setupStep); window.scrollTo(0, 0);
  } else if (r.name === "review" || full) {
    if (r.name === "review") {
      active = FILTERS[r.a ?? ""] ? r.a! : "dupe";
      lastReview = `#/review/${active}`;
    }
    const wasHidden = $("pReview").hidden;
    show("pReview");
    if (rendered !== reviewKey()) { applyFilter(); if (!full) window.scrollTo(0, 0); }
    else if (wasHidden) { paintAll(); if (!full) window.scrollTo(0, reviewScroll); }
    if (r.name === "view") openViewer(r.a ?? "");
    if (r.name === "compare") openCompare(+(r.a ?? -1), r.b);
  } else if (r.name === "delete") {
    if (prevName !== "delete") delFromApp = prevName === "review" || prevName === "view" || prevName === "compare";
    show("pDelete"); window.scrollTo(0, 0);
    openDel();
  }
  prevName = r.name;
  renderSetupBox(setupStep);
  renderNav();
}
let reviewScroll = 0;
window.addEventListener("scroll", () => { if (!$("pReview").hidden && $("viewer").hidden && $("compare").hidden) reviewScroll = scrollY; }, { passive: true });
window.addEventListener("hashchange", route);

// ---- setup page -----------------------------------------------------------------------
let loading = false;
function renderSetup(n: number) {
  $("sEyebrow").textContent = `Setup · step ${n} of 3` + (n === 3 ? " · optional" : "");
  for (const i of [1, 2, 3]) $("s" + i).hidden = i !== n;
  if (n === 2) {
    $("drop").hidden = loading || !!DATA;
    $("loaded").hidden = loading || !DATA;
    if (DATA) $("loadedText").textContent = `${DATA.items.length.toLocaleString()} photos and videos analysed` +
      (session ? ` from ${plural(session.files.length, "file")}` : "");
  }
  if (n === 3) renderExtSetup();
}
$("haveExport").addEventListener("click", () => setFlag("exported"));
$("takeoutLink").addEventListener("click", () => setFlag("exported"));
$("skipExt").addEventListener("click", () => { if (!ext) setFlag("extSkip"); });

let extPoll = 0;
function renderExtSetup() {
  const st = $("extSetupStatus"), skip = $("skipExt");
  st.classList.toggle("ok", !!ext);
  $("extSteps").querySelector("ol").hidden = !!ext;
  st.innerHTML = ext
    ? `<span><b>Installed — you're all set</b> (version ${esc(ext.version)}). The delete page can now move your queue to Google Photos Trash for you.</span>`
    : `<span>Waiting for the extension… this page notices on its own when it's installed.</span>`;
  skip.textContent = ext ? (DATA ? "Continue to review →" : "Continue →") : "Skip — I'll delete by hand";
  skip.href = DATA ? lastReview : `#/setup/${firstStep() || 2}`;
  skip.classList.toggle("primary", !!ext);
  // While this step is open, keep checking: installing happens in another tab.
  clearInterval(extPoll);
  if (!ext) extPoll = window.setInterval(async () => {
    if (parse().name !== "setup" || parse().a !== "3") return clearInterval(extPoll);
    const r = await detectExt();
    if (r) { ext = r; clearInterval(extPoll); renderExtSetup(); renderSetupBox(3); renderNav(); }
  }, 2000);
}
document.addEventListener("click", async e => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-copy]"); if (!b) return;
  let ok = false;
  try { await navigator.clipboard.writeText(b.dataset.copy!); ok = true; } catch {
    // Older or locked-down browsers: copy through a hidden text field.
    const t = Object.assign(document.createElement("textarea"), { value: b.dataset.copy! });
    t.style.position = "fixed"; t.style.opacity = "0"; document.body.append(t); t.select();
    try { ok = document.execCommand("copy"); } catch {}
    t.remove();
  }
  b.textContent = ok ? "Copied ✓" : "Select and copy it";
  setTimeout(() => { b.textContent = "Copy"; }, 2000);
});

// ---- loading, restoring and resuming an archive -------------------------------
let session: cache.Session | undefined;
let lastSidecars: Awaited<ReturnType<typeof attachEntries>> | null = null;
let lastFiles: File[] | null = null;

function progress(title: string, text: string, frac?: number) {
  $("progress").hidden = false;
  $("progressTitle").textContent = title;
  $("progressText").textContent = text;
  if (frac !== undefined) $("progressBar").style.width = `${Math.round(frac * 100)}%`;
}

const metaOf = (p: Photo): cache.PhotoMeta => ({
  key: p.key, path: p.path, name: p.name, album: p.album, year: p.year, size: p.size,
  crc: p.crc, ts: p.ts, artifact: p.artifact, zipName: p.zipName, video: p.video, url: p.url,
});
const photoOf = (m: cache.PhotoMeta): Photo => ({ ...m, video: !!m.video, entry: undefined });

/** Build the review's items from photos + their analyses. */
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
  byKey = new Map(items.map(x => [x.key, x]));
  hydrate();
  buildDateControls();
  rendered = "";
  $("startOverWrap").hidden = false;
  updateCounts();
}

/** Open zip(s): scan, read dates, analyse (reusing anything already stored), review. */
async function load(files: File[], handles?: any[]) {
  files = files.filter(f => f.name.toLowerCase().endsWith(".zip"));
  if (!files.length) return;
  const archiveId = cache.archiveIdOf(files);
  // One archive at a time: a different archive replaces the stored one.
  if (session && session.archiveId !== archiveId) await cache.clearAll();
  setFlag("exported");
  loading = true;
  if (location.hash !== "#/setup/2") go("#/setup/2");
  $("drop").hidden = true; $("resume").hidden = true; $("loaded").hidden = true;
  try {
    const r = await scan(files, m => progress("Reading your export", m, 0));
    await readDates(r.photos, r.sidecarEntries, (d, t) => progress("Reading dates", `${d.toLocaleString()} of ${t.toLocaleString()}`, 0));
    session = { archiveId, files: files.map(f => ({ name: f.name, size: f.size, lastModified: f.lastModified })),
                handles: handles ?? (session?.archiveId === archiveId ? session.handles : undefined),
                photos: r.photos.map(metaOf), analysed: false, savedAt: Date.now() };
    await cache.putSession(session);
    cache.persist();
    renderSetupBox(2);

    // Album-export copies are the same photo written once per album: never analysed.
    const todo = r.photos.filter(p => !p.artifact);
    const t0 = Date.now(); let done = 0;
    const analyses = new Map<Photo, Analysis>();
    const title = `Analysing ${todo.length.toLocaleString()} photos and videos`;
    await Promise.all(todo.map(async p => {
      const a = await analyze(p, archiveId);
      if (a) analyses.set(p, a);
      if (++done % 20 === 0 || done === todo.length) {
        const rate = done / ((Date.now() - t0) / 1000), left = Math.round((todo.length - done) / rate);
        progress(title, `${done.toLocaleString()} done · about ${Math.floor(left / 60)}m ${left % 60}s left`, done / todo.length);
      }
    }));
    progress(title, "Grouping similar photos…", 1);
    await new Promise(res => setTimeout(res, 20));
    session.analysed = true; session.savedAt = Date.now();
    await cache.putSession(session);
    const failed = todo.length - analyses.size;
    if (failed) console.log(`${failed} images could not be decoded and are not shown`);
    showReview(r.photos, analyses);
    loading = false;
    $("progress").hidden = true;
    // Next: the optional extension step, unless it's already handled.
    go(ext || flag("extSkip") ? "#/review/dupe" : "#/setup/3");
  } catch (e) {
    loading = false;
    progress("Could not read the export", e instanceof Error ? e.message : String(e));
    $("drop").hidden = false;
  }
}

/** On a return visit: straight to the review from stored results, no zip needed. */
async function restore(s: cache.Session) {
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
      await tell("That's a different export", "It isn't the one this review was built from. Use Start over (bottom of the sidebar) to open a different one.");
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
  if (!await ask({ title: "Forget this export and start over?",
    body: "The saved thumbnails and analysis are deleted from this browser, and you can open a different Takeout. Your queue is kept.",
    ok: "Start over", danger: true })) return;
  await cache.clearAll();
  location.hash = "#/setup/2";
  location.reload();
};

// ---- delete page ------------------------------------------------------------------
// Google offers no delete API, so deleting happens on photos.google.com. Each
// Takeout sidecar records the item's own page there. Two ways: the optional
// extension clicks "Move to trash" for you, or a checklist opens each item in
// a side window for you to delete. Largest first: a few items usually hold most
// of the space, so stopping early is fine.
const skipped = new Set<number>();
let delPos = 0, delOpened = -1;
let delWin: Window | null = null;
let delMode: "choose" | "manual" | "auto" = "choose";
// The method you picked last; until then, the extension if it's installed.
let picked = localStorage.getItem("pt:method") as "auto" | "manual" | null;
const methodOf = () => picked ?? (ext ? "auto" : "manual");
let extWorking = "";      // key of the item the extension is on

// Items trashed during this visit to the delete page: they stay listed (as
// Trashed) so progress and Undo make sense; earlier ones are left out.
const doneHere = new Set<number>();
const markDeleted = (d: Item) => { deleted.add(d.idx); doneHere.add(d.idx); };

/** Queued items, largest first. `all` ignores the include-free toggle. */
function queue(all = false): Item[] {
  if (!DATA) return [];
  const free = !all && !$("delFree").checked;
  return DATA.items
    .filter(d => (deleted.has(d.idx) ? doneHere.has(d.idx) : marked.has(d.idx)) && (!free || d.counts))
    .sort((a, b) => b.bytes - a.bytes);
}
// authuser makes Google open the item in the signed-in account even when the
// browser has several Google accounts and another one is the default.
const linkOf = (d: Item) => (d.photo.url
  ?? `https://photos.google.com/search/${encodeURIComponent(d.name.replace(/\.[^.]+$/, ""))}`)
  + (account ? `?authuser=${encodeURIComponent(account.email)}` : "");
const todoOf = () => queue().filter(d => !deleted.has(d.idx) && !skipped.has(d.idx) && d.photo.url);

function nextOpen(q: Item[], from: number, dir = 1): number {
  for (let i = from; i >= 0 && i < q.length; i += dir)
    if (!deleted.has(q[i].idx) && !skipped.has(q[i].idx)) return i;
  return -1;
}

function openDel() {
  if (!DATA) return;
  if (!extPort && delMode !== "manual") doneHere.clear();   // a fresh visit: what's trashed is gone
  if (delMode !== "manual") delPos = Math.max(0, nextOpen(queue(), 0));
  renderDel();
  // Check again each time: it may have been installed, updated or removed meanwhile.
  if (!extPort) detectExt().then(r => { ext = r; renderDel(); });
}

function renderDel() {
  if (!DATA) return;
  const q = queue();
  const total = q.reduce((n, d) => n + (d.counts ? d.bytes : 0), 0);
  const gone = q.reduce((n, d) => n + (deleted.has(d.idx) && d.counts ? d.bytes : 0), 0);
  const nDone = q.filter(d => deleted.has(d.idx)).length;
  const left = q.length - nDone;
  $("delBack").href = lastReview;
  $("delTitle").textContent = delMode === "auto" ? `${extPaused || fallbackPaused ? "Paused · " : "Deleting "}${plural(left, "item")}${extPaused || fallbackPaused ? " left" : ""}`
    : left ? `Delete ${plural(left, "item")} from Google Photos` : (nDone ? "All done" : "Nothing queued yet");
  $("delProgress").innerHTML = `<b>${nDone.toLocaleString()}</b> of ${q.length.toLocaleString()} done · ` +
    `<b>${fmt(gone)}</b> of ${fmt(total)} freed` + (skipped.size ? ` · ${skipped.size} skipped` : "");
  $("delBar").style.width = total ? `${(100 * gone / total).toFixed(1)}%` : "0";
  $("delAllDone").hidden = !!left || !nDone || delMode === "auto";
  if (!left && nDone) $("delAllDone").innerHTML = `<span><b>✓ ${plural(nDone, "item")} moved to Google Photos Trash.</b> ` +
    `They free space once the Trash is emptied — Google does that after 30 days, or you can
    <a href="https://photos.google.com/trash" target="_blank" rel="noopener">empty it yourself</a>.` +
    (extStatus ? ` <span class="stat">${esc(extStatus)}</span>` : "") + `</span>`;
  $("delNoLinks").hidden = !(q.length > 0 && q.every(d => !d.photo.url));

  // Choose how
  $("delChoose").hidden = delMode !== "choose" || !left;
  $("delRunning").hidden = delMode !== "auto";
  $("delManual").hidden = delMode !== "manual";
  for (const b of document.querySelectorAll<HTMLElement>(".method")) b.setAttribute("aria-checked", String(b.dataset.m === methodOf()));
  const note = $("extNote");
  note.className = "mnote " + (ext ? "ok" : "warn");
  note.textContent = ext ? `✓ Extension installed (version ${ext.version})` : "Not installed yet — about 2 minutes to set up";
  const todo = todoOf();
  const method = methodOf();
  // Skipped items (a failed attempt) are left out of a run; once only they remain, offer a retry.
  const retry = method === "auto" && !!ext && !todo.length && skipped.size > 0;
  $("delStart").textContent = method === "manual" ? "Start the checklist"
    : !ext ? "Set up the extension"
    : retry ? `Try the ${plural(skipped.size, "skipped item")} again`
    : `Delete ${todo.length.toLocaleString()} automatically`;
  $("delStart").disabled = method === "auto" && !!ext && !todo.length && !retry;
  // Mid-checklist, switching to the extension must not need a trip back to the start.
  $("delToExt").hidden = ext ? !todo.length : false;
  $("delToExt").textContent = ext ? `Let the extension do the remaining ${todo.length.toLocaleString()}` : "Set up the extension instead";
  $("extTest").hidden = !(method === "auto" && ext);
  $("extTest").disabled = !todo.length;
  $("extResult").hidden = !extStatus || delMode !== "choose";
  $("extResult").textContent = extStatus;
  $("extResult").classList.toggle("ok", extStatus.startsWith("Test passed") || (extStatus.startsWith("Finished") && !/skipped|not found/.test(extStatus)));
  $("extStatus").textContent = delMode === "auto" ? `· ${extStatus}` : "";
  const isPaused = extPaused || (fallbackPaused && !extPort);
  $("runTitle").textContent = extDry ? "Testing on 3 — nothing is deleted" : isPaused ? "Paused" : pausePending ? "Pausing…" : "Deleting automatically";
  $("delRunning").querySelector(".dot").classList.toggle("paused", isPaused || pausePending);
  $("extPause").hidden = extDry;
  $("extPause").disabled = pausePending;
  $("extPause").textContent = isPaused ? "Resume" : "Pause";

  // Manual checklist card
  const d = q[delPos];
  $("delCard").hidden = !d || delMode !== "manual";
  if (d && delMode === "manual") {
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

  $("delEmpty").hidden = !!q.length;
  $("delList").innerHTML = q.map((x, i) => {
    const st = deleted.has(x.idx) ? ["done", "Trashed"] : x.key === extWorking ? ["work", "Working…"]
      : skipped.has(x.idx) ? ["skip", "Skipped"] : ["", delMode === "auto" ? "Waiting" : ""];
    const date = x.ts ? new Date(x.ts * 1000).toLocaleDateString(undefined, { month: "short", year: "numeric" }) : "";
    return `<div class="drow ${st[0]}${delMode === "manual" && i === delPos ? " cur" : ""}" data-i="${i}">
      <img loading="lazy" src="${x.thumb}" alt=""><span class="dname">${esc(x.name)}</span>
      <span class="stat">${date}</span><span class="stat dsize">${fmt(x.bytes)}</span><span class="dst">${st[1]}</span></div>`;
  }).join("");

  // What the queue does to the account's real storage, not shares of the queue.
  const frees = q.reduce((n, d) => n + (!deleted.has(d.idx) && d.counts ? d.bytes : 0), 0);
  const nFree = queue(true).filter(d => !deleted.has(d.idx) && !d.counts).length;
  $("delFrees").innerHTML = !frees ? "" : `Frees <b>${fmt(frees)}</b> of Google storage` +
    (quota && fmt(quota.used) !== fmt(Math.max(0, quota.used - frees))      // only when the change shows at this precision
      ? ` — from ${fmt(quota.used)} to <b>${fmt(Math.max(0, quota.used - frees))}</b> of ${fmt(quota.limit)}` : "") +
    ` once Trash is emptied.` +
    (nFree && !$("delFree").checked ? ` <span class="stat">${plural(nFree, "older item")} that free nothing ${nFree === 1 ? "is" : "are"} left out.</span>` : "");
  if (delMode === "manual") $("delList").querySelector(".cur")?.scrollIntoView({ block: "nearest" });
  if (delMode === "auto") $("delList").querySelector(".work")?.scrollIntoView({ block: "nearest" });
  updateCounts();
}

for (const b of document.querySelectorAll<HTMLElement>(".method")) b.onclick = () => {
  picked = b.dataset.m as any; localStorage.setItem("pt:method", picked!); renderDel();
};
$("delStart").onclick = () => {
  if (methodOf() === "auto") {
    if (!ext) return go("#/setup/3");
    if (!todoOf().length) skipped.clear();          // the retry offered above
    return runExt(false);
  }
  delMode = "manual"; extStatus = "";
  delPos = Math.max(0, nextOpen(queue(), 0));
  delOpen();                                       // the click lets the window open
};
// "Back to review" is the same step as the browser's Back when that's where we came from.
$("delBack").addEventListener("click", (e: MouseEvent) => { if (delFromApp) { e.preventDefault(); history.back(); } });
$("delExitManual").onclick = () => { delMode = "choose"; renderDel(); };
$("delToExt").onclick = () => {
  picked = "auto"; localStorage.setItem("pt:method", "auto");
  delMode = "choose"; renderDel();
  if (ext) runExt(false); else go("#/setup/3");   // a cancelled confirm leaves the choice page, extension picked
};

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
  if (isDone) { markDeleted(d); skipped.delete(d.idx); } else deleted.delete(d.idx);
  saveDeleted(); paint(d.idx);
  if (isDone) delAdvance(true); else renderDel();
}
function delAdvance(open: boolean) {
  const q = queue();
  const n = nextOpen(q, delPos + 1);
  if (n < 0) { delOpened = -1; delMode = "choose"; renderDel(); return; }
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
$("delFree").onchange = () => { delPos = Math.max(0, nextOpen(queue(), 0)); renderDel(); };
$("delList").onclick = (e: MouseEvent) => {
  const r = (e.target as HTMLElement).closest<HTMLElement>(".drow"); if (!r || delMode !== "manual") return;
  delPos = +r.dataset.i!; renderDel();
};
$("delRead").onclick = () => readLinks();
document.addEventListener("keydown", e => {
  if (parse().name !== "delete" || delMode !== "manual" || e.metaKey || e.ctrlKey || e.altKey || modalOpen()) return;
  const k = e.key.toLowerCase(), q = queue();
  if (k === "escape") $("delExitManual").click();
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
window.addEventListener("focus", () => { if (parse().name === "delete") renderDel(); });

// ---- deleter extension ---------------------------------------------------------
// Optional. When installed, it does the clicking: opens each item in a tab it
// controls, clicks Move to trash and confirms, and reports back per item.
const EXT_ID: string = import.meta.env.VITE_EXTENSION_ID || "eondgmohlephehgbkablkpmlncngmpha";
const rt = () => (window as any).chrome?.runtime;
let ext: { version: string; features?: string[] } | null = null;
let extPort: any = null;
let extStatus = "";
// Pausing: extension 0.2+ pauses between items with its tab kept open. Older
// copies can't, so for them Pause stops the run and Resume starts a new one —
// the same result, because what was already trashed is recorded here.
let extPaused = false, pausePending = false, fallbackPaused = false, extDry = false;
const canPause = () => !!ext?.features?.includes("pause");

function detectExt(): Promise<{ version: string; features?: string[] } | null> {
  return new Promise(res => {
    if (!rt()?.sendMessage) return res(null);
    try {
      rt().sendMessage(EXT_ID, { type: "ping" }, (r: any) => { void rt().lastError; res(r?.ok ? r : null); });
    } catch { res(null); }
  });
}

async function runExt(dryRun: boolean, resuming = false) {
  const todo = todoOf();
  const items = (dryRun ? todo.slice(0, 3) : todo);
  if (!items.length) return;
  const bytes = items.reduce((n, d) => n + (d.counts ? d.bytes : 0), 0);
  if (!dryRun && !resuming && !await ask({
      title: `Move ${plural(items.length, "item")} (${fmt(bytes)}) to Google Photos Trash?`,
      body: "The extension opens each one in a Google Photos tab next to this one and clicks Move to trash, largest first. You can pause or stop at any time. " +
        "Items stay restorable in Google Photos Trash for 30 days.",
      ok: "Move to Trash", danger: true })) return;
  if (extPort) return;                               // a second click while the dialog was open
  const byK = new Map(items.map(d => [d.key, d]));
  let done = 0, failedRow = 0, nDel = 0, nFail = 0, lastReason = "";
  // "Missing" = Google says the item doesn't exist: already deleted (an older
  // Takeout) - or Chrome is on a different Google account, where every item looks
  // missing. So until one item in this run is found (deleted or checked), missing
  // items are held back; 3 in a row before that means "check the account".
  let found = false, nGone = 0, missRow = 0, wrongAccount = false;
  const held: Item[] = [];
  const markGone = (x: Item) => { if (!dryRun) { markDeleted(x); saveDeleted(); paint(x.idx); } nGone++; };
  extPort = rt().connect(EXT_ID);
  delMode = "auto"; extDry = dryRun; extPaused = pausePending = fallbackPaused = false;
  extStatus = "Starting… a Google Photos tab opens next to this one and works through the queue.";
  extPort.onMessage.addListener((m: any) => {
    const d = m.key ? byK.get(m.key) : undefined;
    if (m.type === "paused") { extPaused = true; pausePending = false; extStatus = `Paused after ${done} of ${items.length}. Resume whenever you like.`; }
    else if (m.type === "resumed") { extPaused = false; extStatus = "Resuming…"; }
    else if (m.type === "item" && d) {
      if (m.status === "working") { extWorking = d.key; extStatus = `${dryRun ? "Checking" : "Deleting"} ${d.name}… (${done + 1} of ${items.length})`; }
      else {
        done++; extWorking = "";
        if (m.status === "deleted" || m.status === "checked") {
          if (m.status === "deleted") { markDeleted(d); saveDeleted(); paint(d.idx); nDel++; }
          failedRow = 0; missRow = 0;
          if (!found) { found = true; held.splice(0).forEach(markGone); }
        } else if (m.status === "missing") {
          if (found) markGone(d);
          else if (held.push(d), ++missRow >= 3) {
            wrongAccount = true; extPort?.postMessage({ type: "stop" });
          }
        } else {
          skipped.add(d.idx); failedRow++; nFail++; lastReason = `${d.name}: ${m.reason}`;
          console.warn("deleter:", d.name, m.status, m.reason);
        }
        extStatus = `${done} of ${items.length}` + (nGone ? ` · ${nGone} already gone` : "") +
          (m.reason && m.status !== "missing" ? ` · ${d.name}: ${m.reason}` : "");
        // Something systematic (wrong account, Google changed its page): stop rather than skip everything.
        if (failedRow >= 3) { extPort?.postMessage({ type: "stop" }); extStatus += " · stopping after 3 failures in a row"; }
      }
    } else if (m.type === "done" && fallbackPaused) {
      // Older extension: the stop we sent stands in for a pause.
      extStatus = "Paused. Resume whenever you like.";
      extWorking = ""; extPort?.disconnect(); extPort = null; pausePending = false;
    } else if (m.type === "done") {
      // Held items never confirmed by a found one: can't tell "gone" from "wrong account".
      for (const x of held) skipped.add(x.idx);
      const gone = nGone ? `, ${nGone} ${nGone === 1 ? "was" : "were"} already gone` : "";
      extStatus = wrongAccount
        ? `Stopped: the first ${held.length} items weren't found in Google Photos. Is Chrome signed into the Google account this export came from? ` +
          `If they were deleted already, mark them done with the checklist.`
        : dryRun
        ? (nFail || held.length ? `Test: ${nFail + held.length} of ${items.length} didn't open — ${lastReason || "not found in Google Photos"}`
          : `Test passed: ${done} items open and show Move to trash. Nothing was deleted.` + (nGone ? ` (${nGone} already gone)` : ""))
        : `${m.stopped ? "Stopped" : "Finished"}: ${nDel} moved to Trash${gone}` +
          (nFail ? `, ${nFail} skipped (last: ${lastReason})` : "") +
          (held.length ? `, ${held.length} not found (already deleted, or a different Google account?)` : "");
      if (dryRun) for (const x of items) skipped.delete(x.idx);
      extWorking = "";
      extPort?.disconnect(); extPort = null; delMode = "choose";
    }
    if (parse().name === "delete") renderDel(); else updateCounts();
  });
  extPort.onDisconnect.addListener(() => {
    void rt().lastError; extPort = null; extWorking = "";
    if (delMode === "auto" && !fallbackPaused) { delMode = "choose"; extPaused = pausePending = false; }
    if (parse().name === "delete") renderDel();
  });
  extPort.postMessage({ type: "run", dryRun, items: items.map(d => ({ key: d.key, url: linkOf(d), name: d.name })) });
  renderDel();
}
$("extTest").onclick = () => runExt(true);
$("extStop").onclick = () => {
  if (!extPort) { delMode = "choose"; fallbackPaused = extPaused = false; extStatus = "Stopped."; return renderDel(); }
  if (extPaused) extPort.postMessage({ type: "resume" });   // let the loop see the stop
  extPort.postMessage({ type: "stop" }); extStatus = "Stopping after the current item…"; renderDel();
};
$("extPause").onclick = () => {
  if (extPaused || fallbackPaused) {                          // resume
    if (extPort) { extPort.postMessage({ type: "resume" }); extPaused = false; extStatus = "Resuming…"; }
    else { fallbackPaused = false; runExt(false, true); return; }
  } else {
    pausePending = true;
    extStatus = "Pausing after the current item…";
    if (canPause()) extPort?.postMessage({ type: "pause" });
    else { fallbackPaused = true; extPort?.postMessage({ type: "stop" }); }
  }
  renderDel();
};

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
    route();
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
  $("meter").hidden = !q; btn.hidden = !!q;
  if (q) {
    $("mUsed").textContent = fmt(q.usage); $("mLimit").textContent = fmt(q.limit);
    $("quotaAge").textContent = ago(q.at);
  } else {
    btn.textContent = hasConsent(account.email) ? "Refresh storage" : "Check my storage";
    btn.title = hasConsent(account.email) ? "" : "First time: Google asks you to allow read access to your storage total";
  }
  updateCounts();
}

async function checkQuota(interactive: boolean) {
  if (!account) return;
  const email = account.email, btn = $("quotaBtn");
  const ref = $("quotaRefresh");
  btn.disabled = ref.disabled = true;
  if (interactive) { btn.textContent = "Checking…"; $("quotaAge").textContent = "checking…"; }
  try {
    const q = await fetchQuota(email, interactive);
    if (account?.email === email) showQuota(q);
  } catch (e) {
    if (account?.email !== email) return;
    showQuota(savedQuota(email));                 // keep the last good reading
    if (!(e instanceof NeedsClick) && interactive) tell("Couldn't read your storage", e instanceof Error ? e.message : String(e));
  } finally { btn.disabled = ref.disabled = false; }
}

function showAccount(a: Account | null) {
  const changed = a?.email !== account?.email;
  account = a;
  $("gsi").hidden = !!a; $("who").hidden = !a; $("acctRow").hidden = !!a;
  setTakeoutLinks(a?.email ?? ($("acct").validity.valid ? $("acct").value : ""));
  if (a) { $("avatar").src = a.picture; $("whoName").textContent = a.email; }
  if (changed) {
    quota = null;
    if (DATA) { hydrate(); rendered = ""; if (booted) route(); }
    if (a) {
      showQuota(savedQuota(a.email));             // last reading, instantly
      checkQuota(false);                          // then refresh if it can without asking
    }
    updateCounts();
  }
}
$("signOut").onclick = () => signOut(showAccount);
$("quotaBtn").onclick = () => checkQuota(true);
$("quotaRefresh").onclick = () => checkQuota(true);
{ const a = account; account = null; showAccount(a); }   // first paint for a returning user
if (!CLIENT_ID) $("gsi").innerHTML = `<span class="stat">Sign-in not configured</span>`;
initSignIn($("gsi"), showAccount).catch(e => ($("gsi").textContent = String(e)));

// ---- start --------------------------------------------------------------------
(async () => {
  session = await cache.getSession().catch(() => undefined);
  if (session?.analysed) await restore(session).catch(e => console.error("restore failed", e));
  else if (session) {
    // Interrupted mid-analysis: offer to pick up where it stopped.
    const names = session.files.map(f => f.name).join(", ");
    const done = (await cache.allRecords(session.archiveId)).size;
    const total = session.photos.filter(p => !p.artifact).length;
    $("resume").hidden = false;
    $("resume").innerHTML = `<b>Analysis of ${esc(names)} stopped at ${done.toLocaleString()} of ${total.toLocaleString()} photos.</b>
      <button class="btn primary" id="resumeBtn">Resume</button> <button class="btn" id="discardBtn">Start over</button>`;
    $("resumeBtn").onclick = async () => {
      const files = await cache.reopen(session!).catch(() => null)
        ?? (cache.canPickHandles() ? (await cache.pickWithHandles())?.files : (await pickWithInput())?.files);
      if (files) load(files);
    };
    $("discardBtn").onclick = async () => { await cache.clearAll(); location.reload(); };
    $("startOverWrap").hidden = false;
  }
  booted = true;
  route();
  ext = await detectExt();
  if (ext) { renderSetupBox(); renderNav(); if (parse().name === "delete") renderDel(); if (parse().name === "setup") route(); }
})();
