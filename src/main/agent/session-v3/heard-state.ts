import type {
  PlaybackAckConfidence,
  SessionCommand,
} from "./commands";
import type {
  HeardUtteranceProjection,
  SessionProjection,
  UtteranceAlignmentProjection,
} from "./state";
import { createHash } from "crypto";
import { canonicalSessionJson } from "./events";

type PlannedUtterance =
  SessionProjection["plannedUtterances"][string];

export interface HeardContentSliceRequest {
  sourceRef: string;
  sourceHash: string;
  start: number;
  end: number;
}

/**
 * The content store owns text bytes. Heard-state orchestration only receives
 * bounded references so the durable event log never contains assistant text.
 */
export interface HeardContentReferenceStore {
  createSliceReference(
    request: HeardContentSliceRequest,
  ): string | Promise<string>;
}

export const deterministicHeardContentReferences: HeardContentReferenceStore =
  {
    createSliceReference(request): string {
      const digest = createHash("sha256")
        .update(canonicalSessionJson(request))
        .digest("hex")
        .slice(0, 48);
      return `heard-slice-${digest}`;
    },
  };

export type PlaybackReconciliationPayload = Extract<
  SessionCommand,
  { kind: "playback.reconcile" }
>["payload"];

export function calculateHeardTextEnd(
  planned: PlannedUtterance,
  alignment: UtteranceAlignmentProjection,
  heard: Pick<
    HeardUtteranceProjection,
    | "highestContiguousSample"
    | "highestDeviceAcknowledgedSample"
    | "confidence"
    | "stopped"
  >,
): number {
  const highest = Math.max(
    0,
    Math.min(
      heard.highestDeviceAcknowledgedSample,
      planned.totalSamples ?? heard.highestDeviceAcknowledgedSample,
    ),
  );
  if (
    alignment.precision === "unknown" ||
    alignment.segments.length === 0
  ) {
    return heard.stopped &&
      heard.confidence === "device_ack" &&
      planned.totalSamples !== null &&
      highest === planned.totalSamples
      ? planned.textLength
      : 0;
  }
  let heardTextEnd = 0;
  for (const segment of alignment.segments) {
    if (segment.sampleEnd > highest) break;
    heardTextEnd = segment.textEnd;
  }
  return Math.min(heardTextEnd, planned.textLength);
}

export async function buildPlaybackReconciliation(
  state: SessionProjection,
  utteranceId: string,
  reason: string,
  references: HeardContentReferenceStore,
): Promise<PlaybackReconciliationPayload> {
  const planned = state.plannedUtterances[utteranceId];
  const alignment = state.utteranceAlignments[utteranceId];
  const heard = state.heardByUtterance[utteranceId];
  if (!planned || !alignment || !heard || !heard.stopped) {
    throw new Error(
      "V3 playback reconciliation requires stopped, aligned utterance state",
    );
  }
  if (state.assistantHistory[utteranceId]) {
    throw new Error("V3 playback history is already reconciled");
  }
  const heardTextEnd = calculateHeardTextEnd(planned, alignment, heard);
  const prefixRef =
    heardTextEnd > 0
      ? await references.createSliceReference({
          sourceRef: planned.textRef,
          sourceHash: planned.textHash,
          start: 0,
          end: heardTextEnd,
        })
      : undefined;
  const unheardRef =
    heardTextEnd < planned.textLength
      ? await references.createSliceReference({
          sourceRef: planned.textRef,
          sourceHash: planned.textHash,
          start: heardTextEnd,
          end: planned.textLength,
        })
      : undefined;
  return {
    utteranceId,
    generationId: planned.generationId,
    highestContiguousSample: heard.highestContiguousSample,
    confirmedThroughSample: heard.highestDeviceAcknowledgedSample,
    heardTextEnd,
    ...(prefixRef ? { prefixRef } : {}),
    ...(unheardRef ? { unheardRef } : {}),
    confidence: conservativeConfidence(heard.confidence),
    reason,
  };
}

function conservativeConfidence(
  value: PlaybackAckConfidence,
): PlaybackAckConfidence {
  return value === "device_ack"
    ? "device_ack"
    : value === "scheduler_estimate"
      ? "scheduler_estimate"
      : "unknown";
}
