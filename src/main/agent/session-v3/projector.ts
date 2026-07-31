import type { PrivacyMode } from "./commands";
import {
  validateStoredSessionEvent,
  type StoredSessionEvent,
} from "./events";
import {
  emptyTurnIntent,
  initialSessionProjection,
  type SessionProjection,
} from "./state";

export class SessionProjectionError extends Error {
  constructor(
    message: string,
    readonly eventId?: string,
  ) {
    super(message);
    this.name = "SessionProjectionError";
  }
}

export function projectSessionEvent(
  state: SessionProjection,
  event: StoredSessionEvent,
): SessionProjection {
  validateStoredSessionEvent(event);
  assertEnvelopeContinuity(state, event);

  let next: SessionProjection = {
    ...state,
    lastOffset: event.sessionOffset,
    lastMonotonicMs: event.monotonicMs,
    traceId: event.traceId,
    policyVersion: event.policyVersion,
  };

  switch (event.kind) {
    case "session.opened": {
      assertState(
        state.lifecycle === "new" || state.lifecycle === "closed",
        "session.opened requires new or closed lifecycle",
        event,
      );
      next = {
        ...next,
        lifecycle: "open",
        privacyMode: readPrivacyMode(
          event.payload.privacyMode,
          "session.opened",
        ),
        floor: "none",
      };
      break;
    }
    case "session.close_requested":
      assertState(
        state.lifecycle === "open" || state.lifecycle === "recovering",
        "session.close_requested requires live lifecycle",
        event,
      );
      next = { ...next, lifecycle: "closing" };
      break;
    case "session.closed":
      next = {
        ...next,
        lifecycle: "closed",
        capture: "stopped",
        floor: "none",
        speechCandidate: null,
        endpointCandidate: null,
        playback: clearedPlayback("stopped"),
      };
      break;
    case "session.recovered":
      next = {
        ...next,
        lifecycle: "open",
        privacyMode: "muted",
        capture: "stopped",
        floor: "none",
        turn: {
          activeTurnId: null,
          phase: "canceled",
          transcriptRevisionId: null,
          contentRef: null,
          intent: emptyTurnIntent(),
        },
        generation: {
          currentId: nextGenerationAfterRecovery(
            state.generation.currentId,
          ),
          status: "idle",
          activeTurnId: null,
          lastCanceledId: state.generation.currentId,
        },
        speechCandidate: null,
        endpointCandidate: null,
        playback: clearedPlayback("stopped"),
        providerRequests: recoveredProviderRequests(
          state.providerRequests,
        ),
        lastInterruption: null,
      };
      break;
    case "session.faulted":
      next = {
        ...next,
        lifecycle: "faulted",
        capture: "stopped",
        floor: "none",
        playback: clearedPlayback("stopped"),
      };
      break;
    case "policy.snapshotted":
      break;
    case "privacy.mode_changed": {
      const privacyMode = readPrivacyMode(
        event.payload.mode,
        "privacy.mode_changed",
      );
      next = {
        ...next,
        privacyMode,
        capture: privacyMode === "muted" ? "stopped" : next.capture,
      };
      break;
    }
    case "media.capture_started":
      assertState(state.lifecycle === "open", "capture requires open session", event);
      assertState(
        state.privacyMode !== "muted",
        "capture cannot start while muted",
        event,
      );
      next = { ...next, capture: "live" };
      break;
    case "media.capture_stopped":
      next = {
        ...next,
        capture: "stopped",
        speechCandidate: null,
        endpointCandidate: null,
      };
      break;
    case "media.capture_failed":
      next = { ...next, capture: "faulted", speechCandidate: null };
      break;
    case "speech.candidate_started": {
      assertState(state.capture === "live", "speech candidate requires capture", event);
      const candidateId = readId(event.payload.candidateId, "candidateId");
      const deviceEpoch = readNonNegativeInteger(
        event.payload.deviceEpoch,
        "deviceEpoch",
      );
      const sourceSample = readNonNegativeInteger(
        event.payload.sourceSample,
        "sourceSample",
      );
      const overlap =
        state.floor === "assistant" ||
        state.playback.status === "playing" ||
        state.generation.status === "active";
      next = {
        ...next,
        floor: overlap ? "shared" : "user",
        speechCandidate: {
          candidateId,
          deviceEpoch,
          sourceSample,
          overlap,
        },
      };
      break;
    }
    case "speech.candidate_ended":
      next = { ...next, speechCandidate: null };
      break;
    case "endpoint.candidate":
      next = {
        ...next,
        endpointCandidate: {
          candidateId: readId(event.payload.candidateId, "candidateId"),
          transcriptRevisionId: readOptionalId(
            event.payload.transcriptRevisionId,
            "transcriptRevisionId",
          ),
        },
      };
      break;
    case "endpoint.revoked":
      next = { ...next, endpointCandidate: null };
      break;
    case "endpoint.committed":
      next = { ...next, endpointCandidate: null, speechCandidate: null };
      break;
    case "floor.changed":
      next = { ...next, floor: readFloor(event.payload.owner) };
      break;
    case "turn.opened": {
      const turnId = requireEventTurn(event);
      assertState(
        state.lifecycle === "open",
        "turn.opened requires open session",
        event,
      );
      assertState(
        state.turn.activeTurnId === null ||
          state.turn.phase === "completed" ||
          state.turn.phase === "canceled",
        "turn.opened cannot replace an active turn",
        event,
      );
      next = {
        ...next,
        turn: {
          activeTurnId: turnId,
          phase: "listening",
          transcriptRevisionId: null,
          contentRef: null,
          intent: emptyTurnIntent(),
        },
        floor: "user",
      };
      break;
    }
    case "turn.user_committed": {
      assertTurn(state, event);
      next = {
        ...next,
        turn: {
          ...state.turn,
          phase: "committed",
          transcriptRevisionId: readId(
            event.payload.transcriptRevisionId,
            "transcriptRevisionId",
          ),
          contentRef: readId(event.payload.contentRef, "contentRef"),
          intent: {
            ...emptyTurnIntent(),
            status: "pending",
          },
        },
        floor: "none",
      };
      break;
    }
    case "intent.adjudicated": {
      assertTurn(state, event);
      assertState(
        state.turn.phase === "committed" &&
          state.turn.intent.status === "pending",
        "intent adjudication requires a pending committed turn",
        event,
      );
      next = {
        ...next,
        turn: {
          ...state.turn,
          intent: {
            status: "adjudicated",
            decisionId: readId(event.payload.decisionId, "decisionId"),
            classification: readTurnIntentClassification(
              event.payload.classification,
            ),
            confidence: readProbability(
              event.payload.confidence,
              "intent confidence",
            ),
            explicitCommand: readBoolean(
              event.payload.explicitCommand,
              "explicitCommand",
            ),
            actionPermission: readActionPermission(
              event.payload.actionPermission,
            ),
            control:
              event.payload.control === undefined
                ? null
                : readControl(event.payload.control),
          },
        },
      };
      break;
    }
    case "provider.route_pinned": {
      const routeId = readId(event.payload.routeId, "routeId");
      assertState(
        !state.providerRoutes[routeId],
        "provider route id must be immutable",
        event,
      );
      next = {
        ...next,
        providerRoutes: {
          ...state.providerRoutes,
          [routeId]: {
            routeId,
            pinKey: readId(event.payload.pinKey, "pinKey"),
            kind: readProviderRouteKind(event.payload.kind),
            providerId: readId(event.payload.providerId, "providerId"),
            profileId:
              event.payload.profileId === undefined
                ? null
                : readId(event.payload.profileId, "profileId"),
            locality: readProviderLocality(event.payload.locality),
            policyHash: readHash(event.payload.policyHash, "policyHash"),
          },
        },
      };
      break;
    }
    case "provider.effect_requested": {
      const requestId = readId(event.payload.requestId, "requestId");
      const routeId = readId(event.payload.routeId, "routeId");
      const kind = readProviderRouteKind(event.payload.kind);
      assertState(
        !!state.providerRoutes[routeId] &&
          state.providerRoutes[routeId].kind === kind,
        "provider request requires a pinned route of the same kind",
        event,
      );
      assertState(
        !state.providerRequests[requestId],
        "provider request id must be unique",
        event,
      );
      next = {
        ...next,
        providerRequests: {
          ...state.providerRequests,
          [requestId]: {
            requestId,
            routeId,
            kind,
            status: "requested",
            turnId: event.turnId ?? null,
            generationId: event.generationId ?? null,
            candidateId:
              event.payload.candidateId === undefined
                ? null
                : readId(event.payload.candidateId, "candidateId"),
            utteranceId: event.utteranceId ?? null,
            lastSequence: -1,
            lastResultRef: null,
            failureCategory: null,
          },
        },
      };
      break;
    }
    case "provider.output_observed": {
      const requestId = readId(event.payload.requestId, "requestId");
      const request = state.providerRequests[requestId];
      assertState(!!request, "provider output requires known request", event);
      assertState(
        readId(event.payload.routeId, "routeId") === request.routeId,
        "provider output route must match the request pin",
        event,
      );
      assertState(
        request.status === "requested" || request.status === "streaming",
        "provider output requires live request",
        event,
      );
      assertState(
        providerOutputMatches(
          request.kind,
          readProviderOutputKind(event.payload.outputKind),
        ),
        "provider output kind must match the request kind",
        event,
      );
      const sequence = readNonNegativeInteger(
        event.payload.sequence,
        "provider output sequence",
      );
      assertState(
        sequence === request.lastSequence + 1,
        "provider output sequence must be contiguous",
        event,
      );
      const final = readBoolean(event.payload.final, "provider output final");
      const outputKind = readProviderOutputKind(event.payload.outputKind);
      assertState(
        !(
          (outputKind === "model_delta" && final) ||
          (outputKind === "model_final" && !final)
        ),
        "provider output final marker must match its kind",
        event,
      );
      next = {
        ...next,
        providerRequests: {
          ...state.providerRequests,
          [requestId]: {
            ...request,
            status: final ? "completed" : "streaming",
            lastSequence: sequence,
            lastResultRef: readId(event.payload.resultRef, "resultRef"),
          },
        },
      };
      break;
    }
    case "provider.effect_failed": {
      const requestId = readId(event.payload.requestId, "requestId");
      const request = state.providerRequests[requestId];
      assertState(!!request, "provider failure requires known request", event);
      assertState(
        readId(event.payload.routeId, "routeId") === request.routeId,
        "provider failure route must match the request pin",
        event,
      );
      assertState(
        request.status === "requested" || request.status === "streaming",
        "provider failure requires live request",
        event,
      );
      next = {
        ...next,
        providerRequests: {
          ...state.providerRequests,
          [requestId]: {
            ...request,
            status: "failed",
            failureCategory: readId(
              event.payload.category,
              "provider failure category",
            ),
          },
        },
      };
      break;
    }
    case "turn.completed":
      assertTurn(state, event);
      next = {
        ...next,
        turn: { ...state.turn, phase: "completed" },
        floor: "none",
      };
      break;
    case "turn.canceled":
      assertTurn(state, event);
      next = {
        ...next,
        turn: { ...state.turn, phase: "canceled" },
        floor: "none",
      };
      break;
    case "generation.started": {
      const generationId = requireEventGeneration(event);
      const initialGeneration =
        state.generation.status === "idle" &&
        state.generation.currentId === 0 &&
        state.generation.lastCanceledId === null &&
        generationId === 0;
      const reservedAfterCancel =
        state.generation.status === "idle" &&
        state.generation.lastCanceledId === generationId - 1 &&
        state.generation.currentId === generationId;
      const nextAfterTerminal =
        (state.generation.status === "completed" ||
          state.generation.status === "failed") &&
        generationId === state.generation.currentId + 1;
      assertState(
        initialGeneration || reservedAfterCancel || nextAfterTerminal,
        "generation.started must use the next reserved generation",
        event,
      );
      assertTurn(state, event);
      assertState(
        state.turn.phase === "committed",
        "generation.started requires committed turn",
        event,
      );
      next = {
        ...next,
        generation: {
          currentId: generationId,
          status: "active",
          activeTurnId: event.turnId ?? null,
          lastCanceledId: state.generation.lastCanceledId,
        },
        turn: { ...state.turn, phase: "responding" },
      };
      break;
    }
    case "generation.cancel_requested": {
      const canceledGenerationId = requireEventGeneration(event);
      assertState(
        state.generation.status === "active" &&
          state.generation.currentId === canceledGenerationId,
        "generation.cancel_requested requires the active generation",
        event,
      );
      const nextGenerationId = readNonNegativeInteger(
        event.payload.nextGenerationId,
        "nextGenerationId",
      );
      assertState(
        nextGenerationId === canceledGenerationId + 1,
        "generation cancellation must advance exactly once",
        event,
      );
      next = {
        ...next,
        generation: {
          currentId: nextGenerationId,
          status: "idle",
          activeTurnId: null,
          lastCanceledId: canceledGenerationId,
        },
        providerRequests: Object.fromEntries(
          Object.entries(state.providerRequests).map(([requestId, request]) => [
            requestId,
            request.generationId === canceledGenerationId &&
            (request.status === "requested" ||
              request.status === "streaming")
              ? { ...request, status: "canceled" as const }
              : request,
          ]),
        ),
      };
      break;
    }
    case "generation.canceled": {
      const generationId = requireEventGeneration(event);
      assertState(
        state.generation.lastCanceledId === generationId,
        "generation.canceled must acknowledge the last canceled generation",
        event,
      );
      break;
    }
    case "generation.completed":
    case "generation.failed": {
      const generationId = requireEventGeneration(event);
      assertState(
        state.generation.currentId === generationId &&
          state.generation.status === "active",
        `${event.kind} requires the active generation`,
        event,
      );
      next = {
        ...next,
        generation: {
          ...state.generation,
          status: event.kind === "generation.completed" ? "completed" : "failed",
          activeTurnId: null,
        },
      };
      break;
    }
    case "interruption.candidate":
      break;
    case "interruption.uncertain":
    case "interruption.backchannel":
    case "interruption.confirmed":
    case "interruption.false_positive": {
      const classification =
        event.kind === "interruption.uncertain"
          ? "uncertain"
          : event.kind === "interruption.backchannel"
          ? "backchannel"
          : event.kind === "interruption.confirmed"
            ? "interruption"
            : "noise";
      if (
        classification === "backchannel" ||
        classification === "uncertain"
      ) {
        assertState(
          !!state.speechCandidate &&
            state.speechCandidate.candidateId ===
              event.payload.candidateId &&
            (classification !== "uncertain" ||
              state.playback.status === "playing" ||
              state.generation.status === "active"),
          `${classification} must classify the active overlap candidate`,
          event,
        );
      }
      if (classification === "interruption") {
        assertState(
          !!state.speechCandidate &&
            state.speechCandidate.candidateId === event.payload.candidateId &&
            state.generation.status === "active",
          "interruption must classify active overlap",
          event,
        );
      }
      next = {
        ...next,
        lastInterruption: {
          candidateId: readId(event.payload.candidateId, "candidateId"),
          classification,
          generationId:
            event.generationId ?? state.generation.currentId,
          confidence:
            event.payload.confidence === undefined
              ? null
              : readProbability(event.payload.confidence, "confidence"),
          mode:
            event.payload.mode === undefined
              ? null
              : readInterruptionMode(event.payload.mode),
          evidenceVersion:
            event.payload.evidenceVersion === undefined
              ? null
              : readId(event.payload.evidenceVersion, "evidenceVersion"),
        },
        speechCandidate:
          classification === "uncertain"
            ? state.speechCandidate
            : null,
        endpointCandidate:
          classification === "uncertain"
            ? state.endpointCandidate
            : null,
        floor:
          classification === "interruption"
            ? "user"
            : classification === "uncertain"
              ? "shared"
            : state.playback.status === "playing"
              ? "assistant"
              : state.floor,
      };
      break;
    }
    case "utterance.planned": {
      const utteranceId = requireEventUtterance(event);
      const generationId = requireEventGeneration(event);
      assertState(
        generationId === state.generation.currentId &&
          state.generation.status === "active",
        "utterance must belong to active generation",
        event,
      );
      next = {
        ...next,
        plannedUtterances: {
          ...state.plannedUtterances,
          [utteranceId]: {
            turnId: requireEventTurn(event),
            generationId,
            textRef: readId(event.payload.textRef, "textRef"),
            textHash: readHash(event.payload.textHash, "textHash"),
            textLength: readPositiveInteger(
              event.payload.textLength,
              "textLength",
            ),
            totalSamples:
              event.payload.totalSamples === undefined
                ? null
                : readNonNegativeInteger(
                    event.payload.totalSamples,
                    "totalSamples",
                  ),
          },
        },
      };
      break;
    }
    case "utterance.aligned": {
      const utteranceId = requireEventUtterance(event);
      const planned = state.plannedUtterances[utteranceId];
      assertState(!!planned, "alignment requires planned utterance", event);
      assertState(
        !state.utteranceAlignments[utteranceId],
        "utterance alignment is immutable",
        event,
      );
      const precision = readAlignmentPrecision(event.payload.precision);
      const segments = readAlignmentSegments(event.payload.segments);
      assertState(
        precision !== "unknown" || segments.length === 0,
        "unknown alignment cannot include segments",
        event,
      );
      assertState(
        segments.every(
          (segment) =>
            segment.textEnd <= planned.textLength &&
            (planned.totalSamples === null ||
              segment.sampleEnd <= planned.totalSamples),
        ),
        "alignment exceeds planned utterance bounds",
        event,
      );
      next = {
        ...next,
        utteranceAlignments: {
          ...state.utteranceAlignments,
          [utteranceId]: {
            alignmentId: readId(
              event.payload.alignmentId,
              "alignmentId",
            ),
            precision,
            segments,
          },
        },
      };
      break;
    }
    case "audio.chunk_scheduled": {
      const utteranceId = requireEventUtterance(event);
      const planned = state.plannedUtterances[utteranceId];
      assertState(!!planned, "scheduled audio requires utterance", event);
      const previous = state.scheduledAudio[utteranceId];
      const chunkSequence = readNonNegativeInteger(
        event.payload.chunkSequence,
        "chunkSequence",
      );
      const sourceSampleRate = readPositiveInteger(
        event.payload.sourceSampleRate,
        "sourceSampleRate",
      );
      const sourceSampleStart = readNonNegativeInteger(
        event.payload.sourceSampleStart,
        "sourceSampleStart",
      );
      const sourceSampleCount = readPositiveInteger(
        event.payload.sourceSampleCount,
        "sourceSampleCount",
      );
      assertState(
        chunkSequence === (previous?.chunks.length ?? 0),
        "scheduled audio sequence must be contiguous",
        event,
      );
      assertState(
        sourceSampleStart === (previous?.contiguousEndSample ?? 0),
        "scheduled audio samples must be contiguous",
        event,
      );
      assertState(
        !previous || previous.sourceSampleRate === sourceSampleRate,
        "scheduled audio sample rate cannot change",
        event,
      );
      const contiguousEndSample = sourceSampleStart + sourceSampleCount;
      assertState(
        Number.isSafeInteger(contiguousEndSample) &&
          (planned.totalSamples === null ||
            contiguousEndSample <= planned.totalSamples),
        "scheduled audio exceeds planned utterance",
        event,
      );
      next = {
        ...next,
        scheduledAudio: {
          ...state.scheduledAudio,
          [utteranceId]: {
            sourceSampleRate,
            contiguousEndSample,
            chunks: [
              ...(previous?.chunks ?? []),
              {
                chunkSequence,
                sourceSampleRate,
                sourceSampleStart,
                sourceSampleCount,
                contentHash: readHash(
                  event.payload.contentHash,
                  "contentHash",
                ),
              },
            ],
          },
        },
      };
      break;
    }
    case "playback.started": {
      const utteranceId = requireEventUtterance(event);
      const generationId = requireEventGeneration(event);
      assertState(
        state.playback.status !== "playing",
        "playback start cannot replace active playback",
        event,
      );
      assertState(
        generationId === state.generation.currentId &&
          state.generation.status === "active",
        "playback must belong to active generation",
        event,
      );
      assertState(
        !!state.plannedUtterances[utteranceId],
        "playback requires planned utterance",
        event,
      );
      const ackChunk = requireScheduledAckChunk(state, event);
      assertState(
        readNonNegativeInteger(event.payload.ackSequence, "ackSequence") === 0,
        "playback start must use acknowledgment sequence zero",
        event,
      );
      next = {
        ...next,
        playback: {
          status: "playing",
          utteranceId,
          generationId,
          deviceEpoch: readNonNegativeInteger(
            event.payload.deviceEpoch,
            "deviceEpoch",
          ),
          startedAtSample: readNonNegativeInteger(
            event.payload.sourceSample,
            "sourceSample",
          ),
          highestAcknowledgedSample: 0,
          highestDeviceAcknowledgedSample: 0,
          lastAckSequence: 0,
          confidence: readPlaybackConfidence(event.payload.confidence),
          chunkSequence: ackChunk.chunkSequence,
          contentHash: ackChunk.contentHash,
        },
        floor: "assistant",
      };
      break;
    }
    case "playback.progress": {
      assertPlaybackIdentity(state, event);
      const ackChunk = requireScheduledAckChunk(state, event);
      const ackSequence = readNonNegativeInteger(
        event.payload.ackSequence,
        "ackSequence",
      );
      assertState(
        ackSequence === state.playback.lastAckSequence + 1,
        "playback acknowledgment sequence must be contiguous",
        event,
      );
      const highest = readNonNegativeInteger(
        event.payload.highestContiguousSample,
        "highestContiguousSample",
      );
      assertState(
        highest >= state.playback.highestAcknowledgedSample,
        "playback progress must not regress",
        event,
      );
      assertWithinPlannedLength(state, event, highest);
      const confidence = readPlaybackConfidence(event.payload.confidence);
      next = {
        ...next,
        playback: {
          ...state.playback,
          highestAcknowledgedSample: highest,
          highestDeviceAcknowledgedSample:
            confidence === "device_ack"
              ? Math.max(
                  state.playback.highestDeviceAcknowledgedSample,
                  highest,
                )
              : state.playback.highestDeviceAcknowledgedSample,
          lastAckSequence: ackSequence,
          confidence: playbackConfidenceAtSample(
            state.playback.highestAcknowledgedSample,
            state.playback.confidence,
            highest,
            confidence,
          ),
          chunkSequence: ackChunk.chunkSequence,
          contentHash: ackChunk.contentHash,
        },
      };
      break;
    }
    case "assistant_audio.heard_range": {
      const utteranceId = requireEventUtterance(event);
      const generationId = requireEventGeneration(event);
      const deviceEpoch = readNonNegativeInteger(
        event.payload.deviceEpoch,
        "deviceEpoch",
      );
      const highest = readNonNegativeInteger(
        event.payload.highestContiguousSample,
        "highestContiguousSample",
      );
      const scheduled = state.scheduledAudio[utteranceId];
      assertState(
        !!scheduled && highest <= scheduled.contiguousEndSample,
        "heard range exceeds scheduled audio",
        event,
      );
      const ackSequence = readNonNegativeInteger(
        event.payload.ackSequence,
        "ackSequence",
      );
      const previous = state.heardByUtterance[utteranceId];
      if (previous) {
        assertState(
          previous.generationId === generationId &&
            previous.deviceEpoch === deviceEpoch,
          "heard range identity changed",
          event,
        );
        assertState(
          highest >= previous.highestContiguousSample,
          "heard range must not regress",
          event,
        );
        assertState(
          ackSequence === previous.lastAckSequence + 1,
          "heard range acknowledgment sequence must be contiguous",
          event,
        );
      }
      assertWithinPlannedLength(state, event, highest);
      const confidence = readPlaybackConfidence(event.payload.confidence);
      next = {
        ...next,
        heardByUtterance: {
          ...state.heardByUtterance,
          [utteranceId]: {
            generationId,
            deviceEpoch,
            highestContiguousSample: highest,
            highestDeviceAcknowledgedSample:
              confidence === "device_ack"
                ? Math.max(
                    previous?.highestDeviceAcknowledgedSample ?? 0,
                    highest,
                  )
                : previous?.highestDeviceAcknowledgedSample ?? 0,
            acknowledgedAtMs: event.occurredAt,
            confidence: playbackConfidenceAtSample(
              previous?.highestContiguousSample ?? 0,
              previous?.confidence ?? "unknown",
              highest,
              confidence,
            ),
            lastAckSequence: readNonNegativeInteger(
              ackSequence,
              "ackSequence",
            ),
            stopped: previous?.stopped ?? false,
            stopReason: previous?.stopReason ?? null,
          },
        },
      };
      break;
    }
    case "playback.stopped": {
      assertPlaybackIdentity(state, event);
      const ackChunk = requireScheduledAckChunk(state, event);
      const ackSequence = readNonNegativeInteger(
        event.payload.ackSequence,
        "ackSequence",
      );
      assertState(
        ackSequence === state.playback.lastAckSequence + 1,
        "final playback acknowledgment sequence must be contiguous",
        event,
      );
      const highest = readNonNegativeInteger(
        event.payload.highestContiguousSample,
        "highestContiguousSample",
      );
      assertState(
        highest >= state.playback.highestAcknowledgedSample,
        "final playback progress must not regress",
        event,
      );
      assertWithinPlannedLength(state, event, highest);
      const confidence = readPlaybackConfidence(event.payload.confidence);
      const previousHeard = event.utteranceId
        ? state.heardByUtterance[event.utteranceId]
        : undefined;
      next = {
        ...next,
        playback: {
          ...state.playback,
          status: "stopped",
          highestAcknowledgedSample: highest,
          highestDeviceAcknowledgedSample:
            confidence === "device_ack"
              ? Math.max(
                  state.playback.highestDeviceAcknowledgedSample,
                  highest,
                )
              : state.playback.highestDeviceAcknowledgedSample,
          lastAckSequence: ackSequence,
          confidence: playbackConfidenceAtSample(
            state.playback.highestAcknowledgedSample,
            state.playback.confidence,
            highest,
            confidence,
          ),
          chunkSequence: ackChunk.chunkSequence,
          contentHash: ackChunk.contentHash,
        },
        heardByUtterance: {
          ...state.heardByUtterance,
          ...(event.utteranceId
            ? {
                [event.utteranceId]: {
                  generationId: requireEventGeneration(event),
                  deviceEpoch: readNonNegativeInteger(
                    event.payload.deviceEpoch,
                    "deviceEpoch",
                  ),
                  highestContiguousSample: highest,
                  highestDeviceAcknowledgedSample:
                    confidence === "device_ack"
                      ? Math.max(
                          previousHeard?.highestDeviceAcknowledgedSample ?? 0,
                          highest,
                        )
                      : previousHeard?.highestDeviceAcknowledgedSample ?? 0,
                  acknowledgedAtMs: event.occurredAt,
                  confidence: playbackConfidenceAtSample(
                    previousHeard?.highestContiguousSample ?? 0,
                    previousHeard?.confidence ?? "unknown",
                    highest,
                    confidence,
                  ),
                  lastAckSequence: ackSequence,
                  stopped: true,
                  stopReason: readBoundedReason(
                    event.payload.reason,
                    "stopReason",
                  ),
                },
              }
            : {}),
        },
        floor: state.speechCandidate ? "user" : "none",
      };
      break;
    }
    case "conversation.assistant_prefix_committed":
    case "conversation.assistant_unheard_recorded": {
      const utteranceId = requireEventUtterance(event);
      const planned = state.plannedUtterances[utteranceId];
      assertState(!!planned, "history repair requires utterance", event);
      const alignment = state.utteranceAlignments[utteranceId];
      const heard = state.heardByUtterance[utteranceId];
      assertState(
        !!alignment && !!heard && heard.stopped,
        "history repair requires stopped heard state and alignment",
        event,
      );
      const heardTextEnd = readNonNegativeInteger(
        event.payload.heardTextEnd,
        "heardTextEnd",
      );
      assertState(
        heardTextEnd <= planned.textLength,
        "heard text exceeds utterance",
        event,
      );
      const highestContiguousSample = readNonNegativeInteger(
        event.payload.highestContiguousSample,
        "highestContiguousSample",
      );
      const confirmedThroughSample = readNonNegativeInteger(
        event.payload.confirmedThroughSample,
        "confirmedThroughSample",
      );
      const confidence = readPlaybackConfidence(event.payload.confidence);
      assertState(
        highestContiguousSample === heard.highestContiguousSample &&
          confirmedThroughSample ===
            heard.highestDeviceAcknowledgedSample &&
          confidence === heard.confidence &&
          heardTextEnd ===
            projectedHeardTextEnd(planned, alignment, heard),
        "history repair does not match authoritative heard state",
        event,
      );
      assertState(
        (heardTextEnd > 0) ===
          (event.payload.prefixRef !== undefined) &&
          (heardTextEnd < planned.textLength) ===
            (event.payload.unheardRef !== undefined),
        "history repair references do not match heard boundary",
        event,
      );
      next = {
        ...next,
        assistantHistory: {
          ...state.assistantHistory,
          [utteranceId]: {
            turnId: planned.turnId,
            generationId: planned.generationId,
            utteranceId,
            sourceTextRef: planned.textRef,
            sourceTextHash: planned.textHash,
            textLength: planned.textLength,
            heardTextEnd,
            heardPrefixRef:
              event.payload.prefixRef === undefined
                ? null
                : readId(event.payload.prefixRef, "prefixRef"),
            unheardRef:
              event.payload.unheardRef === undefined
                ? null
                : readId(event.payload.unheardRef, "unheardRef"),
            highestContiguousSample,
            confirmedThroughSample,
            confidence,
            status:
              heardTextEnd === planned.textLength
                ? "heard"
                : heardTextEnd === 0
                  ? "unheard"
                  : "interrupted",
            reason: readBoundedReason(
              event.payload.reason,
              "historyReason",
            ),
          },
        },
      };
      break;
    }
    case "invariant.violated":
      next = {
        ...next,
        invariantViolationCount: state.invariantViolationCount + 1,
      };
      break;
  }

  return next;
}

