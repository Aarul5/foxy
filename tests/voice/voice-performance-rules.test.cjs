const fs = require("fs");
const path = require("path");
const { loadTs, ok, eq, report, ROOT } = require("./esbuild-load.cjs");

const {
  GEMINI_AUDIO_TAGS,
  buildClaudeVoicePerformanceRule,
  prepareVoicePerformanceText,
} = loadTs("src/main/agent/voice/voice-performance-rules.ts");

const activeRule = buildClaudeVoicePerformanceRule(true);
ok(activeRule.includes("Expressive Gemini delivery is active"), "Claude receives the expressive rule only for eligible Gemini turns");
ok(activeRule.includes("at most two inline audio tags"), "Claude rule bounds expressive tag density");
ok(GEMINI_AUDIO_TAGS.every((tag) => activeRule.includes(`[${tag}]`)), "Claude rule enumerates the exact permitted tag vocabulary");
ok(activeRule.includes("Default to no audio tag"), "Claude rule makes natural untagged speech the default");
ok(activeRule.includes("Never fake a reaction"), "Claude rule prohibits deceptive or performative reactions");
ok(activeRule.includes("permissions") && activeRule.includes("sensitive facts"), "Claude rule protects serious and permission contexts");

const inactiveRule = buildClaudeVoicePerformanceRule(false);
ok(inactiveRule.includes("not active"), "non-Gemini turns explicitly prohibit audio tags");
ok(inactiveRule.includes("natural spoken words"), "non-Gemini rule retains ordinary conversational delivery");

const expressive = prepareVoicePerformanceText(
  "[Warmly] Good news, [laughs] it worked! [excited] Truly. [shouting] Too much.",
  { preserveGeminiAudioTags: true, maxAudioTags: 2 },
);
eq(expressive.text, "[warmly] Good news, [laughs] it worked! Truly. Too much.", "Gemini keeps only two normalized safe tags and strips excess/unsafe cues");
eq(expressive.audioTagsUsed, 2, "Gemini tag budget reports consumed cues");
eq(expressive.audioTagsRemoved, 2, "removed tag count is content-free and deterministic");

const local = prepareVoicePerformanceText(
  "[whispers] Quietly, [sighs] this is local. Press [Enter].",
  { preserveGeminiAudioTags: false, maxAudioTags: 0 },
);
eq(local.text, "Quietly, this is local. Press [Enter].", "local/OpenAI paths strip performance tags without stripping ordinary bracketed content");
eq(local.audioTagsUsed, 0, "non-Gemini path never preserves a tag");
eq(local.audioTagsRemoved, 2, "non-Gemini path reports stripped cues");

const noOrphan = prepareVoicePerformanceText("[laughs]", {
  preserveGeminiAudioTags: false,
  maxAudioTags: 0,
});
eq(noOrphan.text, "", "a standalone performance tag cannot become literal fallback speech");

const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
ok(main.includes("buildClaudeVoicePerformanceRule"), "Claude runtime system prompt uses the performance rule module");
ok(main.includes("expressiveGeminiEnabled"), "performance tags are enabled from current provider policy rather than globally");
ok(main.includes("candidate.providerId === GOOGLE_GEMINI_CREDENTIAL_PROVIDER_ID"), "Claude tag eligibility is bound to a validated Gemini profile");
ok(main.includes("text: localFallbackText"), "local fallback receives tag-free transcript text");
ok(main.includes("stripVoicePerformanceTags"), "legacy/local one-shot and text responses remove provider-only tags");
ok(main.includes('audit.voice("tts.performance"'), "content-free audit records only tag counts and provider metadata");

report("voice-performance-rules");
