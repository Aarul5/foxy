const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceEventBus } = loadTs(
  "src/main/agent/voice/orchestration/event-bus.ts",
);
const { VoiceEventFactory } = loadTs(
  "src/main/agent/voice/orchestration/events.ts",
);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function captureAsync(promise) {
  try { await promise; return null; } catch (error) { return error; }
}

function factory(sessionId = "session-1") {
  let mono = 10;
  let id = 0;
  return new VoiceEventFactory({
    sessionId,
    traceId: `trace-${sessionId}`,
    monotonicNow: () => ++mono,
    wallNow: () => new Date(0),
    idFactory: () => `event-${sessionId}-${++id}`,
  });
}

(async () => {
  const ordered = [];
  const orderedBus = new VoiceEventBus();
  orderedBus.subscribe(async (event) => {
    await Promise.resolve();
    ordered.push(event.seq);
  }, { id: "ordered", maxQueue: 4 });
  const orderedFactory = factory();
  await Promise.all([
    orderedBus.publish(orderedFactory.create({
      kind: "turn.started", producer: "orchestrator", privacy: "metadata", payload: {},
    })),
    orderedBus.publish(orderedFactory.create({
      kind: "transcript.final", producer: "stt", privacy: "content", payload: { transcript: "hello" },
    })),
    orderedBus.publish(orderedFactory.create({
      kind: "model.started", producer: "llm", privacy: "metadata", payload: {},
    })),
  ]);
  await orderedBus.whenIdle();
  eq(ordered, [0, 1, 2], "concurrent publishes are serialized per session");

  const gate = deferred();
  const lossyBus = new VoiceEventBus();
  const delivered = [];
  lossyBus.subscribe(async (event) => {
    delivered.push(event.seq);
    if (event.seq === 0) await gate.promise;
  }, { id: "slow-observer", maxQueue: 1 });
  const lossyFactory = factory("lossy");
  await lossyBus.publish(lossyFactory.create({
    kind: "transcript.partial", producer: "stt", privacy: "content", payload: { transcript: "a" },
  }));
  await lossyBus.publish(lossyFactory.create({
    kind: "transcript.partial", producer: "stt", privacy: "content", payload: { transcript: "ab" },
  }));
  await lossyBus.publish(lossyFactory.create({
    kind: "transcript.partial", producer: "stt", privacy: "content", payload: { transcript: "abc" },
  }));
  eq(lossyBus.getStats()[0].queued, 1, "slow observer mailbox remains bounded");
  eq(lossyBus.getStats()[0].droppedDiagnostics, 1, "overflow diagnostic event is counted and dropped");
  gate.resolve();
  await lossyBus.whenIdle();
  eq(delivered, [0, 1], "critical queue capacity is not consumed by dropped diagnostic");

  const criticalGate = deferred();
  const criticalBus = new VoiceEventBus();
  const criticalDelivered = [];
  criticalBus.subscribe(async (event) => {
    criticalDelivered.push(event.seq);
    if (event.seq === 0) await criticalGate.promise;
  }, { id: "critical", maxQueue: 1 });
  const criticalFactory = factory("critical");
  await criticalBus.publish(criticalFactory.create({
    kind: "turn.started", producer: "orchestrator", privacy: "metadata", payload: {},
  }));
  await criticalBus.publish(criticalFactory.create({
    kind: "transcript.final", producer: "stt", privacy: "content", payload: { transcript: "final" },
  }));
  let thirdSettled = false;
  const third = criticalBus.publish(criticalFactory.create({
    kind: "turn.completed", producer: "orchestrator", privacy: "metadata", payload: {},
  })).then(() => { thirdSettled = true; });
  await Promise.resolve();
  await Promise.resolve();
  eq(thirdSettled, false, "critical event backpressures instead of overflowing mailbox");
  criticalGate.resolve();
  await third;
  await criticalBus.whenIdle();
  eq(criticalDelivered, [0, 1, 2], "critical events are never dropped");

  const duplicateFactory = factory("duplicate");
  const duplicateBus = new VoiceEventBus();
  const duplicate = duplicateFactory.create({
    kind: "turn.started", producer: "orchestrator", privacy: "metadata", payload: {},
  });
  await duplicateBus.publish(duplicate);
  ok(await captureAsync(duplicateBus.publish({ ...duplicate, eventId: "duplicate" })), "duplicate sequence is rejected");

  const binaryFactory = factory("binary");
  const binaryEvent = binaryFactory.create({
    kind: "audio.frame_available",
    producer: "renderer",
    privacy: "metadata",
    payload: { frameRef: "ring:2", pcm: new Float32Array([0.1]) },
  });
  ok(await captureAsync(new VoiceEventBus().publish(binaryEvent)), "bulk PCM is rejected from generic event bus");
  ok(
    await captureAsync(new VoiceEventBus().publish({
      ...binaryFactory.create({
        kind: "response.delta", producer: "llm", privacy: "content", payload: { text: "x" },
      }),
      producer: "unknown",
    })),
    "unknown runtime producer is rejected",
  );
  ok(
    await captureAsync(new VoiceEventBus().publish(binaryFactory.create({
      kind: "response.delta",
      producer: "llm",
      privacy: "content",
      payload: { text: "x".repeat(65_537) },
    }))),
    "oversized event content is rejected",
  );

  const errors = [];
  const errorBus = new VoiceEventBus({
    onSubscriberError: (id, event) => errors.push([id, event.kind]),
  });
  errorBus.subscribe(() => { throw new Error("observer failed"); }, { id: "broken" });
  const errorFactory = factory("errors");
  await errorBus.publish(errorFactory.create({
    kind: "turn.started", producer: "orchestrator", privacy: "metadata", payload: {},
  }));
  await errorBus.whenIdle();
  eq(errors, [["broken", "turn.started"]], "subscriber failure is isolated and reported without payload");
  eq(errorBus.getStats()[0].errors, 1, "subscriber error metric increments");

  report("event-bus");
})();
