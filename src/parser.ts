/**
 * A recursive-descent parser for the conventional Datalog text syntax:
 *
 * ```
 * // Comments run to the end of the line; block comments use slash-star.
 * edge(a, b).                                // a fact
 * path(X, Y) :- edge(X, Y).                  // a rule
 * path(X, Y) :- edge(X, Z), path(Z, Y).
 * isolated(X) :- node(X), !edge(X, _), not edge(_, X).
 * next(X, Y) :- num(X), Y = X + 1, Y <= 10.  // arithmetic and comparisons
 * degree(X, count()) :- edge(X, _).          // head aggregates
 * ```
 *
 * Lowercase identifiers are relation names or symbol constants (strings);
 * identifiers starting with an uppercase letter or `_` are variables, and
 * `_` alone is anonymous. Constants are numbers, double-quoted strings with
 * JSON escapes, and `true`/`false`. A minus sign directly before a number
 * makes a negative constant. Arithmetic has the usual precedence. Errors are
 * `DatalogSyntaxError`s carrying the line and column of the offending token.
 */
import { DatalogSyntaxError } from "./errors.js";
import type {
  Aggregate,
  AggregateFunction,
  ArithmeticOperator,
  Atom,
  ComparisonOperator,
  Expression,
  Fact,
  Literal,
  Program,
  Rule,
  Term,
  Value,
} from "./types.js";
import { RESERVED } from "./values.js";

type TokenKind = "ident" | "var" | "number" | "string" | "punct" | "eof";

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly value?: Value;
  readonly line: number;
  readonly column: number;
}

const PUNCTUATION = [":-", "!=", "<=", ">=", "(", ")", ",", ".", "!", "=", "<", ">", "+", "-", "*", "/", "%"];
const COMPARISON: ReadonlySet<string> = new Set(["=", "!=", "<", "<=", ">", ">="]);
const ARITHMETIC: ReadonlySet<string> = new Set(["+", "-", "*", "/", "%"]);
const AGGREGATES: ReadonlySet<string> = new Set(["count", "sum", "min", "max"]);
const NUMBER = /\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/y;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let column = 1;
  const advance = (n: number) => {
    for (let k = 0; k < n; k++, i++) {
      if (source[i] === "\n") {
        line++;
        column = 1;
      } else column++;
    }
  };
  while (i < source.length) {
    const c = source[i]!;
    if (c === " " || c === "\t" || c === "\r" || c === "\n") {
      advance(1);
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") advance(1);
      continue;
    }
    const startLine = line;
    const startColumn = column;
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) throw new DatalogSyntaxError("Unterminated block comment", startLine, startColumn);
      advance(end + 2 - i);
      continue;
    }
    const token = (kind: TokenKind, text: string, value?: Value) => {
      tokens.push(value === undefined ? { kind, text, line: startLine, column: startColumn } : { kind, text, value, line: startLine, column: startColumn });
      advance(text.length);
    };
    if (c >= "0" && c <= "9") {
      NUMBER.lastIndex = i;
      const text = NUMBER.exec(source)![0];
      const value = Number(text);
      if (!Number.isFinite(value)) throw new DatalogSyntaxError(`Number ${text} is out of range`, startLine, startColumn);
      token("number", text, value);
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      IDENTIFIER.lastIndex = i;
      const text = IDENTIFIER.exec(source)![0];
      token(/[A-Z_]/.test(c) ? "var" : "ident", text);
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < source.length && source[j] !== '"' && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
      if (j >= source.length || source[j] !== '"') {
        throw new DatalogSyntaxError("Unterminated string", startLine, startColumn);
      }
      const text = source.slice(i, j + 1);
      let value: string;
      try {
        value = JSON.parse(text) as string;
      } catch {
        throw new DatalogSyntaxError("Invalid string literal (strings use JSON escapes)", startLine, startColumn);
      }
      token("string", text, value);
      continue;
    }
    const punct = PUNCTUATION.find((p) => source.startsWith(p, i));
    if (punct === undefined) throw new DatalogSyntaxError(`Unexpected character ${JSON.stringify(c)}`, startLine, startColumn);
    token("punct", punct);
  }
  tokens.push({ kind: "eof", text: "", line, column });
  return tokens;
}

