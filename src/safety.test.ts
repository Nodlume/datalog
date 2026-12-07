import { describe, expect, test } from "vitest";
import {
  _,
  add,
  atom,
  count,
  Datalog,
  eq,
  gt,
  not,
  relation,
  rule,
  SafetyError,
  StratificationError,
  sum,
  variable,
  variables,
  type Rule,
} from "./index.js";

function safetyError(source: string): SafetyError {
  try {
    new Datalog(source);
  } catch (e) {
    expect(e).toBeInstanceOf(SafetyError);
    return e as SafetyError;
  }
  throw new Error("expected a SafetyError");
}

function stratificationError(source: string): StratificationError {
  try {
    new Datalog(source);
  } catch (e) {
    expect(e).toBeInstanceOf(StratificationError);
    return e as StratificationError;
  }
  throw new Error("expected a StratificationError");
}

describe("range restriction", () => {
  test("head variable not bound by the body", () => {
    const e = safetyError(`p(X, Y) :- q(X).`);
    expect(e.variable).toBe("Y");
    expect(e.message).toContain(`rule "p(X, Y) :- q(X)."`);
    expect(e.message).toContain("variable Y in the head");
  });

  test("a non-ground fact rule is unsafe", () => {
    const [X] = variables("X");
    expect(() => rule(atom("p", X))).toThrow(SafetyError);
  });

  test("variable only in a negated atom", () => {
    const e = safetyError(`p(X) :- q(X), !r(X, Y).`);
    expect(e.variable).toBe("Y");
    expect(e.message).toContain(`"!r(X, Y)"`);
  });

  test("variable only in a comparison", () => {
    expect(safetyError(`p(X) :- q(X), Y > 3.`).variable).toBe("Y");
    expect(safetyError(`p(X) :- q(X), X + Y = 3.`).variable).toBe("Y");
  });

  test("aggregate variable not bound", () => {
    const [X, N] = variables("X", "N");
    expect(() => rule(atom("p", X, sum(N)), atom("q", X))).toThrow(/aggregate sum\(N\)/);
  });

  test("anonymous variables in heads and comparisons", () => {
    expect(() => rule(atom("p", _), atom("q", 1))).toThrow(/anonymous variable _ cannot appear in the head/);
    expect(() => rule(atom("p", 1), atom("q", 1), gt(_, 1))).toThrow(SafetyError);
  });

  test("assignments bind, and chains of assignments bind in any order", () => {
    const [X, Y, Z] = variables("X", "Y", "Z");
    expect(() => rule(atom("p", Z), eq(Z, add(Y, 1)), eq(Y, add(X, 1)), atom("q", X))).not.toThrow();
    expect(() => rule(atom("p", X), eq(X, 3))).not.toThrow();
    expect(() => rule(atom("p", X), eq(X, Y))).toThrow(SafetyError);
    expect(() => rule(atom("p", Z), atom("q", X), eq(add(Z, 1), X))).toThrow(SafetyError);
  });

  test("queries are range-restricted too", () => {
    const db = new Datalog(`p(1).`);
    expect(() => db.query("p(X), !q(Y)")).toThrow(SafetyError);
    expect(() => db.query("p(X), Y < X")).toThrow(SafetyError);
  });
});

describe("stratification", () => {
  test("negation through recursion names the cycle", () => {
    const e = stratificationError(`
      p(X) :- base(X), !q(X).
      q(X) :- r(X).
      r(X) :- p(X).
    `);
    expect(e.cycle).toEqual(["p", "q", "r", "p"]);
    expect(e.message).toContain('"p" negates "q", which depends on "p"');
    expect(e.message).toContain("cycle: p -> !q -> r -> p");
  });

  test("a relation negating itself", () => {
    const e = stratificationError(`win(X) :- move(X, Y), !win(Y).`);
    expect(e.cycle).toEqual(["win", "win"]);
    expect(e.message).toContain('"win" negates itself');
  });

  test("aggregation through recursion", () => {
    const e = stratificationError(`
      total(X, sum(N)) :- part(X, N).
      part(X, N) :- total(X, N).
    `);
    expect(e.cycle).toEqual(["total", "part", "total"]);
    expect(e.message).toContain('"total" aggregates over "part"');
    const self = stratificationError(`size(X, count()) :- size(X, _).`);
    expect(self.cycle).toEqual(["size", "size"]);
  });

  test("negation and aggregation of lower strata are fine", () => {
    expect(
      () =>
        new Datalog(`
          reach(X, Y) :- edge(X, Y).
          reach(X, Y) :- reach(X, Z), edge(Z, Y).
          n(X) :- edge(X, _).
          cut(X, Y) :- n(X), n(Y), !reach(X, Y).
          size(X, count()) :- reach(X, _).
          big(X) :- size(X, N), N > 2, !cut(X, X).
        `),
    ).not.toThrow();
  });
});

describe("well-formedness", () => {
  test("arity must be consistent", () => {
    expect(() => new Datalog(`p(X) :- q(X). r(X) :- q(X, X).`)).toThrow(/arity 1 and with arity 2/);
    expect(() => new Datalog({ rules: [], relations: { p: 2 }, facts: [{ relation: "p", tuple: [1] }] })).toThrow(TypeError);
    expect(() => new Datalog({ rules: [], relations: { p: -1 } })).toThrow(RangeError);
  });

  test("names", () => {
    expect(() => variable("x")).toThrow(TypeError);
    expect(() => variable("")).toThrow(TypeError);
    expect(() => relation("Edge")).toThrow(TypeError);
    expect(() => relation("not")).toThrow(/reserved/);
    expect(() => relation("has-dash")).toThrow(TypeError);
    expect(() => relation("e", 1.5)).toThrow(RangeError);
    expect(() => relation("e", 2)(1)).toThrow(/arity 2/);
    expect(variable("_Hidden").name).toBe("_Hidden");
  });

  test("constants must be finite", () => {
    expect(() => atom("p", NaN)).toThrow(RangeError);
    expect(() => atom("p", {} as never)).toThrow(TypeError);
    expect(Object.is(atom("p", -0).terms[0], 0)).toBe(true);
  });

  test("aggregates only in heads", () => {
    expect(() => not(atom("p", count()))).toThrow(/only allowed in rule heads/);
    const [X] = variables("X");
    expect(() => rule(atom("p", X), atom("q", X, count()))).toThrow(/only allowed in rule heads/);
    expect(() => sum(undefined as never)).toThrow(TypeError);
    expect(() => sum(_)).toThrow(TypeError);
  });

  test("hand-built rule objects are checked", () => {
    const bad = { kind: "rule", head: { kind: "atom", relation: "p", terms: [] }, body: [{ kind: "nope" }] };
    expect(() => new Datalog([bad as unknown as Rule])).toThrow(TypeError);
    expect(() => new Datalog([{ kind: "rule" } as unknown as Rule])).toThrow(TypeError);
    const badCount = { kind: "rule", head: { kind: "atom", relation: "p", terms: [{ kind: "aggregate", fn: "count", variable: variable("X") }] }, body: [atom("q", variable("X"))] };
    expect(() => new Datalog([badCount as unknown as Rule])).toThrow(/count\(\) takes no variable/);
    expect(() => new Datalog(42 as never)).toThrow(TypeError);
  });
});
