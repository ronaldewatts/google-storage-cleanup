# Photo Triage — Google Photos cleanup

A static web app that helps free Google storage by finding Google Photos items
worth deleting: near-duplicates, blurry or dark shots, screenshots, and large
videos. It runs entirely in your browser. Your photos are read from a Google
Takeout export on your own computer and are never uploaded anywhere.

## How it works

1. **Export** your library with [Google Takeout](https://takeout.google.com/settings/takeout/custom/photos)
   (Google offers no API to export Google Photos, so this step is manual).
2. **Open** the Takeout `.zip` files in the app. It reads them in place, makes
   thumbnails, scores each photo and groups near-duplicates. Results are saved in
   the browser, so a return visit opens straight to your review.
3. **Review** and mark what to delete. Photos taken before 1 June 2021 under the
   old "High quality" tier don't count against storage, so the app shows which
   deletions actually free space.
4. **Delete** in Google Photos. Google offers no API to delete photos either, so
   the app opens each marked item on photos.google.com, largest first, for you to
   move to Trash — or the optional Chrome extension does the clicking for you.

Signing in with Google is optional; it shows your current storage use and how
much the marked deletions would free.

## Run locally

```bash
cd web
npm install
cp .env.example .env.local   # then set VITE_GOOGLE_CLIENT_ID (optional)
npm run dev                  # http://localhost:5173
```

## Deploy to GitHub Pages

The workflow in `.github/workflows/pages.yml` builds and deploys on every push
to `main` that touches `web/` or `extension/`.

1. Settings → Pages → Source: **GitHub Actions**.
2. Settings → Secrets and variables → Actions → Variables: add
   `GOOGLE_CLIENT_ID` (a Google OAuth *Web application* client ID; public, not a secret).
3. In Google Cloud, add `https://<owner>.github.io` as an authorized JavaScript
   origin of that client.

## The deleter extension (optional)

`extension/` is a small Chrome extension (Manifest V3) that moves the photos you
marked to Google Photos Trash, one at a time, in a tab you can watch. It only
acts on `photos.google.com/photo/…` links sent by the app, never empties the
Trash, and stops after three failures in a row. The app's install page offers it
as a download; load it with **Load unpacked** in `chrome://extensions`.

## License

Apache 2.0 — see [LICENSE](LICENSE).
