// Photo Triage: setup, review, viewers, delete page, deleter-extension bridge
// and Google account handling. All data comes from the Takeout zips read in
// this tab; nothing is uploaded.
//
// Every screen is a hash route (#/setup/2, #/review/dupe, #/view/<key>,
// #/compare/<group>, #/delete), so the browser's Back button always does the
// obvious thing — including closing a full-screen viewer.
import { scan, readDates, attachEntries, META_VERSION, type Photo } from "./takeout";
import { analyze, fullImage, fromRecord, videoSig, type Analysis } from "./analysis";
import * as ai from "./ai";
import * as cache from "./cache";
import { groupDuplicates, groupBursts, hamming } from "./dedup";
import { initSignIn, signOut, fetchQuota, savedAccount, savedQuota, hasConsent, NeedsClick, CLIENT_ID, type Account, type SavedQuota } from "./auth";

interface Item {
  idx: number; key: string; name: string; album: string; bytes: number; ts?: number;
  counts: boolean; w: number; h: number; blur: number; mean: number; std: number;
  screenshot: boolean; dupe: number | null; burst: number | null; scene: number | null; thumb: string; photo: Photo;
  video: boolean; duration: number;
  // From the sidecars and the file layout (see showReview):
  live: boolean;        // an iPhone Live Photo: still + motion clip, one item
  motion: number;       // bytes of the Live Photo's motion clip
  edited: boolean;      // has an "-edited" version stored with it (same item)
  fav: boolean; archived: boolean; people: string[]; albums: string[];
  views: number | null; origin: string; app: string; device: string; lat?: number; lng?: number;
}
interface Group { id: number; items: Item[]; waste: number; ts: number; big: number }
interface Quota { email: string; used: number; limit: number; driveTrash: number }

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
// "Keep — don't suggest again": left out of every review category except Everything.
const kept = new Set<number>();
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

const FILTERS: Record<string, { label: string; grouped?: Kind; fn: (d: Item) => boolean }> = {
  dupe:       { label: "Duplicates", grouped: "dupe", fn: d => d.dupe != null },
  bursts:     { label: "Bursts", grouped: "burst", fn: d => d.burst != null },
  scenes:     { label: "Same scene", grouped: "scene", fn: d => d.scene != null },
  video:      { label: "Videos", fn: d => d.video },
  live:       { label: "Live Photos", fn: d => d.live },
  short:      { label: "Short videos", fn: d => d.video && d.duration > 0 && d.duration < 3 },
  screenrec:  { label: "Screen recordings", fn: d => d.video && SCREEN_REC.test(d.name) },
  big:        { label: "Large files", fn: d => d.bytes > 6 * 1048576 },
  blurry:     { label: "Blurry", fn: d => !d.video && d.blur < DATA!.blur_p10 },
  screenshot: { label: "Screenshots", fn: d => !d.video && d.screenshot },
  dark:       { label: "Too dark", fn: d => !d.video && d.mean < 42 },
  flat:       { label: "Documents & blank", fn: d => !d.video && d.std < 22 },
  apps:       { label: "From other apps", fn: d => d.origin === "app" || CHAT_COPY.test(d.name) },
  creations:  { label: "Google creations", fn: d => d.origin === "creation" },
  unviewed:   { label: "Never viewed", fn: d => d.views === 0 },
  archived:   { label: "Archived", fn: d => d.archived },
  all:        { label: "Everything", fn: () => true },
  marked:     { label: "Queued", fn: d => marked.has(d.idx) && !deleted.has(d.idx) },
  fresh:      { label: "New since last export", fn: d => freshKeys.has(d.key) },
  favs:       { label: "Favorites", fn: d => d.fav },
  kept:       { label: "Kept", fn: d => kept.has(d.idx) },
  deleted:    { label: "Deleted", fn: d => deleted.has(d.idx) },
};
const SCREEN_REC = /^RPReplay|screen[ _-]?record/i;
const CHAT_COPY = /-WA\d{4}|^WhatsApp|^IMG-\d{8}-WA/i;     // WhatsApp's own file names
const REVIEW_NAV = ["dupe", "bursts", "scenes", "video", "live", "short", "screenrec", "big", "blurry", "screenshot", "dark", "flat",
  "apps", "creations", "unviewed", "archived", "all"];
