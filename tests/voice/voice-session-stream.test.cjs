const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceSession } = loadTs("src/main/agent/voice/voice-session.ts");

function mk({ streamReply, streamConfirm = null, streamFails = false } = {}) {
  const calls = {
    spoken: [],
    fed: [],
    finished: 0,
    streamAborted: 0,
    batchAsks: [],
    streamAsks: [],
    toolApprovals: 0,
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
    tools: {
      stageProposal: (raw) =>
        raw.trim().startsWith("{")
          ? {
              requestId: "request-1",
              preview: "Send the update to Slack?",
              structured: true,
              approvalModality: "voice",
            }
          : { preview: raw, structured: false },
      approveActive: () => {
        calls.toolApprovals++;
        return {
          requestId: "request-1",
          toolName: "mcp__test__send",
          toolVersion: "1",
          arguments: { text: "update" },
          preview: "Send the update to Slack?",
          invocationHash: "hash",
          authorizationNonce: "nonce",
          idempotencyKey: "key",
          expiresAtMs: Date.now() + 30_000,
        };
      },
      declineActive: () => true,
      invalidateActive: () => {},
    },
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
        calls.streamAsks.push({ text, authorization: allowWrites });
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
    const { s, calls } = mk({
      streamConfirm:
        '{"tool":"mcp__test__send","version":"1","arguments":{"text":"update"}}',
    });
    await s.handleUtterance("send my update");
    eq(calls.spoken, ["Send the update to Slack?"], "proposal spoken");
    await s.handleUtterance("yes");
    ok(calls.finished >= 2, "confirmed turn also streams");
    eq(calls.toolApprovals, 1, "yes resolves one bound tool approval");
    eq(
      calls.streamAsks[1].authorization.toolName,
      "mcp__test__send",
      "confirmed turn receives exact authorization object",
    );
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

  // 5. Wake ride-along: outOfBand utterance → pipeline created with oob=true,
  //    and any one-shot speech in the turn carries the flag too.
  {
    const spoke = [];
    let streamOob = null;
    const s5 = new VoiceSession({
      speak: (t, oob) => spoke.push([t, !!oob]),
      stopSpeaking: () => {},
      speakStream: (oob) => {
        streamOob = !!oob;
        return { feed: () => {}, finish: async () => ({ confirm: "Send it?" }), abort: () => {} };
      },
      permissions: {
        hasPending: () => false,
        approveSelected: () => {},
        denySelected: () => {},
        deferSelected: () => {},
      },
      resolve: () => {},
      brain: {
        ask: async () => ({ text: "x" }),
        askStream: async (t, sid, m, w, onDelta) => {
          onDelta("[CONFIRM] Send it?", 0);
          return { text: "[CONFIRM] Send it?", sessionId: "s5" };
        },
        abort: () => {},
      },
    });
    await s5.handleUtterance("what's new", { outOfBand: true });
    eq(streamOob, true, "wake ride-along stream is out-of-band");
    eq(spoke, [["Send it?", true]], "confirm proposal speech carries oob");
  }

  // 6. Conversational replies request the follow-up mic; persisted session is
  //    adopted same-day, saved on reply, and a stale restored id retries fresh.
  {
    const store = { id: "old-sess", date: "2026-07-10" };
    const streamCalls = [];
    const askSessions = [];
    let failFirst = true;
    const s6 = new VoiceSession({
      speak: () => {},
      stopSpeaking: () => {},
      speakStream: (oob, followUp) => {
        streamCalls.push([!!oob, !!followUp]);
        return { feed: () => {}, finish: async () => ({ confirm: null }), abort: () => {} };
      },
      permissions: { hasPending: () => false, approveSelected: () => {}, denySelected: () => {}, deferSelected: () => {} },
      resolve: () => {},
      persistedSession: {
        get: () => store,
        set: (id, date) => { store.id = id; store.date = date; },
      },
      today: () => "2026-07-10",
      brain: {
        ask: async () => ({ text: "x" }),
        askStream: async (t, sid, m, w, onDelta) => {
          askSessions.push(sid);
          if (failFirst && sid === "old-sess") { failFirst = false; throw new Error("stale"); }
          onDelta("ok", 0);
          return { text: "ok", sessionId: "new-sess" };
        },
        abort: () => {},
      },
    });
    await s6.handleUtterance("what's today");
    eq(askSessions[0], "old-sess", "restored id used first");
    eq(askSessions[1], undefined, "stale id cleared -> fresh retry");
    eq(store.id, "new-sess", "new id persisted");
    ok(streamCalls.every(([, f]) => f === true), "converse turns ask for follow-up mic");
  }

  // 7. Yesterday's persisted id is NOT adopted.
  {
    const asked = [];
    const s7 = new VoiceSession({
      speak: () => {},
      stopSpeaking: () => {},
      speakStream: () => ({ feed: () => {}, finish: async () => ({ confirm: null }), abort: () => {} }),
      permissions: { hasPending: () => false, approveSelected: () => {}, denySelected: () => {}, deferSelected: () => {} },
      resolve: () => {},
      persistedSession: { get: () => ({ id: "yday", date: "2026-07-09" }), set: () => {} },
      today: () => "2026-07-10",
      brain: {
        ask: async () => ({ text: "x" }),
        askStream: async (t, sid) => { asked.push(sid); return { text: "x", sessionId: "s" }; },
        abort: () => {},
      },
    });
    await s7.handleUtterance("hello there");
    eq(asked[0], undefined, "day-scoped: yesterday's thread not resumed");
  }

  // 8. A late result from an interrupted generation is quarantined silently:
  //    it must not retry through batch or speak an apology into the new turn.
  {
    const { s, calls } = mk({});
    s["deps"].brain.askStream = async () => {
      const error = new Error("old tool result");
      error.code = "VOICE_GENERATION_SUPERSEDED";
      throw error;
    };
    await s.handleUtterance("old turn");
    eq(calls.streamAborted, 1, "superseded stream aborted");
    eq(calls.batchAsks, [], "superseded result does not retry");
    eq(calls.spoken, [], "superseded result stays silent");
  }

  // 9. Legacy prose remains a proposal display only. An unbound yes cannot
  //    re-enable write tools or start a second brain turn.
  {
    const { s, calls } = mk({ streamConfirm: "Send this legacy proposal?" });
    await s.handleUtterance("send this");
    await s.handleUtterance("yes");
    eq(calls.toolApprovals, 0, "plain CONFIRM never mints authority");
    eq(calls.streamAsks.length, 1, "plain yes never starts write turn");
    ok(
      calls.spoken.some((text) => text.includes("exact structured request")),
      "plain yes fails closed with a clear explanation",
    );
  }

  report("voice-session-stream");


})();
