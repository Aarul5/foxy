import { VoiceProviderError } from "../errors";

export interface NormalizedTranscriptRevision {
  type: "partial" | "stable" | "revision" | "final";
  transcript: string;
  stability: number;
  revisesStablePrefix?: boolean;
}

/** Converts growing-window Whisper revisions into monotonic stable prefixes. */
export class TranscriptStabilityNormalizer {
  private previousPartial = "";
  private stablePrefix = "";
  private finalized = false;

  accept(
    kind: "partial" | "final",
    transcript: string,
  ): NormalizedTranscriptRevision[] {
    if (this.finalized) {
      throw new VoiceProviderError({
        providerId: "local-whisper-streaming",
        kind: "stt",
        category: "protocol",
        message: "Streaming Whisper emitted output after final",
      });
    }
    const text = normalizeTranscript(transcript);
    const output: NormalizedTranscriptRevision[] = [];
    if (this.stablePrefix && !text.startsWith(this.stablePrefix)) {
      output.push({
        type: "revision",
        transcript: text,
        stability: 0.25,
        revisesStablePrefix: true,
      });
      this.stablePrefix = "";
    }
    if (kind === "partial") {
      const common = stableWordPrefix(this.previousPartial, text);
      if (common.length > this.stablePrefix.length) {
        this.stablePrefix = common;
        output.push({
          type: "stable",
          transcript: common,
          stability: 0.9,
        });
      }
      output.push({ type: "partial", transcript: text, stability: 0.5 });
      this.previousPartial = text;
      return output;
    }
    this.finalized = true;
    output.push({ type: "final", transcript: text, stability: 1 });
    return output;
  }

  getStablePrefix(): string {
    return this.stablePrefix;
  }
}

function normalizeTranscript(value: string): string {
  if (typeof value !== "string" || value.length > 16_000) {
    throw new VoiceProviderError({
      providerId: "local-whisper-streaming",
      kind: "stt",
      category: "invalid-response",
      message: "Streaming Whisper transcript is invalid",
    });
  }
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

function stableWordPrefix(previous: string, current: string): string {
  if (
    previous &&
    current.startsWith(previous) &&
    (current.length === previous.length || /\s/.test(current[previous.length]))
  ) {
    return previous;
  }
  const limit = Math.min(previous.length, current.length);
  let index = 0;
  while (index < limit && previous[index] === current[index]) index++;
  if (index === 0) return "";
  if (index === previous.length && index === current.length) return current;
  const candidate = current.slice(0, index);
  const boundary = candidate.lastIndexOf(" ");
  return (boundary >= 0 ? candidate.slice(0, boundary) : "").trimEnd();
}
