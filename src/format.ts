/**
 * Prints rules, literals, expressions and facts in the text syntax read by
 * `parse`, so that `parse(format(rule))` rebuilds an equal rule.
 *
 * Strings that look like lowercase identifiers print bare (`alice`); others
 * print as JSON string literals. Arithmetic is printed with the minimum
 * parentheses for the usual precedence (`*`, `/`, `%` above `+`, `-`, all
 * left-associative).
 */
import type {
  Aggregate,
  ArithmeticOperator,
  Atom,
  ComparisonOperator,
  Expression,
  Fact,
  Literal,
  Rule,
  Term,
  Value,
} from "./types.js";
import {
  checkRelationName,
  checkVariableName,
  describe,
  isBareSymbol,
  isVariable,
  normalizeValue,
} from "./values.js";

const AGGREGATES: ReadonlySet<string> = new Set(["count", "sum", "min", "max"]);
const COMPARISONS: ReadonlySet<ComparisonOperator> = new Set(["=", "!=", "<", "<=", ">", ">="]);
const ARITHMETIC: ReadonlySet<ArithmeticOperator> = new Set(["+", "-", "*", "/", "%"]);

/** Prints a constant: bare symbol, JSON string, number or boolean. */
export function formatValue(value: Value): string {
  const clean = normalizeValue(value, () => "formatValue");
  if (typeof clean === "string") {
    return isBareSymbol(clean) ? clean : JSON.stringify(clean);
  }
  return String(clean);
}

/**
 * Prints any syntax node in the text syntax. Rules and facts end with a
 * period; literals, atoms, expressions and aggregates do not.
 */
export function format(node: Rule | Fact | Literal | Expression | Aggregate): string {
  if (node === null || node === undefined || Array.isArray(node)) {
    throw new TypeError(`Expected a syntax node or constant, got ${describe(node)}`);
  }
  if (typeof node !== "object") return formatValue(node);
  if ("tuple" in node && "kind" in node) {
    throw new TypeError("Ambiguous object cannot have both Fact 'tuple' and AST 'kind' properties");
  }
  if (!("kind" in node)) return formatFact(node);
  switch (node.kind) {
    case "rule":
      return formatRule(node);
    case "atom":
      return formatAtom(node, true);
    case "not":
      if (!node.atom || typeof node.atom !== "object") throw new TypeError("Negation requires an atom");
      return `!${formatAtom(node.atom, false)}`;
    case "comparison":
      if (!COMPARISONS.has(node.op)) throw new TypeError(`Unknown comparison operator ${describe(node.op)}`);
      return `${formatExpression(node.left, 0, false)} ${node.op} ${formatExpression(node.right, 0, false)}`;
    case "aggregate":
      return formatAggregate(node);
    case "variable":
    case "binary":
      return formatExpression(node, 0, false);
    default:
      throw new TypeError(`Unknown syntax node kind ${describe((node as { kind?: unknown }).kind)}`);
  }
}

function formatBodyLiteral(lit: Literal): string {
  if (!lit || typeof lit !== "object") throw new TypeError(`Expected a body literal, got ${describe(lit)}`);
  switch (lit.kind) {
    case "atom":
      return formatAtom(lit, false);
    case "not":
      if (!lit.atom || typeof lit.atom !== "object") throw new TypeError("Negation requires an atom");
      return `!${formatAtom(lit.atom, false)}`;
    case "comparison":
      if (!COMPARISONS.has(lit.op)) throw new TypeError(`Unknown comparison operator ${describe(lit.op)}`);
      return `${formatExpression(lit.left, 0, false)} ${lit.op} ${formatExpression(lit.right, 0, false)}`;
    default:
      throw new TypeError(`Expected a body literal, got ${describe(lit)}`);
  }
}

function formatRule(rule: Rule): string {
  if (!rule.head || typeof rule.head !== "object" || !Array.isArray(rule.body)) {
    throw new TypeError("Malformed rule passed to format()");
  }
  const head = formatAtom(rule.head, true);
  if (rule.body.length === 0) {
    return `${head} :- .`;
  }
  const parts: string[] = new Array(rule.body.length);
  for (let i = 0; i < rule.body.length; i++) {
    if (!Object.hasOwn(rule.body, i)) throw new TypeError("Rule body cannot be a sparse array");
    parts[i] = formatBodyLiteral(rule.body[i]!);
  }
  return `${head} :- ${parts.join(", ")}.`;
}

