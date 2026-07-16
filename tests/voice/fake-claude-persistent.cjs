// Persistent stream-json CLI stand-in. It accepts multiple JSONL user turns
// on one stdin and emits one normal Claude result envelope per turn.
let buffer = "";
let turn = 0;
const line = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

const reply = (prompt) => {
  turn++;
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
      delta: { type: "text_delta", text: `reply-${turn}` },
    },
  });
  line({
    type: "result",
    result: `turn=${turn} pid=${process.pid} prompt=${prompt}`,
    session_id: "persistent-session",
    total_cost_usd: 0.001,
  });
};

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const raw = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!raw) continue;
    const message = JSON.parse(raw);
    const prompt = message?.message?.content?.[0]?.text ?? "";
    if (prompt === "exit") {
      process.stderr.write("fixture lane failure");
      process.exit(7);
    } else if (prompt === "slow") setTimeout(() => reply(prompt), 5_000);
    else reply(prompt);
  }
});
