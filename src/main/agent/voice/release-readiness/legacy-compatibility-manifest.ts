import type {
  VoiceV3ReleaseReadiness,
} from "./v3-release-readiness";

export interface VoiceLegacyCompatibilityComponent {
  id: string;
  modulePath: string;
  role: string;
  emergencyFallback: boolean;
}

/**
 * Explicit compatibility inventory. Presence is intentional until the
 * machine-readable release guard permits retirement; these modules must not
 * silently disappear in an unrelated refactor.
 */
export const VOICE_LEGACY_COMPATIBILITY_COMPONENTS:
  readonly VoiceLegacyCompatibilityComponent[] =
  Object.freeze([
    {
      id: "legacy-voice-session",
      modulePath:
        "src/main/agent/voice/voice-session.ts",
      role: "manual push-to-talk conversation fallback",
      emergencyFallback: true,
    },
    {
      id: "legacy-managed-session",
      modulePath:
        "src/main/agent/voice/orchestration/managed-voice-session.ts",
      role: "compatibility interaction-channel adapter",
      emergencyFallback: true,
    },
    {
      id: "legacy-conversation-manager",
      modulePath:
        "src/main/agent/voice/orchestration/conversation-manager.ts",
      role: "compatibility dialogue state projection",
      emergencyFallback: true,
    },
    {
      id: "legacy-turn-tracker",
      modulePath:
        "src/main/agent/voice/turn-context.ts",
      role: "compatibility turn identity",
      emergencyFallback: true,
    },
    {
      id: "legacy-confirm-proposal",
      modulePath:
        "src/main/agent/voice/tools/compatibility-proposal.ts",
      role: "presentation-only structured-write compatibility",
      emergencyFallback: false,
    },
    {
      id: "legacy-renderer-controller",
      modulePath:
        "src/notch-renderer/voice/controller.ts",
      role: "manual capture/playback fallback",
      emergencyFallback: true,
    },
    {
      id: "legacy-wake-route",
      modulePath:
        "src/main/agent/voice/wake-route.ts",
      role: "optional compatibility attention routing",
      emergencyFallback: false,
    },
  ]);

export function assertVoiceLegacyRetirementAllowed(
  componentIds: readonly string[],
  readiness: VoiceV3ReleaseReadiness,
): void {
  if (
    !Array.isArray(componentIds) ||
    componentIds.length < 1 ||
    new Set(componentIds).size !== componentIds.length ||
    componentIds.some(
      (id) =>
        !VOICE_LEGACY_COMPATIBILITY_COMPONENTS.some(
          (component) => component.id === id,
        ),
    )
  ) {
    throw new Error(
      "Invalid voice compatibility retirement set",
    );
  }
  if (!readiness.legacyRetirementAllowed) {
    throw new Error(
      "Voice compatibility retirement is blocked by release evidence",
    );
  }
}