export function replaySessionEvents(
  sessionId: string,
  events: Iterable<StoredSessionEvent>,
): SessionProjection {
  let state = initialSessionProjection(sessionId);
  for (const event of events) state = projectSessionEvent(state, event);
  return state;
}

function assertEnvelopeContinuity(
  state: SessionProjection,
  event: StoredSessionEvent,
): void {
  assertState(
    event.sessionId === state.sessionId,
    "event belongs to another session",
    event,
  );
  assertState(
    event.sessionOffset === state.lastOffset + 1,
    "event offset is not contiguous",
    event,
  );
  assertState(
    event.monotonicMs >= state.lastMonotonicMs,
    "event monotonic time regressed",
    event,
  );
}

function assertTurn(
  state: SessionProjection,
  event: StoredSessionEvent,
): void {
  assertState(
    !!event.turnId && event.turnId === state.turn.activeTurnId,
    "event does not match active turn",
    event,
  );
}

function assertPlaybackIdentity(
  state: SessionProjection,
  event: StoredSessionEvent,
): void {
  assertState(
    state.playback.status === "playing",
    "playback acknowledgment requires active playback",
    event,
  );
  assertState(
    event.utteranceId === state.playback.utteranceId &&
      event.generationId === state.playback.generationId &&
      event.payload.deviceEpoch === state.playback.deviceEpoch,
    "playback acknowledgment identity mismatch",
    event,
  );
}

