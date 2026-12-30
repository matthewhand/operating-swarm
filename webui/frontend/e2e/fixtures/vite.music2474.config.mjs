import { defineConfig } from "vite"
import path from "node:path"
export default defineConfig({
  root: process.cwd(),
  publicDir: false,
  build: {
    outDir: "e2e/fixtures/music2474-out",
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    lib: {
      entry: path.resolve(process.cwd(), "e2e/fixtures/mixTrackHarness2474.tsx"),
      name: "MixTrackHarness2474",
      formats: ["iife"],
      fileName: () => "music2474.iife.js",
    },
  },
})
