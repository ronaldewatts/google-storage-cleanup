import { defineConfig } from "vite";
import { resolve } from "node:path";
// Relative base so the build works under any GitHub Pages sub-path.
// Two pages: the app, and the deleter extension's install page.
export default defineConfig({
  base: "./",
  build: {
    rollupOptions: {
      input: { main: resolve(__dirname, "index.html"), extension: resolve(__dirname, "extension.html") },
    },
  },
});
