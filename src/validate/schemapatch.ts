/**
 * Generic repairs of upstream schemas, applied to every loaded schema file after `oneOf` became `anyOf`:
 *   - a node whose single `type` excludes what its `anyOf` branches accept (rockide's block `selection_box`:
 *     `type: "object"` beside `oneOf: [{type: boolean}, {type: object}]`) can never accept those branches; its `type`
 *     widens to cover them;
 *   - an `anyOf` whose branches each carry a discriminator (a required key no other branch requires, or one shared
 *     property with a distinct `const` per branch) becomes an if/then chain, so a document that names its branch is
 *     checked against that branch alone instead of collecting every other branch's failures (rockide's feature
 *     index: one branch per feature kind).
 */
import { isPlainObject, type JsonObject } from "../core/json.ts";

const DATA_KEYS: Record<string, true> = { enum: true, const: true, default: true, examples: true, defaultSnippets: true };

/** Every schema object of `node`, children first (so a rewritten node is never walked again). */
function* schemaObjects(node: unknown): Generator<JsonObject> {
  if (Array.isArray(node)) {
    for (const v of node) yield* schemaObjects(v);
    return;
  }
  if (!isPlainObject(node)) return;
  for (const [k, v] of Object.entries(node)) if (!DATA_KEYS[k]) yield* schemaObjects(v);
  yield node;
}

function declaredTypes(node: unknown): string[] | undefined {
  if (!isPlainObject(node)) return undefined;
  if (typeof node.type === "string") return [node.type];
  if (Array.isArray(node.type) && node.type.every((t) => typeof t === "string")) return node.type as string[];
  return undefined;
}

/** Widen a single `type` that rules out what its `anyOf` branches accept. Exported for tests. */
export function widenContradictoryTypes(schema: unknown): void {
  for (const o of schemaObjects(schema)) {
    if (typeof o.type !== "string" || !Array.isArray(o.anyOf)) continue;
    const outer = o.type;
    const covered = (t: string): boolean => t === outer || (outer === "number" && t === "integer");
    const extra = new Set<string>();
    for (const b of o.anyOf) for (const t of declaredTypes(b) ?? []) if (!covered(t)) extra.add(t);
    if (extra.size) o.type = [outer, ...extra];
  }
}

/** How each branch of an `anyOf` is told apart, or `undefined` when one branch has no discriminator. */
type Discriminators = { kind: "key"; keys: string[] } | { kind: "const"; property: string; values: unknown[] };

function requiredOf(node: unknown): string[] {
  return isPlainObject(node) && Array.isArray(node.required) ? node.required.filter((k): k is string => typeof k === "string") : [];
}

function constOf(branch: unknown, property: string): { value: unknown } | undefined {
  if (!isPlainObject(branch) || !isPlainObject(branch.properties)) return undefined;
  const p = branch.properties[property];
  if (!isPlainObject(p)) return undefined;
  if ("const" in p) return { value: p.const };
  if (Array.isArray(p.enum) && p.enum.length === 1) return { value: p.enum[0] };
  return undefined;
}

function discriminators(branches: readonly unknown[]): Discriminators | undefined {
  if (branches.length < 2) return undefined;
  // Every branch must be an object branch so `type: "object"` guards preserve schema semantics.
  if (branches.some((b) => declaredTypes(b)?.some((t) => t !== "object"))) return undefined;
  const required = branches.map(requiredOf);
  const keys: string[] = [];
  for (const [i, own] of required.entries()) {
    const key = own.find((k) => required.every((other, j) => j === i || !other.includes(k)));
    if (key === undefined) break;
    keys.push(key);
  }
  if (keys.length === branches.length) return { kind: "key", keys };
  const first = branches[0];
  const candidates = isPlainObject(first) && isPlainObject(first.properties) ? Object.keys(first.properties) : [];
  for (const property of candidates) {
    const values: unknown[] = [];
    for (const [i, b] of branches.entries()) {
      if (!required[i]?.includes(property)) break;
      const c = constOf(b, property);
      if (!c) break;
      values.push(c.value);
    }
    if (values.length === branches.length && new Set(values.map((v) => JSON.stringify(v))).size === values.length) {
      return { kind: "const", property, values };
    }
  }
  return undefined;
}

/**
 * The if/then chain for one discriminated `anyOf`. A document that selects exactly one branch is checked against it
 * alone; one that selects none gets one "needs one of" complaint; one that selects several keeps `anyOf` semantics.
 */
function chain(branches: readonly unknown[], d: Discriminators): JsonObject {
  const select = (i: number): JsonObject => {
    if (d.kind === "const") return { type: "object", required: [d.property], properties: { [d.property]: { const: d.values[i] } } };
    const others = d.keys.filter((_, j) => j !== i).map((k) => ({ required: [k] }));
    return { type: "object", required: [d.keys[i]], not: { anyOf: others } };
  };
  let rest: JsonObject;
  if (d.kind === "const") {
    // `any` already guarantees one of the distinct `d.values`, so the last branch needs no `anyOf` fallback.
    rest = branches[branches.length - 1] as JsonObject;
    for (let i = branches.length - 2; i >= 0; i--) rest = { if: select(i), then: branches[i], else: rest };
  } else {
    rest = { anyOf: [...branches] };
    for (let i = branches.length - 1; i >= 0; i--) rest = { if: select(i), then: branches[i], else: rest };
  }
  // Selecting no branch: not an object, or the discriminator is missing / names no branch.
  const any: JsonObject =
    d.kind === "const"
      ? { type: "object", required: [d.property], properties: { [d.property]: { enum: d.values } } }
      : { type: "object", anyOf: d.keys.map((k) => ({ required: [k] })) };
  return { if: any, then: rest, else: any };
}

/** Rewrite every discriminated `anyOf` into an if/then chain on its own branch. Exported for tests. */
export function discriminatedUnions(schema: unknown): void {
  for (const o of schemaObjects(schema)) {
    if (!Array.isArray(o.anyOf)) continue;
    const d = discriminators(o.anyOf);
    if (!d) continue;
    const c = chain(o.anyOf, d);
    delete o.anyOf;
    o.allOf = [...(Array.isArray(o.allOf) ? o.allOf : []), c];
  }
}