function assertWithinPlannedLength(
  state: SessionProjection,
  event: StoredSessionEvent,
  highestSample: number,
): void {
  const utteranceId = requireEventUtterance(event);
  const totalSamples = state.plannedUtterances[utteranceId]?.totalSamples;
  if (totalSamples !== null && totalSamples !== undefined) {
    assertState(
      highestSample <= totalSamples,
      "playback/heard progress exceeds utterance length",
      event,
    );
  }
}

function clearedPlayback(status: "idle" | "stopped") {
  return {
    status,
    utteranceId: null,
    generationId: null,
    deviceEpoch: null,
    startedAtSample: null,
    highestAcknowledgedSample: 0,
    highestDeviceAcknowledgedSample: 0,
    lastAckSequence: -1,
    confidence: "unknown",
    chunkSequence: null,
    contentHash: null,
  } as const;
}

function requireScheduledAckChunk(
  state: SessionProjection,
  event: StoredSessionEvent,
) {
  const utteranceId = requireEventUtterance(event);
  const schedule = state.scheduledAudio[utteranceId];
  const chunkSequence = readNonNegativeInteger(
    event.payload.chunkSequence,
    "chunkSequence",
  );
  const chunk = schedule?.chunks[chunkSequence];
  assertState(!!chunk, "playback acknowledgment requires scheduled chunk", event);
  assertState(
    readHash(event.payload.contentHash, "contentHash") === chunk.contentHash,
    "playback acknowledgment content hash mismatch",
    event,
  );
  return chunk;
}

