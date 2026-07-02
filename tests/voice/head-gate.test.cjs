const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { HeadGate } = loadTs("src/main/agent/voice/head-gate.ts");

function mk() {
  const out = { text: [], tones: [], confirms: [] };
  const g = new HeadGate({
    onText: (t) => out.text.push(t),
    onTone: (t) => out.tones.push(t),
    onConfirm: (t) => out.confirms.push(t),
  });
  return { g, out };
}

// 1. Tone tag stripped + captured; rest of message flows through.
{
  const { g, out } = mk();
  g.feed("[tone:warm] Hello", 0);
  g.feed(" there.", 0);
  g.end();
  eq(out.tones, ["warm"], "tone captured");
  eq(out.text.join(""), "Hello there.", "tag stripped from speech");
  eq(out.confirms, [], "no confirm");
}

// 2. Tag split ACROSS deltas ("[to" + "ne:calm] Hi") still parses.
{
  const { g, out } = mk();
  g.feed("[to", 0);
  g.feed("ne:calm] Hi.", 0);
  g.end();
  eq(out.tones, ["calm"], "split tag parsed");
  eq(out.text.join(""), "Hi.", "split tag stripped");
}

// 3. CONFIRM message: nothing spoken, full proposal buffered to onConfirm.
{
  const { g, out } = mk();
  g.feed("[CONF", 0);
  g.feed("IRM] Send the running-late message", 0);
  g.feed(" to your team channel?", 0);
  g.end();
  eq(out.text, [], "confirm message never spoken");
  eq(out.confirms, ["Send the running-late message to your team channel?"], "proposal buffered whole");
}

// 4. No leading tag → text passes through unchanged (incl. buffered head).
{
  const { g, out } = mk();
  g.feed("Plain", 0);
  g.feed(" reply.", 0);
  g.end();
  eq(out.text.join(""), "Plain reply.", "untagged text intact");
  eq(out.tones, [], "no tone invented");
}

// 5. A "[" that never closes within the head cap is spoken, not swallowed.
{
  const { g, out } = mk();
  g.feed("[weird unclosed bracket that keeps going on", 0);
  g.end();
  eq(out.text.join(""), "[weird unclosed bracket that keeps going on", "unclosed bracket released");
}

// 6. Message boundary resets the gate: msg 0 tone, msg 1 has its own tag.
{
  const { g, out } = mk();
  g.feed("[tone:warm] Checking.", 0);
  g.feed("[tone:excited] Found it!", 1);
  g.end();
  eq(out.tones, ["warm", "excited"], "per-message tags captured");
  eq(out.text.join(""), "Checking.Found it!", "both messages spoken");
}

// 7. Short whole-message buffered head (message ends before decision) is flushed.
{
  const { g, out } = mk();
  g.feed("[", 0); // ambiguous head, message ends
  g.end();
  eq(out.text.join(""), "[", "tiny buffered head flushed on end");
}

// 8. Tag delivered char-by-char: the space AFTER "]" must not leak into the
//    spoken text (single-feed strips it; chunked delivery must match).
{
  const { g, out } = mk();
  for (const ch of "[tone:excited] Go go go!") g.feed(ch, 0);
  g.end();
  eq(out.tones, ["excited"], "char-by-char tag parses");
  eq(out.text.join(""), "Go go go!", "no leading-space leak after chunked tag");
}

report("head-gate");
