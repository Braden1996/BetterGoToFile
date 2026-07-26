interface DecodedNdjsonChunk {
  readonly errors: readonly string[];
  readonly lines: readonly string[];
}

/**
 * Incremental newline framing for a UTF-8 stream that has already passed
 * through Node's StringDecoder (`stream.setEncoding("utf8")`).
 */
export class NdjsonLineDecoder {
  private discardingOversizedLine = false;
  private pending = "";

  constructor(private readonly maxLineBytes: number) {}

  push(chunk: string): DecodedNdjsonChunk {
    const errors: string[] = [];
    const lines: string[] = [];
    let remaining = chunk;

    if (this.discardingOversizedLine) {
      const newlineIndex = remaining.indexOf("\n");

      if (newlineIndex === -1) {
        return { errors, lines };
      }

      remaining = remaining.slice(newlineIndex + 1);
      this.discardingOversizedLine = false;
    }

    this.pending += remaining;

    while (true) {
      const newlineIndex = this.pending.indexOf("\n");

      if (newlineIndex === -1) {
        if (Buffer.byteLength(this.pending) > this.maxLineBytes) {
          errors.push(`Protocol line exceeds the ${this.maxLineBytes}-byte limit.`);
          this.pending = "";
          this.discardingOversizedLine = true;
        }

        break;
      }

      const rawLine = this.pending.slice(0, newlineIndex);

      this.pending = this.pending.slice(newlineIndex + 1);

      if (Buffer.byteLength(rawLine) > this.maxLineBytes) {
        errors.push(`Protocol line exceeds the ${this.maxLineBytes}-byte limit.`);
        continue;
      }

      lines.push(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
    }

    return Object.freeze({
      errors: Object.freeze(errors),
      lines: Object.freeze(lines),
    });
  }
}
