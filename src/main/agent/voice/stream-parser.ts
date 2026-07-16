// Incremental parser for `claude -p --output-format stream-json` NDJSON.
// Pure (no I/O): feed() it stdout chunks, it calls onDelta for every speakable
// text delta, and end() returns the final result envelope. Thinking deltas,
// signature deltas and tool-nested content (parent_tool_use_id set) are never
// forwarded. msgIndex increments on each assistant message_start so downstream
// tag-gating can reset per message.

export interface StreamEnvelope {
  text: string;
  sessionId?: string;
  costUsd?: number;
}

export type DeltaHandler = (text: string, msgIndex: number) => void;

export class StreamJsonParser {
  private buf = "";
  private msgIndex = -1;
  private envelope: StreamEnvelope | null = null;

  constructor(
    private readonly onDelta: DeltaHandler,
    private readonly onEnvelope?: (envelope: StreamEnvelope) => void,
  ) {}

  feed(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.line(line);
    }
  }

  /** Flush a trailing partial line and return the result envelope (or null). */
  end(): StreamEnvelope | null {
    if (this.buf.trim()) this.line(this.buf);
    this.buf = "";
    return this.envelope;
  }

  private line(raw: string): void {
    const l = raw.trim();
    if (!l) return;
    let j: any;
    try {
      j = JSON.parse(l);
    } catch {
      return; // stray non-JSON output — ignore
    }
    if (j.type === "stream_event" && j.parent_tool_use_id == null) {
      const e = j.event;
      if (e?.type === "message_start") {
        this.msgIndex++;
      } else if (
        e?.type === "content_block_delta" &&
        e.delta?.type === "text_delta" &&
        typeof e.delta.text === "string" &&
        e.delta.text
      ) {
        this.onDelta(e.delta.text, Math.max(0, this.msgIndex));
      }
    } else if (j.type === "result") {
      this.envelope = {
        text: typeof j.result === "string" ? j.result : "",
        sessionId: typeof j.session_id === "string" ? j.session_id : undefined,
        costUsd:
          typeof j.total_cost_usd === "number" ? j.total_cost_usd : undefined,
      };
      this.onEnvelope?.({ ...this.envelope });
    }
  }
}
