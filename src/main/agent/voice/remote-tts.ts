import { app, safeStorage } from "electron";
import * as fs from "fs";
import * as path from "path";

const log = (...a: unknown[]) => console.log("[VOICE:remote-tts]", ...a);

// The API key is a secret → stored encrypted via Electron safeStorage (OS
// keychain / DPAPI), never in settings JSON or logs.
const keyFile = (): string =>
  path.join(app.getPath("userData"), "foxy-secrets", "voice-tts.key");

export function setVoiceTtsKey(key: string): void {
  const file = keyFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!key) {
    try {
      fs.unlinkSync(file);
    } catch {
      /* none stored */
    }
    return;
  }
  const enc = safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(key)
    : Buffer.from(key, "utf-8"); // fallback (no OS encryption) — still local-only
  fs.writeFileSync(file, enc);
}

export function getVoiceTtsKey(): string | null {
  try {
    const buf = fs.readFileSync(keyFile());
    return safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(buf)
      : buf.toString("utf-8");
  } catch {
    return null;
  }
}

export function hasVoiceTtsKey(): boolean {
  return fs.existsSync(keyFile());
}

export interface RemoteTtsConfig {
  url: string;
  instruct: string;
  format: "mp3" | "wav";
}

/** undici dispatcher that accepts the LAN server's self-signed cert. The TTS
 *  box is a trusted LAN host, not a public endpoint. */
function insecureDispatcher(): unknown {
  try {
    const { Agent } = require("undici");
    return new Agent({ connect: { rejectUnauthorized: false } });
  } catch {
    return undefined;
  }
}

/** GET /api/v1/health — validates the API key. */
export async function testVoiceTtsConnection(
  url: string,
  key: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/api/v1/health`, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      dispatcher: insecureDispatcher(),
    } as RequestInit);
    if (res.ok) return { ok: true };
    let detail = `HTTP ${res.status}`;
    try {
      const j = (await res.json()) as { detail?: string };
      if (j?.detail) detail = j.detail;
    } catch {
      /* non-JSON */
    }
    return { ok: false, error: detail };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** POST /api/v1/tts (synchronous) → audio bytes + mime. Throws on failure. */
export async function synthesizeRemote(
  text: string,
  key: string,
  cfg: RemoteTtsConfig,
): Promise<{ audio: Buffer; mime: string }> {
  const fd = new FormData();
  fd.append("text", text);
  fd.append("instruct", cfg.instruct);
  fd.append("format", cfg.format);
  const t0 = Date.now();
  const res = await fetch(`${cfg.url.replace(/\/+$/, "")}/api/v1/tts`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` }, // fetch sets multipart boundary
    body: fd,
    dispatcher: insecureDispatcher(),
  } as RequestInit);
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      detail = ((await res.json()) as { detail?: string }).detail ?? detail;
    } catch {
      /* non-JSON */
    }
    throw new Error(`remote TTS failed: ${detail}`);
  }
  const mime = res.headers.get("content-type") || "audio/mpeg";
  const audio = Buffer.from(await res.arrayBuffer());
  log(`synthesized ${audio.length}b ${mime} in ${Date.now() - t0}ms`);
  return { audio, mime };
}
