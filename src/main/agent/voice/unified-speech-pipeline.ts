import type { VoiceTurnContext } from "../../../shared/voice-orchestration";
import { ResponseSegmenter } from "./response-segmenter";
import type { AudioFrame } from "./providers/types";

export interface UnifiedPlaybackPayload {
  bytes: Uint8Array;
  mime: string;
  encoding: AudioFrame["encoding"];
  sampleRate: number;
  channels: number;
  durationMs: number;
  timestampMs: number;
  segmentId: string;
  segmentSequence: number;
  segmentFinal: boolean;
  turnId: number;
  generation: number;
  traceId: string;
  sessionId: string;
  seq: number;
  final: boolean;
  outOfBand: boolean;
  thenRecord?: boolean;
  turnStartedAtMs: number;
  chunkCreatedAtMs: number;
}

export interface UnifiedSpeechTurnDeps {
  synthesizeSegment: (
    text: string,
    segmentId: string,
    tone: string | undefined,
    signal: AbortSignal,
  ) => AsyncIterable<AudioFrame>;
  send: (payload: UnifiedPlaybackPayload) => void;
  ackFrame: () => Omit<
    UnifiedPlaybackPayload,
    | "turnId"
    | "generation"
    | "traceId"
    | "sessionId"
    | "seq"
    | "final"
    | "outOfBand"
    | "turnStartedAtMs"
    | "chunkCreatedAtMs"
  > | null;
  shouldPlayAck: () => boolean;
  ackDelayMs?: number;
  now?: () => number;
  onFirstFrame?: (elapsedMs: number) => void;
}

export interface UnifiedSpeechTurnOptions {
  context: VoiceTurnContext;
  outOfBand: boolean;
  micAfter?: boolean;
}

export interface UnifiedSpeechTurn {
  feed(text: string, messageIndex: number): void;
  finish(): Promise<{ confirm: string | null }>;
  abort(): void;
}

/** Segment -> provider -> normalized playback path shared by local/cloud TTS. */
export function startUnifiedSpeechTurn(
  deps: UnifiedSpeechTurnDeps,
  options: UnifiedSpeechTurnOptions,
): UnifiedSpeechTurn {
  const controller = new AbortController();
  const now = deps.now ?? Date.now;
  let tone: string | undefined;
  let confirm: string | null = null;
  let segmentIndex = 0;
  let turnSequence = 0;
  let sentAny = false;
  let firstFrame = false;
  let work: Promise<void> = Promise.resolve();

  const send = (
    frame: Omit<
      UnifiedPlaybackPayload,
      | "turnId"
      | "generation"
      | "traceId"
      | "sessionId"
      | "seq"
      | "final"
      | "outOfBand"
      | "turnStartedAtMs"
      | "chunkCreatedAtMs"
    >,
    final = false,
    thenRecord = false,
  ) => {
    if (controller.signal.aborted) return;
    const createdAt = now();
    if (frame.bytes.byteLength > 0) {
      sentAny = true;
      if (!firstFrame) {
        firstFrame = true;
        deps.onFirstFrame?.(
          Math.max(0, createdAt - options.context.turnStartedAtMs),
        );
      }
    }
    deps.send({
      ...frame,
      turnId: options.context.turnId,
      generation: options.context.generation,
      traceId: options.context.traceId,
      sessionId: options.context.sessionId,
      seq: turnSequence++,
      final,
      outOfBand: options.outOfBand,
      thenRecord,
      turnStartedAtMs: options.context.turnStartedAtMs,
      chunkCreatedAtMs: createdAt,
    });
  };

  const ackTimer = setTimeout(() => {
    if (controller.signal.aborted || sentAny || !deps.shouldPlayAck()) return;
    const frame = deps.ackFrame();
    if (frame) send(frame);
  }, deps.ackDelayMs ?? 1_200);

  const segmenter = new ResponseSegmenter({
    onTone: (value) => {
      tone ??= value;
    },
    onConfirm: (proposal) => {
      confirm ??= proposal;
    },
    onSegment: (text) => {
      const segmentId = `segment-${options.context.turnId}-${segmentIndex++}`;
      work = work.then(async () => {
        let outputCount = 0;
        for await (const frame of deps.synthesizeSegment(
          text,
          segmentId,
          tone,
          controller.signal,
        )) {
          if (controller.signal.aborted) return;
          clearTimeout(ackTimer);
          outputCount++;
          send({
            bytes: frame.data,
            mime: frame.encoding === "wav" ? "audio/wav" : "audio/pcm",
            encoding: frame.encoding,
            sampleRate: frame.sampleRate,
            channels: frame.channels,
            durationMs: frame.durationMs,
            timestampMs: frame.timestampMs,
            segmentId: frame.segmentId,
            segmentSequence: frame.sequence,
            segmentFinal: frame.final,
          });
        }
        if (!outputCount && !controller.signal.aborted)
          throw new Error("TTS segment completed without audio");
      });
    },
  });

  return {
    feed: (text, messageIndex) => {
      if (!controller.signal.aborted) segmenter.feed(text, messageIndex);
    },
    finish: async () => {
      segmenter.end();
      clearTimeout(ackTimer);
      await work;
      if (!controller.signal.aborted && sentAny) {
        send(
          {
            bytes: new Uint8Array(0),
            mime: "",
            encoding: "wav",
            sampleRate: 0,
            channels: 0,
            durationMs: 0,
            timestampMs: now(),
            segmentId: `turn-${options.context.turnId}-complete`,
            segmentSequence: 0,
            segmentFinal: true,
          },
          true,
          options.micAfter === true,
        );
      }
      return { confirm };
    },
    abort: () => {
      clearTimeout(ackTimer);
      controller.abort("speech-turn-aborted");
    },
  };
}
