/**
 * Rule compilation and join planning.
 *
 * A rule is compiled once: variables become numbered slots in a bindings
 * array, relation names become relation records, and each anonymous `_` in
 * a positive atom becomes a fresh slot (in a negated atom it stays a
 * wildcard, so `!edge(X, _)` means "X has no outgoing edge").
 *
 * A plan is the order in which a rule body is joined. Plans are built
 * greedily, as in the System R tradition of left-deep nested-loop joins
 * (Selinger et al. 1979), using only static information:
 *
 * 1. In a semi-naive variant the delta literal goes first, since the delta
 *    is usually the smallest input (Bancilhon 1986).
 * 2. Whenever every variable of a comparison or negated atom is bound, it is
 *    applied immediately, so filters prune as early as possible.
 * 3. An `=` with one unbound lone variable and a bound other side becomes an
 *    assignment.
 * 4. Otherwise the next positive atom is the one with the most bound
 *    columns (constants or bound variables), preferring atoms that are fully
 *    bound, which reduces to a membership probe. Among equals, atoms over
 *    lower strata come before atoms over the rule's own recursive
 *    relations, which are typically far larger (a transitive closure is
 *    quadratic in its edges); remaining ties keep source order.
 *
 * Each atom scan looks up the hash index on its bound columns (see
 * `table.ts`), which makes every join step a hash join.
 */
import type { RelInfo } from "./compile.js";
import { indexSpec, type IndexSpec } from "./table.js";
import type {
  AggregateFunction,
  ArithmeticOperator,
  Atom,
  ComparisonOperator,
  Expression,
  Literal,
  Rule,
  Term,
  Value,
} from "./types.js";
import { isVariable, normalizeValue } from "./values.js";

/** A compiled term: a bindings slot, a constant, or a wildcard (negation only). */
export type CTerm =
  | { readonly kind: "slot"; readonly slot: number }
  | { readonly kind: "const"; readonly value: Value }
  | { readonly kind: "any" };

/** A compiled expression. */
export type CExpr =
  | CTerm
  | { readonly kind: "binary"; readonly op: ArithmeticOperator; readonly left: CExpr; readonly right: CExpr };

/** A compiled body literal. */
export type CLiteral =
  | { readonly kind: "atom"; readonly rel: RelInfo; readonly terms: readonly CTerm[] }
  | { readonly kind: "not"; readonly rel: RelInfo; readonly terms: readonly CTerm[] }
  | { readonly kind: "comparison"; readonly op: ComparisonOperator; readonly left: CExpr; readonly right: CExpr };

/** An aggregate at head column `col`; `slot` is -1 for `count`. */
export interface CAggregate {
  readonly col: number;
  readonly fn: AggregateFunction;
  readonly slot: number;
}

/** One step of a plan. `bind` and `check` hold flat `[column, slot]` pairs. */
export type Step =
  | {
      readonly kind: "scan";
      readonly rel: RelInfo;
      /** Read the plan's delta source instead of the relation's state. */
      readonly delta: boolean;
      readonly spec: IndexSpec;
      readonly key: readonly CTerm[];
      readonly bind: readonly number[];
      readonly check: readonly number[];
    }
  | {
      readonly kind: "absent";
      readonly rel: RelInfo;
      readonly spec: IndexSpec;
      readonly key: readonly CTerm[];
    }
  | { readonly kind: "filter"; readonly op: ComparisonOperator; readonly left: CExpr; readonly right: CExpr }
  | { readonly kind: "assign"; readonly slot: number; readonly expr: CExpr };

/** An ordered join. */
export interface Plan {
  readonly steps: readonly Step[];
  readonly hasArithmetic?: boolean;
}

const ANY: CTerm = Object.freeze({ kind: "any" });

/** Assigns slot numbers to variable names. */
class Slots {
  readonly names: string[] = [];
  private readonly map = new Map<string, number>();

  get(name: string): number {
    let slot = this.map.get(name);
    if (slot === undefined) {
      slot = this.names.length;
      this.names.push(name);
      this.map.set(name, slot);
    }
    return slot;
  }

  fresh(): number {
    this.names.push("_");
    return this.names.length - 1;
  }
}

