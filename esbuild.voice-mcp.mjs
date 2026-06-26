import { build } from "esbuild";
await build({
  entryPoints: ["src/main/agent/voice/foxy-mcp/server.ts"],
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  outfile: "dist/voice-mcp/server.cjs",
  // The SDK + our code only; no native modules are imported here.
});
console.log("✓ built voice-mcp");