function requireEventTurn(event: StoredSessionEvent): string {
  return readId(event.turnId, "turnId");
}

function requireEventGeneration(event: StoredSessionEvent): number {
  return readNonNegativeInteger(event.generationId, "generationId");
}

function requireEventUtterance(event: StoredSessionEvent): string {
  return readId(event.utteranceId, "utteranceId");
}

function readPrivacyMode(value: unknown, field: string): PrivacyMode {
  if (value !== "muted" && value !== "local_monitor" && value !== "engaged") {
    throw new SessionProjectionError(`Invalid ${field} privacy mode`);
  }
  return value;
}

function readFloor(value: unknown): SessionProjection["floor"] {
  if (
    value !== "none" &&
    value !== "user" &&
    value !== "assistant" &&
    value !== "shared" &&
    value !== "action_wait"
  ) {
    throw new SessionProjectionError("Invalid floor owner");
  }
  return value;
}

function readId(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
  ) {
    throw new SessionProjectionError(`Invalid ${field}`);
  }
  return value;
}

function readOptionalId(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : readId(value, field);
}

function readHash(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new SessionProjectionError(`Invalid ${field}`);
  }
  return value;
}

function readNonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new SessionProjectionError(`Invalid ${field}`);
  }
  return value as number;
}

function readPositiveInteger(value: unknown, field: string): number {
  const parsed = readNonNegativeInteger(value, field);
  if (parsed === 0) {
    throw new SessionProjectionError(`Invalid ${field}`);
  }
  return parsed;
}

