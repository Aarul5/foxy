import type { VoiceProviderVoice } from "../types";

export class VoiceCatalogCache {
  private entries = new Map<string, {
    revision: number;
    expiresAtMs: number;
    voices: VoiceProviderVoice[];
  }>();

  constructor(
    private readonly ttlMs = 3_600_000,
    private readonly now: () => number = Date.now,
  ) {}

  get(
    providerId: string,
    configurationRevision: number,
  ): VoiceProviderVoice[] | null {
    const entry = this.entries.get(providerId);
    if (
      !entry ||
      entry.revision !== configurationRevision ||
      entry.expiresAtMs <= this.now()
    ) {
      this.entries.delete(providerId);
      return null;
    }
    return entry.voices.map((voice) => ({ ...voice, styles: voice.styles?.slice() }));
  }

  set(
    providerId: string,
    configurationRevision: number,
    voices: VoiceProviderVoice[],
  ): void {
    this.entries.set(providerId, {
      revision: configurationRevision,
      expiresAtMs: this.now() + this.ttlMs,
      voices: voices.map((voice) => ({ ...voice, styles: voice.styles?.slice() })),
    });
  }

  resolveVoice(
    providerId: string,
    configurationRevision: number,
    requestedVoiceId: string | undefined,
    defaultVoiceId: string,
  ): { voiceId: string; changed: boolean } {
    const voices = this.get(providerId, configurationRevision) ?? [];
    const requestedExists = !!requestedVoiceId && voices.some((voice) => voice.id === requestedVoiceId);
    if (requestedExists) return { voiceId: requestedVoiceId!, changed: false };
    const defaultExists = voices.some((voice) => voice.id === defaultVoiceId);
    return {
      voiceId: defaultExists ? defaultVoiceId : voices[0]?.id ?? defaultVoiceId,
      changed: !!requestedVoiceId,
    };
  }

  invalidate(providerId: string): void {
    this.entries.delete(providerId);
  }
}
