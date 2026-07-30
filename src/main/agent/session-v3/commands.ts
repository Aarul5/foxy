import {
  SESSION_EVENT_ACTORS,
  type SessionEventActor,
} from "./events";

export const SESSION_COMMAND_SCHEMA_VERSION = 3 as const;

export type PrivacyMode = "muted" | "local_monitor" | "engaged";
export type FloorOwner =
  | "none"
  | "user"
  | "assistant"
  | "shared"
  | "action_wait";
export type OverlapClassification =
  | "backchannel"
  | "interruption"
  | "noise";
export type TurnIntentClassification =
  | "conversation"
  | "control"
  | "backchannel"
  | "ignore";
export type TurnActionPermission = "forbidden" | "candidate_only";
export type ProviderRouteKind = "asr" | "model" | "tts";

export interface ProviderRoutePin {
  routeId: string;
  pinKey: string;
  kind: ProviderRouteKind;
  providerId: string;
  profileId?: string;
  locality: "local" | "cloud";
  policyHash: string;
}

interface CommandBase<TKind extends string, TPayload> {
  schemaVersion: typeof SESSION_COMMAND_SCHEMA_VERSION;
  commandId: string;
  sessionId: string;
  traceId: string;
  policyVersion: string;
  actor: SessionEventActor;
  kind: TKind;
  expectedOffset?: number;
  observedGenerationId?: number;
  monotonicMs: number;
  occurredAt: number;
  payload: TPayload;
}

export type SessionCommand =
  | CommandBase<
      "session.open",
      {
        privacyMode: PrivacyMode;
        listeningMode: "continuous";
        policySnapshotId?: string;
      }
    >
  | CommandBase<"session.close", { reason: string }>
  | CommandBase<"session.closed", { reason: string }>
  | CommandBase<"privacy.set", { mode: PrivacyMode; reason: string }>
  | CommandBase<
      "capture.started",
      { deviceEpoch: number; sourceSample: number }
    >
  | CommandBase<
      "capture.stopped",
      { deviceEpoch: number; reason: string }
    >
  | CommandBase<
      "speech.candidate.start",
      {
        candidateId: string;
        deviceEpoch: number;
        sourceSample: number;
        echoRisk: "low" | "uncertain" | "high";
      }
    >
  | CommandBase<
      "speech.candidate.end",
      { candidateId: string; reason: string }
    >
  | CommandBase<
      "endpoint.candidate",
      {
        candidateId: string;
        transcriptRevisionId?: string;
        confidence?: number;
      }
    >
  | CommandBase<
      "endpoint.revoke",
      { candidateId: string; reason: string }
    >
  | CommandBase<
      "endpoint.commit",
      {
        candidateId: string;
        turnId: string;
        transcriptRevisionId: string;
        contentRef: string;
      }
    >
  | CommandBase<
      "overlap.classify",
      {
        candidateId: string;
        classification: OverlapClassification;
        reason: string;
      }
    >
  | CommandBase<
      "intent.adjudicate",
      {
        turnId: string;
        decisionId: string;
        classification: TurnIntentClassification;
        confidence: number;
        reason: string;
        explicitCommand: boolean;
        actionPermission: TurnActionPermission;
        control?: "mute" | "stop";
      }
    >
  | CommandBase<
      "asr.start",
      {
        requestId: string;
        candidateId: string;
        inputRef: string;
        route: ProviderRoutePin;
      }
    >
  | CommandBase<
      "generation.start",
      {
        turnId: string;
        requestId: string;
        contextRef: string;
        route: ProviderRoutePin;
      }
    >
  | CommandBase<
      "generation.cancel",
      { generationId: number; reason: string }
    >
  | CommandBase<
      "utterance.plan",
      {
        turnId: string;
        utteranceId: string;
        generationId: number;
        textRef: string;
        textHash: string;
        totalSamples?: number;
        requestId: string;
        route: ProviderRoutePin;
      }
    >
  | CommandBase<
      "provider.output",
      {
        requestId: string;
        routeId: string;
        outputKind:
          | "asr_revision"
          | "model_delta"
          | "model_final"
          | "tts_audio";
        sequence: number;
        resultRef: string;
        final: boolean;
        stability?: number;
        incompletePhrase?: boolean;
        language?: string;
      }
    >
  | CommandBase<
      "provider.fail",
      {
        requestId: string;
        routeId: string;
        category: string;
        retryable: boolean;
      }
    >
  | CommandBase<
      "playback.started",
      {
        utteranceId: string;
        generationId: number;
        deviceEpoch: number;
        sourceSample: number;
      }
    >
  | CommandBase<
      "playback.progress",
      {
        utteranceId: string;
        generationId: number;
        deviceEpoch: number;
        highestContiguousSample: number;
      }
    >
  | CommandBase<
      "playback.stopped",
      {
        utteranceId: string;
        generationId: number;
        deviceEpoch: number;
        highestContiguousSample: number;
        reason: string;
      }
    >
  | CommandBase<
      "generation.complete",
      { turnId: string; generationId: number }
    >
  | CommandBase<
      "turn.complete",
      { turnId: string; reason: string }
    >
  | CommandBase<
      "generation.canceled",
      { generationId: number; reason: string }
    >;