function formatFact(fact: Fact): string {
  checkRelationName(fact.relation);
  if (!Array.isArray(fact.tuple)) {
    throw new TypeError(`Fact "${fact.relation}": tuple must be an array`);
  }
  const args: string[] = new Array(fact.tuple.length);
  for (let i = 0; i < fact.tuple.length; i++) {
    if (!Object.hasOwn(fact.tuple, i)) throw new TypeError(`Fact "${fact.relation}": tuple cannot be a sparse array`);
    args[i] = formatValue(fact.tuple[i]!);
  }
  return args.length === 0 ? `${fact.relation}.` : `${fact.relation}(${args.join(", ")}).`;
}

function formatAtom(atom: Atom, allowAggregates: boolean): string {
  if (atom.kind !== "atom") throw new TypeError(`Expected an atom, got ${describe(atom)}`);
  checkRelationName(atom.relation);
  if (!Array.isArray(atom.terms)) throw new TypeError(`Atom "${atom.relation}": terms must be an array`);
  if (atom.terms.length === 0) return atom.relation;
  const args: string[] = new Array(atom.terms.length);
  for (let i = 0; i < atom.terms.length; i++) {
    if (!Object.hasOwn(atom.terms, i)) throw new TypeError(`Atom "${atom.relation}": terms cannot be a sparse array`);
    const t = atom.terms[i]!;
    if (typeof t === "object" && t !== null && (t as { kind?: unknown }).kind === "aggregate") {
      if (!allowAggregates) throw new TypeError(`Atom "${atom.relation}": aggregates are only allowed in rule heads`);
      args[i] = formatAggregate(t as Aggregate);
    } else {
      args[i] = formatTerm(t as Term);
    }
  }
  return `${atom.relation}(${args.join(", ")})`;
}

function formatAggregate(agg: Aggregate): string {
  if (!AGGREGATES.has(agg.fn)) throw new TypeError(`Unknown aggregate ${describe(agg.fn)}`);
  if (agg.fn === "count") {
    if (agg.variable !== undefined) throw new TypeError("count() takes no variable");
    return "count()";
  }
  if (!isVariable(agg.variable) || agg.variable.name === "_") {
    throw new TypeError(`${agg.fn}() needs a named variable`);
  }
  checkVariableName(agg.variable.name);
  return `${agg.fn}(${agg.variable.name})`;
}

function formatTerm(term: Term): string {
  if (isVariable(term)) {
    checkVariableName(term.name);
    return term.name;
  }
  return formatValue(term as Value);
}

function precedence(op: ArithmeticOperator): number {
  if (!ARITHMETIC.has(op)) throw new TypeError(`Unknown arithmetic operator ${describe(op)}`);
  return op === "+" || op === "-" ? 1 : 2;
}

function formatExpression(root: Expression, rootParent: number, rootRight: boolean): string {
  type Frame =
    | { stage: 0; expr: Expression; parent: number; right: boolean }
    | { stage: 1; op: ArithmeticOperator; wrap: boolean };

  const work: Frame[] = [{ stage: 0, expr: root, parent: rootParent, right: rootRight }];
  const out: string[] = [];

  while (work.length > 0) {
    const f = work.pop()!;
    if (f.stage === 1) {
      const rText = out.pop()!;
      const lText = out.pop()!;
      const text = `${lText} ${f.op} ${rText}`;
      out.push(f.wrap ? `(${text})` : text);
      continue;
    }
    const e = f.expr;
    if (typeof e !== "object" || e === null || e.kind === "variable") {
      out.push(formatTerm(e as Term));
      continue;
    }
    if (e.kind !== "binary") {
      throw new TypeError(`Expected an expression, got ${describe(e)}`);
    }
    const p = precedence(e.op);
    const wrap = p < f.parent || (p === f.parent && f.right);
    work.push({ stage: 1, op: e.op, wrap });
    work.push({ stage: 0, expr: e.right, parent: p, right: true });
    work.push({ stage: 0, expr: e.left, parent: p, right: false });
  }

  return out[0]!;
}
