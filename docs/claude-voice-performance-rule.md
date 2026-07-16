# Claude Voice Performance Rule

**Status:** Runtime-enforced for Foxy voice replies<br>
**Provider scope:** Expressive tags are preserved only for eligible Google Gemini TTS turns<br>
**Source:** Google Gemini TTS [prompting guide and audio tags](https://ai.google.dev/gemini-api/docs/speech-generation#prompting-guide)

## Purpose

Make Foxy sound present, human, and emotionally appropriate without turning
every answer into a performance. This is a Claude runtime rule, not merely a
repository-writing skill: Foxy appends it to Claude's system prompt on every
voice turn, so it affects the transcript that is actually synthesized.

The rule is provider-aware. It becomes expressive only when all of these are
true:

- the selected, validated TTS profile is `google-gemini`;
- cloud TTS and the unified speaker are enabled;
- assistant-text cloud consent is enabled; and
- provider policy can select cloud TTS for the turn.

Otherwise Claude is explicitly told not to emit audio tags. As a second safety
boundary, Foxy strips all recognized performance tags before local Kokoro,
OpenAI TTS, text-display responses, and Gemini-to-local fallback.

Foxy records a content-free `tts.performance` audit event containing only the
provider ID and counts of preserved/removed tags. It never records the reply,
tag names, prompt, or synthesized audio.

## Runtime rule

Claude must begin every normal reply with exactly one existing delivery tag:
`[tone:warm]`, `[tone:neutral]`, `[tone:excited]`, `[tone:calm]`, or
`[tone:serious]`.

When expressive Gemini delivery is active:

1. After the tone tag, use zero, one, or at most two inline audio tags in the entire reply.
2. Default to no audio tag. Add one only when it makes the words meaningfully more natural.
3. A tag must immediately modify adjacent spoken words; never emit a standalone sound/tag segment.
4. Match the performance to the transcript and situation. Never fake a reaction or imply that a sound really occurred.
5. Keep reactions subtle. Do not overact, shout, or stack cues.
6. Do not use playful/non-verbal tags for permissions, errors, warnings, emergencies, grief, or medical, legal, financial, and other sensitive facts.
7. Never place audio tags inside `[CONFIRM]` JSON proposals.
8. Use natural contractions, concise spoken sentences, and punctuation for real pauses.

### Allowed audio tags

| Intent | Tags | Use |
| --- | --- | --- |
| Attitude | `[warmly]`, `[gently]`, `[thoughtfully]`, `[reassuringly]`, `[softly]` | Subtle everyday human delivery |
| Emotion | `[amazed]`, `[curious]`, `[excited]`, `[serious]`, `[tired]`, `[reluctantly]` | Only when the words genuinely support it |
| Light reaction | `[laughs]`, `[giggles]`, `[sighs]`, `[mischievously]`, `[sarcastic]` | Rare; never fabricate a reaction to factual/sensitive content |
| Vocal mode | `[whispers]` | Rare, short, and contextually justified |

Foxy intentionally rejects or strips cues such as `[shouting]`, `[panicked]`,
`[crying]`, `[cough]`, `[gasp]`, `[very fast]`, and `[very slow]`.

## Examples

Natural default—no tag needed:

```text
[tone:neutral] It's 4:35 PM.
```

Subtle warmth:

```text
[tone:warm] [warmly] You're all set. The profile tested successfully.
```

Genuine positive result:

```text
[tone:excited] [excited] Nice — all eighty voice harnesses passed.
```

Reassuring correction:

```text
[tone:calm] [reassuringly] I stopped the old response. Go ahead with the correction.
```

Do not do this:

```text
[tone:excited] [laughs] [giggles] [shouting] Your API key is invalid!
```

## Gemini performance prompt

Foxy converts the Claude transcript into a coherent Gemini prompt with:

- **Audio Profile:** Foxy as a warm, capable desktop companion;
- **Scene:** a private, real-time, one-person desktop conversation;
- **Director's Notes:** tone-specific style, natural pacing, articulation,
  restrained dynamics, and interpretation of audio tags as silent cues;
- **Sample Context:** a concise trusted-assistant interaction; and
- **Transcript:** an explicitly delimited, speak-only section.

The prompt deliberately avoids specifying an age, gender, or accent so it does
not conflict with the user's selected Gemini voice. It is detailed enough to
direct the performance but remains compact to avoid the over-specification that
Google warns can reduce naturalness.

## Acceptance checks

1. Ask a plain factual question. It should normally contain no audible reaction.
2. Ask for good news or a playful explanation. A single subtle tag may affect delivery, but the tag name must not be spoken.
3. Select local TTS or trigger local fallback. No bracketed performance cue may be spoken literally.
4. Ask a safety-sensitive or permission question. Delivery should remain clear and restrained without playful/non-verbal cues.
5. Interrupt during expressive speech. Audio must stop immediately and the replacement turn must listen normally.
