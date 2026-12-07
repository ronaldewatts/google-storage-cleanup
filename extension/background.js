// Photo Triage deleter.
//
// Google offers no API to delete photos, so this does what a person would:
// opens each item's own page on photos.google.com in one tab, clicks
// "Move to trash" and confirms. Items go to Google Photos Trash, where they
// stay restorable for 30 days (Google shortened Trash from 60 days).
//
// It only acts on lists sent by the Photo Triage page (externally_connectable
// in the manifest limits who can connect), only on photos.google.com item
// links, one item at a time, and stops when asked or when the page goes away.

const LINK = /^https:\/\/photos\.google\.com\/(?:u\/\d+\/)?photo\/([A-Za-z0-9_-]+)(?:\?[^#]*)?$/;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Right after installing, open Photo Triage's extension page so the person
// sees it worked: web pages can't tell when a file was downloaded or unzipped,
// but this tab can confirm the install. homepage_url is set when packaging.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason !== "install") return;
  const home = chrome.runtime.getManifest().homepage_url;
  if (home) chrome.tabs.create({ url: new URL("extension.html?installed=1", home).href });
});

// features tells the page what this version can do, so a newer page still
// works with an older installed copy (it falls back to stop-and-restart).
chrome.runtime.onMessageExternal.addListener((msg, _sender, reply) => {
  if (msg?.type === "ping") reply({ ok: true, version: chrome.runtime.getManifest().version, features: ["pause"] });
});

chrome.runtime.onConnectExternal.addListener(port => {
  let stop = false, paused = false, tabId = null;
  // The Photo Triage tab that started the run: the work tab opens beside it and
  // focus returns to it when the run ends.
  const app = port.sender?.tab;
  // It works in the background so the person can watch progress in the app.
  const workTab = () => chrome.tabs.create({ url: "about:blank", active: !app,
    ...(app ? { windowId: app.windowId, index: app.index + 1 } : {}) }).catch(() =>
    chrome.tabs.create({ url: "about:blank", active: false }));
  const backToApp = async () => {
    if (app?.id == null) return;
    await chrome.tabs.update(app.id, { active: true }).catch(() => {});
    await chrome.windows.update(app.windowId, { focused: true }).catch(() => {});
  };
  const attempt = async (it, dryRun) => {
    try {
      await load(tabId, it.url);
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId }, func: trashHere, args: [LINK.exec(it.url)[1], dryRun],
      });
      return result;
    } catch (e) {
      return { status: "failed", reason: String(e?.message ?? e) };
    }
  };
  port.onDisconnect.addListener(() => { stop = true; });
  port.onMessage.addListener(async msg => {
    if (msg?.type === "stop") { stop = true; return; }
    // Pause takes effect between items: the one in progress always finishes,
    // so Google's "Move to trash" dialog is never left half-done.
    if (msg?.type === "pause") { paused = true; return; }
    if (msg?.type === "resume") { paused = false; return; }
    if (msg?.type !== "run" || !Array.isArray(msg.items)) return;
    const dryRun = !!msg.dryRun;
    const items = msg.items.filter(i => typeof i?.url === "string" && LINK.test(i.url));
    const send = m => { try { port.postMessage(m); } catch { stop = true; } };
    send({ type: "start", total: items.length, rejected: msg.items.length - items.length });

    try {
      tabId = (await workTab()).id;
      for (const it of items) {
        if (paused && !stop) {
          send({ type: "paused" });
          while (paused && !stop) await sleep(300);
          if (!stop) send({ type: "resumed" });
        }
        if (stop) break;
        // The person may have closed the tab while it was paused.
        if (!(await chrome.tabs.get(tabId).catch(() => null)))
          tabId = (await workTab()).id;
        send({ type: "item", key: it.key, status: "working" });
        let result = await attempt(it, dryRun);
        // Chrome throttles background tabs (timers, animation frames), which can
        // stall Google's dialogs. A failure gets one more try with the tab in
        // front, then focus goes straight back to the app. Reloading the item is
        // safe: a photo already moved to Trash still opens, and "not found" stops
        // before anything is pressed.
        if (result?.status === "failed" && app && !stop
            && !/tab was closed/.test(result.reason || "")) {
          await chrome.tabs.update(tabId, { active: true }).catch(() => {});
          result = await attempt(it, dryRun);
          await backToApp();
        }
        send({ type: "item", key: it.key, ...result });
        // A person-like pace; also gives Google's page time to settle.
        await sleep(600);
      }
    } finally {
      send({ type: "done", stopped: stop });
      // Back to the app first, so closing the work tab never lands on another tab.
      await backToApp();
      if (tabId != null) chrome.tabs.remove(tabId).catch(() => {});
    }
  });
});

/** Navigate the tab and wait until the page has loaded. */
function load(tabId, url) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { done(); reject(new Error("page load timed out")); }, 30000);
    const onUpdated = (id, info) => { if (id === tabId && info.status === "complete") { done(); resolve(); } };
    const onRemoved = id => { if (id === tabId) { done(); reject(new Error("tab was closed")); } };
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.update(tabId, { url }).catch(e => { done(); reject(e); });
  });
}

