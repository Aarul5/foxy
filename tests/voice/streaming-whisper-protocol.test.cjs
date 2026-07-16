const { EventEmitter } = require("events");
const path = require("path");
const { loadTs, ok, eq, report, ROOT } = require("./esbuild-load.cjs");
const {
  FramedProtocolError,
  FramedWhisperWorker,
  WhisperFramedProtocolDecoder,
  encodeFramedCommand,
} = loadTs("src/main/agent/voice/whisper/framed-worker.ts");

const decoder = new WhisperFramedProtocolDecoder();
eq(decoder.feed("REA"), [], "fragmented ready banner is buffered");
eq(decoder.feed("DY\r\n"), ["READY"], "fragmented ready banner is decoded");
eq(decoder.feed('{"type":"initialized","proto'), [], "fragmented JSON is buffered");
eq(
  decoder.feed('col":1}\n'),
  [{ type: "initialized", protocol: 1 }],
  "fragmented JSON message is decoded",
);
let malformed;
try {
  decoder.feed("{bad json}\n");
} catch (error) {
  malformed = error;
}
ok(malformed instanceof FramedProtocolError, "malformed JSON fails closed");
let invalid;
try {
  new WhisperFramedProtocolDecoder().feed(
    '{"type":"result","kind":"partial","turnId":1,"generation":0,"sequence":0}\n',
  );
} catch (error) {
  invalid = error;
}
ok(invalid instanceof FramedProtocolError, "partial without transcript is rejected");
let oversized;
try {
  encodeFramedCommand({ type: "audio", pcm: "x".repeat(5_000) });
} catch (error) {
  oversized = error;
}
ok(oversized instanceof FramedProtocolError, "oversized command is rejected before write");

function makeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.writes = [];
  child.deferFinal = false;
  child.killed = false;
  child.stdin.write = (line) => {
    const command = JSON.parse(String(line).trim());
    child.stdin.writes.push(command);
    if (command.type === "initialize") {
      process.nextTick(() =>
        child.stdout.emit("data", Buffer.from('{"type":"initialized","protocol":1}\n')),
      );
    } else if (command.type === "health") {
      process.nextTick(() =>
        child.stdout.emit(
          "data",
          Buffer.from(JSON.stringify({ type: "health", requestId: command.requestId, state: "healthy" }) + "\n"),
        ),
      );
    } else if (command.type === "audio" && command.sequence === 0) {
      process.nextTick(() =>
        child.stdout.emit(
          "data",
          Buffer.from(JSON.stringify({ type: "result", kind: "partial", turnId: command.turnId, generation: command.generation, sequence: 0, text: "early words" }) + "\n"),
        ),
      );
    } else if (command.type === "endpoint" && !child.deferFinal) {
      process.nextTick(() =>
        child.stdout.emit(
          "data",
          Buffer.from(JSON.stringify({ type: "result", kind: "final", turnId: command.turnId, generation: command.generation, sequence: 1, text: "final words" }) + "\n"),
        ),
      );
    }
    return true;
  };
  child.kill = () => {
    child.killed = true;
    return true;
  };
  process.nextTick(() => {
    child.stdout.emit("data", Buffer.from("REA"));
    process.nextTick(() => child.stdout.emit("data", Buffer.from("DY\n")));
  });
  return child;
}

(async () => {
  const children = [];
  const worker = new FramedWhisperWorker({
    scriptPath: path.join(ROOT, "src/main/agent/voice/whisper/transcribe_server.py"),
    spawnProcess: () => {
      const child = makeChild();
      children.push(child);
      return child;
    },
    newRequestId: () => "health-1",
  });
  await worker.warmup();
  ok(worker.isWarm(), "worker is warm only after initialize handshake");
  eq(
    children[0].stdin.writes.slice(0, 1).map((c) => c.type),
    ["initialize"],
    "READY triggers protocol initialization",
  );
  await worker.checkHealth(new AbortController().signal);
  ok(children[0].stdin.writes.some((c) => c.type === "health"), "health request is framed");

  const context = {
    traceId: "worker-trace-0001",
    sessionId: "voice-local",
    turnId: 9,
    generation: 3,
    turnStartedAtMs: 1,
  };
  const turn = await worker.startTurn(context, "en-US");
  await turn.push({
    sequence: 0,
    timestampMs: 0,
    durationMs: 20,
    sampleRate: 16_000,
    channels: 1,
    encoding: "pcm_f32le",
    data: new Uint8Array(1_280),
  });
  const iterator = turn.events[Symbol.asyncIterator]();
  eq((await iterator.next()).value.kind, "partial", "partial arrives before endpoint");
  await turn.endpoint();
  eq((await iterator.next()).value.kind, "final", "endpoint yields one final");
  ok((await iterator.next()).done, "turn result stream closes after final");

  children[0].deferFinal = true;
  const cancelledTurn = await worker.startTurn({ ...context, turnId: 10 });
  await cancelledTurn.endpoint();
  await cancelledTurn.cancel();
  ok(
    children[0].stdin.writes.some((c) => c.type === "cancel" && c.turnId === 10),
    "cancel remains legal after endpoint while inference is pending",
  );

  const pipeTurn = await worker.startTurn({ ...context, turnId: 11 });
  const failedResult = pipeTurn.events[Symbol.asyncIterator]().next().then(
    () => null,
    (error) => error,
  );
  const pipeError = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
  children[0].stdin.emit("error", pipeError);
  ok((await failedResult) instanceof Error, "worker stdin EPIPE fails the active turn without escaping the supervisor");
  const recoveredTurn = await worker.startTurn({ ...context, turnId: 12 });
  eq(children.length, 2, "the turn after EPIPE starts a replacement worker");
  await recoveredTurn.cancel();

  const firstChild = children[1];
  await worker.restart();
  eq(children.length, 3, "supervisor restart creates a fresh worker");
  firstChild.emit("close", 1);
  ok(worker.isWarm(), "late close from old generation cannot poison replacement");
  worker.dispose();
  ok(children[2].killed, "dispose terminates persistent worker");

  report("streaming-whisper-protocol");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
