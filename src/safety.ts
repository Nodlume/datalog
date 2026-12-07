/**
 * Well-formedness and safety checks for rules and queries.
 *
 * Shape checks reject malformed syntax objects with `TypeError` (bad names,
 * non-finite constants, aggregates outside a head). The safety check is the
 * classic range restriction of Datalog (see Abiteboul, Hull & Vianu 1995,
 * section 5.2; Ullman 1988): every variable in the head, in a negated atom,
 * in a comparison or in an aggregate must be bound by a positive body atom.
 * Equality extends this in the usual way: `Z = expr` binds `Z` when every
 * variable of `expr` is bound, computed as a fixpoint so assignments may
 * chain. A range-restricted rule derives only finitely many facts from
 * finitely many facts, unless arithmetic manufactures new numbers, which
 * the evaluator's limits guard against.
 */
import { SafetyError } from "./errors.js";
import { format } from "./format.js";
import type {
  Aggregate,
  AggregateFunction,
  ArithmeticOperator,
  Atom,
  BinaryExpression,
  ComparisonOperator,
  Expression,
  Literal,
  Rule,
  Term,
} from "./types.js";
import {
  checkRelationName,
  checkVariableName,
  describe,
  isVariable,
  normalizeValue,
} from "./values.js";

const AGGREGATES: ReadonlySet<string> = new Set(["count", "sum", "min", "max"]);
const COMPARISONS: ReadonlySet<string> = new Set(["=", "!=", "<", "<=", ">", ">="]);
const ARITHMETIC: ReadonlySet<string> = new Set(["+", "-", "*", "/", "%"]);

const canonicalRules = new WeakSet<Rule>();
const canonicalExpressions = new WeakSet<BinaryExpression>();

export function markCanonicalRule(rule: Rule): Rule {
  canonicalRules.add(rule);
  return rule;
}

function kindOf(x: unknown): unknown {
  return typeof x === "object" && x !== null ? (x as { kind?: unknown }).kind : undefined;
}

function checkTerm(term: unknown, where: () => string): void {
  if (isVariable(term)) {
    checkVariableName(term.name);
    return;
  }
  normalizeValue(term, where);
}

function checkAggregate(agg: Aggregate, where: () => string): void {
  if (!AGGREGATES.has(agg.fn)) {
    throw new TypeError(`${where()}: unknown aggregate ${describe(agg.fn)}`);
  }
  if (agg.fn === "count") {
    if (agg.variable !== undefined) {
      throw new TypeError(
        `${where()}: count() takes no variable; it counts the distinct assignments of the body variables`,
      );
    }
    return;
  }
  if (!isVariable(agg.variable) || agg.variable.name === "_") {
    throw new TypeError(`${where()}: ${agg.fn}() needs a named variable`);
  }
  checkVariableName(agg.variable.name);
}

/**
 * Checks the shape of an atom. Throws `TypeError` for a bad relation name,
 * bad terms, or an aggregate when `allowAggregates` is false.
 */
export function checkAtom(atom: unknown, allowAggregates: boolean): asserts atom is Atom {
  if (kindOf(atom) !== "atom") {
    throw new TypeError(`Expected an atom, got ${describe(atom)}`);
  }
  const a = atom as Atom;
  checkRelationName(a.relation);
  if (!Array.isArray(a.terms)) {
    throw new TypeError(`Atom "${a.relation}": terms must be an array`);
  }
  const where = () => `Atom "${a.relation}"`;
  for (let i = 0; i < a.terms.length; i++) {
    if (!Object.hasOwn(a.terms, i)) {
      throw new TypeError(`Atom "${a.relation}": terms cannot be a sparse array`);
    }
    const term = a.terms[i];
    if (kindOf(term) === "aggregate") {
      if (!allowAggregates) {
        throw new TypeError(
          `Atom "${a.relation}": aggregates are only allowed in rule heads`,
        );
      }
      checkAggregate(term as Aggregate, where);
    } else {
      checkTerm(term, where);
    }
  }
}

