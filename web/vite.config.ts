import { defineConfig } from "vite";
import { resolve } from "node:path";
// Relative base so the build works under any GitHub Pages sub-path.
// Three pages: the app, the deleter extension's install page, the privacy policy.
export default defineConfig({
  base: "./",
  build: {
    rollupOptions: {
      input: { main: resolve(__dirname, "index.html"), extension: resolve(__dirname, "extension.html"),
               privacy: resolve(__dirname, "privacy.html") },
    },
  },
});
