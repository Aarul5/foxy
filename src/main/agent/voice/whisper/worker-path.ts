import * as fs from "fs";
import * as path from "path";

export interface WhisperWorkerPathOptions {
  isPackaged: boolean;
  resourcesPath: string;
  /** Directory containing main.js in both source-compiled and packaged runs. */
  mainDir: string;
}

export function resolveWhisperWorkerPath(
  options: WhisperWorkerPathOptions,
): string {
  if (options.isPackaged) {
    return path.join(
      options.resourcesPath,
      "voice",
      "transcribe_server.py",
    );
  }
  return path.resolve(
    options.mainDir,
    "../../../src/main/agent/voice/whisper/transcribe_server.py",
  );
}

export function assertWhisperWorkerAvailable(scriptPath: string): void {
  if (!fs.existsSync(scriptPath)) {
    throw new Error(
      `Local speech transcription worker is missing at ${scriptPath}. ` +
        "Reinstall Foxy or rebuild the package with the voice resource included.",
    );
  }
}

export function describeWhisperSpawnFailure(
  python: string,
  error: NodeJS.ErrnoException,
): Error {
  if (error.code === "ENOENT") {
    return new Error(
      `Local speech transcription could not start because '${python}' was not found. ` +
        "Install Python 3 and faster-whisper, or select a cloud STT provider when that rollout is enabled.",
    );
  }
  return new Error(
    `Local speech transcription could not start with '${python}': ${error.message}`,
  );
}

export function describeWhisperExitFailure(
  code: number | null,
  stderr: string,
): Error {
  const detail = stderr.trim().slice(0, 500);
  if (/no module named ['\"]?faster_whisper/i.test(detail)) {
    return new Error(
      "Local speech transcription requires the faster-whisper Python package. " +
        "Install it in Foxy's Python environment and retry.",
    );
  }
  return new Error(
    `Local speech transcription worker exited (${code ?? "unknown"}) before it became ready` +
      (detail ? `: ${detail}` : "."),
  );
}
