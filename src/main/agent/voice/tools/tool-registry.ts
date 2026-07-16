import { normalizeVoiceToolArguments, sanitizeVoicePreview } from "./schema";
import type { VoiceToolRegistration } from "./types";

export class VoiceToolRegistry {
  private readonly registrations = new Map<string, VoiceToolRegistration>();

  register(registration: VoiceToolRegistration): void {
    if (!/^[A-Za-z0-9_.:-]{1,180}$/.test(registration.name))
      throw new Error(`Invalid voice tool name: ${registration.name}`);
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(registration.version))
      throw new Error(`Invalid voice tool version: ${registration.version}`);
    if (registration.timeoutMs < 100 || registration.timeoutMs > 300_000)
      throw new Error(`Invalid timeout for ${registration.name}`);
    const key = this.key(registration.name, registration.version);
    if (this.registrations.has(key)) throw new Error(`Duplicate voice tool: ${key}`);
    this.registrations.set(key, Object.freeze({ ...registration }));
  }

  resolve(name: string, version?: string): VoiceToolRegistration {
    if (version) {
      const exact = this.registrations.get(this.key(name, version));
      if (!exact) throw new Error(`Unknown or changed voice tool: ${name}@${version}`);
      return exact;
    }
    const matches = [...this.registrations.values()].filter((item) => item.name === name);
    if (matches.length !== 1)
      throw new Error(`Unknown or ambiguous voice tool: ${name}`);
    return matches[0];
  }

  validate(
    registration: VoiceToolRegistration,
    arguments_: unknown,
  ): Record<string, unknown> {
    return normalizeVoiceToolArguments(arguments_, registration.inputSchema);
  }

  preview(
    registration: VoiceToolRegistration,
    arguments_: Record<string, unknown>,
  ): string {
    const preview = sanitizeVoicePreview(registration.buildPreview(arguments_));
    if (!preview) throw new Error(`Tool ${registration.name} produced an empty preview`);
    return preview;
  }

  list(): VoiceToolRegistration[] {
    return [...this.registrations.values()];
  }

  private key(name: string, version: string): string {
    return `${name}@${version}`;
  }
}
