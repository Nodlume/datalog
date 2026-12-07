/**
 * Builders for the rule syntax: variables, atoms, relations, negation,
 * comparisons, arithmetic and aggregates. They validate their arguments and
 * return the same plain objects the parser produces.
 *
 * ```ts
 * const [X, Y, Z] = variables("X", "Y", "Z");
 * const edge = relation("edge", 2);
 * const path = relation("path", 2);
 * const rules = [
 *   rule(path(X, Y), edge(X, Y)),
 *   rule(path(X, Y), edge(X, Z), path(Z, Y)),
 * ];
 * ```
 */
import { canonicalizeLiteral, canonicalizeRule, checkAtom, cloneCanonicalExpression } from "./safety.js";
import type {
  Aggregate,
  ArithmeticOperator,
  Atom,
  BinaryExpression,
  Comparison,
  ComparisonOperator,
  Expression,
  Literal,
  Negation,
  Rule,
  Term,
  Variable,
} from "./types.js";
import { checkRelationName, checkVariableName, describe, isVariable, normalizeValue } from "./values.js";

/** Creates a variable. Names start with A-Z or `_`; `_` alone is anonymous. */
export function variable(name: string): Variable {
  checkVariableName(name);
  return Object.freeze({ kind: "variable", name });
}

/**
 * Creates several variables at once:
 * `const [X, Y] = variables("X", "Y")`.
 */
export function variables<const N extends readonly string[]>(
  ...names: N
): { readonly [K in keyof N]: Variable } {
  return names.map(variable) as unknown as { readonly [K in keyof N]: Variable };
}

/** The anonymous variable. Each occurrence matches independently. */
export const _: Variable = Object.freeze({ kind: "variable", name: "_" });

function normalizeTerm(term: Term | Aggregate, relation: string): Term | Aggregate {
  if (typeof term === "object" && term !== null) {
    if (isVariable(term)) {
      const name = term.name;
      checkVariableName(name);
      return Object.freeze({ kind: "variable", name });
    }
    if ((term as { kind?: unknown }).kind === "aggregate") {
      const agg = term as Aggregate;
      if (agg.fn === "count" && agg.variable === undefined) return Object.freeze({ kind: "aggregate", fn: "count" });
      if (agg.fn !== "count" && isVariable(agg.variable) && agg.variable.name !== "_") {
        const varName = agg.variable.name;
        checkVariableName(varName);
        return Object.freeze({
          kind: "aggregate",
          fn: agg.fn,
          variable: Object.freeze({ kind: "variable", name: varName }),
        });
      }
    }
    return term;
  }
  return normalizeValue(term, () => `Atom "${relation}"`);
}

/** Creates an atom: `atom("edge", X, 1)`. */
export function atom(relation: string, ...terms: (Term | Aggregate)[]): Atom {
  checkRelationName(relation);
  const cleanTerms: (Term | Aggregate)[] = new Array(terms.length);
  for (let i = 0; i < terms.length; i++) {
    if (!Object.hasOwn(terms, i)) throw new TypeError(`Atom "${relation}": terms cannot be a sparse array`);
    cleanTerms[i] = normalizeTerm(terms[i]!, relation);
  }
  const result: Atom = Object.freeze({
    kind: "atom",
    relation,
    terms: Object.freeze(cleanTerms),
  });
  checkAtom(result, true);
  return result;
}

/** A function that builds atoms of one relation. */
export interface RelationBuilder {
  (...terms: (Term | Aggregate)[]): Atom;
  /** The relation's name. */
  readonly relation: string;
  /** The declared arity, if one was given. */
  readonly arity: number | undefined;
}

/**
 * Returns a function that builds atoms of `name`: `const edge = relation("edge", 2);
 * edge(X, Y)`. With an `arity`, calls with another number of terms throw
 * `TypeError`.
 */
