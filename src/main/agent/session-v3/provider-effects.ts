import type {
  EffectRunContext,
  EffectRunResult,
  SessionEffectRunner,
} from "./effect-supervisor";
import type { SessionEffectProposal } from "./decider";

export type ProviderEffectInput = Extract<
  SessionEffectProposal,
  {
    kind:
      | "provider.asr.start"
      | "provider.model.start"
      | "provider.tts.start";
  }
>;

export interface ProviderEffectOutput {
  schemaVersion: 3;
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

export interface ProviderEffectPort<
  TInput extends ProviderEffectInput = ProviderEffectInput,
> {
  kind: TInput["kind"];
  execute(
    input: TInput,
    context: EffectRunContext,
    emit: (output: ProviderEffectOutput) => Promise<boolean>,
  ): Promise<EffectRunResult | void>;
}

export interface ProviderEffectRunnerOptions {
  currentGenerationId: () => number;
  deliver: (output: ProviderEffectOutput) => void | Promise<void>;
  onQuarantined?: (
    output: ProviderEffectOutput,
    reason:
      | "invalid_identity"
      | "invalid_sequence"
      | "invalid_output_kind"
      | "invalid_final_marker"
      | "stale_generation"
      | "after_terminal"
      | "aborted",
  ) => void;
}

/**
 * Streaming output gate. The generic supervisor checks generation at effect
 * start/end; this gate applies the same authority before every delivered
 * provider delta so stale output cannot leak between those points.
 */
export function createProviderEffectRunner<
  TInput extends ProviderEffectInput,
>(
  port: ProviderEffectPort<TInput>,
  options: ProviderEffectRunnerOptions,
): SessionEffectRunner {
  const generationPolicy =
    port.kind === "provider.asr.start" ? "session" : "current";
  return {
    kind: port.kind,
    generationPolicy,
    async run(
      input: SessionEffectProposal,
      context: EffectRunContext,
    ): Promise<EffectRunResult | void> {
      if (input.kind !== port.kind) {
        throw new Error("V3 provider effect port kind mismatch");
      }
      const typed = input as TInput;
      let nextSequence = 0;
      let terminal = false;
      let closed = false;
      const emit = async (output: ProviderEffectOutput): Promise<boolean> => {
        const reject = (
          reason: Parameters<
            NonNullable<ProviderEffectRunnerOptions["onQuarantined"]>
          >[1],
        ) => {
          options.onQuarantined?.(output, reason);
          return false;
        };
        if (context.signal.aborted) return reject("aborted");
        if (closed || terminal) return reject("after_terminal");
        if (
          output.schemaVersion !== 3 ||
          output.requestId !== typed.requestId ||
          output.routeId !== typed.routeId ||
          !isId(output.resultRef)
        ) {
          return reject("invalid_identity");
        }
        if (output.sequence !== nextSequence) {
          return reject("invalid_sequence");
        }
        if (!outputMatches(typed.kind, output.outputKind)) {
          return reject("invalid_output_kind");
        }
        if (
          (output.outputKind === "model_delta" && output.final) ||
          (output.outputKind === "model_final" && !output.final)
        ) {
          return reject("invalid_final_marker");
        }
        if (
          "generationId" in typed &&
          typed.generationId !== options.currentGenerationId()
        ) {
          return reject("stale_generation");
        }
        nextSequence++;
        terminal = output.final;
        await options.deliver(cloneOutput(output));
        return true;
      };
      try {
        return await port.execute(typed, context, emit);
      } finally {
        closed = true;
      }
    },
  };
}

function outputMatches(
  kind: ProviderEffectInput["kind"],
  outputKind: ProviderEffectOutput["outputKind"],
): boolean {
  if (kind === "provider.asr.start") {
    return outputKind === "asr_revision";
  }
  if (kind === "provider.model.start") {
    return outputKind === "model_delta" || outputKind === "model_final";
  }
  return outputKind === "tts_audio";
}

function cloneOutput(output: ProviderEffectOutput): ProviderEffectOutput {
  return { ...output };
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
  );
}