function readProbability(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  ) {
    throw new SessionProjectionError(`Invalid ${field}`);
  }
  return value;
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new SessionProjectionError(`Invalid ${field}`);
  }
  return value;
}

function readTurnIntentClassification(
  value: unknown,
): NonNullable<SessionProjection["turn"]["intent"]["classification"]> {
  if (
    value !== "conversation" &&
    value !== "control" &&
    value !== "backchannel" &&
    value !== "ignore"
  ) {
    throw new SessionProjectionError("Invalid turn intent classification");
  }
  return value;
}

function readActionPermission(
  value: unknown,
): SessionProjection["turn"]["intent"]["actionPermission"] {
  if (value !== "forbidden" && value !== "candidate_only") {
    throw new SessionProjectionError("Invalid turn action permission");
  }
  return value;
}

function readControl(value: unknown): "mute" | "stop" {
  if (value !== "mute" && value !== "stop") {
    throw new SessionProjectionError("Invalid turn control");
  }
  return value;
}

function nextGenerationAfterRecovery(current: number): number {
  if (
    !Number.isSafeInteger(current) ||
    current < 0 ||
    current >= Number.MAX_SAFE_INTEGER
  ) {
    throw new SessionProjectionError(
      "session recovery cannot advance generation",
    );
  }
  return current + 1;
}