// Suggestions never include favorites or kept items. Duplicates are the exception:
// a favorite stays in its group (as the keeper) so the group still makes sense.
for (const k of REVIEW_NAV) if (k !== "all") {
  const f = FILTERS[k].fn;
  FILTERS[k].fn = FILTERS[k].grouped ? d => !kept.has(d.idx) && f(d) : d => !d.fav && !kept.has(d.idx) && f(d);
}
const LIST_NAV = ["marked", "fresh", "favs", "kept", "deleted"];
const HINTS: Record<string, string> = {
  dupe: `<b>Each group is photos that look alike — check before deleting.</b> They are matched by
        visual similarity, so a group can hold genuinely different shots. The green photo is the largest
        file and the suggested keeper. Click a photo to queue it, <b>⤢</b> to see it full screen, or
        <b>Compare side by side</b> to go through a group copy by copy.`,
  blurry: `The softest 10% <b>by measurement, not by verdict</b> — the sharpest ones here may be fine. Worst first.`,
  marked: `<b>Queued for delete.</b> Click a photo to take it out of the queue.`,
  fresh: `<b>Items in this export that weren't in the one you opened before.</b> Everything else kept its queue, kept and deleted marks.`,
  bursts: `<b>Several shots taken within seconds of each other.</b> The sharpest is the suggested keeper (green);
        a favorite always is. Click the others to queue them, or <b>Compare side by side</b>.`,
  scenes: `<b>Shots of the same scene, found by the optional smart matching</b> — not copies, so look before deleting.
        The suggested keeper (green) is a favorite, else the one you've viewed most, else the sharpest.`,
  live: `<b>iPhone Live Photos: a still plus a short motion clip, stored as one item.</b> Deleting removes both;
        Google Photos on the web can't delete just the motion part. Largest first.`,
  short: `<b>Standalone videos under 3 seconds</b> — usually accidental taps. Live Photos' clips aren't listed here.`,
  screenrec: `Screen recordings, by their file names. Often long and forgotten.`,
  apps: `<b>Saved by other apps</b> (for example Meta's, or WhatsApp copies of photos you were sent) rather than taken
        with your phone's camera. Often copies of something you already have.`,
  creations: `Animations, collages and other things Google made from your photos. Deleting them leaves the originals.`,
  unviewed: `<b>Never viewed, by Google's own count.</b> It may not count every view on your phone, so treat this as a hint.`,
  archived: `Items you archived in Google Photos: hidden from the main view, but still using storage.`,
  favs: `<b>Your favorites.</b> They're never suggested for deleting, and are the keeper in a duplicate group.`,
  kept: `<b>Items you chose to keep.</b> They're no longer suggested. Open one and choose "Suggest again" to undo.`,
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
let freshKeys = new Set<string>();   // keys new since the previously opened export
let smartHits: Map<number, number> | null = null;   // smart search: idx -> score
let embeds = new Map<string, Float32Array>();       // smart matching: photo key -> embedding
let baseline: Promise<Float32Array> | null = null;  // smart search's neutral prompt

// ---- persistence ------------------------------------------------------------
const store = (name: string) => `${account?.email ?? "anon"}:${name}`;
const toKeys = (s: Set<number>) => [...s].map(i => byIdx.get(i)?.key).filter(Boolean);
const readKeys = (name: string): string[] => { try { return JSON.parse(localStorage.getItem(store(name)) || "[]"); } catch { return []; } };
// Deleted and kept marks for items this export doesn't have (an older or partial
// export) are kept, so opening a newer export later still knows about them.
const saveMerged = (name: string, s: Set<number>) =>
  localStorage.setItem(store(name), JSON.stringify([...readKeys(name).filter(k => !byKey.has(k)), ...toKeys(s)]));
const save = () => localStorage.setItem(store("marked"), JSON.stringify(toKeys(marked)));
const saveDeleted = () => saveMerged("deleted", deleted);
const saveKept = () => saveMerged("kept", kept);
/** Review progress: items whose thumbnail has been on screen (or that were opened). */
const seen = new Set<number>();
let seenTimer = 0;
function markSeen(idx: number) {
  if (seen.has(idx)) return;
  seen.add(idx);
  clearTimeout(seenTimer);
  seenTimer = window.setTimeout(() => {
    localStorage.setItem(store("seen"), JSON.stringify(toKeys(seen)));
    if (!$("pReview").hidden) renderSummary();
  }, 700);
}
const seenIO = new IntersectionObserver(es => {
  for (const e of es) if (e.isIntersecting) { markSeen(+(e.target as HTMLElement).dataset.idx!); seenIO.unobserve(e.target); }
}, { threshold: 0.6 });
const watchCells = (host: HTMLElement) => {
  for (const el of host.querySelectorAll<HTMLElement>(".cell:not([data-w])")) { el.dataset.w = "1"; seenIO.observe(el); }
};
const reviewed = (d: Item) => seen.has(d.idx) || marked.has(d.idx) || deleted.has(d.idx);
function hydrate() {
  marked.clear(); deleted.clear(); kept.clear(); seen.clear();
  if (!DATA) return;
  const load = (name: string, into: Set<number>) => {
    for (const k of readKeys(name)) { const d = byKey.get(k); if (d) into.add(d.idx); }
  };
  load("marked", marked);
  load("deleted", deleted);
  load("kept", kept);
  load("seen", seen);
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
const step4Done = () => flag("ai");
const step4Handled = () => step4Done() || flag("aiSkip");
const setupFinished = () => step1Done() && step2Done() && (step3Done() || flag("extSkip")) && step4Handled();
const firstStep = () => !step1Done() ? 1 : !step2Done() ? 2 : (!step3Done() && !flag("extSkip")) ? 3 : !step4Handled() ? 4 : 0;
/** Where to go after the optional steps: the next one still open, else the overview. */
const afterSetup = () => (firstStep() === 4 ? "#/setup/4" : DATA ? "#/overview" : `#/setup/${firstStep() || 2}`);

/** The setup steps, as a row at the top of the Setup page (the step shown is highlighted). */
function renderSetupBox(cur = 0) {
  if (!cur) { const r = parse(); if (r.name !== "setup") return; cur = Math.min(4, Math.max(1, +(r.a ?? 1) || 1)); }
  const done = [step1Done(), step2Done(), step3Done(), step4Done()];
  const labels = ["Export from Takeout", "Open your export", "Delete helper", "Smart matching"];
  $("setupSteps").innerHTML = labels.map((l, i) => {
    const n = i + 1;
    return `<li><a href="#/setup/${n}" class="${done[i] ? "done" : ""}${n === cur ? " cur" : ""}"${n === cur ? ' aria-current="step"' : ""}>
      <span class="o">${done[i] ? "✓" : n}</span><span>${l}${n >= 3 ? ' <span class="opt">optional</span>' : ""}</span></a></li>`;
  }).join("");
}

// ---- sidebar ----------------------------------------------------------------------
const onlyCountsOn = () => $("onlyCounts").checked;
function renderNav() {
  const cur = location.hash;
  // Setup sits with the Overview; while steps are open it says how many are done.
  const setupLink = () => {
    const n = [step1Done(), step2Done(), step3Done() || flag("extSkip"), step4Handled()].filter(Boolean).length;
    const href = `#/setup/${firstStep() || 1}`;
    return `<a class="navl" href="${href}"${cur.startsWith("#/setup") ? ' aria-current="page"' : ""}><span>Setup</span><span class="n">${n < 4 ? `${n} of 4` : ""}</span></a>`;
  };
  const link = (href: string, label: string, n = "", extra = "") =>
    `<a class="navl" href="${href}"${cur === href || (href === "#/delete" && cur.startsWith("#/delete")) ? ' aria-current="page"' : ""}>` +
    `<span>${label}</span><span class="n">${n}</span>${extra}</a>`;
  let html = "";
  if (DATA) {
    const counts: Record<string, number> = {};
    const keys = [...REVIEW_NAV, ...LIST_NAV];
    for (const k of keys) counts[k] = 0;
    const oc = onlyCountsOn();
    for (const d of DATA.items) {
      if ((oc && !d.counts) || !refineMatches(d)) continue;
      for (const k of keys) if (FILTERS[k].fn(d)) counts[k]++;
    }
    // Empty categories are left out to keep the list short (Duplicates and Everything always show).
    const showK = (k: string) => counts[k] > 0 || k === "dupe" || k === "all" || k === "marked" || cur === `#/review/${k}`;
    // The top group: where you are, what's waiting to be deleted, and setup.
    const left = queue(true).filter(d => !deleted.has(d.idx)).length;
    html += link("#/overview", "Overview");
    html += `<a class="navl" href="#/delete"${cur.startsWith("#/delete") ? ' aria-current="page"' : ""}><span>Delete queue</span>` +
      `<span class="qbadge${left ? " on" : ""}">${left.toLocaleString()}</span></a>`;
    html += setupLink();
    html += `<p class="navh">Review</p>` + REVIEW_NAV.filter(showK).map(k => link(`#/review/${k}`, FILTERS[k].label, counts[k].toLocaleString())).join("");
    html += `<p class="navh">Your lists</p>` + LIST_NAV.filter(showK).map(k => link(`#/review/${k}`, FILTERS[k].label, counts[k].toLocaleString())).join("");
  }
  if (!DATA) html += setupLink();
  $("sideNav").innerHTML = html;
}

// ---- overview -------------------------------------------------------------------
function renderOverview() {
  if (!DATA) return;
  const live = DATA.items.filter(d => !deleted.has(d.idx));
  const sum = (l: Item[]) => l.reduce((n, d) => n + d.bytes, 0);
  const counting = live.filter(d => d.counts);
  const total = sum(live), uses = sum(counting);
  $("ovLead").innerHTML = `This export has <b>${plural(live.length, "item")}</b> (${fmt(total)}); <b>${fmt(uses)}</b> of it uses storage.`;
  renderOvStorage(uses);
  $("ovUpgrade").hidden = !detailsOutdated();

  // Where the space goes: what each category could free (deleting frees the whole item).
  const waste = (k: Kind) => { const l = extras(live, k); return { bytes: sum(l), count: l.length }; };
  const cats = ["video", "live", "big", "screenshot", "screenrec", "apps", "unviewed", "blurry", "archived", "creations", "short", "dark", "flat"]
    .map(k => { const l = counting.filter(FILTERS[k].fn); return { k, label: FILTERS[k].label, bytes: sum(l), count: l.length }; });
  const rows = [{ k: "dupe", label: "Duplicates (extra copies)", ...waste("dupe") }, { k: "bursts", label: "Bursts (all but the sharpest)", ...waste("burst") },
    { k: "scenes", label: "Same scene (all but the best)", ...waste("scene") }, ...cats]
    .filter(r => r.bytes > 0).sort((a, b) => b.bytes - a.bytes);
  const max = Math.max(1, ...rows.map(r => r.bytes));
  $("ovCats").innerHTML = rows.map(r => `<a class="ovrow" href="#/review/${r.k}" title="${esc(r.label)}: ${plural(r.count, "item")}, ${fmt(r.bytes)}">
      <span>${esc(r.label)}</span>
      <span class="ovbar"><i class="counts" style="width:${(100 * r.bytes / max).toFixed(1)}%"></i></span>
      <span class="n"><b>${fmt(r.bytes)}</b> · ${r.count.toLocaleString()}</span></a>`).join("") ||
    `<p class="stat">Nothing here uses storage.</p>`;

  // By year: what uses storage vs what's free (taken before June 2021).
  const years = new Map<number, { c: number; f: number; n: number }>();
  for (const d of live) {
    if (!d.ts) continue;
    const y = new Date(d.ts * 1000).getFullYear(), e = years.get(y) ?? { c: 0, f: 0, n: 0 };
    d.counts ? e.c += d.bytes : e.f += d.bytes; e.n++; years.set(y, e);
  }
  const ys = [...years.entries()].sort((a, b) => b[0] - a[0]);
  const ymax = Math.max(1, ...ys.map(([, e]) => e.c + e.f));
  $("ovYears").innerHTML = ys.map(([y, e]) => `<button type="button" class="ovrow" data-year="${y}"
      title="${y}: ${plural(e.n, "item")} · ${fmt(e.c)} uses storage${e.f ? ` · ${fmt(e.f)} free` : ""}">
      <span>${y}</span>
      <span class="ovbar">${e.c ? `<i class="counts" style="width:${(100 * e.c / ymax).toFixed(1)}%"></i>` : ""}${e.f ? `<i class="free" style="width:${(100 * e.f / ymax).toFixed(1)}%"></i>` : ""}</span>
      <span class="n"><b>${fmt(e.c + e.f)}</b> · ${e.n.toLocaleString()}</span></button>`).join("");

  // Quick wins outside this app.
  const old = live.filter(d => !d.counts);
  const wins: string[] = [];
  wins.push(`<div class="win"><b>Empty Google Photos Trash</b>
    <p>Deleted items only free space once Trash is emptied — Google does it after 30 days, or you can do it now.</p>
    <a class="btn" href="https://photos.google.com/trash" target="_blank" rel="noopener">Open Photos Trash ↗</a></div>`);
  wins.push(quota
    ? (quota.driveTrash > 0
      ? `<div class="win"><b class="big">${fmt(quota.driveTrash)}</b><p>is in <b>Google Drive's Trash</b>, and counts toward the same storage.</p>
         <a class="btn" href="https://drive.google.com/drive/trash" target="_blank" rel="noopener">Open Drive Trash ↗</a></div>`
      : `<div class="win"><b>Drive Trash is empty</b><p>Nothing to gain there.</p></div>`)
    : `<div class="win"><b>Drive Trash</b><p>Sign in (bottom of the sidebar) to see how much Google Drive's Trash holds — it counts toward the same storage.</p></div>`);
  wins.push(`<div class="win"><b>Google's "Recover storage"</b>
    <p>Google can shrink every existing photo and video to "Storage saver" quality; its settings page shows how much you'd get back.
    It's permanent and lowers the quality of everything, so it's best kept as a last resort.</p>
    <a class="btn" href="https://photos.google.com/settings" target="_blank" rel="noopener">Open Photos settings ↗</a></div>`);
  if (old.length) wins.push(`<div class="win"><b class="big">${plural(old.length, "item")}</b>
    <p>(${fmt(sum(old))}) were taken before June 2021 and <b>use no storage</b> — deleting them frees nothing.</p></div>`);
  $("ovWins").innerHTML = wins.join("");
  renderPlan();
  renderOvSmart();
}

/** The account's real storage, as in the sidebar meter but with the details spelled out. */
function renderOvStorage(exportUses: number) {
  const host = $("ovStorage");
  const head = `<div class="row spread"><h2>Google storage</h2>`;
  if (!account) {
    host.innerHTML = `${head}</div><p class="stat">Sign in at the bottom of the sidebar to see how full your Google storage is
      and what your queue would free. Photos, Gmail and Drive share it.</p>`;
    return;
  }
  const saved = savedQuota(account.email);
  if (!quota || !saved) {
    host.innerHTML = `${head}</div><p class="stat">Google asks once to let Photo Triage read your storage total — nothing else.</p>
      <button class="btn primary" data-quota>Check my storage</button>`;
    return;
  }
  const q = quota, pct = (n: number) => Math.min(100, Math.max(0, 100 * n / q.limit));
  let queued = 0;
  for (const d of DATA!.items) if (marked.has(d.idx) && !deleted.has(d.idx) && d.counts) queued += d.bytes;
  const frees = Math.min(queued, q.used), after = q.used - frees;
  const facts: string[] = [
    `<div><dt>Free</dt><dd>${fmt(Math.max(0, q.limit - q.used))}</dd></div>`,
    `<div><dt>Photos in this export that count</dt><dd>${fmt(exportUses)}</dd></div>`,
    `<div><dt>Gmail, Drive and the rest</dt><dd>${q.used > exportUses ? `about ${fmt(q.used - exportUses)}` : "—"}</dd></div>`,
  ];
  if (q.driveTrash > 0) facts.push(`<div><dt>In Drive's Trash</dt><dd>${fmt(q.driveTrash)}</dd></div>`);
  facts.push(frees
    // "→ after" only when it shows a change at this precision (no "11.88 GB → 11.88 GB").
    ? `<div><dt>Deleting your queue frees</dt><dd class="frees">${fmt(frees)}${fmt(after) !== fmt(q.used) ? ` → ${fmt(after)} (${Math.round(pct(after))}%)` : ""}</dd></div>`
    : `<div><dt>Your queue</dt><dd>Empty</dd></div>`);
  host.innerHTML = `${head}<button class="link" data-quota title="Check again">↻ ${esc(ago(saved.at))}</button></div>
    <p class="big"><b>${fmt(q.used)}</b> of ${fmt(q.limit)} used · ${Math.round(pct(q.used))}%</p>
    <div class="mbar${q.used / q.limit > .9 ? " high" : ""}" role="img" aria-label="${Math.round(pct(q.used))}% of storage used">
      <i class="keep" style="width:${pct(q.used - frees)}%"></i><i class="frees" style="width:${pct(frees)}%"></i></div>
    <dl class="ovfacts">${facts.join("")}</dl>
    <p class="stat">The export can be older than your library, so "the rest" is an estimate.</p>`;
}
$("ovStorage").addEventListener("click", (e: Event) => {
  if ((e.target as HTMLElement).closest("[data-quota]")) checkQuota(true).then(() => { if (parse().name === "overview") renderOverview(); });
});

/** The items in groups of one kind that aren't the suggested keeper and use storage. */
function extras(live: Item[], kind: Kind): Item[] {
  const by = new Map<number, Item[]>();
  for (const d of live) { const g = gidIn(d, kind); if (g != null && !kept.has(d.idx)) { const l = by.get(g) ?? []; l.push(d); by.set(g, l); } }
  const out: Item[] = [];
  for (const l of by.values()) if (l.length > 1) { l.sort(KEEPER[kind]); for (const d of l.slice(1)) if (d.counts && !d.fav) out.push(d); }
  return out;
}

// ---- "Free up X GB": a plan that takes the least risky items first --------------------------
// Each step is only used once the ones before it are exhausted, and within the
// last step the largest items go first, so the plan is as small as it can be.
const PLAN_STEPS: { k: string; label: string }[] = [
  { k: "dupe", label: "Extra copies of duplicates" },
  { k: "bursts", label: "Burst shots (all but the sharpest)" },
  { k: "short", label: "Videos under 3 seconds" },
  { k: "dark", label: "Too-dark photos" },
  { k: "screenrec", label: "Screen recordings" },
  { k: "blurry", label: "Blurriest photos" },
  { k: "screenshot", label: "Screenshots" },
  { k: "apps", label: "Saved from other apps" },
  { k: "video", label: "Largest videos" },
];
let planItems: Item[] = [];
function renderPlan() {
  const live = DATA!.items.filter(d => !deleted.has(d.idx) && d.counts);
  const queued = live.filter(d => marked.has(d.idx));
  const queuedBytes = queued.reduce((n, d) => n + d.bytes, 0);
  const free = live.filter(d => !marked.has(d.idx));
  const pools = PLAN_STEPS.map(s => ({ ...s, items:
    (FILTERS[s.k].grouped ? extras(free, FILTERS[s.k].grouped!) : free.filter(FILTERS[s.k].fn)).sort((a, b) => b.bytes - a.bytes) }));
  const taken = new Set<number>();
  let possible = queuedBytes;
  for (const p of pools) for (const d of p.items) if (!taken.has(d.idx)) { taken.add(d.idx); possible += d.bytes; }
  // The slider runs from nothing to everything the steps could free, in bytes,
  // so it works for a 50 MB library as well as a 50 GB one.
  const range = $("planGoal") as HTMLInputElement;
  const step = Math.max(1048576, Math.round(possible / 200));
  range.min = String(step); range.step = String(step); range.max = String(Math.max(step, possible));
  const goal = Math.min(possible, +(localStorage.getItem("pt:planGoal") || 1073741824));
  range.value = String(goal);
  $("planGoalTxt").textContent = fmt(goal);

  taken.clear(); planItems = [];
  let left = goal - queuedBytes;
  const rows: string[] = [];
  for (const p of pools) {
    if (left <= 0) break;
    let n = 0, b = 0;
    for (const d of p.items) {
      if (left <= 0) break;
      if (taken.has(d.idx)) continue;
      taken.add(d.idx); planItems.push(d); n++; b += d.bytes; left -= d.bytes;
    }
    if (n) rows.push(`<a class="ovrow" href="#/review/${p.k}"><span>${esc(p.label)}</span>
      <span class="ovbar"><i class="counts" style="width:${(100 * b / goal).toFixed(1)}%"></i></span>
      <span class="n"><b>${fmt(b)}</b> · ${n.toLocaleString()}</span></a>`);
  }
  const planBytes = planItems.reduce((n, d) => n + d.bytes, 0);
  $("planRows").innerHTML = (queuedBytes ? `<div class="ovrow"><span>Already in your queue</span>
      <span class="ovbar"><i class="counts" style="width:${Math.min(100, 100 * queuedBytes / goal).toFixed(1)}%"></i></span>
      <span class="n"><b>${fmt(queuedBytes)}</b> · ${queued.length.toLocaleString()}</span></div>` : "") + rows.join("");
  $("planSum").innerHTML = !planItems.length
    ? (possible > queuedBytes ? "Your queue already frees that much." : "Nothing left to suggest.")
    : `Adds <b>${plural(planItems.length, "item")}</b> (${fmt(planBytes)}) to the queue` +
      (left > 0 ? ` — the most these steps can free.` : `.`) + (quota ? ` Storage would go from ${fmt(quota.used)} to ${fmt(Math.max(0, quota.used - queuedBytes - planBytes))}.` : "");
  $("planQueue").hidden = !planItems.length;
}
$("planGoal").addEventListener("input", () => { localStorage.setItem("pt:planGoal", $("planGoal").value); renderPlan(); });
$("planQueue").onclick = async () => {
  if (!planItems.length) return;
  if (!await ask({ title: `Queue ${plural(planItems.length, "item")}?`,
    body: "They go into the delete queue, where you can look through them and take any out before deleting. Nothing is deleted yet.",
    ok: "Queue them" })) return;
  for (const d of planItems) marked.add(d.idx);
  save(); paintAll(); updateCounts();
};
$("ovYears").addEventListener("click", (e: Event) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-year]"); if (!b) return;
  $("year").value = b.dataset.year; $("month").value = "";
  $("year").classList.add("active"); $("onlyCounts").checked = false;
  rendered = ""; go("#/review/all");
});
$("ovRead").onclick = () => readDetails($("ovRead"));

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
  buildRefineControls();
}