function describeToken(t: Token): string {
  return t.kind === "eof" ? "end of input" : `"${t.text}"`;
}

const MAX_EXPR_DEPTH = 256;

class Parser {
  private pos = 0;
  private exprDepth = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }

  next(): Token {
    const t = this.peek();
    if (t.kind !== "eof") this.pos++;
    return t;
  }

  atEnd(): boolean {
    return this.peek().kind === "eof";
  }

  is(text: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === "punct" && t.text === text;
  }

  accept(text: string): boolean {
    if (!this.is(text)) return false;
    this.pos++;
    return true;
  }

  expect(text: string): void {
    if (!this.accept(text)) this.fail(`Expected "${text}" but found ${describeToken(this.peek())}`);
  }

  fail(message: string, at: Token = this.peek()): never {
    throw new DatalogSyntaxError(message, at.line, at.column);
  }

  clause(): Rule | Fact {
    const terms: Token[] = [];
    const head = this.atom(true, terms);
    if (this.accept(":-")) {
      if (this.is(".") && head.terms.every((t) => typeof t !== "object")) {
        this.next();
        return Object.freeze({ kind: "rule", head, body: Object.freeze([]) });
      }
      const body = this.body();
      this.expect(".");
      return Object.freeze({ kind: "rule", head, body: Object.freeze(body) });
    }
    if (!this.is(".")) {
      this.fail(`Expected ":-" or "." after ${head.relation}(...) but found ${describeToken(this.peek())}`);
    }
    head.terms.forEach((t, i) => {
      if (typeof t === "object") {
        this.fail(
          t.kind === "aggregate"
            ? "A fact cannot contain an aggregate"
            : `A fact must be ground, but contains the variable ${t.name} (a rule needs ":-" and a body)`,
          terms[i],
        );
      }
    });
    this.next();
    return Object.freeze({ relation: head.relation, tuple: Object.freeze([...(head.terms as Value[])]) });
  }

  body(): Literal[] {
    const literals = [this.literal()];
    while (this.accept(",")) literals.push(this.literal());
    return literals;
  }

  atom(head: boolean, termTokens?: Token[]): Atom {
    const name = this.next();
    if (name.kind !== "ident") this.fail(`Expected a relation name but found ${describeToken(name)}`, name);
    if (RESERVED.has(name.text)) this.fail(`"${name.text}" is reserved and cannot name a relation`, name);
    const terms: (Term | Aggregate)[] = [];
    if (this.accept("(") && !this.accept(")")) {
      do {
        termTokens?.push(this.peek());
        terms.push(head ? this.headTerm() : this.term());
      } while (this.accept(","));
      this.expect(")");
    }
    return Object.freeze({ kind: "atom", relation: name.text, terms: Object.freeze(terms) });
  }

  headTerm(): Term | Aggregate {
    const t = this.peek();
    if (t.kind === "ident" && AGGREGATES.has(t.text) && this.is("(", 1)) {
      this.next();
      this.next();
      const fn = t.text as AggregateFunction;
      if (fn === "count") {
        if (!this.is(")")) this.fail("count() takes no argument: it counts the distinct assignments of the body variables");
        this.next();
        return Object.freeze({ kind: "aggregate", fn });
      }
      const v = this.next();
      if (v.kind !== "var" || v.text === "_") this.fail(`${fn}() takes one named variable`, v);
      this.expect(")");
      return Object.freeze({ kind: "aggregate", fn, variable: Object.freeze({ kind: "variable", name: v.text }) });
    }
    return this.term();
  }

  term(): Term {
    const t = this.next();
    switch (t.kind) {
      case "var":
        return Object.freeze({ kind: "variable", name: t.text });
      case "number":
        return (t.value as number) === 0 ? 0 : t.value!;
      case "string":
        return t.value!;
      case "ident":
        return t.text === "true" ? true : t.text === "false" ? false : t.text;
      case "punct":
        if (t.text === "-" && this.peek().kind === "number") return -(this.next().value as number) + 0;
    }
    return this.fail(`Expected a variable or a constant but found ${describeToken(t)}`, t);
  }

  literal(): Literal {
    const t = this.peek();
    if (this.accept("!")) return Object.freeze({ kind: "not", atom: this.atom(false) });
    if (t.kind === "ident" && t.text === "not" && this.peek(1).kind === "ident") {
      this.next();
      return Object.freeze({ kind: "not", atom: this.atom(false) });
    }
    if (t.kind === "eof" || (t.kind === "punct" && t.text !== "(" && t.text !== "-")) {
      this.fail(`Expected an atom, a negation or a comparison but found ${describeToken(t)}`, t);
    }
    if (t.kind === "ident" && t.text !== "true" && t.text !== "false") {
      const n = this.peek(1);
      const operator = n.kind === "punct" && (COMPARISON.has(n.text) || ARITHMETIC.has(n.text));
      if (!operator) return this.atom(false);
    }
    const left = this.additive();
    const op = this.peek();
    if (op.kind !== "punct" || !COMPARISON.has(op.text)) {
      this.fail(`Expected a comparison operator (=, !=, <, <=, >, >=) but found ${describeToken(op)}`, op);
    }
    this.next();
    const right = this.additive();
    if (this.peek().kind === "punct" && COMPARISON.has(this.peek().text)) {
      this.fail("Comparisons cannot be chained; use two comparisons separated by a comma");
    }
    return Object.freeze({ kind: "comparison", op: op.text as ComparisonOperator, left, right });
  }

  additive(): Expression {
    let left = this.multiplicative();
    while (this.is("+") || this.is("-")) {
      const op = this.next().text as ArithmeticOperator;
      left = Object.freeze({ kind: "binary", op, left, right: this.multiplicative() });
    }
    return left;
  }

  multiplicative(): Expression {
    let left = this.primary();
    while (this.is("*") || this.is("/") || this.is("%")) {
      const op = this.next().text as ArithmeticOperator;
      left = Object.freeze({ kind: "binary", op, left, right: this.primary() });
    }
    return left;
  }

  primary(): Expression {
    const t = this.peek();
    if (this.accept("(")) {
      if (++this.exprDepth > MAX_EXPR_DEPTH) {
        this.fail(`Parenthesis nesting exceeds maximum depth (${MAX_EXPR_DEPTH})`, t);
      }
      try {
        const e = this.additive();
        this.expect(")");
        return e;
      } finally {
        this.exprDepth--;
      }
    }
    if (t.kind === "punct" && t.text === "-" && this.peek(1).kind !== "number") {
      this.fail("A minus sign must be followed by a number; write 0 - X to negate an expression", t);
    }
    if (t.kind === "var" && t.text === "_") {
      this.fail("The anonymous variable _ cannot appear in a comparison", t);
    }
    return this.term();
  }
}

/**
 * Parses a program of facts and rules. Throws `DatalogSyntaxError` with the
 * line and column of the first error. Safety and stratification are checked
 * when the program is loaded into a `Datalog` database.
 */
export function parse(source: string): Program {
  if (typeof source !== "string") throw new TypeError("parse() expects a string");
  const parser = new Parser(tokenize(source));
  const rules: Rule[] = [];
  const facts: Fact[] = [];
  while (!parser.atEnd()) {
    const clause = parser.clause();
    if ("kind" in clause) rules.push(clause);
    else facts.push(clause);
  }
  return Object.freeze({ rules: Object.freeze(rules), facts: Object.freeze(facts) });
}

/**
 * Parses a query: one or more literals separated by commas, optionally
 * ending with a period, such as `path(a, X), !blocked(X)`.
 */
export function parseQuery(source: string): Literal[] {
  if (typeof source !== "string") throw new TypeError("parseQuery() expects a string");
  const parser = new Parser(tokenize(source));
  if (parser.atEnd()) parser.fail("Expected a literal but found end of input");
  const body = parser.body();
  parser.accept(".");
  if (!parser.atEnd()) parser.fail(`Expected "," or the end of the query but found ${describeToken(parser.peek())}`);
  return body;
}