function recoveredProviderRequests(
  requests: SessionProjection["providerRequests"],
): SessionProjection["providerRequests"] {
  return Object.fromEntries(
    Object.entries(requests).map(([requestId, request]) => [
      requestId,
      request.status === "requested" ||
      request.status === "streaming"
        ? {
            ...request,
            status: "canceled" as const,
            failureCategory: "process_restarted",
          }
        : request,
    ]),
  );
}

function readInterruptionMode(
  value: unknown,
): "stop" | "correction" | "take_floor" {
  if (
    value !== "stop" &&
    value !== "correction" &&
    value !== "take_floor"
  ) {
    throw new SessionProjectionError("Invalid interruption mode");
  }
  return value;
}

function readProviderRouteKind(
  value: unknown,
): "asr" | "model" | "tts" {
  if (value !== "asr" && value !== "model" && value !== "tts") {
    throw new SessionProjectionError("Invalid provider route kind");
  }
  return value;
}

function readProviderOutputKind(
  value: unknown,
): "asr_revision" | "model_delta" | "model_final" | "tts_audio" {
  if (
    value !== "asr_revision" &&
    value !== "model_delta" &&
    value !== "model_final" &&
    value !== "tts_audio"
  ) {
    throw new SessionProjectionError("Invalid provider output kind");
  }
  return value;
}

