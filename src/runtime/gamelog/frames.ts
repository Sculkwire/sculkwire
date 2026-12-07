export interface FrameLocation {
  /** Path as the game reported it (relative to the pack's `scripts/` folder, or with a `scripts/` prefix). */
  file: string;
  line: number;
  column?: number;
}

/** `(main.js:7)`, `at fn (lib/util.js:12:5)`, `at lib/util.js:3`, `at async lib/util.js:3`: the frames Minecraft prints for script code. */
const FRAME_RE =
  /(?:\(([\w\-./\\ @]+?\.(?:js|mjs|cjs|ts)):(\d+)(?::(\d+))?\)|\bat\s+(?:async\s+)?([\w\-./\\@]+?\.(?:js|mjs|cjs|ts)):(\d+)(?::(\d+))?)/g;

/** Every script location in a print or log message, in order of appearance (first = throw site). */
export function parseLocations(message: string): FrameLocation[] {
  const out: FrameLocation[] = [];
  for (const m of message.matchAll(FRAME_RE)) {
    const rawFile = m[1] ?? m[4]!;
    const rawLine = m[2] ?? m[5]!;
    const rawCol = m[3] ?? m[6];
    const loc: FrameLocation = { file: rawFile.trim().replaceAll("\\", "/"), line: Number(rawLine) };
    if (rawCol !== undefined) loc.column = Number(rawCol);
    out.push(loc);
  }
  return out;
}
