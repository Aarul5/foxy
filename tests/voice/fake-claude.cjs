// Fake `claude` for askStream quality probes: consumes stdin, emits canned
// stream-json NDJSON. Modes via FAKE_MODE env: ok (default) | slow | fail.
const mode = process.env.FAKE_MODE || "ok";
const mt = process.env.MAX_THINKING_TOKENS ?? "unset";

let stdin = "";
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", async () => {
  const line = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  if (mode === "fail") {
    process.stderr.write("boom from fake claude\n");
    process.exit(3);
  }
  line({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "message_start", message: {} },
  });
  line({
    type: "stream_event",
    parent_tool_use_id: null,
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "Hello " },
    },
  });
  if (mode === "slow") await new Promise((r) => setTimeout(r, 5000));
  line({
    type: "stream_event",
    parent_tool_use_id: null,
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text: "world." },
    },
  });
  line({
    type: "result",
    result: `Hello world. mt=${mt} prompt=${stdin.trim().slice(0, 20)}`,
    session_id: "fake-sess",
    total_cost_usd: 0.001,
  });
  process.exit(0);
});
