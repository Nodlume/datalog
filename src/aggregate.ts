/**
 * Aggregate accumulators for `count`, `sum`, `min` and `max`.
 *
 * An aggregate ranges over the distinct satisfying assignments of all body
 * variables in its group (anonymous variables included), so two employees
 * with the same salary both contribute to a `sum`.
 *
 * `sum` is computed exactly and rounded once, with Shewchuk's adaptive
 * non-overlapping partials (Shewchuk 1997, the algorithm behind Python's
 * `math.fsum`). The result is the correctly rounded sum of the multiset, so
 * it does not depend on the order in which the join enumerates assignments.
 * That is what lets incremental maintenance recompute one group and obtain
 * bit-for-bit the value a full evaluation would.
 */
import { formatValue } from "./format.js";
import type { CAggregate } from "./plan.js";
import type { Value } from "./types.js";
import { compareValues } from "./values.js";

const floatScratch = new DataView(new ArrayBuffer(8));

/** Converts a finite IEEE-754 double `v` into its exact integer multiple of `2^-1074`. */
function floatToScaledBigInt(v: number): bigint {
  if (v === 0) return 0n;
  floatScratch.setFloat64(0, v, false);
  const bits = floatScratch.getBigUint64(0, false);
  const neg = (bits >> 63n) !== 0n;
  const exp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & 0xfffffffffffffn;
  const mant = exp === 0 ? frac : (1n << 52n) | frac;
  const shift = exp === 0 ? 0n : BigInt(exp - 1);
  const mag = mant << shift;
  return neg ? -mag : mag;
}

/** Rounds `total * 2^-1074` to the nearest IEEE-754 double (round-half-to-even), or `±Infinity` on true overflow. */
function scaledBigIntToFloat(total: bigint): number {
  if (total === 0n) return 0;
  const neg = total < 0n;
  const mag = neg ? -total : total;
  const signBit = neg ? 1n << 63n : 0n;

  if (mag < 1n << 52n) {
    floatScratch.setBigUint64(0, signBit | mag, false);
    return floatScratch.getFloat64(0, false);
  }

  const bitLen = mag.toString(2).length;
  let shift = bitLen - 53;
  let sig: bigint;
  if (shift === 0) {
    sig = mag;
  } else {
    const bigShift = BigInt(shift);
    const q = mag >> bigShift;
    const rem = mag & ((1n << bigShift) - 1n);
    const half = 1n << (bigShift - 1n);
    sig = rem > half || (rem === half && (q & 1n) === 1n) ? q + 1n : q;
    if (sig === 1n << 53n) {
      sig >>= 1n;
      shift += 1;
    }
  }

  const exp = shift + 1;
  if (exp >= 2047) {
    return neg ? -Infinity : Infinity;
  }
  const bits = signBit | (BigInt(exp) << 52n) | (sig & 0xfffffffffffffn);
  floatScratch.setBigUint64(0, bits, false);
  return floatScratch.getFloat64(0, false);
}

/**
 * Adds `x` to an exact sum held as non-overlapping partials, smallest first.
 * Returns `true` if all intermediate operations stayed finite, or `false` (without
 * mutating `partials`) if intermediate `x + y` hit `±Infinity` so the caller can
 * promote to exact `BigInt` accumulation.
 */
export function addPartial(partials: number[], x: number): boolean {
  const saved = partials.slice();
  let i = 0;
  for (let j = 0; j < partials.length; j++) {
    let y = partials[j]!;
    if (Math.abs(x) < Math.abs(y)) {
      const t = x;
      x = y;
      y = t;
    }
    const hi = x + y;
    if (!Number.isFinite(hi)) {
      partials.length = 0;
      for (const s of saved) partials.push(s);
      return false;
    }
    const lo = y - (hi - x);
    if (lo !== 0) partials[i++] = lo;
    x = hi;
  }
  partials.length = i;
  if (x !== 0) partials.push(x);
  return true;
}

