const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { startSpeechTurn } = loadTs("src/main/agent/voice/speech-pipeline.ts");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fake synth: each push() → one WAV chunk (Buffer of the text) after `lagMs`.
function fakeSynthFactory(lagMs = 0) {
  const calls = { pushed: [], closed: false, aborted: false, opts: null };
  const factory = (opts, onWav, onDone) => {
    calls.opts = opts;
    let pending = 0;
    let closed = false;
    const maybeDone = () => {
      if (closed && pending === 0) onDone();
    };
    return {
      push: (t) => {
        calls.pushed.push(t);
        pending++;
        setTimeout(() => {
          onWav(Buffer.from(t));
          pending--;
          maybeDone();
        }, lagMs);
      },
      close: () => {
        calls.closed = true;
        closed = true;
        setTimeout(maybeDone, lagMs + 5);
      },
      abort: () => {
        calls.aborted = true;
      },
    };
  };
  return { factory, calls };
}

function mkDeps(synth, ackDelayMs) {
  const sent = [];
  return {
    deps: {
      createSynth: synth.factory,
      send: (p) => sent.push(p),
      ackWav: () => Buffer.from("ACK"),
      toneDelta: (t) => (t === "excited" ? 0.12 : t === "calm" ? -0.12 : 0),
      ackDelayMs,
    },
    sent,
  };
}

(async () => {
  // 1. Happy path: tone captured → speed adjusted; chunks sent in order with
  //    turnId/seq; zero-length final marker last; no ack (fast first chunk).
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 200);
    const turn = startSpeechTurn(deps, { turnId: 7, voice: "af_bella", baseSpeed: 1.0, outOfBand: false });
    turn.feed("[tone:excited] Hello.", 0);
    turn.feed(" World.", 0);
    const fin = await turn.finish();
    ok(Math.abs(synth.calls.opts.speed - 1.12) < 1e-9, "tone nudged speed (1.0 + 0.12)");
    eq(synth.calls.opts.voice, "af_bella", "voice passed through");
    eq(fin.confirm, null, "no confirm");
    const audio = sent.filter((p) => p.bytes.length > 0);
    ok(audio.length >= 1, "audio chunks sent");
    ok(sent.every((p) => p.turnId === 7), "turnId on every chunk");
    eq(sent.map((p) => p.seq), sent.map((_, i) => i), "seq increments");
    const last = sent[sent.length - 1];
    ok(last.final === true && last.bytes.length === 0, "zero-length final marker last");
    ok(!Buffer.concat(sent.map((p) => Buffer.from(p.bytes))).toString().includes("ACK"), "no ack when first chunk beat the timer");
    ok(sent.every((p) => p.outOfBand === false), "outOfBand carried");
  }

  // 2. Slow brain: ack chunk fires at ackDelayMs, then real chunks follow.
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 30);
    const turn = startSpeechTurn(deps, { turnId: 8, voice: "v", baseSpeed: 1.1, outOfBand: true });
    await sleep(60); // no text yet → ack must have fired
    turn.feed("Real reply.", 0);
    await turn.finish();
    ok(sent.length >= 2, "ack + real + marker");
    eq(Buffer.from(sent[0].bytes).toString(), "ACK", "ack is chunk 0");
    ok(sent[0].outOfBand === true, "ack carries outOfBand");
    ok(Buffer.from(sent[1].bytes).toString().includes("Real reply."), "real chunk after ack");
  }

  // 3. CONFIRM turn: nothing synthesized/sent (no marker), proposal returned.
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 500);
    const turn = startSpeechTurn(deps, { turnId: 9, voice: "v", baseSpeed: 1.1, outOfBand: false });
    turn.feed("[CONFIRM] Send it to the team?", 0);
    const fin = await turn.finish();
    eq(fin.confirm, "Send it to the team?", "proposal surfaced");
    eq(synth.calls.pushed, [], "nothing fed to synth");
    eq(sent, [], "nothing sent — no stray final marker");
  }

  // 4. Abort: synth aborted, ack timer dead, no further sends.
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 30);
    const turn = startSpeechTurn(deps, { turnId: 10, voice: "v", baseSpeed: 1.1, outOfBand: false });
    turn.feed("Hello.", 0);
    await sleep(10);
    turn.abort();
    const before = sent.length;
    await sleep(80); // past the ack timer
    ok(synth.calls.aborted, "synth aborted");
    eq(sent.length, before, "no sends after abort (incl. ack)");
  }

  // 5. micAfter: the final marker (and ONLY it) carries thenRecord.
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 500);
    const turn = startSpeechTurn(deps, { turnId: 11, voice: "v", baseSpeed: 1.1, outOfBand: false, micAfter: true });
    turn.feed("Shall I prep it?", 0);
    await turn.finish();
    const marker = sent[sent.length - 1];
    ok(marker.final === true && marker.bytes.length === 0, "marker last");
    ok(marker.thenRecord === true, "marker asks the mic to open");
    ok(sent.slice(0, -1).every((p) => !p.thenRecord), "audio chunks don't");
  }

  // 6. Without micAfter the marker stays plain (regression).
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 500);
    const turn = startSpeechTurn(deps, { turnId: 12, voice: "v", baseSpeed: 1.1, outOfBand: false });
    turn.feed("Done.", 0);
    await turn.finish();
    ok(!sent[sent.length - 1].thenRecord, "no follow-up flag by default");
  }

  // 7. Temporary trace/generation metadata and latency markers propagate to
  //    every streamed chunk without including text or audio in the metric.
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 500);
    const metrics = [];
    deps.now = () => 1600;
    deps.onLatency = (metric) => metrics.push(metric);
    const context = {
      traceId: "trace-phase-0",
      sessionId: "session-phase-0",
      turnId: 13,
      generation: 2,
      turnStartedAtMs: 1000,
    };
    const turn = startSpeechTurn(deps, {
      turnId: 13,
      context,
      voice: "v",
      baseSpeed: 1.1,
      outOfBand: false,
    });
    turn.feed("Measured.", 0);
    await turn.finish();
    ok(sent.every((p) => p.traceId === context.traceId), "trace id on every chunk");
    ok(sent.every((p) => p.generation === 2), "generation on every chunk");
    ok(sent.every((p) => p.chunkCreatedAtMs === 1600), "chunk creation time recorded");
    eq(metrics.length, 1, "first speech latency emitted once");
    eq(metrics[0].elapsedMs, 600, "latency uses the turn origin");
  }

  report("speech-pipeline");

})();
