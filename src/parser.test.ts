import { describe, expect, test } from "vitest";
import {
  _,
  add,
  atom,
  count,
  DatalogSyntaxError,
  eq,
  format,
  formatValue,
  lt,
  max,
  mod,
  mul,
  neq,
  not,
  parse,
  parseQuery,
  rule,
  sub,
  sum,
  variables,
  type Program,
} from "./index.js";

const roundTrip = (p: Program): Program =>
  parse([...p.facts.map((f) => format(f)), ...p.rules.map((r) => format(r))].join("\n"));

describe("parse", () => {
  test("facts, rules, comments and constants", () => {
    const p = parse(`
      // a line comment
      edge(a, "B c", 3, -4.5, 1e3, true, false). /* a block
      comment */ edge(b, a, 0, 0, 0, false, true).
      path(X, Y) :- edge(X, Y, _, _, _, _, _).
    `);
    expect(p.facts).toEqual([
      { relation: "edge", tuple: ["a", "B c", 3, -4.5, 1000, true, false] },
      { relation: "edge", tuple: ["b", "a", 0, 0, 0, false, true] },
    ]);
    const [X, Y] = variables("X", "Y");
    expect(p.rules).toEqual([rule(atom("path", X, Y), atom("edge", X, Y, _, _, _, _, _))]);
  });

  test("negation, comparisons, arithmetic and aggregates match the builders", () => {
    const [X, Y, Z, N] = variables("X", "Y", "Z", "N");
    const p = parse(`
      r(X, Z) :- p(X, Y), !q(Y), not s(X, _), Z = X * (Y + 1) - 2 % Y, Z != 3, X < Y.
      t(X, count(), sum(N), max(N)) :- u(X, N).
    `);
    expect(p.rules).toEqual([
      rule(
        atom("r", X, Z),
        atom("p", X, Y),
        not(atom("q", Y)),
        not(atom("s", X, _)),
        eq(Z, sub(mul(X, add(Y, 1)), mod(2, Y))),
        neq(Z, 3),
        lt(X, Y),
      ),
      rule(atom("t", X, count(), sum(N), max(N)), atom("u", X, N)),
    ]);
  });

  test("zero-arity atoms with or without parentheses", () => {
    const p = parse(`ok :- p(). ready() :- ok.`);
    expect(p.rules.map((r) => [r.head.relation, r.head.terms.length, r.body.length])).toEqual([
      ["ok", 0, 1],
      ["ready", 0, 1],
    ]);
  });

  test("symbols and strings in comparisons", () => {
    const [X] = variables("X");
    expect(parse(`p(X) :- q(X), X = alice.`).rules[0]!.body[1]).toEqual(eq(X, "alice"));
    expect(parse(`p(X) :- q(X), alice = X.`).rules[0]!.body[1]).toEqual(eq("alice", X));
    expect(parse(`p(X) :- q(X), X = "a\\"b\\n".`).rules[0]!.body[1]).toEqual(eq(X, 'a"b\n'));
  });

  test("parseQuery", () => {
    const [X] = variables("X");
    expect(parseQuery("path(a, X), !blocked(X).")).toEqual([atom("path", "a", X), not(atom("blocked", X))]);
    expect(parseQuery("X = 1 + 2")).toEqual([eq(X, add(1, 2))]);
  });
});

