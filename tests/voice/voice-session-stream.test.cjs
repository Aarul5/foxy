const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceSession } = loadTs("src/main/agent/voice/voice-session.ts");

function mk({ streamReply, streamConfirm = null, streamFails = false } = {}) {
  const calls = {
    spoken: [],
    fed: [],
    finished: 0,
    streamAborted: 0,
    batchAsks: [],
    stops: 0,
  };
  const deps = {
    speak: (t) => calls.spoken.push(t),
    stopSpeaking: () => calls.stops++,
    permissions: {
      hasPending: () => false,
      approveSelected: () => {},
      denySelected: () => {},
      deferSelected: () => {},
    },
    resolve: () => {},
    speakStream: () => ({
      feed: (t, m) => calls.fed.push([m, t]),
      finish: async () => {
        calls.finished++;
        return { confirm: streamConfirm };
      },
      abort: () => calls.streamAborted++,
    }),
    brain: {
      ask: async (text, sid, model, allowWrites) => {
        calls.batchAsks.push({ text, model, allowWrites: !!allowWrites });
        return { text: "batch reply", sessionId: "s-batch" };
      },
      askStream: async (text, sid, model, allowWrites, onDelta) => {
        if (streamFails) throw new Error("stream boom");
        onDelta(streamReply ?? "[tone:warm] Hi.", 0);
        return { text: streamReply ?? "[tone:warm] Hi.", sessionId: "s-stream" };
      },
      abort: () => {},
    },
  };
  return { s: new VoiceSession(deps), calls };
}

(async () => {
  // 1. Converse streams: deltas fed to the pipeline, finish awaited, nothing
  //    spoken via the one-shot path (the pipeline already spoke).
  {
    const { s, calls } = mk({ streamReply: "[tone:warm] Three meetings." });
    await s.handleUtterance("what's on today");
    eq(calls.fed, [[0, "[tone:warm] Three meetings."]], "delta fed to pipeline");
    eq(calls.finished, 1, "pipeline finished");
    eq(calls.spoken, [], "no duplicate one-shot speech");
    eq(calls.batchAsks, [], "no batch fallback used");
  }

  // 2. Streamed CONFIRM: proposal spoken one-shot, next yes runs a write turn.
  {
    const { s, calls } = mk({ streamConfirm: "Send the update to Slack?" });
    await s.handleUtterance("send my update");
    eq(calls.spoken, ["Send the update to Slack?"], "proposal spoken");
    await s.handleUtterance("yes");
    ok(calls.finished >= 2, "confirmed turn also streams");
  }

  // 3. Stream failure → one batch retry → its reply spoken one-shot.
  {
    const { s, calls } = mk({ streamFails: true });
    await s.handleUtterance("hello there friend");
    eq(calls.streamAborted, 1, "failed stream aborted");
    eq(calls.batchAsks.length, 1, "single batch retry");
    eq(calls.spoken, ["batch reply"], "batch reply spoken");
  }

  // 4. Stop mid-turn aborts the active pipeline.
  {
    const { s, calls } = mk({});
    const deps = { hangingResolve: null };
    // Make askStream hang so stop lands mid-turn.
    s["deps"].brain.askStream = (t, sid, m, w, onDelta) =>
      new Promise((res) => {
        deps.hangingResolve = () => res({ text: "", sessionId: "x" });
      });
    const turn = s.handleUtterance("long question");
    await new Promise((r) => setTimeout(r, 10));
    await s.handleUtterance("stop");
    eq(calls.streamAborted, 1, "active pipeline aborted on stop");
    ok(calls.stops >= 1, "renderer told to stop speaking");
    deps.hangingResolve();
    await turn;
  }

  report("voice-session-stream");
})();