function providerOutputMatches(
  kind: "asr" | "model" | "tts",
  outputKind:
    | "asr_revision"
    | "model_delta"
    | "model_final"
    | "tts_audio",
): boolean {
  if (kind === "asr") return outputKind === "asr_revision";
  if (kind === "model") {
    return outputKind === "model_delta" || outputKind === "model_final";
  }
  return outputKind === "tts_audio";
}

function readProviderLocality(value: unknown): "local" | "cloud" {
  if (value !== "local" && value !== "cloud") {
    throw new SessionProjectionError("Invalid provider locality");
  }
  return value;
}

function readPlaybackConfidence(
  value: unknown,
): "device_ack" | "scheduler_estimate" | "unknown" {
  if (
    value !== "device_ack" &&
    value !== "scheduler_estimate" &&
    value !== "unknown"
  ) {
    throw new SessionProjectionError(
      "Invalid playback acknowledgment confidence",
    );
  }
  return value;
}

function playbackConfidenceAtSample(
  priorSample: number,
  priorConfidence: "device_ack" | "scheduler_estimate" | "unknown",
  nextSample: number,
  nextConfidence: "device_ack" | "scheduler_estimate" | "unknown",
): "device_ack" | "scheduler_estimate" | "unknown" {
  if (nextSample > priorSample) return nextConfidence;
  const rank = {
    unknown: 0,
    scheduler_estimate: 1,
    device_ack: 2,
  } as const;
  return rank[nextConfidence] > rank[priorConfidence]
    ? nextConfidence
    : priorConfidence;
}

