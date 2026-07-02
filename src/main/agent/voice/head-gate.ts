// Per-message head gate for streamed voice text. Buffers the first few chars
// of each assistant message to strip a leading [tone:x] delivery tag (captured
// via onTone) or detect a [CONFIRM] write proposal (whole message buffered to
// onConfirm, never spoken). Everything else flows to onText unchanged. Pure.

export interface GateEvents {
  onText: (text: string) => void;
  onTone: (tone: string) => void;
  onConfirm: (proposal: string) => void;
}

const HEAD_MAX = 24; // longest tag is "[tone:excited] " — 24 is generous

export class HeadGate {
  private msg: number | null = null;
  private head = "";
  private headDone = false;
  private confirm = false;
  private confirmBuf = "";
  // A tag consumed the head but its trailing space hasn't arrived yet (tag
  // split across deltas) — strip leading whitespace from the next text.
  private stripNext = false;

  constructor(private readonly ev: GateEvents) {}

  feed(text: string, msgIndex: number): void {
    if (this.msg !== msgIndex) {
      this.endMessage();
      this.msg = msgIndex;
      this.head = "";
      this.headDone = false;
      this.confirm = false;
      this.confirmBuf = "";
      this.stripNext = false;
    }
    if (this.confirm) {
      this.confirmBuf += text;
      return;
    }
    if (this.headDone) {
      if (this.stripNext) {
        text = text.replace(/^\s+/, "");
        if (!text) return; // still only whitespace — keep stripping
        this.stripNext = false;
      }
      this.ev.onText(text);
      return;
    }
    this.head += text;
    const s = this.head.replace(/^\s+/, "");
    if (!s) return; // only whitespace so far
    if (s.startsWith("[")) {
      const close = s.indexOf("]");
      if (close < 0) {
        if (s.length < HEAD_MAX) return; // keep buffering the possible tag
        // Too long to be a tag — release as plain text.
        this.headDone = true;
        this.ev.onText(this.head);
        return;
      }
      const tag = s.slice(1, close).trim().toLowerCase();
      const rest = s.slice(close + 1).replace(/^\s+/, "");
      if (tag.startsWith("tone:")) {
        this.ev.onTone(tag.slice(5).trim());
        this.headDone = true;
        if (rest) this.ev.onText(rest);
        else this.stripNext = true; // tag's trailing space arrives next delta
        return;
      }
      if (tag === "confirm") {
        this.confirm = true;
        this.confirmBuf = rest;
        return;
      }
      // Unknown bracket tag — speak it verbatim.
      this.headDone = true;
      this.ev.onText(this.head);
      return;
    }
    this.headDone = true;
    this.ev.onText(this.head);
  }

  /** Flush the current message (also called on each message boundary). */
  end(): void {
    this.endMessage();
  }

  private endMessage(): void {
    if (this.confirm) {
      const p = this.confirmBuf.trim();
      if (p) this.ev.onConfirm(p);
    } else if (!this.headDone && this.head) {
      this.ev.onText(this.head); // message ended while head was still buffered
    }
    this.headDone = true;
    this.confirm = false;
    this.confirmBuf = "";
    this.head = "";
  }
}
