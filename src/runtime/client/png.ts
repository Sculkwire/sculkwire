/** The PNG reading the screen recovery needs: a frame's size, and its pixels for icon and tile matching. */
import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";

/** A decoded 8-bit RGB or RGBA PNG. */
export interface Pixels {
  width: number;
  height: number;
  channels: number;
  data: Uint8Array;
}

/** Decode a non-interlaced 8-bit RGB/RGBA PNG (what gamescope and PrintWindow write), or undefined for anything else. */
export function decodePng(png: Buffer): Pixels | undefined {
  const size = pngSize(png);
  if (!size) return undefined;
  const depth = png[24];
  const color = png[25];
  const interlace = png[28];
  const channels = color === 2 ? 3 : color === 6 ? 4 : 0;
  if (depth !== 8 || !channels || interlace !== 0) return undefined;
  const parts: Buffer[] = [];
  for (let at = 8; at + 8 <= png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("ascii", at + 4, at + 8);
    if (type === "IDAT") parts.push(png.subarray(at + 8, at + 8 + length));
    if (type === "IEND") break;
    at += 12 + length;
  }
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(parts));
  } catch {
    return undefined;
  }
  const stride = size.width * channels;
  if (raw.length < (stride + 1) * size.height) return undefined;
  const data = new Uint8Array(stride * size.height);
  for (let y = 0; y < size.height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const src = rowStart + 1;
    const line = y * stride;
    const prev = line - stride;
    switch (filter) {
      case 0:
        data.set(raw.subarray(src, src + stride), line);
        break;
      case 1:
        for (let i = 0; i < channels; i++) data[line + i] = raw[src + i]!;
        for (let i = channels; i < stride; i++) data[line + i] = (raw[src + i]! + data[line + i - channels]!) & 0xff;
        break;
      case 2:
        if (y === 0) {
          data.set(raw.subarray(src, src + stride), line);
        } else {
          for (let i = 0; i < stride; i++) data[line + i] = (raw[src + i]! + data[prev + i]!) & 0xff;
        }
        break;
      case 3:
        if (y === 0) {
          for (let i = 0; i < channels; i++) data[line + i] = raw[src + i]!;
          for (let i = channels; i < stride; i++) data[line + i] = (raw[src + i]! + (data[line + i - channels]! >> 1)) & 0xff;
        } else {
          for (let i = 0; i < channels; i++) data[line + i] = (raw[src + i]! + (data[prev + i]! >> 1)) & 0xff;
          for (let i = channels; i < stride; i++) data[line + i] = (raw[src + i]! + ((data[line + i - channels]! + data[prev + i]!) >> 1)) & 0xff;
        }
        break;
      case 4:
        if (y === 0) {
          for (let i = 0; i < channels; i++) data[line + i] = raw[src + i]!;
          for (let i = channels; i < stride; i++) data[line + i] = (raw[src + i]! + data[line + i - channels]!) & 0xff;
        } else {
          for (let i = 0; i < channels; i++) data[line + i] = (raw[src + i]! + data[prev + i]!) & 0xff;
          for (let i = channels; i < stride; i++) {
            const a = data[line + i - channels]!;
            const b = data[prev + i]!;
            const c = data[prev + i - channels]!;
            const p = a + b - c;
            const pa = p >= a ? p - a : a - p;
            const pb = p >= b ? p - b : b - p;
            const pc = p >= c ? p - c : c - p;
            data[line + i] = (raw[src + i]! + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
          }
        }
        break;
      default:
        return undefined;
    }
  }
  return { ...size, channels, data };
}

/** Width and height of a PNG from its header. */
export function pngSize(png: Buffer): { width: number; height: number } | undefined {
  if (png.length < 24 || png.toString("ascii", 12, 16) !== "IHDR") return undefined;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** Read a screenshot file for `RecoveryIO.screenshot`. */
export async function readShot(path: string): Promise<{ path: string; png: Buffer }> {
  return { path, png: await readFile(path) };
}
