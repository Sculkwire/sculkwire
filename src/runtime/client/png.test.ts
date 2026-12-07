import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { frame, png } from "../../testing/screenshots.ts";
import { decodePng, pngSize } from "./png.ts";

/** Build a valid PNG with an explicit filter byte per row (0=None, 1=Sub, 2=Up, 3=Average, 4=Paeth). */
function encodeFilteredPng(width: number, height: number, channels: 3 | 4, data: Uint8Array, filters: number[]): Buffer {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const f = filters[y % filters.length]!;
    const out = y * (stride + 1);
    raw[out] = f;
    for (let i = 0; i < stride; i++) {
      const x = data[y * stride + i]!;
      const a = i >= channels ? data[y * stride + i - channels]! : 0;
      const b = y > 0 ? data[(y - 1) * stride + i]! : 0;
      const c = i >= channels && y > 0 ? data[(y - 1) * stride + i - channels]! : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      raw[out + 1 + i] = (x - pred) & 0xff;
    }
  }
  const chunk = (type: string, body: Buffer): Buffer => {
    const buf = Buffer.alloc(12 + body.length);
    buf.writeUInt32BE(body.length, 0);
    buf.write(type, 4, "ascii");
    body.copy(buf, 8);
    return buf;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 3 ? 2 : 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("PNG", () => {
  it("reads PNG sizes", () => {
    const png = Buffer.alloc(24);
    png.write("IHDR", 12, "ascii");
    png.writeUInt32BE(1280, 16);
    png.writeUInt32BE(668, 20);
    expect(pngSize(png)).toEqual({ width: 1280, height: 668 });
    expect(pngSize(Buffer.alloc(8))).toBeUndefined();
  });

  it("decodes the 8-bit RGB frames screenshots write, and nothing else", () => {
    const image = frame(4, 3, 49);
    expect(decodePng(png(image))).toEqual(image);
    expect(decodePng(Buffer.alloc(8))).toBeUndefined();
  });

  it("decodes all five PNG row filters accurately on RGB and RGBA images, including on the first row", () => {
    for (const channels of [3, 4] as const) {
      const width = 7;
      const height = 6;
      const data = new Uint8Array(width * height * channels);
      for (let i = 0; i < data.length; i++) data[i] = (i * 37 + 13) & 0xff;
      // Exercise every filter both on row 0 (y === 0 edge case) and on subsequent rows.
      for (const firstRowFilter of [0, 1, 2, 3, 4]) {
        const encoded = encodeFilteredPng(width, height, channels, data, [firstRowFilter, 0, 1, 2, 3, 4]);
        expect(decodePng(encoded)).toEqual({ width, height, channels, data });
      }
    }
  });
});
