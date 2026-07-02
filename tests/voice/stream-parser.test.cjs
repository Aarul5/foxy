const fs = require("fs");
const path = require("path");
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");

const { StreamJsonParser } = loadTs("src/main/agent/voice/stream-parser.ts");

const fixture = fs.readFileSync(
  path.join(__dirname, "fixtures", "stream-plain.ndjson"),
  "utf-8",
);

// 1. Whole-fixture pass: deltas in order, thinking + tool-nested filtered.
{
  const got = [];
  const p = new StreamJsonParser((t, m) => got.push([m, t]));
  p.feed(fixture);
  const env = p.end();
  eq(
    got,
    [
      [0, "[tone:warm] Let me check"],
      [0, " your calendar."],
      [1, "You have three meetings"],
      [1, " today."],
    ],
    "delta sequence with msgIndex",
  );
  ok(env !== null, "envelope present");
  eq(env.text, "You have three meetings today.", "envelope text");
  eq(env.sessionId, "sess-1", "envelope sessionId");
  ok(Math.abs(env.costUsd - 0.01) < 1e-9, "envelope cost");
}

// 2. Chunk boundaries mid-line: feed byte-by-byte → identical output.
{
  const got = [];
  const p = new StreamJsonParser((t) => got.push(t));
  for (const ch of fixture) p.feed(ch);
  const env = p.end();
  eq(got.join(""), "[tone:warm] Let me check your calendar.You have three meetings today.", "byte-fed text identical");
  eq(env.sessionId, "sess-1", "byte-fed envelope");
}

// 3. Garbage lines are ignored, envelope still found.
{
  const p = new StreamJsonParser(() => {});
  p.feed('not json at all\n{"type":"result","result":"ok","session_id":"s2"}\n');
  eq(p.end().text, "ok", "garbage tolerated");
}

// 4. No envelope → end() returns null.
{
  const p = new StreamJsonParser(() => {});
  p.feed('{"type":"system","subtype":"init"}\n');
  ok(p.end() === null, "no envelope → null");
}

report("stream-parser");