export function checkExpression(root: unknown, where: () => string): asserts root is Expression {
  type Frame =
    | { stage: 0; node: unknown }
    | { stage: 1; raw: object };

  const stack: Frame[] = [{ stage: 0, node: root }];
  const active = new Set<object>();
  const checked = new Set<object>();
  while (stack.length > 0) {
    const f = stack.pop()!;
    if (f.stage === 1) {
      active.delete(f.raw);
      checked.add(f.raw);
      continue;
    }
    const e = f.node;
    if (kindOf(e) === "binary") {
      const obj = e as object;
      if (canonicalExpressions.has(obj as BinaryExpression) || checked.has(obj)) continue;
      if (active.has(obj)) throw new TypeError(`${where()}: cyclic expression is not allowed`);
      const b = e as { op: unknown; left: unknown; right: unknown };
      if (typeof b.op !== "string" || !ARITHMETIC.has(b.op)) {
        throw new TypeError(`${where()}: unknown arithmetic operator ${describe(b.op)}`);
      }
      active.add(obj);
      stack.push({ stage: 1, raw: obj });
      stack.push({ stage: 0, node: b.right });
      stack.push({ stage: 0, node: b.left });
      continue;
    }
    checkTerm(e, where);
  }
}

/** Checks the shape of a body literal. Throws `TypeError` when malformed. */
export function checkLiteral(lit: unknown): asserts lit is Literal {
  switch (kindOf(lit)) {
    case "atom":
      checkAtom(lit, false);
      return;
    case "not":
      checkAtom((lit as { atom: unknown }).atom, false);
      return;
    case "comparison": {
      const c = lit as { op: unknown; left: unknown; right: unknown };
      if (typeof c.op !== "string" || !COMPARISONS.has(c.op)) {
        throw new TypeError(`Unknown comparison operator ${describe(c.op)}`);
      }
      const where = () => `Comparison "${String(c.op)}"`;
      checkExpression(c.left, where);
      checkExpression(c.right, where);
      return;
    }
    default:
      throw new TypeError(
        `Expected an atom, a negation or a comparison, got ${describe(lit)}`,
      );
  }
}

/**
 * Checks that `rule` is well formed and range-restricted. Throws `TypeError`
 * for malformed rules and `SafetyError` for unsafe ones.
 */
export function checkRule(rule: unknown): asserts rule is Rule {
  if (kindOf(rule) !== "rule") {
    throw new TypeError(`Expected a rule, got ${describe(rule)}`);
  }
  const r = rule as Rule;
  checkAtom(r.head, true);
  if (!Array.isArray(r.body)) {
    throw new TypeError(`Rule for "${r.head.relation}": body must be an array`);
  }
  for (let i = 0; i < r.body.length; i++) {
    if (!Object.hasOwn(r.body, i)) {
      throw new TypeError(`Rule for "${r.head.relation}": body cannot be a sparse array`);
    }
    checkLiteral(r.body[i]);
  }
  if (r.body.length === 0 && r.head.terms.some((t) => kindOf(t) === "aggregate")) {
    throw new SafetyError(
      `Unsafe rule for "${r.head.relation}": an aggregate rule requires a non-empty body`,
      "_",
    );
  }
  rangeRestrict(r.head, r.body, () => `rule "${format(r)}"`);
}

function cloneCanonicalTerm(term: unknown, where: () => string): Term {
  if (isVariable(term)) {
    const name = term.name;
    checkVariableName(name);
    return Object.freeze({ kind: "variable", name });
  }
  return normalizeValue(term, where);
}

export function cloneCanonicalExpression(root: unknown, where: () => string): Expression {
  if (typeof root === "object" && root !== null && canonicalExpressions.has(root as BinaryExpression)) {
    return root as BinaryExpression;
  }
  type Frame =
    | { stage: 0; node: unknown }
    | { stage: 1; op: ArithmeticOperator; raw: object };

  const work: Frame[] = [{ stage: 0, node: root }];
  const out: Expression[] = [];
  const active = new Set<object>();
  const memo = new Map<object, Expression>();

  while (work.length > 0) {
    const f = work.pop()!;
    if (f.stage === 1) {
      active.delete(f.raw);
      const right = out.pop()!;
      const left = out.pop()!;
      const built: BinaryExpression = Object.freeze({ kind: "binary", op: f.op, left, right });
      canonicalExpressions.add(built);
      memo.set(f.raw, built);
      out.push(built);
      continue;
    }
    const e = f.node;
    if (typeof e === "object" && e !== null && canonicalExpressions.has(e as BinaryExpression)) {
      out.push(e as BinaryExpression);
      continue;
    }
    if (kindOf(e) === "binary") {
      const obj = e as object;
      if (active.has(obj)) throw new TypeError(`${where()}: cyclic expression is not allowed`);
      const cached = memo.get(obj);
      if (cached !== undefined) {
        out.push(cached);
        continue;
      }
      const b = e as { op: unknown; left: unknown; right: unknown };
      if (typeof b.op !== "string" || !ARITHMETIC.has(b.op)) {
        throw new TypeError(`${where()}: unknown arithmetic operator ${describe(b.op)}`);
      }
      active.add(obj);
      work.push({ stage: 1, op: b.op as ArithmeticOperator, raw: obj });
      work.push({ stage: 0, node: b.right });
      work.push({ stage: 0, node: b.left });
      continue;
    }
    out.push(cloneCanonicalTerm(e, where));
  }
  return out[0]!;
}

