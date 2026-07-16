/**
 * Claude-to-TTS delivery contract. Gemini understands these bracketed cues as
 * performance directions; other providers may read them literally, so callers
 * must pass every segment through prepareVoicePerformanceText.
 */
export const GEMINI_AUDIO_TAGS = [
  "amazed",
  "curious",
  "excited",
  "serious",
  "sighs",
  "giggles",
  "laughs",
  "mischievously",
  "sarcastic",
  "tired",
  "whispers",
  "warmly",
  "gently",
  "thoughtfully",
  "reassuringly",
  "reluctantly",
  "softly",
] as const;

const ALLOWED_AUDIO_TAGS = new Set<string>(GEMINI_AUDIO_TAGS);
const KNOWN_UNSAFE_OR_UNSUPPORTED_TAGS = new Set([
  "bored",
  "cough",
  "crying",
  "gasp",
  "panicked",
  "shouting",
  "trembling",
  "very fast",
  "very slow",
]);
const AUDIO_TAG_PATTERN = /\[\s*([a-z][a-z -]{1,31})\s*\]/gi;

export interface PreparedVoicePerformanceText {
  text: string;
  audioTagsUsed: number;
  audioTagsRemoved: number;
}

export function buildClaudeVoicePerformanceRule(
  expressiveGeminiEnabled: boolean,
): string {
  if (!expressiveGeminiEnabled) {
    return (
      "Expressive Gemini delivery is not active for this turn. Do not output " +
      "audio tags such as [laughs], [sighs], or [whispers]; output only the " +
      "required leading [tone:...] tag and natural spoken words."
    );
  }
  return [
    "Expressive Gemini delivery is active for this turn.",
    "After the required leading [tone:...] tag, you may add at most two inline audio tags in the entire reply.",
    `Use only these exact English tags: ${GEMINI_AUDIO_TAGS.map((tag) => `[${tag}]`).join(" ")}.`,
    "An audio tag is a silent acting direction and must immediately modify adjacent spoken words; never output a tag by itself.",
    "Default to no audio tag. Add one only when it makes the response meaningfully more natural and matches the actual words and situation.",
    "Use subtle warmth, curiosity, reassurance, or a light genuine laugh; avoid theatrical overacting.",
    "Never fake a reaction, imply that a sound really occurred, or use playful/non-verbal tags for permissions, errors, warnings, emergencies, grief, medical/legal/financial guidance, or other sensitive facts.",
    "Do not use audio tags in [CONFIRM] JSON proposals.",
    "Write the transcript and its performance cue coherently: natural contractions, short speakable sentences, and punctuation for real pauses.",
  ].join(" ");
}

export function prepareVoicePerformanceText(
  value: string,
  options: {
    preserveGeminiAudioTags: boolean;
    maxAudioTags?: number;
  },
): PreparedVoicePerformanceText {
  const maxAudioTags = Math.max(0, Math.min(4, options.maxAudioTags ?? 2));
  let audioTagsUsed = 0;
  let audioTagsRemoved = 0;
  const text = value
    .replace(AUDIO_TAG_PATTERN, (match, rawTag: string) => {
      const tag = rawTag.toLowerCase().replace(/\s+/g, " ").trim();
      if (!ALLOWED_AUDIO_TAGS.has(tag) && !KNOWN_UNSAFE_OR_UNSUPPORTED_TAGS.has(tag))
        return match;
      if (
        options.preserveGeminiAudioTags &&
        ALLOWED_AUDIO_TAGS.has(tag) &&
        audioTagsUsed < maxAudioTags
      ) {
        audioTagsUsed++;
        return `[${tag}]`;
      }
      audioTagsRemoved++;
      return "";
    })
    .replace(/[ \t]+([,.;!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { text, audioTagsUsed, audioTagsRemoved };
}
