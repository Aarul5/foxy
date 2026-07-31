import {
  validateSessionCommand,
  type ProviderRouteKind,
  type ProviderRoutePin,
  type SessionCommand,
} from "./commands";
import type { SessionEventProposal } from "./events";
import type { SessionProjection } from "./state";
import { calculateHeardTextEnd } from "./heard-state";

export type SessionEffectProposal =
  | { kind: "device.start_capture" }
  | { kind: "device.stop_capture"; reason: string }
  | { kind: "speaker.resume"; generationId: number }
  | { kind: "speaker.flush"; generationId: number; reason: string }
  | { kind: "generation.abort"; generationId: number; reason: string }
  | {
      kind: "provider.asr.start";
      requestId: string;
      candidateId: string;
      routeId: string;
      providerId: string;
      inputRef: string;
    }
  | {
      kind: "provider.model.start";
      requestId: string;
      turnId: string;
      generationId: number;
      routeId: string;
      providerId: string;
      contextRef: string;
    }
  | {
      kind: "provider.tts.start";
      requestId: string;
      turnId: string;
      generationId: number;
      utteranceId: string;
      routeId: string;
      providerId: string;
      textRef: string;
    };

export interface SessionDecision {
  accepted: boolean;
  reason?: string;
  events: SessionEventProposal[];
  effects: SessionEffectProposal[];
}

