import { HeadGate } from "./head-gate";
import type { VoiceTurnContext } from "../../../shared/voice-orchestration";

// One streamed speech turn: brain text deltas in → per-sentence WAV chunks out
// (via deps.send), with [tone:]/[CONFIRM] gating and a smart ack — a cached
// ack WAV queued only if no real chunk was ready within ackDelayMs. All I/O is
// injected, so the whole turn is testable with fakes.

export interface ChunkPayload {
  bytes: Buffer;
  mime: string;
  turnId: number;
  seq: number;
  final: boolean;
  outOfBand: boolean;
  traceId?: string;
  sessionId?: string;
  generation?: number;
  turnStartedAtMs?: number;
  chunkCreatedAtMs?: number;
  /** Open the mic when this turn's audio finishes (follow-up window). */
  thenRecord?: boolean;
}

export interface SpeechTurnDeps {
  createSynth: (
    opts: { voice: string; speed: number },
    onWav: (wav: Buffer) => void,
    onDone: () => void,
  ) => { push(t: string): void; close(): void; abort(): void };
  send: (p: ChunkPayload) => void;
  /** Next cached ack WAV, or null if the cache isn't warm yet. */
  ackWav: () => Buffer | null;
  toneDelta: (tone: string | undefined) => number;
  ackDelayMs?: number; // default 1200
  now?: () => number;
  onLatency?: (metric: {
    stage: "first-speech-chunk";
    context: VoiceTurnContext;
    elapsedMs: number;
  }) => void;
}

export interface SpeechTurnOpts {
  turnId: number;
  voice: string;
  baseSpeed: number;
  outOfBand: boolean;
  context?: VoiceTurnContext;
  /** Conversational turn — reopen the mic after the reply (follow-up). */
  micAfter?: boolean;
}

export interface SpeechTurn {
  feed(text: string, msgIndex: number): void;
  /** Close the stream, wait for synthesis to drain, send the final marker.
   *  Resolves with the buffered [CONFIRM] proposal if the turn was one. */
  finish(): Promise<{ confirm: string | null }>;
  abort(): void;
}

const clampSpeed = (s: number) => Math.min(1.3, Math.max(0.8, s));

export function startSpeechTurn(
  deps: SpeechTurnDeps,
  opts: SpeechTurnOpts,
): SpeechTurn {
  let seq = 0;
  let aborted = false;
  let sentAny = false;
  let tone: string | undefined;
  let confirm: string | null = null;
  let firstSpeechChunk = false;
  let synth: ReturnType<SpeechTurnDeps["createSynth"]> | null = null;
  let synthDone: Promise<void> = Promise.resolve();

  const send = (bytes: Buffer, final: boolean, thenRecord = false) => {
    if (aborted) return;
    const chunkCreatedAtMs = (deps.now ?? Date.now)();
    sentAny = sentAny || bytes.length > 0;
    if (bytes.length > 0 && !firstSpeechChunk && opts.context) {
      firstSpeechChunk = true;
      deps.onLatency?.({
        stage: "first-speech-chunk",
        context: opts.context,
        elapsedMs: Math.max(
          0,
          chunkCreatedAtMs - opts.context.turnStartedAtMs,
        ),
      });
    }
    deps.send({
      bytes,
      mime: "audio/wav",
      turnId: opts.turnId,
      seq: seq++,
      final,
      outOfBand: opts.outOfBand,
      thenRecord,
      traceId: opts.context?.traceId,
      sessionId: opts.context?.sessionId,
      generation: opts.context?.generation ?? 0,
      turnStartedAtMs: opts.context?.turnStartedAtMs,
      chunkCreatedAtMs,
    });
  };

  // Smart ack: fires only if nothing real has been queued yet.
  const ackTimer = setTimeout(() => {
    if (aborted || sentAny) return;
    const wav = deps.ackWav();
    if (wav) send(wav, false);
  }, deps.ackDelayMs ?? 1200);

  const ensureSynth = () => {
    if (synth || aborted) return;
    // Tone is decided before the first speakable text leaves the gate, so the
    // stream can be created with its final speed.
    const speed = clampSpeed(opts.baseSpeed + deps.toneDelta(tone));
    synthDone = new Promise<void>((resolve) => {
      synth = deps.createSynth(
        { voice: opts.voice, speed },
        (wav) => {
          clearTimeout(ackTimer);
          send(wav, false);
        },
        resolve,
      );
    });
  };

  const gate = new HeadGate({
    onTone: (t) => {
      tone = tone ?? t; // first message's tone wins (stream speed is fixed)
    },
    onText: (t) => {
      ensureSynth();
      synth?.push(t);
    },
    onConfirm: (p) => {
      confirm = confirm ?? p;
    },
  });

  return {
    feed: (text, msgIndex) => {
      if (!aborted) gate.feed(text, msgIndex);
    },
    finish: async () => {
      gate.end();
      clearTimeout(ackTimer);
      if (!aborted && synth) {
        synth.close();
        await synthDone; // all sentences synthesized + sent
      }
      // Only close out a turn that actually made sound (a pure CONFIRM turn
      // is silent here — the proposal is spoken by the one-shot path). The
      // marker carries the follow-up intent: mic opens when playback ends.
      if (!aborted && sentAny)
        send(Buffer.alloc(0), true, opts.micAfter === true);
      return { confirm };
    },
    abort: () => {
      aborted = true;
      clearTimeout(ackTimer);
      synth?.abort();
    },
  };
}