function compileTerm(term: Term, slots: Slots, negated: boolean): CTerm {
  if (isVariable(term)) {
    if (term.name === "_") return negated ? ANY : { kind: "slot", slot: slots.fresh() };
    return { kind: "slot", slot: slots.get(term.name) };
  }
  return { kind: "const", value: normalizeValue(term, () => "Constant") };
}

function compileExpression(root: Expression, slots: Slots): CExpr {
  type Frame =
    | { stage: 0; expr: Expression }
    | { stage: 1; op: ArithmeticOperator };

  const work: Frame[] = [{ stage: 0, expr: root }];
  const out: CExpr[] = [];
  while (work.length > 0) {
    const f = work.pop()!;
    if (f.stage === 1) {
      const right = out.pop()!;
      const left = out.pop()!;
      out.push({ kind: "binary", op: f.op, left, right });
      continue;
    }
    const e = f.expr;
    if (typeof e === "object" && e !== null && e.kind === "binary") {
      work.push({ stage: 1, op: e.op });
      work.push({ stage: 0, expr: e.right });
      work.push({ stage: 0, expr: e.left });
    } else {
      out.push(compileTerm(e as Term, slots, false));
    }
  }
  return out[0]!;
}

function compileBody(body: readonly Literal[], resolve: (atom: Atom) => RelInfo, slots: Slots): CLiteral[] {
  return body.map((lit): CLiteral => {
    switch (lit.kind) {
      case "atom":
        return { kind: "atom", rel: resolve(lit), terms: lit.terms.map((t) => compileTerm(t as Term, slots, false)) };
      case "not":
        return {
          kind: "not",
          rel: resolve(lit.atom),
          terms: lit.atom.terms.map((t) => compileTerm(t as Term, slots, true)),
        };
      case "comparison":
        return {
          kind: "comparison",
          op: lit.op,
          left: compileExpression(lit.left, slots),
          right: compileExpression(lit.right, slots),
        };
    }
  });
}

/** A rule ready for evaluation, with its plans cached. */
export class CompiledRule {
  /** The user's rule; null for the generated copy rules (`p :- p's inserted facts`). */
  readonly source: Rule | null;
  readonly head: RelInfo;
  /** Head arguments; null at aggregate positions. */
  readonly headTerms: readonly (CTerm | null)[];
  /** Head aggregates; empty for ordinary rules. */
  readonly aggregates: readonly CAggregate[];
  /** Head columns that are not aggregates: the grouping key. */
  readonly groupCols: readonly number[];
  readonly groupSpec: IndexSpec;
  readonly body: readonly CLiteral[];
  readonly slotCount: number;
  /** Positions of positive body atoms in the head's own stratum. Set by stratification. */
  recursive: readonly number[] = [];
  private readonly plans = new Map<number, Plan>();
  private headBound: Plan | undefined;

  constructor(
    source: Rule | null,
    head: RelInfo,
    headTerms: readonly (CTerm | null)[],
    aggregates: readonly CAggregate[],
    body: readonly CLiteral[],
    slotCount: number,
  ) {
    this.source = source;
    this.head = head;
    this.headTerms = headTerms;
    this.aggregates = aggregates;
    this.body = body;
    this.slotCount = slotCount;
    const groupCols: number[] = [];
    headTerms.forEach((t, col) => {
      if (t !== null) groupCols.push(col);
    });
    this.groupCols = groupCols;
    this.groupSpec = indexSpec(groupCols);
  }

  /** Whether this is a generated copy rule rather than a user rule. */
  get identity(): boolean {
    return this.source === null;
  }

  /** The plan with body literal `delta` read from a delta source (-1: none). */
  plan(delta: number): Plan {
    let plan = this.plans.get(delta);
    if (!plan) {
      plan = buildPlan(this.body, delta, [], this.recursive);
      this.plans.set(delta, plan);
    }
    return plan;
  }

  /**
   * The plan with every head variable outside aggregates already bound: used
   * to test whether one fact is derivable, and to recompute one group.
   */
  boundPlan(): Plan {
    if (!this.headBound) {
      const slots: number[] = [];
      for (const t of this.headTerms) if (t && t.kind === "slot") slots.push(t.slot);
      this.headBound = buildPlan(this.body, -1, slots, this.recursive);
    }
    return this.headBound;
  }
}

