import { toSpeakable } from "../../../shared/speakable";
import { HeadGate } from "./head-gate";

export interface ResponseSegmenterEvents {
  onTone: (tone: string) => void;
  onSegment: (segment: string) => void;
  onConfirm: (proposal: string) => void;
}

export interface ResponseSegmenterOptions {
  minClauseCharacters?: number;
  maxSegmentCharacters?: number;
}

/** Provider-neutral filtering and sentence/clause release for spoken output. */
export class ResponseSegmenter {
  private buffer = "";
  private readonly minClauseCharacters: number;
  private readonly maxSegmentCharacters: number;
  private readonly gate: HeadGate;

  constructor(
    private readonly events: ResponseSegmenterEvents,
    options: ResponseSegmenterOptions = {},
  ) {
    this.minClauseCharacters = Math.max(24, options.minClauseCharacters ?? 72);
    this.maxSegmentCharacters = Math.max(
      this.minClauseCharacters,
      options.maxSegmentCharacters ?? 240,
    );
    this.gate = new HeadGate({
      onTone: events.onTone,
      onConfirm: events.onConfirm,
      onText: (text) => {
        this.buffer += text;
        this.release(false);
      },
    });
  }

  feed(text: string, messageIndex: number): void {
    this.gate.feed(text, messageIndex);
  }

  end(): void {
    this.gate.end();
    this.release(true);
  }

  private release(flush: boolean): void {
    while (this.buffer) {
      const boundary = findBoundary(
        this.buffer,
        this.minClauseCharacters,
        this.maxSegmentCharacters,
        flush,
      );
      if (boundary <= 0) return;
      const raw = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary).replace(/^\s+/, "");
      const speakable = toSpeakable(raw);
      if (speakable) this.events.onSegment(speakable);
    }
  }
}

function findBoundary(
  text: string,
  minClauseCharacters: number,
  maxSegmentCharacters: number,
  flush: boolean,
): number {
  const sentence = /[.!?](?:["')\]]+)?(?:\s+|$)/g;
  let match: RegExpExecArray | null;
  while ((match = sentence.exec(text))) {
    const end = match.index + match[0].length;
    if (end > 0) return end;
  }
  if (text.length >= minClauseCharacters) {
    const window = text.slice(0, Math.min(text.length, maxSegmentCharacters));
    const clause = Math.max(
      window.lastIndexOf(", "),
      window.lastIndexOf("; "),
      window.lastIndexOf(": "),
    );
    if (clause >= minClauseCharacters) return clause + 2;
  }
  if (text.length >= maxSegmentCharacters) {
    const space = text.lastIndexOf(" ", maxSegmentCharacters);
    return space > 0 ? space + 1 : maxSegmentCharacters;
  }
  return flush ? text.length : 0;
}
