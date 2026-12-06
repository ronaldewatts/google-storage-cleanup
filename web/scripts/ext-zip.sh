#!/bin/bash
# Package ../extension as public/photo-triage-deleter.zip for the install page.
# With APP_URL set (the deployed app, e.g. https://name.github.io/repo/), the
# extension opens that site after installing and that origin may talk to it;
# localhost:5173 always may.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cp -R ../extension/manifest.json ../extension/background.js ../extension/icons "$tmp/"
if [ -n "${APP_URL:-}" ]; then
  node -e '
    const fs = require("fs"), f = process.argv[1], u = new URL(process.argv[2]);
    const m = JSON.parse(fs.readFileSync(f, "utf8"));
    m.homepage_url = u.href.endsWith("/") ? u.href : u.href + "/";
    const o = u.origin + "/*";
    if (!m.externally_connectable.matches.includes(o)) m.externally_connectable.matches.push(o);
    fs.writeFileSync(f, JSON.stringify(m, null, 2) + "\n");' "$tmp/manifest.json" "$APP_URL"
fi
mkdir -p public
rm -f public/photo-triage-deleter.zip
(cd "$tmp" && zip -qr - .) > public/photo-triage-deleter.zip
echo "wrote public/photo-triage-deleter.zip${APP_URL:+ (for $APP_URL)}"
