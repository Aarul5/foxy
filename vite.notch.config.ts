import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";

export default defineConfig({
  plugins: [react()],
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
  optimizeDeps: {
    // Force fresh pre-bundle of React on each dev server start
    force: false,
    // vad-web ships CJS only — pre-bundle it (include) so Vite's dev server does
    // the CJS→ESM interop that exposes its named `MicVAD` export. Its
    // worklet/onnx assets load at runtime (baseAssetPath), not via the bundler,
    // so pre-bundling is safe. transformers is ESM with its own ORT worker URLs
    // → keep it excluded so pre-bundling doesn't rewrite those.
    include: [
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "@ricky0123/vad-web",
    ],
    exclude: ["@huggingface/transformers"],
  },
});