function cloneCanonicalAtom(atom: unknown, allowAggregates: boolean): Atom {
  if (kindOf(atom) !== "atom") {
    throw new TypeError(`Expected an atom, got ${describe(atom)}`);
  }
  const a = atom as { relation: unknown; terms: unknown };
  const relation = a.relation;
  checkRelationName(relation);
  if (!Array.isArray(a.terms)) {
    throw new TypeError(`Atom "${relation}": terms must be an array`);
  }
  const where = () => `Atom "${relation}"`;
  const terms: (Term | Aggregate)[] = new Array(a.terms.length);
  for (let i = 0; i < a.terms.length; i++) {
    if (!Object.hasOwn(a.terms, i)) {
      throw new TypeError(`Atom "${relation}": terms cannot be a sparse array`);
    }
    const term = a.terms[i];
    if (kindOf(term) === "aggregate") {
      if (!allowAggregates) {
        throw new TypeError(`Atom "${relation}": aggregates are only allowed in rule heads`);
      }
      const agg = term as { fn: unknown; variable?: unknown };
      if (typeof agg.fn !== "string" || !AGGREGATES.has(agg.fn)) {
        throw new TypeError(`${where()}: unknown aggregate ${describe(agg.fn)}`);
      }
      const fn = agg.fn as AggregateFunction;
      if (fn === "count") {
        if (agg.variable !== undefined) {
          throw new TypeError(
            `${where()}: count() takes no variable; it counts the distinct assignments of the body variables`,
          );
        }
        terms[i] = Object.freeze({ kind: "aggregate", fn });
      } else {
        if (!isVariable(agg.variable)) {
          throw new TypeError(`${where()}: ${fn}() needs a named variable`);
        }
        const varName = agg.variable.name;
        if (varName === "_") {
          throw new TypeError(`${where()}: ${fn}() needs a named variable`);
        }
        checkVariableName(varName);
        terms[i] = Object.freeze({
          kind: "aggregate",
          fn,
          variable: Object.freeze({ kind: "variable", name: varName }),
        });
      }
    } else {
      terms[i] = cloneCanonicalTerm(term, where);
    }
  }
  return Object.freeze({ kind: "atom", relation, terms: Object.freeze(terms) });
}

export function canonicalizeLiteral(lit: unknown): Literal {
  switch (kindOf(lit)) {
    case "atom":
      return cloneCanonicalAtom(lit, false);
    case "not":
      return Object.freeze({ kind: "not", atom: cloneCanonicalAtom((lit as { atom: unknown }).atom, false) });
    case "comparison": {
      const c = lit as { op: unknown; left: unknown; right: unknown };
      const op = c.op;
      if (typeof op !== "string" || !COMPARISONS.has(op)) {
        throw new TypeError(`Unknown comparison operator ${describe(op)}`);
      }
      const where = () => `Comparison "${op}"`;
      const left = cloneCanonicalExpression(c.left, where);
      const right = cloneCanonicalExpression(c.right, where);
      return Object.freeze({ kind: "comparison", op: op as ComparisonOperator, left, right });
    }
    default:
      throw new TypeError(`Expected an atom, a negation or a comparison, got ${describe(lit)}`);
  }
}

/**
 * Validates, deep-clones, and freezes `rule` into a canonical immutable `Rule`
 * so getter side effects or subsequent caller mutations cannot diverge ASTs.
 * Already-canonical rules built by `rule()` keep their identity.
 */