const COMMAND_KINDS = new Set<SessionCommand["kind"]>([
  "session.open",
  "session.close",
  "session.closed",
  "privacy.set",
  "capture.started",
  "capture.stopped",
  "speech.candidate.start",
  "speech.candidate.end",
  "endpoint.candidate",
  "endpoint.revoke",
  "endpoint.commit",
  "overlap.classify",
  "intent.adjudicate",
  "asr.start",
  "generation.start",
  "generation.cancel",
  "utterance.plan",
  "provider.output",
  "provider.fail",
  "playback.started",
  "playback.progress",
  "playback.stopped",
  "generation.complete",
  "turn.complete",
  "generation.canceled",
]);
const COMMAND_ACTORS = new Set<string>(SESSION_EVENT_ACTORS);

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function validateSessionCommand(command: SessionCommand): void {
  if (command.schemaVersion !== SESSION_COMMAND_SCHEMA_VERSION) {
    throw new Error("Unsupported V3 session command schema version");
  }
  for (const [field, value] of [
    ["commandId", command.commandId],
    ["sessionId", command.sessionId],
    ["traceId", command.traceId],
    ["policyVersion", command.policyVersion],
  ] as const) {
    if (!ID_PATTERN.test(value)) {
      throw new Error(`Invalid V3 session command ${field}`);
    }
  }
  if (!COMMAND_KINDS.has(command.kind)) {
    throw new Error("Invalid V3 session command kind");
  }
  if (!COMMAND_ACTORS.has(command.actor)) {
    throw new Error("Invalid V3 session command actor");
  }
  if (
    command.expectedOffset !== undefined &&
    (!Number.isSafeInteger(command.expectedOffset) ||
      command.expectedOffset < 0)
  ) {
    throw new Error("Invalid V3 session command expectedOffset");
  }
  if (
    command.observedGenerationId !== undefined &&
    (!Number.isSafeInteger(command.observedGenerationId) ||
      command.observedGenerationId < 0)
  ) {
    throw new Error("Invalid V3 session command observedGenerationId");
  }
  if (!Number.isFinite(command.monotonicMs) || command.monotonicMs < 0) {
    throw new Error("Invalid V3 session command monotonicMs");
  }
  if (!Number.isSafeInteger(command.occurredAt) || command.occurredAt < 0) {
    throw new Error("Invalid V3 session command occurredAt");
  }
  if (
    !command.payload ||
    typeof command.payload !== "object" ||
    Array.isArray(command.payload)
  ) {
    throw new Error("Invalid V3 session command payload");
  }
  validateCommandPayload(command);
}

