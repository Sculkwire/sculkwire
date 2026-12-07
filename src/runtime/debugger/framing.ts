/**
 * Minecraft Script Debugger wire framing (Mojang/minecraft-debugger, MIT): every message is
 * `<8 hex digits length>\n<one-line JSON>\n`, where the length counts the JSON bytes plus the trailing newline.
 */

const HEADER_BYTES = 9;

export function encodeFrame(message: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(message), "utf8");
  const header = `${(json.byteLength + 1).toString(16).padStart(8, "0")}\n`;
  return Buffer.concat([Buffer.from(header, "ascii"), json, Buffer.from("\n")]);
}

export class FrameError extends Error {}

/** Incremental decoder: feed it raw TCP chunks (split or merged arbitrarily), get whole messages back. */
export class FrameDecoder {
  #chunks: Buffer[] = [];
  #pending = 0;
  #expectedLength: number | undefined;

  #coalesce(): Buffer {
    if (this.#chunks.length === 0) return Buffer.alloc(0);
    if (this.#chunks.length === 1) return this.#chunks[0]!;
    const buf = Buffer.concat(this.#chunks, this.#pending);
    this.#chunks = [buf];
    return buf;
  }

  push(chunk: Buffer): unknown[] {
    if (chunk.byteLength > 0) {
      this.#chunks.push(chunk);
      this.#pending += chunk.byteLength;
    }
    const out: unknown[] = [];
    while (this.#pending >= HEADER_BYTES) {
      if (this.#expectedLength === undefined) {
        const first = this.#chunks[0]!;
        const headBuf = first.byteLength >= HEADER_BYTES ? first : this.#coalesce();
        const header = headBuf.subarray(0, HEADER_BYTES).toString("ascii");
        if (!/^[0-9a-fA-F]{8}\n$/.test(header)) throw new FrameError(`bad frame header ${JSON.stringify(header)}`);
        this.#expectedLength = Number.parseInt(header.slice(0, 8), 16);
      }
      const total = HEADER_BYTES + this.#expectedLength;
      if (this.#pending < total) break;
      const buf = this.#coalesce();
      const body = buf.subarray(HEADER_BYTES, total).toString("utf8");
      this.#expectedLength = undefined;
      const remaining = buf.byteLength - total;
      if (remaining === 0) {
        this.#chunks = [];
        this.#pending = 0;
      } else {
        this.#chunks = [buf.subarray(total)];
        this.#pending = remaining;
      }
      out.push(JSON.parse(body));
    }
    if (this.#pending > 0 && this.#chunks.length === 1) {
      const only = this.#chunks[0]!;
      // Drop references to a large consumed slab when only a small tail remains.
      if (only.buffer.byteLength > Math.max(4096, this.#pending * 4)) {
        this.#chunks = [Buffer.from(only)];
      }
    }
    return out;
  }

  /** Bytes received but not yet forming a whole frame. */
  get pending(): number {
    return this.#pending;
  }
}