/** The correctly rounded value of an exact sum held as partials. */
export function roundPartials(partials: readonly number[]): number {
  let n = partials.length;
  if (n === 0) return 0;
  let hi = partials[--n]!;
  let lo = 0;
  while (n > 0) {
    const x = hi;
    const y = partials[--n]!;
    hi = x + y;
    if (!Number.isFinite(hi)) {
      let exact = 0n;
      for (const p of partials) exact += floatToScaledBigInt(p);
      return scaledBigIntToFloat(exact);
    }
    const yr = hi - x;
    lo = y - yr;
    if (lo !== 0) break;
  }
  // Round half to even across the remaining partials.
  if (n > 0 && ((lo < 0 && partials[n - 1]! < 0) || (lo > 0 && partials[n - 1]! > 0))) {
    const y = lo * 2;
    const x = hi + y;
    if (!Number.isFinite(x)) {
      let exact = 0n;
      for (const p of partials) exact += floatToScaledBigInt(p);
      return scaledBigIntToFloat(exact);
    }
    if (y === x - hi) hi = x;
  }
  return hi + 0;
}

/** Exact, order-independent sum of `values` (never corrupting on intermediate overflow). */
export function exactSum(values: Iterable<number>): number {
  const partials: number[] = [];
  let exactBig: bigint | null = null;
  for (const v of values) {
    if (!Number.isFinite(v)) {
      throw new RangeError(`exactSum() requires finite numbers, got ${String(v)}`);
    }
    if (exactBig !== null) {
      exactBig += floatToScaledBigInt(v);
    } else if (!addPartial(partials, v)) {
      exactBig = 0n;
      for (const p of partials) exactBig += floatToScaledBigInt(p);
      partials.length = 0;
      exactBig += floatToScaledBigInt(v);
    }
  }
  return exactBig !== null ? scaledBigIntToFloat(exactBig) : roundPartials(partials);
}

/** Folds the assignments of one group into the values of its aggregates. */
export class GroupAccumulator {
  /** Number of assignments seen. */
  count = 0;
  private readonly aggregates: readonly CAggregate[];
  private readonly sums: number[][];
  private readonly bigSums: (bigint | null)[];
  private readonly extremes: (Value | undefined)[];

  constructor(aggregates: readonly CAggregate[]) {
    this.aggregates = aggregates;
    this.sums = aggregates.map(() => []);
    this.bigSums = aggregates.map(() => null);
    this.extremes = aggregates.map(() => undefined);
  }

  /** Adds one assignment, given as bindings. */
  add(b: readonly Value[]): void {
    this.count++;
    const aggs = this.aggregates;
    for (let i = 0; i < aggs.length; i++) {
      const agg = aggs[i]!;
      if (agg.fn === "count") continue;
      const v = b[agg.slot]!;
      if (agg.fn === "sum") {
        if (typeof v !== "number") {
          throw new TypeError(`sum() needs numbers, got ${formatValue(v)}`);
        }
        const big = this.bigSums[i];
        if (big !== null && big !== undefined) {
          this.bigSums[i] = big + floatToScaledBigInt(v);
        } else {
          const partials = this.sums[i]!;
          if (!addPartial(partials, v)) {
            let acc = 0n;
            for (const p of partials) acc += floatToScaledBigInt(p);
            partials.length = 0;
            this.bigSums[i] = acc + floatToScaledBigInt(v);
          }
        }
      } else {
        const current = this.extremes[i];
        const c = current === undefined ? 0 : compareValues(v, current);
        if (current === undefined || (agg.fn === "min" ? c < 0 : c > 0)) this.extremes[i] = v;
      }
    }
  }

  /** The value of aggregate `i`. Throws `RangeError` if a sum overflows. */
  result(i: number): Value {
    const agg = this.aggregates[i]!;
    if (agg.fn === "count") return this.count;
    if (agg.fn === "sum") {
      const big = this.bigSums[i];
      const total = big !== null && big !== undefined ? scaledBigIntToFloat(big) : roundPartials(this.sums[i]!);
      if (!Number.isFinite(total)) throw new RangeError("sum() overflowed the range of numbers");
      return total;
    }
    return this.extremes[i]!;
  }
}