/** Compiles a user rule whose facts go to `head`. */
export function compileRule(rule: Rule, head: RelInfo, resolve: (atom: Atom) => RelInfo): CompiledRule {
  const slots = new Slots();
  const body = compileBody(rule.body, resolve, slots);
  const headTerms: (CTerm | null)[] = [];
  const aggregates: CAggregate[] = [];
  rule.head.terms.forEach((t, col) => {
    if (typeof t === "object" && t.kind === "aggregate") {
      headTerms.push(null);
      aggregates.push({ col, fn: t.fn, slot: t.variable ? slots.get(t.variable.name) : -1 });
    } else {
      headTerms.push(compileTerm(t, slots, false));
    }
  });
  return new CompiledRule(rule, head, headTerms, aggregates, body, slots.names.length);
}

/** The generated rule `to(X1..Xn) :- from(X1..Xn)`. */
export function copyRule(from: RelInfo, to: RelInfo): CompiledRule {
  const terms: CTerm[] = [];
  for (let i = 0; i < from.arity; i++) terms.push({ kind: "slot", slot: i });
  return new CompiledRule(null, to, terms, [], [{ kind: "atom", rel: from, terms }], from.arity);
}

/** A compiled query body and its named variables in order of appearance. */
export interface CompiledQuery {
  readonly body: readonly CLiteral[];
  readonly slotCount: number;
  readonly named: readonly (readonly [string, number])[];
  readonly plan: Plan;
}

/** Compiles a (checked) query body. */
export function compileQuery(body: readonly Literal[], resolve: (atom: Atom) => RelInfo): CompiledQuery {
  const slots = new Slots();
  const compiled = compileBody(body, resolve, slots);
  const named: (readonly [string, number])[] = [];
  slots.names.forEach((name, slot) => {
    if (name !== "_") named.push([name, slot]);
  });
  return { body: compiled, slotCount: slots.names.length, named, plan: buildPlan(compiled, -1, []) };
}

function exprBound(root: CExpr, bound: ReadonlySet<number>): boolean {
  const stack: CExpr[] = [root];
  while (stack.length > 0) {
    const e = stack.pop()!;
    switch (e.kind) {
      case "slot":
        if (!bound.has(e.slot)) return false;
        break;
      case "const":
        break;
      case "any":
        return false;
      case "binary":
        stack.push(e.right, e.left);
        break;
    }
  }
  return true;
}

function collectExprSlots(root: CExpr, out: Set<number>): void {
  const stack: CExpr[] = [root];
  while (stack.length > 0) {
    const e = stack.pop()!;
    if (e.kind === "slot") out.add(e.slot);
    else if (e.kind === "binary") stack.push(e.right, e.left);
  }
}

/** Collects slots appearing inside any `binary` arithmetic sub-expression of `root`. */
function collectArithmeticSlots(root: CExpr, out: Set<number> = new Set()): Set<number> {
  const stack: CExpr[] = [root];
  while (stack.length > 0) {
    const e = stack.pop()!;
    if (e.kind === "binary") collectExprSlots(e, out);
  }
  return out;
}

function hasArithmetic(root: CExpr): boolean {
  return root.kind === "binary";
}

function hasDivision(root: CExpr): boolean {
  const stack: CExpr[] = [root];
  while (stack.length > 0) {
    const e = stack.pop()!;
    if (e.kind === "binary") {
      if (e.op === "/" || e.op === "%") return true;
      stack.push(e.right, e.left);
    }
  }
  return false;
}

function boundColumns(terms: readonly CTerm[], bound: ReadonlySet<number>): number {
  let n = 0;
  for (const t of terms) if (t.kind === "const" || (t.kind === "slot" && bound.has(t.slot))) n++;
  return n;
}

