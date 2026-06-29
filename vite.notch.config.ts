import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";
import { viteStaticCopy } from "vite-plugin-static-copy";

// Absolute, forward-slashed paths from the project root — viteStaticCopy
// resolves `src` relative to the Vite root (src/notch-renderer), so a bare
// "node_modules/…" would miss. fast-glob needs forward slashes on Windows.
const fromRoot = (p: string) => resolve(__dirname, p).replace(/\\/g, "/");

export default defineConfig({
  plugins: [
    react(),
    // Copy onnxruntime-web's wasm/mjs + vad-web's worklet/models to served dirs
    // so the voice stack finds them at runtime (avoids the .vite/deps 404). vad
    // assets → /vad, ORT runtime → /ort (vad + transformers share the hoisted
    // onnxruntime-web, so one ORT copy serves both).
    viteStaticCopy({
      targets: [
        {
          src: fromRoot(
            "node_modules/@ricky0123/vad-web/dist/vad.worklet.bundle.min.js",
          ),
          dest: "vad",
        },
        {
          src: fromRoot(
            "node_modules/@ricky0123/vad-web/dist/silero_vad_legacy.onnx",
          ),
          dest: "vad",
        },
        {
          src: fromRoot(
            "node_modules/@ricky0123/vad-web/dist/silero_vad_v5.onnx",
          ),
          dest: "vad",
        },
        {
          src: fromRoot("node_modules/onnxruntime-web/dist/*.wasm"),
          dest: "ort",
        },
        {
          src: fromRoot("node_modules/onnxruntime-web/dist/*.mjs"),
          dest: "ort",
        },
      ],
    }),
  ],
  root: "src/notch-renderer",
  base: "./",
  publicDir: resolve(__dirname, "assets"),
  build: {
    outDir: "../../dist/notch-renderer",
    emptyOutDir: true,
  },
  resolve: {
    alias: {
      "@shared": resolve(__dirname, "src/shared"),
    },
    // Force single React instance — prevents "Invalid hook call" crashes
    // caused by Vite pre-bundling creating separate React module instances
    dedupe: ["react", "react-dom"],
  },
  server: {
    port: 5174,
    strictPort: true,
  },
  // Treat .onnx as static assets, not modules.
  assetsInclude: ["**/*.onnx"],
  optimizeDeps: {
    force: false,
    // PRE-BUNDLE vad-web: it's CJS, so serving it raw (excluded) throws
    // "exports is not defined" in the browser; pre-bundling converts it to ESM.
    include: [
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "@ricky0123/vad-web",
    ],
    // EXTERNALIZE onnxruntime-web so it is NOT inlined into vad-web's pre-bundled
    // chunk — that inlining rewrote ORT's wasm .mjs import into .vite/deps (404).
    // Excluded, ORT loads its .mjs/.wasm from ort.env.wasm.wasmPaths (=/ort).
    // transformers is ESM with its own ORT worker URLs → also excluded.
    exclude: ["onnxruntime-web", "@huggingface/transformers"],
  },
});
