const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { ResponseSegmenter } = loadTs(
  "src/main/agent/voice/response-segmenter.ts",
);

function run(parts) {
  const output = { tones: [], segments: [], confirms: [] };
  const segmenter = new ResponseSegmenter({
    onTone: (value) => output.tones.push(value),
    onSegment: (value) => output.segments.push(value),
    onConfirm: (value) => output.confirms.push(value),
  });
  for (const [text, index = 0] of parts) segmenter.feed(text, index);
  segmenter.end();
  return output;
}

{
  const result = run([
    ["[tone:wa", 0],
    ["rm] **Hello** world. Next sentence", 0],
    [" ends!", 0],
  ]);
  eq(result.tones, ["warm"], "split tone tag is captured once");
  eq(result.segments, ["Hello world.", "Next sentence ends!"], "sentences release incrementally and markdown is filtered");
}
{
  const result = run([["[CONFIRM] Send **this** to the team?", 0]]);
  eq(result.confirms, ["Send **this** to the team?"], "confirmation proposal is buffered, not spoken");
  eq(result.segments, [], "confirmation content never reaches TTS");
}
{
  const result = run([["First assistant sentence.", 0], ["```secret tool output```", 1]]);
  eq(result.segments, ["First assistant sentence."], "non-speakable hidden/code content is filtered");
}
{
  const long = "This clause deliberately carries enough useful words for the provider neutral response segmenter, while the rest keeps streaming without waiting for a period";
  const result = run([[long, 0]]);
  ok(result.segments.length >= 2, "long clause releases at punctuation before final flush");
  ok(result.segments.every((segment) => segment.length <= 240), "segments remain bounded");
}
{
  for (const punctuation of [".", "!", "?", ".\"", "!)"]) {
    const result = run([[`Punctuation fuzz ${punctuation} Tail`, 0]]);
    ok(result.segments.length >= 1, `punctuation ${punctuation} does not strand text`);
  }
}

report("response-segmenter");