function scanStep(
  lit: Extract<CLiteral, { kind: "atom" | "not" }>,
  delta: boolean,
  bound: Set<number>,
  verifiedBound?: Set<number>,
): Step {
  const cols: number[] = [];
  const key: CTerm[] = [];
  const bind: number[] = [];
  const check: number[] = [];
  const local = new Set<number>();
  lit.terms.forEach((t, col) => {
    if (t.kind === "const" || (t.kind === "slot" && bound.has(t.slot))) {
      cols.push(col);
      key.push(t);
    } else if (t.kind === "slot") {
      if (local.has(t.slot)) check.push(col, t.slot);
      else {
        bind.push(col, t.slot);
        local.add(t.slot);
      }
    }
    if (verifiedBound && t.kind === "slot") {
      verifiedBound.add(t.slot);
    }
  });
  for (const s of local) bound.add(s);
  return { kind: "scan", rel: lit.rel, delta, spec: indexSpec(cols), key, bind, check };
}

function absentStep(lit: Extract<CLiteral, { kind: "not" }>): Step {
  const cols: number[] = [];
  const key: CTerm[] = [];
  lit.terms.forEach((t, col) => {
    if (t.kind !== "any") {
      cols.push(col);
      key.push(t);
    }
  });
  return { kind: "absent", rel: lit.rel, spec: indexSpec(cols), key };
}

/**
 * Orders `body` into a plan. `delta` is the literal read from the delta
 * source (-1 for none); `preBound` lists slots bound before the plan runs;
 * `recursive` lists atoms over the head's own stratum, joined last among
 * equally bound atoms.
 */
