// Downloads the Kokoro fp32 ONNX model into resources/ for bundling.
// The model is too large to commit, so dev machines / CI run this once.
// Voices ship inside the kokoro-js npm package, so they are NOT fetched here.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const BASE = `https://huggingface.co/${MODEL_ID}/resolve/main`;
const FILES = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "onnx/model.onnx", // fp32, ~311 MB
];

const outRoot = path.join(__dirname, "..", "resources", "kokoro-model", MODEL_ID);

for (const rel of FILES) {
  const dest = path.join(outRoot, rel);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    console.log(`skip   ${rel} (already present)`);
    continue;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  process.stdout.write(`fetch  ${rel} ... `);
  const res = await fetch(`${BASE}/${rel}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${rel}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);
  console.log(`${(buf.length / 1024 / 1024).toFixed(1)} MB`);
}
console.log("TTS model ready in resources/kokoro-model");
