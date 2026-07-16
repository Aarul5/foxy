import type { AuthoritativeVoiceState } from "../../../../shared/voice-orchestration";

/**
 * Health probes are content-free, but still must not compete with model work,
 * tool execution, or audible playback. Continuous hands-free sessions spend
 * their safe gap in `listening`, not `idle`, so both states are eligible.
 */
export function canRunProviderRecoveryProbe(
  state: AuthoritativeVoiceState,
): boolean {
  return state === "idle" || state === "listening" || state === "interrupted";
}