export function decideSessionCommand(
  state: SessionProjection,
  command: SessionCommand,
): SessionDecision {
  validateSessionCommand(command);
  if (command.sessionId !== state.sessionId) {
    return reject("session_mismatch");
  }
  if (
    command.expectedOffset !== undefined &&
    command.expectedOffset !== state.lastOffset
  ) {
    return reject("stale_offset");
  }
  if (
    command.observedGenerationId !== undefined &&
    command.observedGenerationId !== state.generation.currentId
  ) {
    return reject("stale_generation");
  }

  const common = {
    causationId: command.commandId,
    correlationId: command.traceId,
  };
  const event = (
    proposal: Omit<SessionEventProposal, "causationId" | "correlationId">,
  ): SessionEventProposal => ({ ...proposal, ...common });

  switch (command.kind) {
    case "session.open":
      if (state.lifecycle !== "new" && state.lifecycle !== "closed") {
        return reject("session_already_open");
      }
      return accept(
        [
          event({
            kind: "session.opened",
            actor: "session",
            privacyClass: "metadata",
            payload: {
              privacyMode: command.payload.privacyMode,
              listeningMode: "continuous",
              ...(command.payload.policySnapshotId
                ? { policySnapshotId: command.payload.policySnapshotId }
                : {}),
            },
          }),
        ],
        command.payload.privacyMode === "engaged"
          ? [{ kind: "device.start_capture" }]
          : [],
      );

    case "session.close":
      if (state.lifecycle !== "open" && state.lifecycle !== "recovering") {
        return reject("session_not_open");
      }
      return accept(
        [
          event({
            kind: "session.close_requested",
            actor: "session",
            privacyClass: "metadata",
            payload: { reason: command.payload.reason },
          }),
        ],
        [
          ...(state.playback.status === "playing" ||
          state.generation.status === "active"
            ? ([
                {
                  kind: "speaker.flush",
                  generationId: state.generation.currentId,
                  reason: "session_close",
                },
              ] as SessionEffectProposal[])
            : []),
          { kind: "device.stop_capture", reason: "session_close" },
        ],
      );

    case "session.closed":
      if (state.lifecycle !== "closing") {
        return reject("session_not_closing");
      }
      return accept(
        [
          event({
            kind: "session.closed",
            actor: command.actor,
            privacyClass: "metadata",
            payload: { reason: command.payload.reason },
          }),
        ],
        [],
      );

    case "session.recover":
      if (
        state.lifecycle !== "open" &&
        state.lifecycle !== "closing" &&
        state.lifecycle !== "recovering" &&
        state.lifecycle !== "faulted"
      ) {
        return reject("session_not_recoverable");
      }
      return accept(
        [
          event({
            kind: "session.recovered",
            actor: "recovery",
            privacyClass: "metadata",
            payload: {
              reason: command.payload.reason,
              previousLifecycle: state.lifecycle,
              previousPrivacyMode: state.privacyMode,
              previousGenerationId:
                state.generation.currentId,
            },
          }),
        ],
        [],
      );

    case "privacy.set":
      if (state.lifecycle !== "open") return reject("session_not_open");
      if (command.payload.mode === state.privacyMode) return accept([], []);
      return accept(
        [
          event({
            kind: "privacy.mode_changed",
            actor: command.actor,
            privacyClass: "metadata",
            payload: {
              mode: command.payload.mode,
              previousMode: state.privacyMode,
              reason: command.payload.reason,
            },
          }),
        ],
        command.payload.mode === "muted"
          ? [{ kind: "device.stop_capture", reason: "privacy_muted" }]
          : state.capture === "stopped"
            ? [{ kind: "device.start_capture" }]
            : [],
      );

    case "capture.started":
      if (state.lifecycle !== "open") return reject("session_not_open");
      if (state.privacyMode === "muted") return reject("privacy_muted");
      if (state.capture === "live") return accept([], []);
      return accept(
        [
          event({
            kind: "media.capture_started",
            actor: command.actor,
            privacyClass: "metadata",
            payload: command.payload,
          }),
        ],
        [],
      );

    case "capture.stopped":
      if (state.capture === "stopped") return accept([], []);
      return accept(
        [
          event({
            kind: "media.capture_stopped",
            actor: command.actor,
            privacyClass: "metadata",
            payload: command.payload,
          }),
        ],
        [],
      );

    case "speech.candidate.start":
      if (state.lifecycle !== "open" || state.capture !== "live") {
        return reject("capture_not_live");
      }
      if (command.payload.echoRisk === "high") {
        return accept(
          [
            event({
              kind: "interruption.false_positive",
              actor: "turn_detector",
              privacyClass: "metadata",
              payload: {
                candidateId: command.payload.candidateId,
                reason: "high_echo_risk",
              },
            }),
          ],
          [],
        );
      }
      return accept(
        [
          event({
            kind: "speech.candidate_started",
            actor: command.actor,
            privacyClass: "metadata",
            payload: command.payload,
          }),
          ...(state.playback.status === "playing"
            ? [
                event({
                  kind: "interruption.candidate",
                  actor: "turn_detector",
                  privacyClass: "metadata",
                  generationId: state.generation.currentId,
                  payload: {
                    candidateId: command.payload.candidateId,
                    reversible: true,
                  },
                }),
              ]
            : []),
        ],
        [],
      );

    case "speech.candidate.end":
      if (
        !state.speechCandidate ||
        state.speechCandidate.candidateId !== command.payload.candidateId
      ) {
        return reject("speech_candidate_mismatch");
      }
      return accept(
        [
          event({
            kind: "speech.candidate_ended",
            actor: command.actor,
            privacyClass: "metadata",
            payload: command.payload,
          }),
        ],
        [],
      );

    case "endpoint.candidate":
      if (!state.speechCandidate) return reject("no_speech_candidate");
      return accept(
        [
          event({
            kind: "endpoint.candidate",
            actor: command.actor,
            privacyClass: "metadata",
            payload: command.payload,
          }),
        ],
        [],
      );

    case "endpoint.revoke":
      if (
        !state.endpointCandidate ||
        state.endpointCandidate.candidateId !== command.payload.candidateId
      ) {
        return reject("endpoint_candidate_mismatch");
      }
      return accept(
        [
          event({
            kind: "endpoint.revoked",
            actor: command.actor,
            privacyClass: "metadata",
            payload: command.payload,
          }),
        ],
        [],
      );

    case "endpoint.commit":
      if (
        state.endpointCandidate &&
        state.endpointCandidate.candidateId !== command.payload.candidateId
      ) {
        return reject("endpoint_candidate_mismatch");
      }
      if (
        state.turn.activeTurnId &&
        state.turn.phase !== "completed" &&
        state.turn.phase !== "canceled"
      ) {
        return reject("turn_already_active");
      }
      return accept(
        [
          event({
            kind: "endpoint.committed",
            actor: command.actor,
            privacyClass: "metadata",
            payload: {
              candidateId: command.payload.candidateId,
              transcriptRevisionId: command.payload.transcriptRevisionId,
            },
          }),
          event({
            kind: "turn.opened",
            actor: "session",
            privacyClass: "metadata",
            turnId: command.payload.turnId,
            payload: {
              sourceCandidateId: command.payload.candidateId,
            },
          }),
          event({
            kind: "turn.user_committed",
            actor: "session",
            privacyClass: "content_ref",
            turnId: command.payload.turnId,
            payload: {
              transcriptRevisionId: command.payload.transcriptRevisionId,
              contentRef: command.payload.contentRef,
            },
          }),
        ],
        [],
      );

    case "overlap.classify": {
      if (
        !state.speechCandidate ||
        state.speechCandidate.candidateId !== command.payload.candidateId
      ) {
        return reject("speech_candidate_mismatch");
      }
      const overlapPayload = {
        candidateId: command.payload.candidateId,
        reason: command.payload.reason,
        ...(command.payload.confidence !== undefined
          ? { confidence: command.payload.confidence }
          : {}),
        ...(command.payload.mode
          ? { mode: command.payload.mode }
          : {}),
        ...(command.payload.evidenceVersion
          ? { evidenceVersion: command.payload.evidenceVersion }
          : {}),
      };
      if (command.payload.classification === "uncertain") {
        if (state.playback.status !== "playing") {
          return reject("no_interruptible_playback");
        }
        return accept(
          [
            event({
              kind: "interruption.uncertain",
              actor: command.actor,
              privacyClass: "metadata",
              generationId: state.generation.currentId,
              payload: overlapPayload,
            }),
          ],
          [],
        );
      }
      if (command.payload.classification === "backchannel") {
        return accept(
          [
            event({
              kind: "interruption.backchannel",
              actor: command.actor,
              privacyClass: "metadata",
              generationId: state.generation.currentId,
              payload: overlapPayload,
            }),
          ],
          state.playback.status === "playing"
            ? [
                {
                  kind: "speaker.resume",
                  generationId: state.generation.currentId,
                },
              ]
            : [],
        );
      }
      if (command.payload.classification === "noise") {
        return accept(
          [
            event({
              kind: "interruption.false_positive",
              actor: command.actor,
              privacyClass: "metadata",
              generationId: state.generation.currentId,
              payload: overlapPayload,
            }),
          ],
          state.playback.status === "playing"
            ? [
                {
                  kind: "speaker.resume",
                  generationId: state.generation.currentId,
                },
              ]
            : [],
        );
      }
      // An authoritative generation can be interrupted before the renderer's
      // first playback acknowledgement arrives. Requiring playback=playing
      // here created a dead zone where the user was audibly hearing queued
      // compatibility audio but V3 refused to cancel its active generation.
      if (state.generation.status !== "active") {
        return reject("no_interruptible_generation");
      }
      const canceledGenerationId = state.generation.currentId;
      return accept(
        [
          event({
            kind: "interruption.confirmed",
            actor: command.actor,
            privacyClass: "metadata",
            generationId: canceledGenerationId,
            payload: overlapPayload,
          }),
          event({
            kind: "generation.cancel_requested",
            actor: "session",
            privacyClass: "metadata",
            generationId: canceledGenerationId,
            payload: {
              reason: "confirmed_interruption",
              nextGenerationId: canceledGenerationId + 1,
            },
          }),
          ...(state.turn.activeTurnId
            ? [
                event({
                  kind: "turn.canceled",
                  actor: "session",
                  privacyClass: "metadata",
                  turnId: state.turn.activeTurnId,
                  payload: { reason: "confirmed_interruption" },
                }),
              ]
            : []),
        ],
        [
          {
            kind: "speaker.flush",
            generationId: canceledGenerationId,
            reason: "confirmed_interruption",
          },
          {
            kind: "generation.abort",
            generationId: canceledGenerationId,
            reason: "confirmed_interruption",
          },
        ],
      );
    }

    case "intent.adjudicate": {
      if (
        state.turn.activeTurnId !== command.payload.turnId ||
        state.turn.phase !== "committed" ||
        state.turn.intent.status !== "pending"
      ) {
        return reject("turn_not_pending_adjudication");
      }
      if (
        command.payload.actionPermission === "candidate_only" &&
        (command.payload.classification !== "conversation" ||
          command.payload.explicitCommand !== true ||
          command.payload.confidence < 0.75)
      ) {
        return reject("unsafe_action_permission");
      }
      const terminal =
        command.payload.classification !== "conversation";
      return accept(
        [
          event({
            kind: "intent.adjudicated",
            actor: command.actor,
            privacyClass: "metadata",
            turnId: command.payload.turnId,
            payload: command.payload,
          }),
          ...(terminal
            ? [
                event({
                  kind: "turn.completed",
                  actor: "session",
                  privacyClass: "metadata",
                  turnId: command.payload.turnId,
                  payload: {
                    reason: `intent_${command.payload.classification}`,
                  },
                }),
              ]
            : []),
        ],
        command.payload.classification === "control" &&
          command.payload.control === "mute"
          ? [{ kind: "device.stop_capture", reason: "spoken_mute_control" }]
          : [],
      );
    }

    case "asr.start": {
      if (
        !state.speechCandidate ||
        state.speechCandidate.candidateId !== command.payload.candidateId
      ) {
        return reject("speech_candidate_mismatch");
      }
      if (
        state.providerRequests[command.payload.requestId] ||
        providerRouteConflicts(state, command.payload.route)
      ) {
        return reject("provider_identity_conflict");
      }
      return accept(
        [
          event({
            kind: "provider.route_pinned",
            actor: "session",
            privacyClass: "metadata",
            payload: { ...command.payload.route },
          }),
          event({
            kind: "provider.effect_requested",
            actor: "session",
            privacyClass: "content_ref",
            payload: {
              requestId: command.payload.requestId,
              routeId: command.payload.route.routeId,
              kind: "asr",
              candidateId: command.payload.candidateId,
              inputRef: command.payload.inputRef,
            },
          }),
        ],
        [
          {
            kind: "provider.asr.start",
            requestId: command.payload.requestId,
            candidateId: command.payload.candidateId,
            routeId: command.payload.route.routeId,
            providerId: command.payload.route.providerId,
            inputRef: command.payload.inputRef,
          },
        ],
      );
    }

    case "generation.start": {
      if (
        state.turn.activeTurnId !== command.payload.turnId ||
        state.turn.phase !== "committed" ||
        state.turn.intent.status !== "adjudicated" ||
        state.turn.intent.classification !== "conversation"
      ) {
        return reject("turn_not_adjudicated_for_conversation");
      }
      if (state.generation.status === "active") {
        return reject("generation_already_active");
      }
      if (
        state.providerRequests[command.payload.requestId] ||
        providerRouteConflicts(state, command.payload.route)
      ) {
        return reject("provider_identity_conflict");
      }
      const reservedAfterCancel =
        state.generation.status === "idle" &&
        state.generation.lastCanceledId === state.generation.currentId - 1;
      const generationId = reservedAfterCancel
        ? state.generation.currentId
        : state.lastOffset === 0
          ? 0
          : state.generation.currentId +
            (state.generation.status === "idle" &&
            state.generation.lastCanceledId === null
              ? 0
              : 1);
      return accept(
        [
          event({
            kind: "provider.route_pinned",
            actor: "session",
            privacyClass: "metadata",
            turnId: command.payload.turnId,
            generationId,
            payload: { ...command.payload.route },
          }),
          event({
            kind: "generation.started",
            actor: "session",
            privacyClass: "metadata",
            turnId: command.payload.turnId,
            generationId,
            payload: {},
          }),
          event({
            kind: "provider.effect_requested",
            actor: "session",
            privacyClass: "content_ref",
            turnId: command.payload.turnId,
            generationId,
            payload: {
              requestId: command.payload.requestId,
              routeId: command.payload.route.routeId,
              kind: "model",
              contextRef: command.payload.contextRef,
            },
          }),
        ],
        [
          {
            kind: "provider.model.start",
            requestId: command.payload.requestId,
            turnId: command.payload.turnId,
            generationId,
            routeId: command.payload.route.routeId,
            providerId: command.payload.route.providerId,
            contextRef: command.payload.contextRef,
          },
        ],
      );
    }

    case "generation.cancel": {
      if (
        state.generation.status !== "active" ||
        state.generation.currentId !== command.payload.generationId
      ) {
        return reject("stale_generation");
      }
      return accept(
        [
          event({
            kind: "generation.cancel_requested",
            actor: command.actor,
            privacyClass: "metadata",
            turnId: state.turn.activeTurnId ?? undefined,
            generationId: command.payload.generationId,
            payload: {
              reason: command.payload.reason,
              nextGenerationId: command.payload.generationId + 1,
            },
          }),
          ...(state.turn.activeTurnId
            ? [
                event({
                  kind: "turn.canceled",
                  actor: "session",
                  privacyClass: "metadata",
                  turnId: state.turn.activeTurnId,
                  payload: { reason: command.payload.reason },
                }),
              ]
            : []),
        ],
        [
          {
            kind: "generation.abort",
            generationId: command.payload.generationId,
            reason: command.payload.reason,
          },
        ],
      );
    }

    case "utterance.plan":
      if (
        state.generation.status !== "active" ||
        command.payload.generationId !== state.generation.currentId ||
        command.payload.turnId !== state.turn.activeTurnId
      ) {
        return reject("stale_generation");
      }
      if (
        state.providerRequests[command.payload.requestId] ||
        providerRouteConflicts(state, command.payload.route)
      ) {
        return reject("provider_identity_conflict");
      }
      if (
        !Object.values(state.providerRequests).some(
          (request) =>
            request.kind === "model" &&
            request.generationId === command.payload.generationId &&
            (request.status === "streaming" ||
              request.status === "completed"),
        )
      ) {
        return reject("model_output_unavailable");
      }
      return accept(
        [
          event({
            kind: "provider.route_pinned",
            actor: "session",
            privacyClass: "metadata",
            turnId: command.payload.turnId,
            generationId: command.payload.generationId,
            payload: { ...command.payload.route },
          }),
          event({
            kind: "utterance.planned",
            actor: command.actor,
            privacyClass: "content_ref",
            turnId: command.payload.turnId,
            generationId: command.payload.generationId,
            utteranceId: command.payload.utteranceId,
            payload: {
              textRef: command.payload.textRef,
              textHash: command.payload.textHash,
              textLength: command.payload.textLength,
              ...(command.payload.totalSamples !== undefined
                ? { totalSamples: command.payload.totalSamples }
                : {}),
            },
          }),
          event({
            kind: "provider.effect_requested",
            actor: "session",
            privacyClass: "content_ref",
            turnId: command.payload.turnId,
            generationId: command.payload.generationId,
            utteranceId: command.payload.utteranceId,
            payload: {
              requestId: command.payload.requestId,
              routeId: command.payload.route.routeId,
              kind: "tts",
              textRef: command.payload.textRef,
            },
          }),
        ],
        [
          {
            kind: "provider.tts.start",
            requestId: command.payload.requestId,
            turnId: command.payload.turnId,
            generationId: command.payload.generationId,
            utteranceId: command.payload.utteranceId,
            routeId: command.payload.route.routeId,
            providerId: command.payload.route.providerId,
            textRef: command.payload.textRef,
          },
        ],
      );

    case "utterance.align": {
      const planned = state.plannedUtterances[command.payload.utteranceId];
      if (
        !planned ||
        planned.generationId !== command.payload.generationId ||
        command.payload.generationId !== state.generation.currentId
      ) {
        return reject("utterance_not_planned");
      }
      if (state.utteranceAlignments[command.payload.utteranceId]) {
        return reject("utterance_alignment_exists");
      }
      if (
        command.payload.segments.some(
          (segment) =>
            segment.textEnd > planned.textLength ||
            (planned.totalSamples !== null &&
              segment.sampleEnd > planned.totalSamples),
        )
      ) {
        return reject("utterance_alignment_out_of_bounds");
      }
      return accept(
        [
          event({
            kind: "utterance.aligned",
            actor: command.actor,
            privacyClass: "metadata",
            turnId: planned.turnId,
            generationId: planned.generationId,
            utteranceId: command.payload.utteranceId,
            payload: command.payload,
          }),
        ],
        [],
      );
    }

    case "audio.schedule": {
      const planned = state.plannedUtterances[command.payload.utteranceId];
      const previous = state.scheduledAudio[command.payload.utteranceId];
      if (
        command.actor !== "tts" ||
        !planned ||
        !state.utteranceAlignments[command.payload.utteranceId] ||
        planned.generationId !== command.payload.generationId ||
        command.payload.generationId !== state.generation.currentId ||
        state.generation.status !== "active"
      ) {
        return reject("scheduled_audio_not_authorized");
      }
      if (
        command.payload.chunkSequence !==
          (previous?.chunks.length ?? 0) ||
        command.payload.sourceSampleStart !==
          (previous?.contiguousEndSample ?? 0) ||
        (previous &&
          previous.sourceSampleRate !==
            command.payload.sourceSampleRate)
      ) {
        return reject("scheduled_audio_not_contiguous");
      }
      const end =
        command.payload.sourceSampleStart +
        command.payload.sourceSampleCount;
      if (
        !Number.isSafeInteger(end) ||
        (planned.totalSamples !== null && end > planned.totalSamples)
      ) {
        return reject("scheduled_audio_out_of_bounds");
      }
      return accept(
        [
          event({
            kind: "audio.chunk_scheduled",
            actor: "tts",
            privacyClass: "metadata",
            turnId: planned.turnId,
            generationId: planned.generationId,
            utteranceId: command.payload.utteranceId,
            payload: command.payload,
          }),
        ],
        [],
      );
    }

    case "provider.output": {
      const request = state.providerRequests[command.payload.requestId];
      if (!request || request.routeId !== command.payload.routeId) {
        return reject("provider_request_mismatch");
      }
      if (command.actor !== providerActor(request.kind)) {
        return reject("provider_actor_mismatch");
      }
      if (
        request.status !== "requested" &&
        request.status !== "streaming"
      ) {
        return reject("provider_request_terminal");
      }
      if (command.payload.sequence !== request.lastSequence + 1) {
        return reject("provider_output_sequence_mismatch");
      }
      if (!providerOutputMatches(request.kind, command.payload.outputKind)) {
        return reject("provider_output_kind_mismatch");
      }
      if (
        (request.kind === "model" || request.kind === "tts") &&
        (request.generationId !== state.generation.currentId ||
          state.generation.status !== "active")
      ) {
        return reject("stale_generation");
      }
      if (
        command.payload.outputKind === "model_delta" &&
        command.payload.final
      ) {
        return reject("invalid_provider_final_marker");
      }
      if (
        command.payload.outputKind === "model_final" &&
        !command.payload.final
      ) {
        return reject("invalid_provider_final_marker");
      }
      return accept(
        [
          event({
            kind: "provider.output_observed",
            actor: command.actor,
            privacyClass: "content_ref",
            turnId: request.turnId ?? undefined,
            generationId: request.generationId ?? undefined,
            utteranceId: request.utteranceId ?? undefined,
            payload: command.payload,
          }),
        ],
        [],
      );
    }

    case "provider.fail": {
      const request = state.providerRequests[command.payload.requestId];
      if (!request || request.routeId !== command.payload.routeId) {
        return reject("provider_request_mismatch");
      }
      if (command.actor !== providerActor(request.kind)) {
        return reject("provider_actor_mismatch");
      }
      if (
        request.status !== "requested" &&
        request.status !== "streaming"
      ) {
        return reject("provider_request_terminal");
      }
      return accept(
        [
          event({
            kind: "provider.effect_failed",
            actor: command.actor,
            privacyClass: "metadata",
            turnId: request.turnId ?? undefined,
            generationId: request.generationId ?? undefined,
            utteranceId: request.utteranceId ?? undefined,
            payload: command.payload,
          }),
        ],
        [],
      );
    }

    case "playback.started":
      if (
        command.actor !== "speaker" ||
        state.playback.status === "playing" ||
        command.payload.generationId !== state.generation.currentId ||
        state.generation.status !== "active"
      ) {
        return reject("stale_generation");
      }
      if (!state.plannedUtterances[command.payload.utteranceId]) {
        return reject("utterance_not_planned");
      }
      if (
        command.payload.ackSequence !== 0 ||
        !scheduledPlaybackIdentityMatches(
          state,
          command.payload.utteranceId,
          command.payload.chunkSequence,
          command.payload.contentHash,
          command.payload.sourceSample,
        )
      ) {
        return reject("playback_schedule_mismatch");
      }
      return accept(
        [
          event({
            kind: "playback.started",
            actor: command.actor,
            privacyClass: "metadata",
            turnId: state.turn.activeTurnId ?? undefined,
            generationId: command.payload.generationId,
            utteranceId: command.payload.utteranceId,
            payload: {
              deviceEpoch: command.payload.deviceEpoch,
              sourceSample: command.payload.sourceSample,
              ackSequence: command.payload.ackSequence,
              chunkSequence: command.payload.chunkSequence,
              contentHash: command.payload.contentHash,
              confidence: command.payload.confidence,
            },
          }),
        ],
        [],
      );

    case "playback.progress":
    case "playback.stopped": {
      if (
        command.actor !== "speaker" ||
        state.playback.status !== "playing" ||
        command.payload.utteranceId !== state.playback.utteranceId ||
        command.payload.generationId !== state.playback.generationId ||
        command.payload.deviceEpoch !== state.playback.deviceEpoch
      ) {
        return reject("stale_playback_identity");
      }
      if (
        command.payload.ackSequence !==
          state.playback.lastAckSequence + 1 ||
        !scheduledPlaybackIdentityMatches(
          state,
          command.payload.utteranceId,
          command.payload.chunkSequence,
          command.payload.contentHash,
          command.payload.highestContiguousSample,
        )
      ) {
        return reject("playback_schedule_mismatch");
      }
      if (
        command.payload.highestContiguousSample <
        state.playback.highestAcknowledgedSample
      ) {
        return reject("playback_progress_regressed");
      }
      const shared = {
        actor: command.actor,
        privacyClass: "metadata" as const,
        turnId: state.turn.activeTurnId ?? undefined,
        generationId: command.payload.generationId,
        utteranceId: command.payload.utteranceId,
      };
      const progress = event({
        ...shared,
        kind: "playback.progress",
        payload: {
          deviceEpoch: command.payload.deviceEpoch,
          highestContiguousSample:
            command.payload.highestContiguousSample,
          ackSequence: command.payload.ackSequence,
          chunkSequence: command.payload.chunkSequence,
          contentHash: command.payload.contentHash,
          confidence: command.payload.confidence,
        },
      });
      const heard = event({
        ...shared,
        kind: "assistant_audio.heard_range",
        payload: {
          deviceEpoch: command.payload.deviceEpoch,
          highestContiguousSample:
            command.payload.highestContiguousSample,
          ackSequence: command.payload.ackSequence,
          confidence: command.payload.confidence,
        },
      });
      if (command.kind === "playback.progress") {
        return accept([progress, heard], []);
      }
      return accept(
        [
          heard,
          event({
            ...shared,
            kind: "playback.stopped",
            payload: command.payload,
          }),
        ],
        [],
      );
    }

    case "playback.reconcile": {
      const planned = state.plannedUtterances[command.payload.utteranceId];
      const alignment =
        state.utteranceAlignments[command.payload.utteranceId];
      const heard = state.heardByUtterance[command.payload.utteranceId];
      if (
        command.actor !== "session" ||
        !planned ||
        !alignment ||
        !heard ||
        !heard.stopped ||
        planned.generationId !== command.payload.generationId
      ) {
        return reject("heard_state_not_reconcilable");
      }
      if (state.assistantHistory[command.payload.utteranceId]) {
        return reject("heard_state_already_reconciled");
      }
      const expectedTextEnd = calculateHeardTextEnd(
        planned,
        alignment,
        heard,
      );
      if (
        command.payload.highestContiguousSample !==
          heard.highestContiguousSample ||
        command.payload.confirmedThroughSample !==
          heard.highestDeviceAcknowledgedSample ||
        command.payload.heardTextEnd !== expectedTextEnd ||
        command.payload.confidence !== heard.confidence ||
        (expectedTextEnd > 0) !== !!command.payload.prefixRef ||
        (expectedTextEnd < planned.textLength) !==
          !!command.payload.unheardRef ||
        (!!command.payload.prefixRef &&
          command.payload.prefixRef === command.payload.unheardRef)
      ) {
        return reject("heard_state_reconciliation_mismatch");
      }
      const payload = {
        heardTextEnd: expectedTextEnd,
        highestContiguousSample: heard.highestContiguousSample,
        confirmedThroughSample: heard.highestDeviceAcknowledgedSample,
        confidence: heard.confidence,
        reason: command.payload.reason,
        ...(command.payload.prefixRef
          ? { prefixRef: command.payload.prefixRef }
          : {}),
        ...(command.payload.unheardRef
          ? { unheardRef: command.payload.unheardRef }
          : {}),
      };
      const shared = {
        actor: "session" as const,
        privacyClass: "content_ref" as const,
        turnId: planned.turnId,
        generationId: planned.generationId,
        utteranceId: command.payload.utteranceId,
      };
      return accept(
        [
          ...(expectedTextEnd > 0
            ? [
                event({
                  ...shared,
                  kind: "conversation.assistant_prefix_committed",
                  payload,
                }),
              ]
            : []),
          ...(expectedTextEnd < planned.textLength
            ? [
                event({
                  ...shared,
                  kind: "conversation.assistant_unheard_recorded",
                  payload,
                }),
              ]
            : []),
        ],
        [],
      );
    }

    case "generation.complete":
      if (
        state.generation.status !== "active" ||
        command.payload.generationId !== state.generation.currentId ||
        command.payload.turnId !== state.turn.activeTurnId
      ) {
        return reject("stale_generation");
      }
      return accept(
        [
          event({
            kind: "generation.completed",
            actor: command.actor,
            privacyClass: "metadata",
            turnId: command.payload.turnId,
            generationId: command.payload.generationId,
            payload: {},
          }),
        ],
        [],
      );

    case "turn.complete":
      if (command.payload.turnId !== state.turn.activeTurnId) {
        return reject("turn_mismatch");
      }
      return accept(
        [
          event({
            kind: "turn.completed",
            actor: command.actor,
            privacyClass: "metadata",
            turnId: command.payload.turnId,
            payload: { reason: command.payload.reason },
          }),
        ],
        [],
      );

    case "generation.canceled":
      if (state.generation.lastCanceledId !== command.payload.generationId) {
        return reject("stale_generation");
      }
      return accept(
        [
          event({
            kind: "generation.canceled",
            actor: command.actor,
            privacyClass: "metadata",
            generationId: command.payload.generationId,
            payload: { reason: command.payload.reason },
          }),
        ],
        [],
      );
  }
}

function accept(
  events: SessionEventProposal[],
  effects: SessionEffectProposal[],
): SessionDecision {
  return { accepted: true, events, effects };
}

function reject(reason: string): SessionDecision {
  return { accepted: false, reason, events: [], effects: [] };
}

function providerRouteConflicts(
  state: SessionProjection,
  route: ProviderRoutePin,
): boolean {
  if (state.providerRoutes[route.routeId]) return true;
  return Object.values(state.providerRoutes).some(
    (existing) => existing.pinKey === route.pinKey,
  );
}

function providerOutputMatches(
  kind: ProviderRouteKind,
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

function providerActor(
  kind: ProviderRouteKind,
): "asr" | "model" | "tts" {
  return kind;
}

function scheduledPlaybackIdentityMatches(
  state: SessionProjection,
  utteranceId: string,
  chunkSequence: number,
  contentHash: string,
  sourceSample: number,
): boolean {
  const chunk = state.scheduledAudio[utteranceId]?.chunks[chunkSequence];
  if (!chunk || chunk.contentHash !== contentHash) return false;
  const end = chunk.sourceSampleStart + chunk.sourceSampleCount;
  return (
    sourceSample >= chunk.sourceSampleStart &&
    sourceSample <= end
  );
}
