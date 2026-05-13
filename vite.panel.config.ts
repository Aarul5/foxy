import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";

export default defineConfig({
  plugins: [react()],
  root: "src/usage-panel",
  base: "./",
  build: {
    outDir: "../../dist/usage-panel",
    emptyOutDir: true,
  },
  resolve: {
    alias: {
      "@shared": resolve(__dirname, "src/shared"),
    },
    dedupe: ["react", "react-dom"],
  },
  server: {
    port: 5175,
    strictPort: true,
  },
  optimizeDeps: {
    force: false,
    include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
  },
});