/**
 * Runs inside the photos.google.com tab. Must be self-contained (it is
 * serialised into the page). Returns { status, reason? }.
 */
async function trashHere(id, dryRun) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // Not offsetParent: it is null for position:fixed elements, which is how
  // Google's confirmation dialog is laid out, so the dialog looked hidden.
  const visible = el => {
    if (!el || !el.isConnected || !el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && +s.opacity !== 0;
  };
  async function waitFor(fn, ms) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
      const v = fn(); if (v) return v;
    }
    return null;
  }
  // Never act on a different item than the one asked for (Google redirects
  // a missing or deleted item's link elsewhere).
  if (!location.pathname.endsWith(`/photo/${id}`))
    return { status: "missing", reason: "link no longer opens this item — already deleted?" };

  // A photo that no longer exists (e.g. from an older Takeout) keeps its URL and
  // even a trash button, but Google shows a "Photo not found" message over a
  // spinner. Wait for that message or for the item itself to appear, and never
  // press anything on a not-found page.
  const notFound = () => /\b(photo|video|item) not found\b/i.test(document.body?.innerText || "");
  const shown = () => [...document.querySelectorAll("img, video")].some(m => {
    const r = m.getBoundingClientRect();
    return r.width > 150 && r.height > 150 && visible(m) && (m.tagName === "VIDEO" || m.naturalWidth > 100);
  });
  const seen = await waitFor(() => notFound() ? "missing" : shown() ? "shown" : null, 12000);
  if (seen === "missing" || notFound())
    return { status: "missing", reason: "Google says it was not found — already deleted?" };

  const trashBtn = await waitFor(() => [...document.querySelectorAll('button[aria-label="Move to trash"]')].find(visible), 12000);
  if (!trashBtn) return { status: "failed", reason: "no Move to trash button (signed into the right account?)" };
  if (dryRun) return { status: "checked" };

  trashBtn.click();
  // The confirm button says "Move to trash" (or "bin" in some locales); look in
  // dialogs first, then anywhere on the page, never the toolbar button itself.
  const label = b => `${b.textContent || ""} ${b.getAttribute("aria-label") || ""}`;
  const isConfirm = b => b !== trashBtn && visible(b) && /move to (trash|bin)/i.test(label(b));
  const dialogs = () => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')].filter(visible);
  // Gone = Google moved on from the item, or removed its button. Not merely
  // hidden: the viewer hides its toolbar when the mouse is idle.
  const left = () => !location.pathname.endsWith(`/photo/${id}`) || !trashBtn.isConnected;
  // Google may first show a one-time notice about Trash retention ("You now have
  // 30 days to restore items in trash", Cancel / "Got it, continue"). The user
  // chose to have the extension accept it. Afterwards Google may show the usual
  // confirm, trash the item directly, or need the trash button pressed again.
  let noticeAt = 0, repressed = false, stackChosen = false;
  const next = await waitFor(() => {
    // A photo stack (burst/similar shots grouped by Google) opens a menu instead:
    // "All N photos" / "Current photo only". Only the queued photo is ever
    // trashed, so pick "Current photo only" (which trashes it with no further
    // confirm); if that choice isn't there, stop rather than take the stack.
    if (!stackChosen) for (const m of document.querySelectorAll('[role="menu"]')) {
      if (!visible(m)) continue;
      const items = [...m.querySelectorAll('[role="menuitem"]')].filter(visible);
      const only = items.find(i => /current (photo|video|item) only|this (photo|video|item) only/i.test(label(i)));
      if (only) { only.click(); stackChosen = true; return null; }
      if (items.some(i => /^\s*all \d+/i.test(label(i)))) return "stack";
    }
    for (const d of dialogs()) {
      const b = [...d.querySelectorAll('button, [role="button"]')].find(isConfirm);
      if (b) return b;
    }
    if (left()) return "gone";
    if (!noticeAt) for (const d of dialogs()) {
      if (!/trash|bin/i.test(d.innerText || "")) continue;
      const ok = [...d.querySelectorAll('button, [role="button"]')]
        .find(b => visible(b) && /got it|continue/i.test(label(b)) && !/cancel/i.test(label(b)));
      if (ok) { ok.click(); noticeAt = Date.now(); return null; }
    }
    if (noticeAt && !repressed && Date.now() - noticeAt > 2500 && !dialogs().length && trashBtn.isConnected) {
      repressed = true; trashBtn.click();
    }
    return [...document.querySelectorAll('button, [role="button"]')].find(isConfirm) || null;
  }, 15000);
  if (next === "stack") return { status: "failed", reason: "part of a photo stack and Google offered no \"Current photo only\" choice" };
  if (!next) return { status: "failed", reason: stackChosen
    ? "chose \"Current photo only\" but the photo did not move to Trash"
    : noticeAt
    ? "accepted Google's Trash notice, but no confirmation followed"
    : "no confirmation dialog appeared" };
  if (next !== "gone") next.click();

  // Success is the item page going away (Google moves on to the next item or
  // back to the library) or the trash button disappearing.
  const gone = next === "gone" || await waitFor(left, 10000);
  return gone ? { status: "deleted" } : { status: "failed", reason: "page did not confirm the move to trash" };
}