function readAlignmentPrecision(
  value: unknown,
): "exact" | "coarse" | "unknown" {
  if (value !== "exact" && value !== "coarse" && value !== "unknown") {
    throw new SessionProjectionError("Invalid TTS alignment precision");
  }
  return value;
}

function readAlignmentSegments(
  value: unknown,
): Array<{
  textStart: number;
  textEnd: number;
  sampleStart: number;
  sampleEnd: number;
}> {
  if (!Array.isArray(value) || value.length > 512) {
    throw new SessionProjectionError("Invalid TTS alignment segments");
  }
  let priorTextEnd = 0;
  let priorSampleEnd = 0;
  return value.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new SessionProjectionError("Invalid TTS alignment segment");
    }
    const segment = raw as Record<string, unknown>;
    const parsed = {
      textStart: readNonNegativeInteger(segment.textStart, "textStart"),
      textEnd: readPositiveInteger(segment.textEnd, "textEnd"),
      sampleStart: readNonNegativeInteger(
        segment.sampleStart,
        "sampleStart",
      ),
      sampleEnd: readPositiveInteger(segment.sampleEnd, "sampleEnd"),
    };
    if (
      parsed.textStart < priorTextEnd ||
      parsed.sampleStart < priorSampleEnd ||
      parsed.textEnd <= parsed.textStart ||
      parsed.sampleEnd <= parsed.sampleStart
    ) {
      throw new SessionProjectionError("Invalid TTS alignment ordering");
    }
    priorTextEnd = parsed.textEnd;
    priorSampleEnd = parsed.sampleEnd;
    return parsed;
  });
}

function projectedHeardTextEnd(
  planned: SessionProjection["plannedUtterances"][string],
  alignment: SessionProjection["utteranceAlignments"][string],
  heard: SessionProjection["heardByUtterance"][string],
): number {
  const confirmed = Math.min(
    heard.highestDeviceAcknowledgedSample,
    planned.totalSamples ?? heard.highestDeviceAcknowledgedSample,
  );
  if (
    alignment.precision === "unknown" ||
    alignment.segments.length === 0
  ) {
    return heard.stopped &&
      heard.confidence === "device_ack" &&
      planned.totalSamples !== null &&
      confirmed === planned.totalSamples
      ? planned.textLength
      : 0;
  }
  let textEnd = 0;
  for (const segment of alignment.segments) {
    if (segment.sampleEnd > confirmed) break;
    textEnd = segment.textEnd;
  }
  return Math.min(textEnd, planned.textLength);
}

function readBoundedReason(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 256
  ) {
    throw new SessionProjectionError(`Invalid ${field}`);
  }
  return value;
}

function assertState(
  condition: boolean,
  message: string,
  event: StoredSessionEvent,
): asserts condition {
  if (!condition) throw new SessionProjectionError(message, event.eventId);
}