export function canonicalizeRule(rule: unknown): Rule {
  if (typeof rule === "object" && rule !== null && canonicalRules.has(rule as Rule)) {
    return rule as Rule;
  }
  if (kindOf(rule) !== "rule") {
    throw new TypeError(`Expected a rule, got ${describe(rule)}`);
  }
  const r = rule as { head: unknown; body: unknown };
  const head = cloneCanonicalAtom(r.head, true);
  if (!Array.isArray(r.body)) {
    throw new TypeError(`Rule for "${head.relation}": body must be an array`);
  }
  const body: Literal[] = new Array(r.body.length);
  for (let i = 0; i < r.body.length; i++) {
    if (!Object.hasOwn(r.body, i)) {
      throw new TypeError(`Rule for "${head.relation}": body cannot be a sparse array`);
    }
    body[i] = canonicalizeLiteral(r.body[i]);
  }
  if (body.length === 0 && head.terms.some((t) => kindOf(t) === "aggregate")) {
    throw new SafetyError(
      `Unsafe rule for "${head.relation}": an aggregate rule requires a non-empty body`,
      "_",
    );
  }
  const frozenRule: Rule = Object.freeze({ kind: "rule", head, body: Object.freeze(body) });
  rangeRestrict(frozenRule.head, frozenRule.body, () => `rule "${format(frozenRule)}"`);
  return markCanonicalRule(frozenRule);
}

/**
 * Checks that a query body is well formed and range-restricted: variables in
 * negations and comparisons must be bound by a positive atom.
 */
export function canonicalizeQuery(body: readonly unknown[]): readonly Literal[] {
  if (!Array.isArray(body) || body.length === 0) {
    throw new TypeError("Query must contain at least one literal");
  }
  const lits: Literal[] = new Array(body.length);
  for (let i = 0; i < body.length; i++) {
    if (!Object.hasOwn(body, i)) throw new TypeError("Query body cannot be a sparse array");
    lits[i] = canonicalizeLiteral(body[i]);
  }
  const frozen = Object.freeze(lits);
  rangeRestrict(null, frozen, () => `query "${frozen.map((l) => format(l)).join(", ")}"`);
  return frozen;
}

export function checkQuery(body: readonly unknown[]): asserts body is readonly Literal[] {
  canonicalizeQuery(body);
}

/** Names of the variables in an expression, in order, with repeats. */
export function expressionVariables(e: Expression, out: string[] = []): string[] {
  const stack: Expression[] = [e];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (typeof cur !== "object" || cur === null) continue;
    if (cur.kind === "variable") out.push(cur.name);
    else {
      stack.push(cur.right, cur.left);
    }
  }
  return out;
}

function rangeRestrict(head: Atom | null, body: readonly Literal[], label: () => string): void {
  const bound = new Set<string>();
  for (const lit of body) {
    if (lit.kind !== "atom") continue;
    for (const t of lit.terms) if (isVariable(t) && t.name !== "_") bound.add(t.name);
  }
  // Assignments through `=`, to a fixpoint so they may chain in any order.
  const equalities = body.filter(
    (l): l is Extract<Literal, { kind: "comparison" }> => l.kind === "comparison" && l.op === "=",
  );
  const allBound = (e: Expression) => expressionVariables(e).every((v) => bound.has(v));
  for (let changed = true; changed; ) {
    changed = false;
    for (const eq of equalities) {
      for (const [target, source] of [
        [eq.left, eq.right],
        [eq.right, eq.left],
      ] as const) {
        if (isVariable(target) && target.name !== "_" && !bound.has(target.name) && allBound(source)) {
          bound.add(target.name);
          changed = true;
        }
      }
    }
  }

  const unbound = (name: string, where: string): never => {
    throw new SafetyError(
      `Unsafe ${label()}: variable ${name} in ${where} is not bound by a positive body atom (or by "=" from bound variables)`,
      name,
    );
  };
  const anonymous = (where: string): never => {
    throw new SafetyError(
      `Unsafe ${label()}: the anonymous variable _ cannot appear in ${where}`,
      "_",
    );
  };

  if (head) {
    for (const t of head.terms) {
      if (isVariable(t)) {
        if (t.name === "_") anonymous("the head");
        if (!bound.has(t.name)) unbound(t.name, "the head");
      } else if (typeof t === "object" && t.variable && !bound.has(t.variable.name)) {
        unbound(t.variable.name, `the aggregate ${format(t)}`);
      }
    }
  }
  for (const lit of body) {
    if (lit.kind === "not") {
      for (const t of lit.atom.terms) {
        if (isVariable(t) && t.name !== "_" && !bound.has(t.name)) {
          unbound(t.name, `"${format(lit)}"`);
        }
      }
    } else if (lit.kind === "comparison") {
      for (const name of [...expressionVariables(lit.left), ...expressionVariables(lit.right)]) {
        if (name === "_") anonymous(`"${format(lit)}"`);
        if (!bound.has(name)) unbound(name, `"${format(lit)}"`);
      }
    }
  }
}
