/**
 * Plan execution: a nested-loop join over hash-indexed sources.
 *
 * Variable bindings live in one array of slots that the steps fill in
 * order. A scan step probes the index on its bound columns and, for each
 * matching tuple, binds the remaining columns and continues with the next
 * step; filters, negation checks and assignments either continue or prune.
 * Because the plan fixes which slots are bound at each step, nothing needs
 * to be unbound on backtracking. Each complete binding is passed to `emit`,
 * which may return `true` to stop the enumeration early.
 *
 * Over sets, this enumerates every satisfying assignment of the body
 * variables exactly once, which is what aggregates count.
 */
import type { RelInfo } from "./compile.js";
import { formatValue } from "./format.js";
import type { CExpr, CTerm, Plan } from "./plan.js";
import { SCAN, tickStep, type Source, type StepBudget } from "./table.js";
import type { ArithmeticOperator, ComparisonOperator, Tuple, Value } from "./types.js";
import { compareValues, encodeKey, type Key } from "./values.js";

/** Where a plan reads from. */
export interface ExecContext {
  /** The source for a relation's non-delta literals. */
  readonly state: (rel: RelInfo) => Source;
  /** The source for the plan's delta literal, if it has one. */
  readonly delta: Source | null;
  /** Optional per-operation join step budget (`maxSteps`). */
  readonly budget?: StepBudget;
}

/** Reads every relation from its stored table. */
export const CURRENT: ExecContext = Object.freeze({ state: (rel: RelInfo) => rel.table, delta: null });

const STOP = () => true;

/** The value of a term under bindings `b`. */
export function termValue(t: CTerm, b: readonly Value[]): Value {
  return t.kind === "slot" ? b[t.slot]! : (t as { value: Value }).value;
}

function keyOf(terms: readonly CTerm[], b: readonly Value[]): Key {
  if (terms.length === 0) return 0;
  if (terms.length === 1) return termValue(terms[0]!, b);
  const values = new Array<Value>(terms.length);
  for (let i = 0; i < terms.length; i++) values[i] = termValue(terms[i]!, b);
  return encodeKey(values);
}

function arithmetic(op: ArithmeticOperator, l: Value, r: Value): number {
  if (typeof l !== "number" || typeof r !== "number") {
    throw new TypeError(`Arithmetic needs numbers: cannot evaluate ${formatValue(l)} ${op} ${formatValue(r)}`);
  }
  let result: number;
  switch (op) {
    case "+":
      result = l + r;
      break;
    case "-":
      result = l - r;
      break;
    case "*":
      result = l * r;
      break;
    case "/":
    case "%":
      if (r === 0) throw new RangeError(`Division by zero: ${formatValue(l)} ${op} 0`);
      result = op === "/" ? l / r : l % r;
      break;
  }
  if (!Number.isFinite(result)) {
    throw new RangeError(`Arithmetic overflow: ${formatValue(l)} ${op} ${formatValue(r)}`);
  }
  return result + 0; // turns -0 into 0
}

/** Evaluates a compiled expression iteratively. */
export function evaluate(root: CExpr, b: readonly Value[]): Value {
  if (root.kind === "slot") return b[root.slot]!;
  if (root.kind === "const") return root.value;
  if (root.kind === "any") throw new Error("A wildcard has no value");

  type Frame =
    | { stage: 0; expr: CExpr }
    | { stage: 1; op: ArithmeticOperator };

  const work: Frame[] = [{ stage: 0, expr: root }];
  const out: Value[] = [];
  while (work.length > 0) {
    const f = work.pop()!;
    if (f.stage === 1) {
      const r = out.pop()!;
      const l = out.pop()!;
      out.push(arithmetic(f.op, l, r));
      continue;
    }
    const e = f.expr;
    switch (e.kind) {
      case "slot":
        out.push(b[e.slot]!);
        break;
      case "const":
        out.push(e.value);
        break;
      case "binary":
        work.push({ stage: 1, op: e.op });
        work.push({ stage: 0, expr: e.right });
        work.push({ stage: 0, expr: e.left });
        break;
      case "any":
        throw new Error("A wildcard has no value");
    }
  }
  return out[0]!;
}

/** Applies a comparison operator using the total order on constants. */
export function compare(op: ComparisonOperator, l: Value, r: Value): boolean {
  switch (op) {
    case "=":
      return l === r;
    case "!=":
      return l !== r;
    case "<":
      return compareValues(l, r) < 0;
    case "<=":
      return compareValues(l, r) <= 0;
    case ">":
      return compareValues(l, r) > 0;
    case ">=":
      return compareValues(l, r) >= 0;
  }
}

/**
 * Runs `plan` iteratively with bindings `b` (pre-bound slots already set) and
 * calls `emit` for every satisfying assignment. Returns `true` if `emit`
 * stopped the enumeration.
 */
export function execute(plan: Plan, ctx: ExecContext, b: Value[], emit: () => boolean | void): boolean {
  const steps = plan.steps;
  const n = steps.length;
  const budget = ctx.budget;
  if (n === 0) {
    tickStep(budget);
    return emit() === true;
  }
  if (plan.hasArithmetic) {
    for (let k = 0; k < n; k++) {
      const s = steps[k]!;
      if (s.kind === "scan") {
        const src = s.delta ? ctx.delta! : ctx.state(s.rel);
        tickStep(budget);
        if (!src.each(SCAN, 0, STOP)) return false;
      }
    }
  }

  const iters = new Array<Iterator<Tuple> | null>(n).fill(null);
  let i = 0;
  const backtrack = (): void => {
    i--;
    while (i >= 0 && iters[i] === null) i--;
  };

  while (i >= 0) {
    if (i === n) {
      if (emit() === true) return true;
      backtrack();
      continue;
    }
    const step = steps[i]!;
    switch (step.kind) {
      case "scan": {
        let it = iters[i];
        if (it === null) {
          tickStep(budget);
          const source = step.delta ? ctx.delta! : ctx.state(step.rel);
          it = source.iter(step.spec, keyOf(step.key, b));
          iters[i] = it;
        }
        const next = it.next();
        if (next.done) {
          iters[i] = null;
          backtrack();
          continue;
        }
        tickStep(budget);
        const t = next.value;
        const bind = step.bind;
        for (let j = 0; j < bind.length; j += 2) b[bind[j + 1]!] = t[bind[j]!]!;
        const check = step.check;
        let ok = true;
        for (let j = 0; j < check.length; j += 2) {
          if (t[check[j]!] !== b[check[j + 1]!]) {
            ok = false;
            break;
          }
        }
        if (ok) i++;
        continue;
      }
      case "absent": {
        tickStep(budget);
        if (ctx.state(step.rel).each(step.spec, keyOf(step.key, b), STOP)) {
          backtrack();
        } else {
          i++;
        }
        continue;
      }
      case "filter": {
        tickStep(budget);
        if (compare(step.op, evaluate(step.left, b), evaluate(step.right, b))) {
          i++;
        } else {
          backtrack();
        }
        continue;
      }
      case "assign": {
        tickStep(budget);
        b[step.slot] = evaluate(step.expr, b);
        i++;
        continue;
      }
    }
  }
  return false;
}
