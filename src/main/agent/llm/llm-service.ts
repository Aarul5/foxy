// Foxy Agent — LLM service: structured-output runner.
//
// runStructured() is the producer of the {structured, speakable, confidence}
// shape the agent features consume — the caller supplies the JSON schema
// (including a `speakable` field where a spoken form is wanted). The service
// builds the request, invokes the (injected) engine, leniently parses JSON out
// of the response, validates required keys, and accounts usage against the
// (injected) budget guard. Pure of Electron — fully unit-testable.

import { LlmInvoker, LlmUsage, BudgetGuard } from "./types";
import { NoopBudget } from "./budget";

export class BudgetExceededError extends Error {}
export class LlmParseError extends Error {}

export interface RunStructuredOptions {
  prompt: string;
  /** JSON schema for the output (passed to the engine; also documents intent). */
  schema: object;
  system?: string;
  maxTokens?: number;
  /** Keys that must be present in the parsed object, else it's treated as a parse failure. */
  requiredKeys?: string[];
  /** Re-ask once (with a stricter JSON-only nudge) on a parse failure. Default 1. */
  retries?: number;
}

export interface StructuredOutput<T = Record<string, unknown>> {
  structured: T;
  raw: string;
  usage?: LlmUsage;
}

/** Pull a JSON object out of model text — tolerant of ``` fences and surrounding prose. */
export function parseJsonLenient(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through to extraction */
  }
  // ```json ... ``` or ``` ... ```
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      /* fall through */
    }
  }
  // First balanced {...} span.
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      /* fall through */
    }
  }
  throw new LlmParseError("could not parse JSON from model output");
}

export class LlmService {
  private readonly budget: BudgetGuard;

  constructor(
    private readonly invoker: LlmInvoker,
    opts: { budget?: BudgetGuard } = {},
  ) {
    this.budget = opts.budget ?? new NoopBudget();
  }

  async runStructured<T = Record<string, unknown>>(
    o: RunStructuredOptions,
  ): Promise<StructuredOutput<T>> {
    const decision = this.budget.check();
    if (!decision.allowed) {
      throw new BudgetExceededError(decision.reason ?? "LLM budget exceeded");
    }

    // Embed the schema + a strict JSON-only directive into the prompt so the
    // model's answer IS the structured object. (`--output-format json` only
    // wraps the text answer in an envelope; it does not enforce a schema.)
    const schemaHint =
      `\n\nReturn ONLY a single JSON object conforming to this JSON Schema — ` +
      `no prose, no explanation, no markdown fences, just the raw object:\n` +
      JSON.stringify(o.schema);

    const retries = o.retries ?? 1;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const prompt =
        attempt === 0
          ? `${o.prompt}${schemaHint}`
          : `${o.prompt}${schemaHint}\n\nYour previous reply could not be parsed as that JSON object. Output ONLY the raw JSON now.`;

      const result = await this.invoker.invoke({
        prompt,
        system: o.system,
        jsonSchema: o.schema,
        maxTokens: o.maxTokens,
      });
      this.budget.record(result.usage);

      try {
        const parsed = parseJsonLenient(result.text);
        if (typeof parsed !== "object" || parsed === null) {
          throw new LlmParseError("model output was not a JSON object");
        }
        const obj = parsed as Record<string, unknown>;
        const missing = (o.requiredKeys ?? []).filter((k) => !(k in obj));
        if (missing.length) {
          throw new LlmParseError(
            `structured output missing keys: ${missing.join(", ")}`,
          );
        }
        return {
          structured: obj as T,
          raw: result.text,
          usage: result.usage,
        };
      } catch (err) {
        lastErr = err;
        // loop to retry (with the stricter nudge) until attempts exhausted
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new LlmParseError("structured output parse failed");
  }
}