export function relation(name: string, arity?: number): RelationBuilder {
  checkRelationName(name);
  if (arity !== undefined && !(Number.isInteger(arity) && arity >= 0)) {
    throw new RangeError(`Relation "${name}": arity must be a non-negative integer, got ${describe(arity)}`);
  }
  const build = (...terms: (Term | Aggregate)[]): Atom => {
    if (arity !== undefined && terms.length !== arity) {
      throw new TypeError(`Relation "${name}" has arity ${arity} but got ${terms.length} terms`);
    }
    return atom(name, ...terms);
  };
  return Object.freeze(Object.assign(build, { relation: name, arity }));
}

/**
 * Creates a rule `head :- body`. Throws `SafetyError` when the rule is not
 * range-restricted.
 */
export function rule(head: Atom, ...body: Literal[]): Rule {
  return canonicalizeRule({ kind: "rule", head, body });
}

/** Negates an atom: `not(edge(X, Y))`, written `!edge(X, Y)` in text. */
export function not(target: Atom): Negation {
  return canonicalizeLiteral({ kind: "not", atom: target }) as Negation;
}

function normalizeExpression(e: Expression): Expression {
  return cloneCanonicalExpression(e, () => "Expression");
}

function comparison(op: ComparisonOperator, left: Expression, right: Expression): Comparison {
  return canonicalizeLiteral({
    kind: "comparison",
    op,
    left: normalizeExpression(left),
    right: normalizeExpression(right),
  }) as Comparison;
}

/** `left = right`. Assigns a lone unbound variable on either side. */
export function eq(left: Expression, right: Expression): Comparison {
  return comparison("=", left, right);
}
/** `left != right`. */
export function neq(left: Expression, right: Expression): Comparison {
  return comparison("!=", left, right);
}
/** `left < right`, in the total order on constants. */
export function lt(left: Expression, right: Expression): Comparison {
  return comparison("<", left, right);
}
/** `left <= right`, in the total order on constants. */
export function le(left: Expression, right: Expression): Comparison {
  return comparison("<=", left, right);
}
/** `left > right`, in the total order on constants. */
export function gt(left: Expression, right: Expression): Comparison {
  return comparison(">", left, right);
}
/** `left >= right`, in the total order on constants. */
export function ge(left: Expression, right: Expression): Comparison {
  return comparison(">=", left, right);
}

function binary(op: ArithmeticOperator, left: Expression, right: Expression): BinaryExpression {
  return cloneCanonicalExpression(
    {
      kind: "binary",
      op,
      left: normalizeExpression(left),
      right: normalizeExpression(right),
    },
    () => "Expression",
  ) as BinaryExpression;
}

/** `left + right` (numbers only). */
export function add(left: Expression, right: Expression): BinaryExpression {
  return binary("+", left, right);
}
/** `left - right`. */
export function sub(left: Expression, right: Expression): BinaryExpression {
  return binary("-", left, right);
}
/** `left * right`. */
export function mul(left: Expression, right: Expression): BinaryExpression {
  return binary("*", left, right);
}
/** `left / right`, floating-point division. Division by zero throws `RangeError`. */
export function div(left: Expression, right: Expression): BinaryExpression {
  return binary("/", left, right);
}
/** `left % right`, with the sign of `left`. A zero divisor throws `RangeError`. */
export function mod(left: Expression, right: Expression): BinaryExpression {
  return binary("%", left, right);
}

function aggregate(fn: Aggregate["fn"], v: Variable | undefined): Aggregate {
  if (fn === "count") return Object.freeze({ kind: "aggregate", fn });
  if (!isVariable(v) || v.name === "_") {
    throw new TypeError(`${fn}() needs a named variable, got ${describe(v)}`);
  }
  const name = v.name;
  checkVariableName(name);
  return Object.freeze({ kind: "aggregate", fn, variable: Object.freeze({ kind: "variable", name }) });
}

/** Head aggregate: the number of distinct body assignments in the group. */
export function count(): Aggregate {
  return aggregate("count", undefined);
}
/** Head aggregate: the sum of `v` over the group's body assignments. */
export function sum(v: Variable): Aggregate {
  return aggregate("sum", v);
}
/** Head aggregate: the least value of `v` in the group. */
export function min(v: Variable): Aggregate {
  return aggregate("min", v);
}
/** Head aggregate: the greatest value of `v` in the group. */
export function max(v: Variable): Aggregate {
  return aggregate("max", v);
}