// ---- refine: search, person, album, place, source --------------------------------------
const CELL = 0.1;   // place cells of 0.1 degree, about 11 km
const cellOf = (d: Item) => d.lat == null || d.lng == null ? "" : `${Math.round(d.lat / CELL)},${Math.round(d.lng / CELL)}`;
const cellLabel = (c: string) => { const [y, x] = c.split(",").map(v => +v * CELL);
  return `Near ${Math.abs(y).toFixed(1)}°${y >= 0 ? "N" : "S"} ${Math.abs(x).toFixed(1)}°${x >= 0 ? "E" : "W"}`; };
const DEVICES: Record<string, string> = { IOS_PHONE: "iPhone", IOS_TABLET: "iPad", ANDROID_PHONE: "Android phone", ANDROID_TABLET: "Android tablet" };
const sourceOf = (d: Item) => CHAT_COPY.test(d.name) ? "chat" : d.origin === "app" ? "app:" + d.app
  : d.origin === "phone" ? "phone:" + d.device : d.origin;
const sourceLabel = (s: string) => s === "chat" ? "WhatsApp copies" : s.startsWith("app:") ? `${s.slice(4)} app`
  : s.startsWith("phone:") ? `Phone backup${s.length > 6 ? ` (${DEVICES[s.slice(6)] ?? s.slice(6).toLowerCase()})` : ""}`
  : ({ drive: "Google Drive", creation: "Made by Google", web: "Web upload" } as Record<string, string>)[s] ?? "Not recorded";