function validateCommandPayload(command: SessionCommand): void {
  switch (command.kind) {
    case "session.open":
      assertPrivacyMode(command.payload.privacyMode);
      if (command.payload.listeningMode !== "continuous") {
        throw new Error("V3 engaged sessions require continuous listening");
      }
      assertOptionalId(command.payload.policySnapshotId, "policySnapshotId");
      break;
    case "session.close":
    case "session.closed":
    case "privacy.set":
      if (command.kind === "privacy.set") {
        assertPrivacyMode(command.payload.mode);
      }
      assertReason(command.payload.reason);
      break;
    case "capture.started":
      assertNonNegativeInteger(command.payload.deviceEpoch, "deviceEpoch");
      assertNonNegativeInteger(command.payload.sourceSample, "sourceSample");
      break;
    case "capture.stopped":
      assertNonNegativeInteger(command.payload.deviceEpoch, "deviceEpoch");
      assertReason(command.payload.reason);
      break;
    case "speech.candidate.start":
      assertId(command.payload.candidateId, "candidateId");
      assertNonNegativeInteger(command.payload.deviceEpoch, "deviceEpoch");
      assertNonNegativeInteger(command.payload.sourceSample, "sourceSample");
      if (
        command.payload.echoRisk !== "low" &&
        command.payload.echoRisk !== "uncertain" &&
        command.payload.echoRisk !== "high"
      ) {
        throw new Error("Invalid V3 session command echoRisk");
      }
      break;
    case "speech.candidate.end":
      assertId(command.payload.candidateId, "candidateId");
      assertReason(command.payload.reason);
      break;
    case "endpoint.candidate":
      assertId(command.payload.candidateId, "candidateId");
      assertOptionalId(
        command.payload.transcriptRevisionId,
        "transcriptRevisionId",
      );
      if (
        command.payload.confidence !== undefined &&
        (!Number.isFinite(command.payload.confidence) ||
          command.payload.confidence < 0 ||
          command.payload.confidence > 1)
      ) {
        throw new Error("Invalid V3 session command confidence");
      }
      break;
    case "endpoint.revoke":
      assertId(command.payload.candidateId, "candidateId");
      assertReason(command.payload.reason);
      break;
    case "endpoint.commit":
      assertId(command.payload.candidateId, "candidateId");
      assertId(command.payload.turnId, "turnId");
      assertId(command.payload.transcriptRevisionId, "transcriptRevisionId");
      assertId(command.payload.contentRef, "contentRef");
      break;
    case "overlap.classify":
      assertId(command.payload.candidateId, "candidateId");
      if (
        command.payload.classification !== "backchannel" &&
        command.payload.classification !== "interruption" &&
        command.payload.classification !== "noise"
      ) {
        throw new Error("Invalid V3 session command overlap classification");
      }
      assertReason(command.payload.reason);
      break;
    case "intent.adjudicate":
      assertId(command.payload.turnId, "turnId");
      assertId(command.payload.decisionId, "decisionId");
      if (
        command.payload.classification !== "conversation" &&
        command.payload.classification !== "control" &&
        command.payload.classification !== "backchannel" &&
        command.payload.classification !== "ignore"
      ) {
        throw new Error("Invalid V3 turn intent classification");
      }
      if (
        !Number.isFinite(command.payload.confidence) ||
        command.payload.confidence < 0 ||
        command.payload.confidence > 1
      ) {
        throw new Error("Invalid V3 turn intent confidence");
      }
      assertReason(command.payload.reason);
      if (typeof command.payload.explicitCommand !== "boolean") {
        throw new Error("Invalid V3 explicit command evidence");
      }
      if (
        command.payload.actionPermission !== "forbidden" &&
        command.payload.actionPermission !== "candidate_only"
      ) {
        throw new Error("Invalid V3 action permission");
      }
      if (
        command.payload.control !== undefined &&
        command.payload.control !== "mute" &&
        command.payload.control !== "stop"
      ) {
        throw new Error("Invalid V3 control intent");
      }
      if (
        (command.payload.classification === "control") !==
        (command.payload.control !== undefined)
      ) {
        throw new Error("V3 control intent requires exactly one control");
      }
      break;
    case "asr.start":
      assertId(command.payload.requestId, "requestId");
      assertId(command.payload.candidateId, "candidateId");
      assertId(command.payload.inputRef, "inputRef");
      assertProviderRoute(command.payload.route, "asr");
      break;
    case "generation.start":
      assertId(command.payload.turnId, "turnId");
      assertId(command.payload.requestId, "requestId");
      assertId(command.payload.contextRef, "contextRef");
      assertProviderRoute(command.payload.route, "model");
      break;
    case "generation.cancel":
      assertNonNegativeInteger(command.payload.generationId, "generationId");
      assertReason(command.payload.reason);
      break;
    case "utterance.plan":
      assertId(command.payload.turnId, "turnId");
      assertId(command.payload.utteranceId, "utteranceId");
      assertNonNegativeInteger(command.payload.generationId, "generationId");
      assertId(command.payload.textRef, "textRef");
      if (!/^[a-f0-9]{64}$/.test(command.payload.textHash)) {
        throw new Error("Invalid V3 session command textHash");
      }
      if (command.payload.totalSamples !== undefined) {
        assertNonNegativeInteger(command.payload.totalSamples, "totalSamples");
      }
      assertId(command.payload.requestId, "requestId");
      assertProviderRoute(command.payload.route, "tts");
      break;
    case "provider.output":
      assertId(command.payload.requestId, "requestId");
      assertId(command.payload.routeId, "routeId");
      if (
        command.payload.outputKind !== "asr_revision" &&
        command.payload.outputKind !== "model_delta" &&
        command.payload.outputKind !== "model_final" &&
        command.payload.outputKind !== "tts_audio"
      ) {
        throw new Error("Invalid V3 provider output kind");
      }
      assertNonNegativeInteger(command.payload.sequence, "sequence");
      assertId(command.payload.resultRef, "resultRef");
      if (typeof command.payload.final !== "boolean") {
        throw new Error("Invalid V3 provider output final marker");
      }
      if (
        command.payload.stability !== undefined &&
        (!Number.isFinite(command.payload.stability) ||
          command.payload.stability < 0 ||
          command.payload.stability > 1)
      ) {
        throw new Error("Invalid V3 provider output stability");
      }
      if (
        command.payload.incompletePhrase !== undefined &&
        typeof command.payload.incompletePhrase !== "boolean"
      ) {
        throw new Error("Invalid V3 provider incomplete phrase marker");
      }
      if (
        command.payload.language !== undefined &&
        (typeof command.payload.language !== "string" ||
          command.payload.language.length > 32)
      ) {
        throw new Error("Invalid V3 provider output language");
      }
      break;
    case "provider.fail":
      assertId(command.payload.requestId, "requestId");
      assertId(command.payload.routeId, "routeId");
      assertReason(command.payload.category);
      if (typeof command.payload.retryable !== "boolean") {
        throw new Error("Invalid V3 provider retryable marker");
      }
      break;
    case "playback.started":
      assertId(command.payload.utteranceId, "utteranceId");
      assertNonNegativeInteger(command.payload.generationId, "generationId");
      assertNonNegativeInteger(command.payload.deviceEpoch, "deviceEpoch");
      assertNonNegativeInteger(command.payload.sourceSample, "sourceSample");
      break;
    case "playback.progress":
      assertPlaybackProgressPayload(command.payload);
      break;
    case "playback.stopped":
      assertPlaybackProgressPayload(command.payload);
      assertReason(command.payload.reason);
      break;
    case "generation.complete":
      assertId(command.payload.turnId, "turnId");
      assertNonNegativeInteger(command.payload.generationId, "generationId");
      break;
    case "turn.complete":
      assertId(command.payload.turnId, "turnId");
      assertReason(command.payload.reason);
      break;
    case "generation.canceled":
      assertNonNegativeInteger(command.payload.generationId, "generationId");
      assertReason(command.payload.reason);
      break;
  }
}