describe("format round trips", () => {
  const programs = [
    `edge(a, b). edge("Hello, world", "with \\"quotes\\" and \\\\ and \\n"). n(-0.5). n(1e+21). n(-7). b(true, false).`,
    `s("not", "true", "false", "", "Upper", "with space", "count").`,
    `path(X, Y) :- edge(X, Y). path(X, Y) :- path(X, Z), edge(Z, Y).`,
    `r(X) :- p(X, _), !q(X, _), not z, X != 0.`,
    `a(V) :- b(X, Y), V = X - (Y - 1), V = (X - Y) - 1, V = X - Y - 1, V = X * (Y + 2) / 3 % 4.`,
    `a(V) :- b(X), V = -1 - X, V = X - -1, V = -2 * X, V = (X + 1) * (X - 1).`,
    `agg(G, count(), sum(N), min(N), max(N)) :- item(G, N), N >= 0, N <= 100, N > -1, N < 101.`,
    `flag :- !off. off() :- 1 = 2.`,
  ];
  for (const source of programs) {
    test(source.slice(0, 40), () => {
      const once = parse(source);
      expect(roundTrip(once)).toEqual(once);
      expect(roundTrip(roundTrip(once))).toEqual(once);
    });
  }

  test("printing", () => {
    expect(format(parse(`p(X) :- q(X, _), !r(X), X = Y * (Z + 1), s(Y, Z).`).rules[0]!)).toBe(
      "p(X) :- q(X, _), !r(X), X = Y * (Z + 1), s(Y, Z).",
    );
    expect(format({ relation: "p", tuple: ["a", "B", 1, true] })).toBe(`p(a, "B", 1, true).`);
    expect(format({ relation: "z", tuple: [] })).toBe("z.");
    expect(format(count())).toBe("count()");
    expect(format(sub(1, sub(2, 3)))).toBe("1 - (2 - 3)");
    expect(format(sub(sub(1, 2), 3))).toBe("1 - 2 - 3");
    expect(formatValue("true")).toBe('"true"');
    expect(formatValue("snake_case1")).toBe("snake_case1");
  });
});

describe("syntax errors carry positions", () => {
  const cases: [string, RegExp, number, number][] = [
    ["p(a) :- q(a)", /Expected "\."/, 1, 13],
    ["p(a).\nq(b) :- r(b) s(b).", /Expected "\."/, 2, 14],
    ["p(a).\n  q(#).", /Unexpected character "#"/, 2, 5],
    ['p("abc).', /Unterminated string/, 1, 3],
    ["p(a). /* never closed", /Unterminated block comment/, 1, 7],
    ["p(X).", /must be ground, but contains the variable X/, 1, 3],
    ["p(count()).", /cannot contain an aggregate/, 1, 3],
    ["p(X) :- q(X), X < 1 < 2.", /cannot be chained/, 1, 21],
    ["not(X) :- q(X).", /reserved/, 1, 1],
    ["p(X) :- q(X), true(X).", /comparison operator/, 1, 19],
    ["p(count(X)) :- q(X).", /count\(\) takes no argument/, 1, 9],
    ["p(sum(_)) :- q(X).", /takes one named variable/, 1, 7],
    ["p(X) :- q(X), Y = -X.", /minus sign must be followed by a number/, 1, 19],
    ["p(X) :- q(X), _ = 1.", /anonymous variable/, 1, 15],
    ["p(X) :- q(X + 1).", /Expected "\)"/, 1, 13],
    ["p(X) :- .", /Expected an atom, a negation or a comparison/, 1, 9],
    ["p(X) :- !.", /Expected a relation name/, 1, 10],
    ["p(X) :- q(X)\n\n   , r(X) r.", /Expected "\."/, 3, 11],
    ['p("\\q").', /Invalid string literal/, 1, 3],
    ["p(a) q(b).", /Expected ":-" or "\."/, 1, 6],
  ];
  for (const [source, message, line, column] of cases) {
    test(JSON.stringify(source), () => {
      let error: unknown;
      try {
        parse(source);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(DatalogSyntaxError);
      expect(error).toBeInstanceOf(SyntaxError);
      const e = error as DatalogSyntaxError;
      expect(e.message).toMatch(message);
      expect([e.line, e.column]).toEqual([line, column]);
      expect(e.message).toContain(`line ${line}, column ${column}`);
    });
  }

  test("parseQuery errors", () => {
    expect(() => parseQuery("")).toThrow(DatalogSyntaxError);
    expect(() => parseQuery("p(X) q(X)")).toThrow(/Expected ","/);
  });

  test("non-string input", () => {
    expect(() => parse(42 as never)).toThrow(TypeError);
  });
});