export function buildPlan(
  body: readonly CLiteral[],
  delta: number,
  preBound: Iterable<number>,
  recursive: readonly number[] = [],
): Plan {
  const bound = new Set<number>(preBound);
  // Slots whose values have been positively grounded by a body `atom` scan (or `=` from verified slots).
  const verifiedBound = new Set<number>();
  const remaining: number[] = [];
  for (let i = 0; i < body.length; i++) if (i !== delta) remaining.push(i);
  const steps: Step[] = [];
  const take = (i: number) => remaining.splice(remaining.indexOf(i), 1);

  if (delta >= 0) {
    const lit = body[delta]!;
    if (lit.kind === "comparison") throw new Error("A comparison cannot be a delta literal");
    steps.push(scanStep(lit, true, bound, lit.kind === "atom" ? verifiedBound : undefined));
    // A negated delta literal binds its variables from the delta, then must
    // still be checked against the state being evaluated.
    if (lit.kind === "not") steps.push(absentStep(lit));
  }

  const positiveAtomMentionsAny = (slots: ReadonlySet<number>): boolean => {
    if (slots.size === 0) return false;
    for (const i of remaining) {
      const lit = body[i]!;
      if (lit.kind !== "atom") continue;
      for (const t of lit.terms) {
        if (t.kind === "slot" && slots.has(t.slot)) return true;
      }
    }
    return false;
  };

  const connectedComponentSlots = (seedSlots: ReadonlySet<number>, excludeSlot?: number): Set<number> => {
    const comp = new Set<number>();
    for (const s of seedSlots) {
      if (s !== excludeSlot) comp.add(s);
    }
    if (comp.size === 0) return comp;
    for (let changed = true; changed; ) {
      changed = false;
      for (const lit of body) {
        if (lit.kind === "atom") {
          let touches = false;
          for (const t of lit.terms) {
            if (t.kind === "slot" && t.slot !== excludeSlot && comp.has(t.slot)) {
              touches = true;
              break;
            }
          }
          if (touches) {
            for (const t of lit.terms) {
              if (t.kind === "slot" && t.slot !== excludeSlot && !comp.has(t.slot)) {
                comp.add(t.slot);
                changed = true;
              }
            }
          }
        } else if (lit.kind === "comparison" && !hasArithmetic(lit.left) && !hasArithmetic(lit.right)) {
          const slots = new Set<number>();
          collectExprSlots(lit.left, slots);
          collectExprSlots(lit.right, slots);
          if (excludeSlot !== undefined) slots.delete(excludeSlot);
          let touches = false;
          for (const s of slots) {
            if (comp.has(s)) {
              touches = true;
              break;
            }
          }
          if (touches) {
            for (const s of slots) {
              if (!comp.has(s)) {
                comp.add(s);
                changed = true;
              }
            }
          }
        }
      }
    }
    return comp;
  };

  const arithmeticReady = (arithSlots: ReadonlySet<number>, targetSlot?: number): boolean => {
    for (const s of arithSlots) {
      if (!verifiedBound.has(s)) return false;
    }
    return !positiveAtomMentionsAny(connectedComponentSlots(arithSlots, targetSlot));
  };

  const scheduledEqualities: Array<{ readonly left: CExpr; readonly right: CExpr }> = [];
  const propagateVerifiedEqualities = (): void => {
    for (let changed = true; changed; ) {
      changed = false;
      for (const eqLit of scheduledEqualities) {
        if (eqLit.left.kind === "slot" && !verifiedBound.has(eqLit.left.slot) && exprBound(eqLit.right, verifiedBound)) {
          verifiedBound.add(eqLit.left.slot);
          changed = true;
        }
        if (eqLit.right.kind === "slot" && !verifiedBound.has(eqLit.right.slot) && exprBound(eqLit.left, verifiedBound)) {
          verifiedBound.add(eqLit.right.slot);
          changed = true;
        }
      }
    }
  };

  for (;;) {
    for (let progressed = true; progressed; ) {
      progressed = false;
      // 1. Schedule non-throwing guards first: negated atoms, non-arithmetic comparisons,
      // and fully-bound positive atom membership probes.
      for (const i of [...remaining]) {
        const lit = body[i]!;
        if (lit.kind === "not" && lit.terms.every((t) => t.kind !== "slot" || bound.has(t.slot))) {
          steps.push(absentStep(lit));
          take(i);
          progressed = true;
        } else if (
          lit.kind === "comparison" &&
          !hasArithmetic(lit.left) &&
          !hasArithmetic(lit.right) &&
          exprBound(lit.left, bound) &&
          exprBound(lit.right, bound)
        ) {
          steps.push({ kind: "filter", op: lit.op, left: lit.left, right: lit.right });
          if (lit.op === "=") {
            scheduledEqualities.push({ left: lit.left, right: lit.right });
            propagateVerifiedEqualities();
          }
          take(i);
          progressed = true;
        } else if (lit.kind === "atom" && boundColumns(lit.terms, bound) === lit.terms.length) {
          steps.push(scanStep(lit, false, bound, verifiedBound));
          propagateVerifiedEqualities();
          take(i);
          progressed = true;
        }
      }
      if (progressed) continue;

      // 2. Schedule non-arithmetic `=` assignments as soon as their RHS is bound.
      for (const i of remaining) {
        const lit = body[i]!;
        if (lit.kind !== "comparison" || lit.op !== "=") continue;
        let slot = -1;
        let expr: CExpr | undefined;
        if (lit.left.kind === "slot" && !bound.has(lit.left.slot) && !hasArithmetic(lit.right) && exprBound(lit.right, bound)) {
          slot = lit.left.slot;
          expr = lit.right;
        } else if (lit.right.kind === "slot" && !bound.has(lit.right.slot) && !hasArithmetic(lit.left) && exprBound(lit.left, bound)) {
          slot = lit.right.slot;
          expr = lit.left;
        }
        if (expr) {
          steps.push({ kind: "assign", slot, expr });
          bound.add(slot);
          scheduledEqualities.push({ left: { kind: "slot", slot }, right: expr });
          if (exprBound(expr, verifiedBound)) verifiedBound.add(slot);
          propagateVerifiedEqualities();
          take(i);
          progressed = true;
          break;
        }
      }
      if (progressed) continue;

      // 3a. Schedule division-free (`+`, `-`, `*`) arithmetic filters before `/` and `%`.
      for (const i of [...remaining]) {
        const lit = body[i]!;
        if (lit.kind !== "comparison" || !exprBound(lit.left, bound) || !exprBound(lit.right, bound)) continue;
        if (hasDivision(lit.left) || hasDivision(lit.right)) continue;
        const arithSlots = collectArithmeticSlots(lit.left);
        collectArithmeticSlots(lit.right, arithSlots);
        if (!arithmeticReady(arithSlots)) continue;
        steps.push({ kind: "filter", op: lit.op, left: lit.left, right: lit.right });
        if (lit.op === "=") {
          scheduledEqualities.push({ left: lit.left, right: lit.right });
          propagateVerifiedEqualities();
        }
        take(i);
        progressed = true;
      }
      if (progressed) continue;

      // 3b. Schedule division-free (`+`, `-`, `*`) arithmetic `=` assignments so divisor guards (`D = Y - 3, D != 0`) unlock before `/` and `%`.
      for (const i of remaining) {
        const lit = body[i]!;
        if (lit.kind !== "comparison" || lit.op !== "=") continue;
        let slot = -1;
        let expr: CExpr | undefined;
        if (lit.left.kind === "slot" && !bound.has(lit.left.slot) && !hasDivision(lit.right) && exprBound(lit.right, bound)) {
          const arithSlots = collectArithmeticSlots(lit.right);
          if (arithmeticReady(arithSlots, lit.left.slot)) {
            slot = lit.left.slot;
            expr = lit.right;
          }
        } else if (lit.right.kind === "slot" && !bound.has(lit.right.slot) && !hasDivision(lit.left) && exprBound(lit.left, bound)) {
          const arithSlots = collectArithmeticSlots(lit.left);
          if (arithmeticReady(arithSlots, lit.right.slot)) {
            slot = lit.right.slot;
            expr = lit.left;
          }
        }
        if (expr) {
          steps.push({ kind: "assign", slot, expr });
          bound.add(slot);
          verifiedBound.add(slot);
          propagateVerifiedEqualities();
          take(i);
          progressed = true;
          break;
        }
      }
      if (progressed) continue;

      // 3c. Schedule `/` and `%` arithmetic filters once all safe guards have pruned zero divisors.
      for (const i of [...remaining]) {
        const lit = body[i]!;
        if (lit.kind !== "comparison" || !exprBound(lit.left, bound) || !exprBound(lit.right, bound)) continue;
        const arithSlots = collectArithmeticSlots(lit.left);
        collectArithmeticSlots(lit.right, arithSlots);
        if (!arithmeticReady(arithSlots)) continue;
        steps.push({ kind: "filter", op: lit.op, left: lit.left, right: lit.right });
        if (lit.op === "=") {
          scheduledEqualities.push({ left: lit.left, right: lit.right });
          propagateVerifiedEqualities();
        }
        take(i);
        progressed = true;
      }
      if (progressed) continue;

      // 4. Schedule `/` and `%` arithmetic `=` assignments under the same verified-domain guarantee.
      for (const i of remaining) {
        const lit = body[i]!;
        if (lit.kind !== "comparison" || lit.op !== "=") continue;
        let slot = -1;
        let expr: CExpr | undefined;
        if (lit.left.kind === "slot" && !bound.has(lit.left.slot) && exprBound(lit.right, bound)) {
          const arithSlots = collectArithmeticSlots(lit.right);
          if (arithmeticReady(arithSlots, lit.left.slot)) {
            slot = lit.left.slot;
            expr = lit.right;
          }
        } else if (lit.right.kind === "slot" && !bound.has(lit.right.slot) && exprBound(lit.left, bound)) {
          const arithSlots = collectArithmeticSlots(lit.left);
          if (arithmeticReady(arithSlots, lit.right.slot)) {
            slot = lit.right.slot;
            expr = lit.left;
          }
        }
        if (expr) {
          steps.push({ kind: "assign", slot, expr });
          bound.add(slot);
          verifiedBound.add(slot);
          propagateVerifiedEqualities();
          take(i);
          progressed = true;
          break;
        }
      }
    }
    if (remaining.length === 0) break;

    let best = -1;
    let bestScore = -1;
    for (const i of remaining) {
      const lit = body[i]!;
      if (lit.kind !== "atom") continue;
      const n = boundColumns(lit.terms, bound);
      const score = n + (n === lit.terms.length ? 0.5 : 0) + (recursive.includes(i) ? 0 : 0.25);
      if (score > bestScore) {
        best = i;
        bestScore = score;
      }
    }
    if (best < 0) throw new Error("No literal can be evaluated: the body is not range-restricted");
    steps.push(scanStep(body[best] as Extract<CLiteral, { kind: "atom" }>, false, bound, verifiedBound));
    propagateVerifiedEqualities();
    take(best);
  }
  const planHasArithmetic = steps.some(
    (s) =>
      (s.kind === "filter" && (hasArithmetic(s.left) || hasArithmetic(s.right))) ||
      (s.kind === "assign" && hasArithmetic(s.expr)),
  );
  return { steps, hasArithmetic: planHasArithmetic };
}