function assertPlaybackProgressPayload(payload: {
  utteranceId: string;
  generationId: number;
  deviceEpoch: number;
  highestContiguousSample: number;
}): void {
  assertId(payload.utteranceId, "utteranceId");
  assertNonNegativeInteger(payload.generationId, "generationId");
  assertNonNegativeInteger(payload.deviceEpoch, "deviceEpoch");
  assertNonNegativeInteger(
    payload.highestContiguousSample,
    "highestContiguousSample",
  );
}

function assertPrivacyMode(value: unknown): asserts value is PrivacyMode {
  if (value !== "muted" && value !== "local_monitor" && value !== "engaged") {
    throw new Error("Invalid V3 session command privacy mode");
  }
}

function assertId(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new Error(`Invalid V3 session command ${field}`);
  }
}

function assertOptionalId(value: unknown, field: string): void {
  if (value !== undefined) assertId(value, field);
}

function assertNonNegativeInteger(value: unknown, field: string): void {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`Invalid V3 session command ${field}`);
  }
}

function assertReason(value: unknown): void {
  if (
    typeof value !== "string" ||
    value.trim().length < 1 ||
    value.length > 256
  ) {
    throw new Error("Invalid V3 session command reason");
  }
}

function assertProviderRoute(
  route: ProviderRoutePin,
  expectedKind: ProviderRouteKind,
): void {
  if (!route || typeof route !== "object" || Array.isArray(route)) {
    throw new Error("Invalid V3 provider route");
  }
  assertId(route.routeId, "routeId");
  assertId(route.pinKey, "pinKey");
  assertId(route.providerId, "providerId");
  assertOptionalId(route.profileId, "profileId");
  if (route.kind !== expectedKind) {
    throw new Error(`Invalid V3 ${expectedKind} provider route kind`);
  }
  if (route.locality !== "local" && route.locality !== "cloud") {
    throw new Error("Invalid V3 provider route locality");
  }
  if (!/^[a-f0-9]{64}$/.test(route.policyHash)) {
    throw new Error("Invalid V3 provider route policy hash");
  }
}