const REFINE = ["fPerson", "fAlbum", "fPlace", "fSource"];

function buildRefineControls() {
  const tally = (keysOf: (d: Item) => string[]) => {
    const m = new Map<string, number>();
    for (const d of DATA!.items) for (const k of keysOf(d)) m.set(k, (m.get(k) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const opts = (l: [string, number][], label = (k: string) => k) =>
    l.map(([k, n]) => `<option value="${esc(k)}">${esc(label(k))} · ${n.toLocaleString()}</option>`).join("");
  const people = tally(d => d.people), albums = tally(d => d.albums);
  const cells = tally(d => { const c = cellOf(d); return c ? [c] : []; }).slice(0, 60);
  const sources = tally(d => [sourceOf(d)]);
  $("fPerson").innerHTML = `<option value="">Anyone</option><option value="-">No one tagged</option>` + opts(people);
  $("fAlbum").innerHTML = `<option value="">Any album</option><option value="-">In no album</option>` + opts(albums);
  $("fPlace").innerHTML = `<option value="">Anywhere</option><option value="+">Has a location</option><option value="-">No location</option>` + opts(cells, cellLabel);
  $("fSource").innerHTML = `<option value="">Any source</option>` + opts(sources, sourceLabel);
  $("fPersonWrap").hidden = !people.length;
  $("fAlbumWrap").hidden = !albums.length;
  $("fPlaceWrap").hidden = !cells.length;
  $("fSourceWrap").hidden = sources.length < 2;
}
/** Set one refine control (adding the option if the list doesn't have it) and show everything that matches. */
function refineTo(id: string, value: string, label: string) {
  const sel = $(id) as HTMLSelectElement;
  if (![...sel.options].some(o => o.value === value)) sel.add(new Option(label, value));
  sel.value = value; sel.classList.add("active");
  rendered = ""; go("#/review/all");
}
/** What the search box matches as text: file name, albums, people, where it came from, and when. */
const textOf = new WeakMap<Item, string>();
function haystack(d: Item): string {
  let h = textOf.get(d);
  if (h == null) {
    const t = d.ts ? new Date(d.ts * 1000) : null;
    // Tagged people also answer "people"/"person": Takeout only has names you gave Google.
    h = [d.name, ...d.albums, ...d.people, d.people.length ? "people person" : "", sourceLabel(sourceOf(d)), d.app,
      t ? `${t.getFullYear()} ${MONTHS[t.getMonth()]}` : "",
      d.video ? "video" : "", d.live ? "live photo" : "", d.screenshot ? "screenshot" : "", d.fav ? "favorite" : "",
      d.origin === "creation" ? "google creation" : ""].join(" ").toLowerCase();
    textOf.set(d, h);
  }
  return h;
}
/** Every word of the query has to appear somewhere in the item's text. */
const textMatches = (d: Item, q: string) => q.toLowerCase().split(/\s+/).filter(Boolean).every(w => haystack(d).includes(w));
function refineMatches(d: Item) {
  if (!dateMatches(d)) return false;
  const q = ($("q").value as string).trim();
  if (q && !textMatches(d, q) && !smartHits?.has(d.idx)) return false;
  const p = $("fPerson").value;
  if (p && (p === "-" ? d.people.length > 0 : !d.people.includes(p))) return false;
  const a = $("fAlbum").value;
  if (a && (a === "-" ? d.albums.length > 0 : !d.albums.includes(a))) return false;
  const pl = $("fPlace").value;
  if (pl) { const c = cellOf(d); if (pl === "+" ? !c : pl === "-" ? !!c : c !== pl) return false; }
  const s = $("fSource").value;
  if (s && sourceOf(d) !== s) return false;
  return true;
}
const refineOn = () => !!($("q").value.trim() || $("year").value || $("month").value || REFINE.some(id => $(id).value));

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
    // The top bar shows the same reading at a glance; the menu has the details.
    $("profilePct").textContent = `${Math.round(pct(q.used))}%`;
    $("profilePct").classList.toggle("high", q.used / q.limit > .9);
    $("profileBtn").title = `${fmt(q.used)} of ${fmt(q.limit)} used`;
    $("projection").textContent = frees ? `Deleting the queue frees ${fmt(frees)}` : "";
  }
  renderNav();
  if (parse().name === "overview") renderOverview();
}

function reasonOf(d: Item): string {
  if (d.dupe != null && groupItems(d.dupe).length > 1) return `duplicate (${groupItems(d.dupe).length} similar ${d.video ? "videos" : "photos"})`;
  if (d.burst != null) return `burst (${groupItems(d.burst).length} shots within seconds)`;
  if (d.scene != null) return `same scene as ${groupItems(d.scene).length - 1} other${groupItems(d.scene).length > 2 ? "s" : ""}`;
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
  else if (d.live) tag = "LIVE";
  else if (d.screenshot) tag = "SHOT";
  else if (d.blur < DATA!.blur_p10) tag = "SOFT";
  else if (d.std < 22) tag = "FLAT";
  else if (d.mean < 42) tag = "DARK";
  return `<div class="cell ${stateOf(d.idx)}${keeper ? " keeper" : ""}" data-idx="${d.idx}" title="Click to queue or unqueue">
      <img loading="lazy" src="${d.thumb}" alt="">
      ${keeper ? '<span class="badge keep">Keep</span>' : (tag ? `<span class="badge">${tag}</span>` : "")}
      ${d.counts ? "" : '<span class="nofree" title="Taken before June 2021: uses no storage">free</span>'}
      ${d.fav ? '<span class="fav" title="Favorite: never suggested">★</span>' : ""}
      <a class="zoom" href="#/view/${enc(d.key)}" aria-label="Open ${esc(d.name)} full screen">⤢</a>
      <div class="meta">${date} · ${fmt(d.bytes)} · ${d.w ? `${d.w}×${d.h}` : "video"}<br>${esc((d.album || "").slice(0, 22))}</div>
    </div>`;
}

function renderGroups() {
  const host = $("groups");
  const slice = groups.slice(gshown, gshown + GPAGE);
  if (!slice.length) return;
  queueMicrotask(() => watchCells(host));
  host.insertAdjacentHTML("beforeend", slice.map(g => {
    const total = g.items.reduce((a, d) => a + d.bytes, 0);
    const date = g.ts ? new Date(g.ts * 1000).toLocaleDateString(undefined, { month: "short", year: "numeric" }) : "";
    return `<section class="group" data-g="${g.id}">
      <div class="ghead">
        <b>${groupTitle(g.id, g.items)}</b>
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
  watchCells($("grid"));
  shown += slice.length;
}

/** Recompute the current category's items/groups (no rendering). */
function computeView() {
  const onlyCounts = onlyCountsOn();
  const pass = (d: Item) => FILTERS[active].fn(d) && (!onlyCounts || d.counts) && refineMatches(d);
  const sort = $("sort").value;
  if (FILTERS[active].grouped) {
    const by: Record<number, Item[]> = {};
    const kind = FILTERS[active].grouped!;
    for (const d of DATA!.items) if (pass(d)) (by[gidIn(d, kind)!] ||= []).push(d);
    groups = Object.entries(by).filter(([, items]) => items.length > 1).map(([id, items]) => {
      items.sort(keeperFor(+id));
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
    else if (smartHits && $("q").value.trim()) {
      // Best match first: text matches (names, albums, people…), then by how well the content matches.
      const q = $("q").value.trim(), rel = (d: Item) => (textMatches(d, q) ? 1 : 0) + (smartHits!.get(d.idx) ?? 0);
      view.sort((a, b) => rel(b) - rel(a));
    }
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
  $("empty").hidden = (grouped ? groups.length : view.length) > 0;
  $("clearRefine").hidden = !refineOn();
  seenIO.disconnect();
  renderSummary();
  rendered = reviewKey();
  renderMore();
}
function renderSummary() {
  const grouped = !!FILTERS[active].grouped;
  let s: string;
  if (grouped) {
    const w = groups.reduce((a, g) => a + g.waste, 0);
    s = `${plural(groups.length, "group")} · ${view.length.toLocaleString()} items · <b>${fmt(w)}</b> can be freed`;
  } else s = `${plural(view.length, "item")} · ${fmt(view.reduce((a, d) => a + d.bytes, 0))}`;
  if (REVIEW_NAV.includes(active) && view.length) {
    const pct = Math.floor(100 * view.filter(reviewed).length / view.length);
    s += ` · <span title="Items you've scrolled past, opened, queued or deleted">${pct}% looked through</span>`;
  }
  $("summary").innerHTML = s;
}
const reviewKey = () => [active, onlyCountsOn(), $("year").value, $("month").value, $("sort").value, $("q").value, smartHits?.size ?? -1,
  ...REFINE.map(id => $(id).value)].join("|");

document.getElementById("pReview")!.addEventListener("click", e => {
  const t = e.target as HTMLElement;
  if (t.closest("a")) return;                          // ⤢ and Compare are links
  const gbtn = t.closest<HTMLElement>("[data-mark-group]");
  if (gbtn) {
    const g = groups.find(x => x.id === +gbtn.dataset.markGroup!)!;
    g.items.slice(1).filter(d => !d.fav).forEach(d => { marked.add(d.idx); paint(d.idx); });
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
  groups.forEach(g => g.items.slice(1).filter(d => !d.fav).forEach(d => marked.add(d.idx)));
  paintAll(); save(); updateCounts();
};
$("clearAll").onclick = async () => {
  if (!await ask({ title: `Clear the delete queue?`, body: `All ${plural(marked.size, "item")} are taken out of the queue. Nothing is deleted.`, ok: "Clear queue", danger: true })) return;
  marked.clear(); paintAll(); save(); updateCounts();
};
$("onlyCounts").addEventListener("change", () => { applyFilter(); updateCounts(); });
for (const id of ["year", "month", "sort", ...REFINE]) {
  $(id).addEventListener("change", (e: Event) => {
    const t = e.target as HTMLSelectElement;
    t.classList.toggle("active", !!t.value && id !== "sort");
    applyFilter(); updateCounts();
    window.scrollTo(0, 0);
  });
}
let qTimer = 0;
$("q").addEventListener("input", () => {
  clearTimeout(qTimer);
  qTimer = window.setTimeout(runSearch, 300);
});
async function runSearch() {
  const q = $("q").value.trim();
  $("q").classList.toggle("active", !!q);
  smartHits = null;
  // With smart matching on, the search also looks at what's in each photo; the
  // text match above always applies too.
  if (q && smartOn() && embeds.size) {
    $("qStatus").textContent = "Searching…";
    try {
      await ai.loadModel(f => $("qStatus").textContent = `Loading the search model… ${Math.round(f * 100)}%`);
      const [t, base] = await Promise.all([ai.embedText(q), baseline ??= ai.embedText("something")]);
      if ($("q").value.trim() !== q) return;          // typed on meanwhile
      // CLIP scores every image similarly against any text (around 0.2-0.3), and
      // some images score high against everything, so each image is measured
      // against a neutral prompt too. How far above that a real match lands
      // differs a lot by word ("dog" ~0.04, "car" ~0.01), so the cut is relative
      // to this query's own spread: 3 spreads above the median, where the spread
      // is measured on the lower half only (the non-matches), so a word that
      // matches much of the library doesn't raise its own bar. Also within 0.06
      // of the best match (one photo far out means the rest is noise), and never
      // below 0.008. Tuned by eye on a 400-photo sample of a real library.
      const scored = DATA!.items.filter(d => embeds.has(d.key))
        .map(d => { const e = embeds.get(d.key)!; return [d.idx, ai.dot(t, e) - ai.dot(base, e)] as [number, number]; });
      const v = scored.map(x => x[1]).sort((a, b) => a - b), med = v[Math.floor(v.length / 2)] ?? 0;
      const low = v.filter(x => x < med), spread = Math.sqrt(low.reduce((a, x) => a + (x - med) ** 2, 0) / Math.max(1, low.length));
      const cut = Math.max(0.008, med + 3 * spread, (v[v.length - 1] ?? 0) - 0.06);
      smartHits = new Map(scored.filter(([, s]) => s >= cut));
      $("qStatus").textContent = "";
    } catch (e) {
      baseline = null;
      $("qStatus").textContent = "Smart search couldn't load the model.";
      console.error(e);
    }
  } else $("qStatus").textContent = "";
  applyFilter(); updateCounts();
}
$("clearRefine").onclick = () => {
  for (const id of ["year", "month", "q", ...REFINE]) { $(id).value = ""; $(id).classList.remove("active"); }
  smartHits = null;
  applyFilter(); updateCounts();
};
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
  const gid = d.dupe ?? d.burst ?? d.scene;
  const g = gid != null ? groupItems(gid) : [];
  $("vModes").hidden = $("vCompare").hidden = g.length < 2;
  if (g.length > 1) {
    $("vCompare").href = $("vToCompare").href = `#/compare/${gid}/${enc(d.key)}`;
    const s = g.length > 2 ? "s" : "";
    const other = ({ dupe: `similar ${d.video ? "video" : "photo"}${s}`, burst: `other burst shot${s}`, scene: `other shot${s} of the same scene` })[kindOf(gid!)];
    $("vCompare").textContent = `⤢ Compare with its ${g.length - 1} ${other}`;
  }
  $("vName").textContent = d.name;
  const r = reasonOf(d);
  $("vWhy").textContent = r ? `Flagged: ${r}` : "";
  const date = d.ts ? new Date(d.ts * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "unknown";
  const facts: [string, string][] = [
    ["Size", fmt(d.bytes)],
    d.video ? ["Length", d.duration ? dur(d.duration) : "—"] : ["Dimensions", d.w ? `${d.w} × ${d.h}` : "—"],
    ["Taken", date],
    ["Albums", d.albums.length ? d.albums.map(a => refBtn("fAlbum", a, a)).join(", ") : "None"],
    ["Uses storage", d.counts ? "Yes" : "No — free (before June 2021)"],
  ];
  if (d.live) facts.push(["Live Photo", `Yes — motion clip ${fmt(d.motion)}`]);
  if (d.edited) facts.push(["Edited", "An edited version is stored with it (same item)"]);
  if (d.fav) facts.push(["Favorite", "Yes — never suggested"]);
  if (d.people.length) facts.push(["People", d.people.map(p => refBtn("fPerson", p, p)).join(", ")]);
  if (d.views != null) facts.push(["Viewed", d.views ? `${d.views.toLocaleString()} time${d.views === 1 ? "" : "s"} (Google's count)` : "Never (Google's count)"]);
  const from_ = d.origin === "app" ? `${d.app} app` : ({ phone: "Phone backup", drive: "Google Drive", creation: "Made by Google", web: "Web upload" } as Record<string, string>)[d.origin];
  if (from_) facts.push(["Came from", refBtn("fSource", sourceOf(d), from_)]);
  if (d.lat != null && d.lng != null)
    facts.push(["Place", `${d.lat.toFixed(3)}, ${d.lng.toFixed(3)} · ${refBtn("fPlace", cellOf(d), "others near here", cellLabel(cellOf(d)))}`]);
  // Values are escaped here; the refine links are built by refBtn (which escapes too).
  $("vFacts").innerHTML = facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v.includes('class="link ref"') ? v : esc(v)}</dd></div>`).join("");
  markSeen(d.idx);
  paintViewerQueue();
  $("vKeepAlways").textContent = kept.has(d.idx) ? "Suggest this again" : "Keep — don't suggest again";
  $("vOpen").hidden = !d.photo.url;
  if (d.photo.url) $("vOpen").href = linkOf(d);
  // A strip of neighbors, to see where you are and jump.
  const from = Math.max(0, Math.min(vPos - 4, vList.length - 9));
  $("vStrip").innerHTML = vList.slice(from, from + 9).map((x, i) =>
    `<button type="button" data-vpos="${from + i}" class="${from + i === vPos ? "cur" : marked.has(x.idx) ? "q" : ""}" aria-label="${esc(x.name)}"><img src="${x.thumb}" alt=""></button>`).join("");
  showMedia(vSlot, d);
}
/** A link in the viewer's facts that shows everything sharing this value. */
const refBtn = (id: string, value: string, text: string, label = text) =>
  `<button type="button" class="link ref" data-ref="${id}" data-v="${esc(value)}" data-l="${esc(label)}" title="Show everything with this">${esc(text)}</button>`;
$("vFacts").addEventListener("click", (e: Event) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-ref]"); if (!b) return;
  refineTo(b.dataset.ref!, b.dataset.v!, b.dataset.l!);
});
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
$("vKeepAlways").onclick = () => {
  const d = vItem(); if (!d) return;
  if (kept.has(d.idx)) kept.delete(d.idx);
  else { kept.add(d.idx); if (marked.has(d.idx)) toggleQueue(d.idx, false); }
  saveKept(); rendered = ""; updateCounts();
  $("vKeepAlways").textContent = kept.has(d.idx) ? "Suggest this again" : "Keep — don't suggest again";
};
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
// Group ids: duplicates are 0.., bursts BURST.., same scenes SCENE.., so one id says which kind it is.
type Kind = "dupe" | "burst" | "scene";
const BURST = 1_000_000, SCENE = 2_000_000;
const kindOf = (gid: number): Kind => gid >= SCENE ? "scene" : gid >= BURST ? "burst" : "dupe";
const gidIn = (d: Item, k: Kind) => k === "scene" ? d.scene : k === "burst" ? d.burst : d.dupe;
// A copy saved by another app or a chat (often recompressed) is never the keeper
// when the original is there.
const isCopy = (d: Item) => d.origin === "app" || CHAT_COPY.test(d.name);
/** Duplicates: a favorite, else an original over an app/chat copy, else the most pixels, else the largest file. */
const keeperFirst = (a: Item, b: Item) => (+b.fav - +a.fav) || (+isCopy(a) - +isCopy(b)) ||
  (b.w * b.h - a.w * a.h) || b.bytes - a.bytes;
/** Bursts: a favorite, else the sharpest shot (blur = edge variance; higher is sharper). */
const burstKeeper = (a: Item, b: Item) => (+b.fav - +a.fav) || b.blur - a.blur;
/** Same scene: a favorite, else the one viewed most (Google's count), else the sharpest. */
const sceneKeeper = (a: Item, b: Item) => (+b.fav - +a.fav) || ((b.views ?? 0) - (a.views ?? 0)) || b.blur - a.blur;
const KEEPER: Record<Kind, (a: Item, b: Item) => number> = { dupe: keeperFirst, burst: burstKeeper, scene: sceneKeeper };
const keeperFor = (gid: number) => KEEPER[kindOf(gid)];
const gidOf = (d: Item, gid: number) => gidIn(d, kindOf(gid));
/** Every item of a group (whatever the filters), the suggested keeper first. */
const groupTitle = (gid: number, items: Item[]) => ({ burst: `${items.length} shots in a burst`,
  scene: `${items.length} shots of one scene`, dupe: `${items.length} similar ${items[0]?.video ? "videos" : "photos"}` })[kindOf(gid)];
function groupItems(gid: number): Item[] {
  return DATA!.items.filter(d => gidOf(d, gid) === gid).sort(keeperFor(gid));
}
/** Group order for previous/next: the review's order when it shows this kind of group. */
function groupOrder(): number[] {
  const kind = kindOf(cGid);
  if (FILTERS[active].grouped === kind && groups.length) return groups.map(g => g.id);
  const by = new Map<number, Item[]>();
  for (const d of DATA!.items) { const g = gidIn(d, kind); if (g != null) { const l = by.get(g); l ? l.push(d) : by.set(g, [d]); } }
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
  $("cTitle").textContent = groupTitle(gid, items);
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
type RouteName = "root" | "setup" | "overview" | "review" | "view" | "compare" | "delete";
function parse(): { name: RouteName; a?: string; b?: string } {
  const [name, a, b] = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  return ["setup", "overview", "review", "view", "compare", "delete"].includes(name)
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
function show(page: "pSetup" | "pOverview" | "pReview" | "pDelete") {
  for (const p of ["pSetup", "pOverview", "pReview", "pDelete"]) $(p).hidden = p !== page;
}

function route() {
  if (!booted) return;
  const r = parse();
  const full = r.name === "view" || r.name === "compare";
  if (r.name === "root") return go(DATA ? "#/overview" : `#/setup/${firstStep() || 1}`, true);
  if (!DATA && r.name !== "setup") return go(`#/setup/${firstStep() || 2}`, true);

  if (full && prevName && prevName !== "view" && prevName !== "compare") fullPushed = true;
  if (!full) fullPushed = false;
  $("viewer").hidden = r.name !== "view";
  $("compare").hidden = r.name !== "compare";
  document.body.style.overflow = full ? "hidden" : "";
  if (!full) { vSlot.vid?.pause(); }

  let setupStep = 0;
  if (r.name === "setup") {
    setupStep = Math.min(4, Math.max(1, +(r.a ?? 1) || 1));
    show("pSetup"); renderSetup(setupStep); window.scrollTo(0, 0);
  } else if (r.name === "overview") {
    show("pOverview"); renderOverview(); window.scrollTo(0, 0);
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
  $("sEyebrow").textContent = `Setup · step ${n} of 4` + (n >= 3 ? " · optional" : "");
  for (const i of [1, 2, 3, 4]) $("s" + i).hidden = i !== n;
  if (n === 4) renderSmart();
  if (n === 2) {
    $("drop").hidden = loading || !!DATA;
    $("loaded").hidden = loading || !DATA;
    if (DATA) $("loadedText").textContent = `${DATA.items.length.toLocaleString()} photos and videos analyzed` +
      (session ? ` from ${plural(session.files.length, "file")}` : "") +
      (freshKeys.size ? ` · ${freshKeys.size.toLocaleString()} new since the export before` : "");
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
  // Next: the optional smart-matching step if it hasn't been answered, else onwards.
  skip.href = !step4Handled() ? "#/setup/4" : DATA ? "#/overview" : `#/setup/${firstStep() || 2}`;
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
  crc: p.crc, ts: p.ts, artifact: p.artifact, zipName: p.zipName, video: p.video, url: p.url, meta: p.meta,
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
  const liveOf = new Map<Photo, number>();     // representative -> motion clip bytes
  const editedRep = new Set<Photo>();
  for (const l of parts.values()) {
    if (l.length < 2) continue;
    l.sort((a, b) => (+a.video - +b.video) || b.size - a.size);
    rep_.set(l[0], l.reduce((n, p) => n + p.size, 0));
    l.slice(1).forEach(p => merged.add(p));
    if (!l[0].video && l.some(p => p.video)) liveOf.set(l[0], l.filter(p => p.video).reduce((n, p) => n + p.size, 0));
    if (l.some(p => /-edited\.[^.]+$/i.test(p.name))) editedRep.add(l[0]);
  }
  // Albums: Takeout writes a copy of a photo into each album folder it is in;
  // the "Photos from YYYY" folders are not albums.
  const albumsOf = new Map<string, Set<string>>();
  for (const p of photos) if (p.album && !/^Photos from \d{4}$/.test(p.album)) {
    const set = albumsOf.get(p.key) ?? new Set<string>(); set.add(p.album); albumsOf.set(p.key, set);
  }
  const live = photos.filter(p => !merged.has(p));
  const gid = new Map<Photo, number>();
  // A photo never matches a video; two videos must be about the same length.
  const durOf = (p: Photo) => analyses.get(p)?.duration ?? 0;
  const compatible = (a: Photo, b: Photo) => a.video === b.video && (!a.video || Math.abs(durOf(a) - durOf(b)) <= 1);
  groupDuplicates(live, compatible).forEach((g, i) => g.forEach(p => gid.set(p, i)));
  const items: Item[] = [];
  for (const p of live) {
    const a = analyses.get(p);
    if (!a || p.artifact) continue;
    items.push({
      idx: items.length, key: p.key, name: p.name, album: p.album, bytes: rep_.get(p) ?? p.size, ts: p.ts,
      counts: !p.ts || p.ts >= FREE_BEFORE, w: a.w, h: a.h, blur: a.blur, mean: a.mean, std: a.std,
      screenshot: a.screenshot, dupe: gid.get(p) ?? null, burst: null, scene: null, thumb: a.url, photo: p,
      video: !!a.video, duration: a.duration ?? 0,
      live: liveOf.has(p), motion: liveOf.get(p) ?? 0, edited: editedRep.has(p) || /-edited\.[^.]+$/i.test(p.name),
      fav: !!p.meta?.fav, archived: !!p.meta?.archived, people: p.meta?.people ?? [],
      albums: [...(albumsOf.get(p.key) ?? [])], views: p.meta?.views ?? null,
      origin: p.meta?.origin ?? "", app: p.meta?.app ?? "", device: p.meta?.device ?? "", lat: p.meta?.lat, lng: p.meta?.lng,
    });
  }
  // A burst that is already one duplicate group adds nothing; otherwise number it.
  // Consecutive burst shots must look alike: their 64-bit dhashes differ in at
  // most 14 bits (unrelated pictures differ in about 32).
  const alike = (a: Item, b: Item) => !!a.photo.sig && !!b.photo.sig && hamming(a.photo.sig.hash, b.photo.sig.hash) <= 14;
  groupBursts(items, alike).forEach((g, i) => {
    if (g.every(d => d.dupe != null && d.dupe === g[0].dupe)) return;
    g.forEach(d => d.burst = BURST + i);
  });
  freshKeys = new Set(session?.newKeys ?? []);
  const blurs = items.filter(d => !d.video).map(d => d.blur).sort((a, b) => a - b);
  DATA = { items, blur_p10: blurs[Math.floor(blurs.length / 10)] ?? 0 };
  byIdx = new Map(items.map(x => [x.idx, x]));
  byKey = new Map(items.map(x => [x.key, x]));
  hydrate();
  buildDateControls();
  rendered = "";
  $("startOverWrap").hidden = false;
  updateCounts();
  void initSmart();
}

// ---- optional smart matching (ai.ts) -------------------------------------------------
// Turned on once per browser. Stored embeddings make "Same scene" available at
// once on later visits; the model itself is only loaded to index new photos or
// to search by content.
const smartOn = () => flag("ai");
let indexing = false;
async function initSmart() {
  embeds = new Map();
  if (smartOn() && session) {
    embeds = await cache.allEmbeds(session.archiveId).catch(() => new Map());
    computeScenes();
    rendered = ""; renderNav();
    if (embeds.size < DATA!.items.length) void indexSmart();
  }
  renderSmart();
}
/** Shots of the same scene: taken within 3 hours and very close in CLIP space. */
function computeScenes() {
  for (const d of DATA!.items) d.scene = null;
  const list = DATA!.items.filter(d => d.ts && !d.video && embeds.has(d.key)).sort((a, b) => a.ts! - b.ts!);
  const par = list.map((_, i) => i);
  const find = (x: number): number => { while (par[x] !== x) x = par[x] = par[par[x]]; return x; };
  for (let i = 0; i < list.length; i++) {
    const a = embeds.get(list[i].key)!;
    for (let j = i + 1; j < list.length && list[j].ts! - list[i].ts! <= 3 * 3600; j++)
      if (ai.dot(a, embeds.get(list[j].key)!) >= 0.93) par[find(j)] = find(i);
  }
  const by = new Map<number, Item[]>();
  list.forEach((d, i) => { const r = find(i); const l = by.get(r); l ? l.push(d) : by.set(r, [d]); });
  let n = 0;
  for (const g of by.values()) {
    if (g.length < 2) continue;
    // Nothing new when the whole group is already one duplicate group or one burst.
    if (g.every(d => d.dupe != null && d.dupe === g[0].dupe) || g.every(d => d.burst != null && d.burst === g[0].burst)) continue;
    for (const d of g) d.scene = SCENE + n;
    n++;
  }
}
async function indexSmart() {
  if (indexing || !DATA || !session) return;
  indexing = true; smartProgress("Starting…", 0); renderSmart();
  const archiveId = session.archiveId;
  try {
    await ai.loadModel(f => smartProgress(`Downloading the model… ${Math.round(f * 100)}%`, f));
    const todo = DATA.items.filter(d => !embeds.has(d.key));
    const total = todo.length, t0 = Date.now();
    for (let i = 0; i < todo.length; i += 8) {
      if (session?.archiveId !== archiveId) return;       // another export was opened
      const batch = todo.slice(i, i + 8);
      const vs = await ai.embedImages(batch.map(d => d.thumb)).catch(() => null);
      if (!vs) continue;
      batch.forEach((d, k) => embeds.set(d.key, vs[k]));
      await cache.putEmbeds(archiveId, batch.map((d, k) => [d.key, vs[k]]));
      const done = Math.min(total, i + 8), rate = done / ((Date.now() - t0) / 1000), left = Math.round((total - done) / rate);
      smartProgress(`Indexing ${done.toLocaleString()} of ${total.toLocaleString()} · about ${Math.floor(left / 60)}m ${left % 60}s left`, done / total);
    }
    computeScenes();
    rendered = ""; renderNav();
    if (parse().name === "overview") renderOverview();
  } catch (e) {
    console.error(e);
    await tell("Smart matching couldn't start", "The model could not be downloaded or run in this browser. Everything else works as before.");
  } finally { indexing = false; renderSmart(); }
}
/** Indexing progress, shown both on setup step 4 and on the Overview. */
let smartText = "Starting…", smartFrac = 0;
function smartProgress(text: string, frac: number) {
  smartText = text; smartFrac = frac;
  $("aiText").textContent = text; $("aiBar").style.width = `${frac * 100}%`;
  const t = document.getElementById("ovAiText"), b = document.getElementById("ovAiBar");
  if (t) t.textContent = text;
  if (b) b.style.width = `${frac * 100}%`;
  $("aiChipText").textContent = text.startsWith("Downloading") ? `Downloading model ${Math.round(frac * 100)}%` : `Indexing ${Math.round(frac * 100)}%`;
}
/** The Overview shows smart matching only while it's working, so you can see it happening. */
function renderOvSmart() {
  const host = $("ovSmart");
  host.hidden = !indexing;
  if (!indexing) { host.innerHTML = ""; return; }
  host.innerHTML = `<div class="row spread"><h2>Smart matching is indexing your photos</h2><a class="link" href="#/setup/4">Details</a></div>
    <p class="stat" id="ovAiText">${esc(smartText)}</p>
    <div class="bar big"><i id="ovAiBar" style="width:${smartFrac * 100}%"></i></div>
    <p class="stat">You can keep reviewing. If the tab closes, it continues where it stopped next time.</p>`;
}
function renderSmart() {
  renderOvSmart();
  // Visible on every page while it runs; it goes away when indexing is done.
  $("aiChip").hidden = !indexing;
  const on = smartOn();
  $("aiOff").hidden = on;
  $("aiRun").hidden = !indexing;
  $("aiOn").hidden = !on || indexing;
  $("q").placeholder = on ? "Search names, albums, people, dates — or what's in a photo" : "Search names, albums, people, dates";
  $("aiNext").textContent = on ? (DATA ? "Continue to the overview →" : "Continue →") : "Skip — not now";
  $("aiNext").classList.toggle("primary", on);
  if (on && !DATA) $("aiDone").textContent = "Turned on. Your photos are indexed once your export is open.";
  if (on && DATA) {
    const scenes = new Set(DATA.items.map(d => d.scene).filter(x => x != null)).size;
    $("aiDone").innerHTML = `${plural(embeds.size, "item")} indexed · <a href="#/review/scenes">${plural(scenes, "same-scene group")}</a>. ` +
      `The search box on review pages now also finds photos by what's in them ("dog", "beach", "snow").`;
  }
}
// The step's own text names what is downloaded and from where; the button is the consent.
$("aiStart").onclick = () => {
  setFlag("ai");
  renderSetupBox(parse().name === "setup" ? 4 : 0); renderNav();
  if (DATA) void indexSmart(); else renderSmart();
};
$("aiNext").onclick = (e: Event) => {
  e.preventDefault();
  if (!smartOn()) setFlag("aiSkip");
  go(DATA ? "#/overview" : `#/setup/${firstStep() || 2}`);
};
$("aiOffBtn").onclick = async () => {
  if (!await ask({ title: "Turn smart matching off?", body: "Same-scene groups and search by content go away. The index stays in this browser until you start over.", ok: "Turn off" })) return;
  localStorage.removeItem("pt:ai");
  embeds = new Map(); computeScenes(); smartHits = null;
  rendered = ""; renderSmart(); renderNav(); renderOverview();
};

/** Open zip(s): scan, read dates, analyze (reusing anything already stored), review. */
async function load(files: File[], handles?: any[]) {
  files = files.filter(f => f.name.toLowerCase().endsWith(".zip"));
  if (!files.length) return;
  const archiveId = cache.archiveIdOf(files);
  // One archive at a time: a different archive replaces the stored one. It is
  // usually a newer export of the same library, so what was analyzed before is
  // carried over by photo key (only new photos are decoded), and the items that
  // weren't in the old export are remembered as "new". Queue, kept and deleted
  // marks live in localStorage by photo key, so they carry over by themselves.
  let carried: Map<string, cache.Record_> | null = null, prevKeys: Set<string> | null = null;
  let carriedEmb: Map<string, Float32Array> | null = null;
  if (session && session.archiveId !== archiveId) {
    carried = await cache.allRecords(session.archiveId);
    carriedEmb = await cache.allEmbeds(session.archiveId).catch(() => null);   // smart-matching index
    prevKeys = new Set(session.photos.filter(p => !p.artifact).map(p => p.key));
    await cache.clearAll();
  }
  setFlag("exported");
  loading = true;
  if (location.hash !== "#/setup/2") go("#/setup/2");
  $("drop").hidden = true; $("resume").hidden = true; $("loaded").hidden = true;
  try {
    const r = await scan(files, m => progress("Reading your export", m, 0));
    await readDates(r.photos, r.sidecarEntries, (d, t) => progress("Reading dates", `${d.toLocaleString()} of ${t.toLocaleString()}`, 0));
    session = { archiveId, files: files.map(f => ({ name: f.name, size: f.size, lastModified: f.lastModified })),
                handles: handles ?? (session?.archiveId === archiveId ? session.handles : undefined),
                photos: r.photos.map(metaOf), analyzed: false, savedAt: Date.now(), metaVersion: META_VERSION,
                newKeys: prevKeys ? r.photos.filter(p => !p.artifact && !prevKeys!.has(p.key)).map(p => p.key)
                                  : session?.archiveId === archiveId ? session.newKeys : undefined };
    await cache.putSession(session);
    if (carried) {
      const want = new Set(r.photos.map(p => p.key));
      await cache.putRecords(archiveId, [...carried].filter(([k]) => want.has(k)));
      if (carriedEmb?.size) await cache.putEmbeds(archiveId, [...carriedEmb].filter(([k]) => want.has(k)));
      carried = carriedEmb = null;
    }
    cache.persist();
    renderSetupBox(2);

    // Album-export copies are the same photo written once per album: never analyzed.
    const todo = r.photos.filter(p => !p.artifact);
    const t0 = Date.now(); let done = 0;
    const analyses = new Map<Photo, Analysis>();
    const title = `Analyzing ${todo.length.toLocaleString()} photos and videos`;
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
    session.analyzed = true; session.savedAt = Date.now();
    await cache.putSession(session);
    const failed = todo.length - analyses.size;
    if (failed) console.log(`${failed} images could not be decoded and are not shown`);
    await addVideoSigs(analyses);
    showReview(r.photos, analyses);
    loading = false;
    $("progress").hidden = true;
    // Next: the optional extension step, unless it's already handled.
    go(ext || flag("extSkip") ? afterSetup() : "#/setup/3");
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
  await addVideoSigs(analyses);
  showReview(photos, analyses);
}
/** Videos get a duplicate signature from their poster frame (see videoSig). */
async function addVideoSigs(analyses: Map<Photo, Analysis>) {
  await Promise.all([...analyses].map(async ([p, a]) => { if (a.video && !p.sig) { const s = await videoSig(a); if (s) p.sig = s; } }));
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
$("file2").onchange = () => load([...$("file2").files]);
document.querySelector("#newer")!.addEventListener("click", async e => {
  if (!cache.canPickHandles()) return;
  e.preventDefault();
  const picked = await cache.pickWithHandles();
  if (picked) load(picked.files, picked.handles);
});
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
  if (ext) runExt(false); else go("#/setup/3");   // a canceled confirm leaves the choice page, extension picked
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
$("delRead").onclick = () => readDetails($("delRead"));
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

/**
 * For sessions read with an older version (no links, or fewer details): re-read
 * the zip's sidecars. Tiny reads; the analysis itself is kept.
 */
const detailsOutdated = () => !!session && (session.metaVersion ?? 0) < META_VERSION;
async function readDetails(btn?: HTMLButtonElement) {
  if (!session) return;
  const label = btn?.textContent ?? "";
  if (btn) { btn.disabled = true; btn.textContent = "Reading…"; }
  try {
    if (!lastSidecars && !(await reconnect(true))) return;
    const photos = session.photos.map(photoOf);
    await readDates(photos, lastSidecars!, () => {});
    session.photos = photos.map(metaOf);
    session.metaVersion = META_VERSION;
    await cache.putSession(session);
    const files = lastFiles;
    await restore(session);
    if (files) await attachEntries(DATA!.items.map(d => d.photo), files);
    rendered = "";
    route();
  } finally { if (btn) { btn.disabled = false; btn.textContent = label; } }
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
  quota = q ? { email: account.email, used: q.usage, limit: q.limit, driveTrash: q.driveTrash ?? 0 } : null;
  $("meter").hidden = !q; btn.hidden = !!q;
  if (!q) $("profilePct").textContent = "";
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
  $("signedOut").hidden = !!a; $("who").hidden = !a; $("acctRow").hidden = !!a;
  $("profileImg").hidden = !a?.picture; $("profileIcon").hidden = !!a?.picture;
  $("profileLabel").textContent = a ? `Account: ${a.email}` : "Sign in";
  if (a?.picture) $("profileImg").src = a.picture;
  if (!a) { $("profilePct").textContent = ""; $("profileBtn").title = "Sign in"; }
  setTakeoutLinks(a?.email ?? ($("acct").validity.valid ? $("acct").value : ""));
  if (a) { $("avatar").hidden = !a.picture; if (a.picture) $("avatar").src = a.picture; $("whoName").textContent = a.email; }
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
$("signOut").onclick = () => { closeProfile(); signOut(showAccount); };

// ---- account menu (top right) -------------------------------------------------------
const profileOpen = () => !$("profileMenu").hidden;
function closeProfile() { $("profileMenu").hidden = true; $("profileBtn").setAttribute("aria-expanded", "false"); }
$("profileBtn").onclick = () => {
  const open = !profileOpen();
  $("profileMenu").hidden = !open; $("profileBtn").setAttribute("aria-expanded", String(open));
};
document.addEventListener("click", e => { if (profileOpen() && !(e.target as HTMLElement).closest("#profile")) closeProfile(); });
document.addEventListener("keydown", e => { if (e.key === "Escape" && profileOpen()) { e.stopPropagation(); closeProfile(); $("profileBtn").focus(); } }, true);
$("quotaBtn").onclick = () => checkQuota(true);
$("quotaRefresh").onclick = () => checkQuota(true);
{ const a = account; account = null; showAccount(a); }   // first paint for a returning user
if (!CLIENT_ID) $("gsi").innerHTML = `<span class="stat">Sign-in not configured</span>`;
initSignIn($("gsi"), showAccount).catch(e => ($("gsi").textContent = String(e)));

// ---- start --------------------------------------------------------------------
(async () => {
  session = await cache.getSession().catch(() => undefined);
  if (session?.analyzed) await restore(session).catch(e => console.error("restore failed", e));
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
