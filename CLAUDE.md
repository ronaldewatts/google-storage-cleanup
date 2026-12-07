# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

Photo Triage: a static, client-only web app (GitHub Pages) for cleaning up Google
Photos, plus an optional Chrome extension that performs the deletions. There is
no server and no backend storage; everything happens in the user's browser.

- `web/` — the app (Vite + TypeScript, no framework). Three pages: `index.html`
  (the app), `extension.html` (the extension's install page) and `privacy.html`.
- `extension/` — the deleter extension (Manifest V3, plain JS, no build step).
- `.github/workflows/pages.yml` — builds `web/` and deploys to Pages.

## Commands

```bash
cd web
npm install
npm run dev        # http://localhost:5173
npm run build      # packages the extension zip, type-checks, bundles to web/dist
npx tsc --noEmit   # type-check only
npm run ext:zip    # just rebuild web/public/photo-triage-deleter.zip
```

There are no automated tests; verify in the browser (the dev server serves
`web/public/`, so a test zip can be fetched from there and fed to `#file`;
delete it afterwards so it isn't deployed).

## Hard constraints (from Google, not choices)

- **No export API**: the library comes from a manual Google Takeout export.
  The Data Portability API has no Photos scope that fits; the Photos Library API
  only reaches media the app itself uploaded.
- **No delete API**: deletion happens on photos.google.com — by the user via the
  checklist, or by the extension clicking "Move to trash".
- **Quota**: items taken before 2021-06-01 under "High quality" are quota-free;
  deleting them frees nothing (`FREE_BEFORE` in `main.ts`).
- **Scopes**: sign-in uses Google Identity Services; storage reads use only the
  non-sensitive `drive.file` scope (`drive/v3/about?fields=storageQuota`).

## Architecture (web/src)

- `takeout.ts` — reads only the zips' central directories (zip.js, lazy).
  A photo's identity is `key = crc32:size`; later files with the same key are
  Takeout's per-album copies (`artifact`) and are never analyzed or deleted.
  JSON sidecars give `photoTakenTime`, `url` (the item's own Google Photos
  page) and `Meta` (favorite, archived, people, place, imageViews, origin such
  as a third-party app or a Google creation). Bump `META_VERSION` when reading
  more, so stored sessions offer to re-read ("Read details"). Sidecar matching handles `.supplemental-metadata`, truncated names,
  `name.ext.supplemental-metadata(N).json` → `name(N).ext`, `-edited` copies and
  Live Photo `.MP4` parts (matched by stem).
- `analysis.ts` — thumbnail, dhash, 64×64 gray map, blur/mean/std per image;
  video poster frame + duration (one video at a time); `videoSig` gives videos a
  signature from the poster frame. HEIC via `heic.ts` (libheif wasm in a worker pool).
- `dedup.ts` — dhash LSH + Hamming ≤ 4 + union-find, then a worst-tile split;
  every map is also tried turned 90/180/270°, and a `compatible` callback keeps
  photos from matching videos (and videos of different lengths). `groupBursts`:
  3+ photos ≤ 2 s apart at the same size, each looking like the one before
  (dhash distance ≤ 14) — timing alone groups different framings.
- `ai.ts` — optional, opt-in (setup step 4) CLIP (transformers.js, lazy chunk) for "Same scene"
  groups and search by content. The model comes from Hugging Face and the ONNX
  runtime from jsDelivr (both named in `privacy.html`); nothing is uploaded.
  Search scores each image against the query minus a neutral prompt, with a
  cut relative to the query's own spread (see `runSearch`). There is one search
  box: it always matches item text (`haystack`: name, albums, people, source,
  date) and, with smart matching on, content as well.
- `cache.ts` — IndexedDB `photo-triage`: `session` (photo list, file handles,
  `newKeys`) and `analysis` (per-photo records keyed `archiveId#key`, and
  embeddings keyed `emb:archiveId#key`). Opening a different export carries
  records and the smart-matching index over by photo key, so a newer Takeout
  only analyzes and indexes new photos.
- `auth.ts` — GIS sign-in that persists (auto_select/FedCM), token client for
  the quota call; per-account values in localStorage.
- `main.ts` — the whole UI: a sidebar shell (categories and setup), a top bar
  with the account menu (sign-in, storage meter, sign out), and hash routes so the browser's
  Back button always works (`#/setup/1-4`, `#/overview`, `#/review/<filter>`, `#/view/<key>`,
  `#/compare/<group>[/<key>]`, `#/delete`). Viewers step with `replaceState`, so
  one Back returns to the grid. Queue ("marked")/deleted/kept/seen state lives
  in localStorage per account, by photo key (deleted and kept keep keys the
  current export lacks). Group ids encode their kind: duplicates from 0, bursts
  from `BURST`, same scenes from `SCENE`, each with its own keeper rule
  (`KEEPER`). The Overview has the "Free up space" plan (safest steps first,
  `PLAN_STEPS`). Review filters: search, person, album, place (0.1° cells),
  source. The delete page chooses extension or checklist, then shows progress
  on the same page.

Review categories never suggest favorites or "kept" items (duplicate groups
keep a favorite as their keeper). Confirmations use the in-app `ask`/`tell`
dialog, never the browser's confirm/alert.

Files that are parts of one Google Photos item (an edit and its original, a Live
Photo's still and clip) share a `url`; `showReview` merges them into one entry
so one can never be offered as a "duplicate" of the other.

## The extension

- Its ID is pinned by the public `key` in `manifest.json`; the private key
  (`*.pem`) stays local and is git-ignored. The app's `EXT_ID` must match.
- `externally_connectable` lists the origins allowed to talk to it; packaging
  (`web/scripts/ext-zip.sh`, `APP_URL`) adds the deployed origin and sets
  `homepage_url`, which the extension opens after install.
- `trashHere` must stay self-contained (it is serialized into the page) and must
  refuse to act when the page is not the requested item.

## Conventions

- American English everywhere (UI text, comments, identifiers). Stored data from
  before the switch used `analysed`/`grey`; `cache.ts` still reads them.

- Never commit personal data: no real email addresses, names, client IDs,
  Takeout contents or tokens. Examples use placeholders (`you@gmail.com`).
- The repo uses SHA-256 object format; clone/init accordingly.
- Comments explain *why* (Google's limits, Takeout quirks); keep them current.
