import type {
  FloorOwner,
  PrivacyMode,
  TurnActionPermission,
  TurnIntentClassification,
  ProviderRouteKind,
} from "./commands";

export const SESSION_PROJECTOR_VERSION = "v3.2.0";

export type SessionLifecycle =
  | "new"
  | "open"
  | "closing"
  | "closed"
  | "recovering"
  | "faulted";
export type CaptureState = "stopped" | "live" | "faulted";
export type TurnPhase =
  | "none"
  | "listening"
  | "committed"
  | "responding"
  | "completed"
  | "canceled";
export type GenerationStatus =
  | "idle"
  | "active"
  | "cancel_requested"
  | "completed"
  | "failed";
export type PlaybackStatus = "idle" | "playing" | "stopped";

export interface ActiveSpeechCandidate {
  candidateId: string;
  deviceEpoch: number;
  sourceSample: number;
  overlap: boolean;
}

export interface ActiveEndpointCandidate {
  candidateId: string;
  transcriptRevisionId?: string;
}

export interface PlaybackProjection {
  status: PlaybackStatus;
  utteranceId: string | null;
  generationId: number | null;
  deviceEpoch: number | null;
  startedAtSample: number | null;
  highestAcknowledgedSample: number;
}

export interface HeardUtteranceProjection {
  generationId: number;
  deviceEpoch: number;
  highestContiguousSample: number;
  stopped: boolean;
}

export interface ProviderRouteProjection {
  routeId: string;
  pinKey: string;
  kind: ProviderRouteKind;
  providerId: string;
  profileId: string | null;
  locality: "local" | "cloud";
  policyHash: string;
}

export interface ProviderRequestProjection {
  requestId: string;
  routeId: string;
  kind: ProviderRouteKind;
  status: "requested" | "streaming" | "completed" | "failed" | "canceled";
  turnId: string | null;
  generationId: number | null;
  candidateId: string | null;
  utteranceId: string | null;
  lastSequence: number;
  lastResultRef: string | null;
  failureCategory: string | null;
}

export interface SessionProjection {
  projectorVersion: typeof SESSION_PROJECTOR_VERSION;
  sessionId: string;
  lastOffset: number;
  lastMonotonicMs: number;
  traceId: string | null;
  policyVersion: string | null;
  lifecycle: SessionLifecycle;
  privacyMode: PrivacyMode;
  capture: CaptureState;
  floor: FloorOwner;
  turn: {
    activeTurnId: string | null;
    phase: TurnPhase;
    transcriptRevisionId: string | null;
    contentRef: string | null;
    intent: {
      status: "none" | "pending" | "adjudicated";
      decisionId: string | null;
      classification: TurnIntentClassification | null;
      confidence: number | null;
      explicitCommand: boolean;
      actionPermission: TurnActionPermission;
      control: "mute" | "stop" | null;
    };
  };
  generation: {
    currentId: number;
    status: GenerationStatus;
    activeTurnId: string | null;
    lastCanceledId: number | null;
  };
  speechCandidate: ActiveSpeechCandidate | null;
  endpointCandidate: ActiveEndpointCandidate | null;
  playback: PlaybackProjection;
  plannedUtterances: Readonly<
    Record<
      string,
      {
        turnId: string;
        generationId: number;
        textRef: string;
        textHash: string;
        totalSamples: number | null;
      }
    >
  >;
  providerRoutes: Readonly<Record<string, ProviderRouteProjection>>;
  providerRequests: Readonly<Record<string, ProviderRequestProjection>>;
  heardByUtterance: Readonly<Record<string, HeardUtteranceProjection>>;
  lastInterruption:
    | null
    | {
        candidateId: string;
        classification: "backchannel" | "interruption" | "noise";
        generationId: number;
      };
  invariantViolationCount: number;
}

export function initialSessionProjection(sessionId: string): SessionProjection {
  if (!sessionId) throw new Error("V3 session projection requires sessionId");
  return {
    projectorVersion: SESSION_PROJECTOR_VERSION,
    sessionId,
    lastOffset: 0,
    lastMonotonicMs: 0,
    traceId: null,
    policyVersion: null,
    lifecycle: "new",
    privacyMode: "muted",
    capture: "stopped",
    floor: "none",
    turn: {
      activeTurnId: null,
      phase: "none",
      transcriptRevisionId: null,
      contentRef: null,
      intent: emptyTurnIntent(),
    },
    generation: {
      currentId: 0,
      status: "idle",
      activeTurnId: null,
      lastCanceledId: null,
    },
    speechCandidate: null,
    endpointCandidate: null,
    playback: {
      status: "idle",
      utteranceId: null,
      generationId: null,
      deviceEpoch: null,
      startedAtSample: null,
      highestAcknowledgedSample: 0,
    },
    plannedUtterances: {},
    providerRoutes: {},
    providerRequests: {},
    heardByUtterance: {},
    lastInterruption: null,
    invariantViolationCount: 0,
  };
}

export function emptyTurnIntent(): SessionProjection["turn"]["intent"] {
  return {
    status: "none",
    decisionId: null,
    classification: null,
    confidence: null,
    explicitCommand: false,
    actionPermission: "forbidden",
    control: null,
  };
}
