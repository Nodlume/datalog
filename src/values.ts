/**
 * Constants, their total order, hash keys for tuples, and name validation.
 *
 * Tuples are hashed by a key that is the value itself for one column and the
 * JSON encoding of the values otherwise. Both are injective on valid values:
 * `Map` keys distinguish `1`, `"1"` and `true`, JSON quotes strings but not
 * numbers or booleans, and `-0` is normalized to `0` on entry while `NaN` and
 * the infinities are rejected.
 *
 * Ordering comparisons and `min`/`max` use one total order across types:
 * every number sorts before every string, and every string before every
 * boolean. Numbers compare numerically, strings by UTF-16 code units, and
 * `false` before `true`.
 */
import type { Value, Variable } from "./types.js";

/** Hash key of a tuple or of the values at some of its columns. */
export type Key = Value;

const RELATION_NAME = /^[a-z][A-Za-z0-9_]*$/;
const VARIABLE_NAME = /^[A-Z_][A-Za-z0-9_]*$/;

/** Words that cannot name a relation because the parser reads them otherwise. */
export const RESERVED: ReadonlySet<string> = new Set(["not", "true", "false"]);

/** The key of a list of values: the value itself for one, JSON otherwise. */
export function encodeKey(values: readonly Value[]): Key {
  return values.length === 1 ? values[0]! : JSON.stringify(values);
}

/** Whether `x` is a valid constant. */
export function isValue(x: unknown): x is Value {
  return (
    typeof x === "string" ||
    typeof x === "boolean" ||
    (typeof x === "number" && Number.isFinite(x))
  );
}

/** Whether `x` is a `Variable` object. */
export function isVariable(x: unknown): x is Variable {
  return (
    typeof x === "object" &&
    x !== null &&
    (x as { kind?: unknown }).kind === "variable"
  );
}

/**
 * Checks a constant and returns it with `-0` replaced by `0`. Throws
 * `TypeError` for non-constants and `RangeError` for non-finite numbers.
 */
export function normalizeValue(x: unknown, where: () => string): Value {
  if (typeof x === "string" || typeof x === "boolean") return x;
  if (typeof x === "number") {
    if (!Number.isFinite(x)) {
      throw new RangeError(`${where()}: numbers must be finite, got ${x}`);
    }
    return x === 0 ? 0 : x;
  }
  throw new TypeError(
    `${where()}: expected a string, number or boolean, got ${describe(x)}`,
  );
}

/** Total order on constants: numbers < strings < booleans. */
export function compareValues(a: Value, b: Value): number {
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function rank(v: Value): number {
  return typeof v === "number" ? 0 : typeof v === "string" ? 1 : 2;
}

/** Throws `TypeError` unless `name` can name a relation. */
export function checkRelationName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !RELATION_NAME.test(name)) {
    throw new TypeError(
      `Invalid relation name ${describe(name)}: use a letter a-z followed by letters, digits or _`,
    );
  }
  if (RESERVED.has(name)) {
    throw new TypeError(`"${name}" is reserved and cannot name a relation`);
  }
}

/** Throws `TypeError` unless `name` can name a variable. */
export function checkVariableName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !VARIABLE_NAME.test(name)) {
    throw new TypeError(
      `Invalid variable name ${describe(name)}: use A-Z or _ followed by letters, digits or _`,
    );
  }
}

/** Whether a string can be printed without quotes as a constant. */
export function isBareSymbol(s: string): boolean {
  return RELATION_NAME.test(s) && !RESERVED.has(s);
}

/** A short description of an arbitrary value for error messages. */
export function describe(x: unknown): string {
  if (typeof x === "string") return JSON.stringify(x);
  if (x === null) return "null";
  if (Array.isArray(x)) return "an array";
  if (typeof x === "object") return "an object";
  return String(x);
}
