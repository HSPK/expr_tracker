import {defineConfig} from "vite";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [tailwindcss()],
  resolve: {alias: {"@": new URL("./src", import.meta.url).pathname}},
  build: {
    outDir: "../src/expr_tracker/_web",
    emptyOutDir: true,
  },
  server: {
    proxy: {"/api": "http://127.0.0.1:9110"},
  },
});
