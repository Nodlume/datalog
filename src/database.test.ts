import { describe, expect, test } from "vitest";
import {
  _,
  add,
  count,
  Datalog,
  div,
  EvaluationLimitError,
  ge,
  gt,
  lt,
  max,
  min,
  mul,
  not,
  relation,
  rule,
  sum,
  variables,
  eq,
  neq,
  type Derivation,
  type Tuple,
} from "./index.js";

const sorted = (ts: readonly Tuple[]) => ts.map((t) => JSON.stringify(t)).sort();

describe("transitive closure", () => {
  const source = `
    path(X, Y) :- edge(X, Y).
    path(X, Y) :- path(X, Z), edge(Z, Y).
  `;

  test("chain", () => {
    const db = new Datalog(source);
    db.insert("edge", [[1, 2], [2, 3], [3, 4]]);
    expect(sorted(db.tuples("path"))).toEqual(sorted([[1, 2], [1, 3], [1, 4], [2, 3], [2, 4], [3, 4]]));
  });

  test("cycle", () => {
    const db = new Datalog(source + "edge(a, b). edge(b, c). edge(c, a).");
    expect(db.size("path")).toBe(9);
    expect(db.has("path", ["a", "a"])).toBe(true);
  });

  test("non-linear recursion gives the same result", () => {
    const db = new Datalog(`
      path(X, Y) :- edge(X, Y).
      path(X, Y) :- path(X, Z), path(Z, Y).
    `);
    const edges = Array.from({ length: 30 }, (_, i) => [i, i + 1]);
    db.insert("edge", edges);
    expect(db.size("path")).toBe((31 * 30) / 2);
    db.retract("edge", [[15, 16]]);
    expect(db.size("path")).toBe((16 * 15) / 2 + (15 * 14) / 2);
  });

  test("builder API produces the same rules as text", () => {
    const [X, Y, Z] = variables("X", "Y", "Z");
    const edge = relation("edge", 2);
    const path = relation("path", 2);
    const rules = [rule(path(X, Y), edge(X, Y)), rule(path(X, Y), path(X, Z), edge(Z, Y))];
    expect(new Datalog(source).rules).toEqual(rules);
    const db = new Datalog(rules);
    db.insert("edge", [["x", "y"], ["y", "z"]]);
    expect(db.query(path("x", Y)).map((b) => b.Y).sort()).toEqual(["y", "z"]);
  });

  test("long chains do not overflow the stack", () => {
    const db = new Datalog(`
      reach(X) :- start(X).
      reach(Y) :- reach(X), next(X, Y).
    `);
    db.insert("start", [[0]]);
    db.insert("next", Array.from({ length: 20000 }, (_, i) => [i, i + 1]));
    expect(db.size("reach")).toBe(20001);
    db.retract("next", [[10000, 10001]]);
    expect(db.size("reach")).toBe(10001);
    expect(db.explain("reach", [10000])).toBeDefined();
  });
});

describe("same generation", () => {
  test("cousins at every depth", () => {
    const db = new Datalog(`
      parent(ann, bob). parent(ann, cat).
      parent(bob, dan). parent(cat, eve).
      parent(dan, fay). parent(eve, gus).
      person(X) :- parent(X, _).
      person(Y) :- parent(_, Y).
      sg(X, X) :- person(X).
      sg(X, Y) :- parent(XP, X), sg(XP, YP), parent(YP, Y).
    `);
    const sameGen = (x: string) => db.query(`sg(${x}, Y), Y != ${x}`).map((b) => b.Y).sort();
    expect(sameGen("bob")).toEqual(["cat"]);
    expect(sameGen("dan")).toEqual(["eve"]);
    expect(sameGen("fay")).toEqual(["gus"]);
    db.retract("parent", [["cat", "eve"]]);
    expect(sameGen("fay")).toEqual([]);
  });
});

describe("stratified negation", () => {
  test("unreachable nodes", () => {
    const db = new Datalog(`
      edge(a, b). edge(b, c). node(a). node(b). node(c). node(d).
      reach(a).
      reach(Y) :- reach(X), edge(X, Y).
      unreachable(X) :- node(X), !reach(X).
    `);
    expect(db.tuples("unreachable")).toEqual([["d"]]);
    const changes = db.retract("edge", [["a", "b"]]);
    expect(sorted(db.tuples("unreachable"))).toEqual(sorted([["b"], ["c"], ["d"]]));
    expect(sorted(changes.added.unreachable!)).toEqual(sorted([["b"], ["c"]]));
    db.insert("edge", [["a", "d"]]);
    expect(sorted(db.tuples("unreachable"))).toEqual(sorted([["b"], ["c"]]));
  });

  test("anonymous variables in negation are existential", () => {
    const db = new Datalog(`
      node(1). node(2). node(3). edge(1, 2).
      leaf(X) :- node(X), !edge(X, _).
      root(X) :- node(X), not edge(_, X).
    `);
    expect(sorted(db.tuples("leaf"))).toEqual(sorted([[2], [3]]));
    expect(sorted(db.tuples("root"))).toEqual(sorted([[1], [3]]));
    db.insert("edge", [[1, 3]]);
    expect(db.tuples("root")).toEqual([[1]]);
    db.insert("edge", [[3, 1]]);
    expect(db.tuples("leaf")).toEqual([[2]]);
    db.retract("edge", [[1, 2]]);
    expect(sorted(db.tuples("leaf"))).toEqual(sorted([[2]]));
    expect(sorted(db.tuples("root"))).toEqual(sorted([[2]]));
  });

  test("negation of a derived relation several strata down", () => {
    const db = new Datalog(`
      a(X) :- base(X).
      b(X) :- dom(X), !a(X).
      c(X) :- dom(X), !b(X).
      d(X) :- dom(X), !c(X).
    `);
    db.insert("dom", [[1], [2], [3]]);
    db.insert("base", [[1]]);
    expect(sorted(db.tuples("d"))).toEqual(sorted([[2], [3]]));
    db.insert("base", [[2]]);
    expect(db.tuples("d")).toEqual([[3]]);
    db.retract("base", [[1], [2]]);
    expect(db.size("d")).toBe(3);
  });

  test("negation with programmatic rules", () => {
    const [X] = variables("X");
    const node = relation("node", 1);
    const marked = relation("marked", 1);
    const free = relation("free", 1);
    const db = new Datalog([rule(free(X), node(X), not(marked(X)))]);
    db.insert("node", [[1], [2]]);
    db.insert("marked", [[2]]);
    expect(db.tuples("free")).toEqual([[1]]);
  });
});

describe("aggregates", () => {
  test("count per group", () => {
    const db = new Datalog(`
      edge(a, b). edge(a, c). edge(b, c).
      outdeg(X, count()) :- edge(X, _).
    `);
    expect(sorted(db.tuples("outdeg"))).toEqual(sorted([["a", 2], ["b", 1]]));
    const changes = db.insert("edge", [["a", "d"]]);
    expect(changes.removed.outdeg).toEqual([["a", 2]]);
    expect(changes.added.outdeg).toEqual([["a", 3]]);
    db.retract("edge", [["b", "c"]]);
    expect(db.tuples("outdeg")).toEqual([["a", 3]]); // empty groups disappear
  });

  test("sum counts every assignment, including equal values", () => {
    const db = new Datalog(`
      salary(ann, eng, 100). salary(bob, eng, 100). salary(cat, ops, 70).
      payroll(D, sum(S)) :- salary(_, D, S).
      total(sum(S)) :- salary(_, _, S).
    `);
    expect(sorted(db.tuples("payroll"))).toEqual(sorted([["eng", 200], ["ops", 70]]));
    expect(db.tuples("total")).toEqual([[270]]);
  });

  test("sum is exact and independent of order", () => {
    const db = new Datalog(`total(sum(V)) :- val(_, V).`);
    const values = [0.1, 0.2, 0.3, 1e16, -1e16, 0.7];
    db.insert("val", values.map((v, i) => [i, v]));
    expect(db.tuples("total")).toEqual([[1.3]]);
    db.retract("val", [[3, 1e16]]);
    db.insert("val", [[3, 1e16]]);
    expect(db.tuples("total")).toEqual([[1.3]]);
  });

  test("minimum path cost", () => {
    const db = new Datalog(`
      road(a, b, 4). road(b, c, 3). road(a, c, 9). road(c, d, 1).
      cost(X, Y, C) :- road(X, Y, C).
      cost(X, Z, C) :- cost(X, Y, C1), road(Y, Z, C2), C = C1 + C2, C <= 20.
      best(X, Y, min(C)) :- cost(X, Y, C).
    `);
    expect(db.query("best(a, d, C)")).toEqual([{ C: 8 }]);
    expect(db.query("best(a, c, C)")).toEqual([{ C: 7 }]);
    db.retract("road", [["b", "c", 3]]);
    expect(db.query("best(a, d, C)")).toEqual([{ C: 10 }]);
  });

  test("several aggregates in one head, with the builder API", () => {
    const [G, V] = variables("G", "V");
    const item = relation("item", 2);
    const stats = relation("stats", 5);
    const db = new Datalog([rule(stats(G, count(), sum(V), min(V), max(V)), item(G, V))]);
    db.insert("item", [["x", 3], ["x", 5], ["y", -2]]);
    expect(sorted(db.tuples("stats"))).toEqual(sorted([["x", 2, 8, 3, 5], ["y", 1, -2, -2, -2]]));
  });

  test("min and max use the total order across types", () => {
    const db = new Datalog(`
      v(1). v("a"). v(true). v(-5). v("B").
      lo(min(X)) :- v(X).
      hi(max(X)) :- v(X).
    `);
    expect(db.tuples("lo")).toEqual([[-5]]);
    expect(db.tuples("hi")).toEqual([[true]]);
  });

  test("sum over non-numbers throws", () => {
    expect(() => new Datalog(`v("x"). s(sum(X)) :- v(X).`)).toThrow(TypeError);
  });

  test("recursion over aggregate results", () => {
    const db = new Datalog(`
      deg(X, count()) :- edge(X, _).
      big(X) :- deg(X, D), D >= 2.
      spread(X) :- big(X).
      spread(Y) :- spread(X), edge(X, Y).
    `);
    db.insert("edge", [[1, 2], [1, 3], [3, 4], [5, 6]]);
    expect(sorted(db.tuples("spread"))).toEqual(sorted([[1], [2], [3], [4]]));
    db.insert("edge", [[5, 7]]);
    expect(db.size("spread")).toBe(7);
    db.retract("edge", [[1, 2]]);
    expect(sorted(db.tuples("spread"))).toEqual(sorted([[5], [6], [7]]));
  });
});

describe("arithmetic and comparisons", () => {
  test("assignment binds a new variable", () => {
    const db = new Datalog(`
      n(1). n(2). n(3).
      pair(X, Y, Z) :- n(X), n(Y), Z = X * 10 + Y, X < Y.
    `);
    expect(sorted(db.tuples("pair"))).toEqual(sorted([[1, 2, 12], [1, 3, 13], [2, 3, 23]]));
  });

  test("assignments chain in any order, and either side may be the variable", () => {
    const [X, Y, Z] = variables("X", "Y", "Z");
    const n = relation("n", 1);
    const out = relation("out", 2);
    const db = new Datalog([rule(out(X, Z), eq(Z, add(Y, 1)), eq(mul(X, 2), Y), n(X))]);
    db.insert("n", [[5]]);
    expect(db.tuples("out")).toEqual([[5, 11]]);
  });

  test("bounded counting terminates", () => {
    const db = new Datalog(`
      nat(0).
      nat(Y) :- nat(X), Y = X + 1, Y < 100.
    `);
    expect(db.size("nat")).toBe(100);
  });

  test("filters run as soon as their variables are bound", () => {
    const [X, Y, R] = variables("X", "Y", "R");
    const pair = relation("pair", 2);
    const ratio = relation("ratio", 2);
    // The guard Y != 0 is applied before the division even though it comes later.
    const db = new Datalog([rule(ratio(X, R), pair(X, Y), eq(R, div(X, Y)), neq(Y, 0))]);
    db.insert("pair", [[6, 3], [1, 0]]);
    expect(db.tuples("ratio")).toEqual([[6, 2]]);
  });

  test("division by zero and non-numeric arithmetic throw", () => {
    expect(() => new Datalog(`p(1, 0). q(Z) :- p(X, Y), Z = X / Y.`)).toThrow(RangeError);
    expect(() => new Datalog(`p(1, 0). q(Z) :- p(X, Y), Z = X % Y.`)).toThrow(/Division by zero/);
    expect(() => new Datalog(`p(a). q(Z) :- p(X), Z = X + 1.`)).toThrow(TypeError);
  });

  test("ordering comparisons use the total order: numbers < strings < booleans", () => {
    const [X] = variables("X");
    const v = relation("v", 1);
    const big = relation("big", 1);
    const db = new Datalog([rule(big(X), v(X), gt(X, 100))]);
    db.insert("v", [[5], [500], ["text"], [false]]);
    expect(sorted(db.tuples("big"))).toEqual(sorted([[500], ["text"], [false]]));
    const small = new Datalog([rule(big(X), v(X), lt(X, "a"), ge(X, 0))]);
    small.insert("v", [[-1], [0], [9], ["Z"], ["b"]]);
    expect(sorted(small.tuples("big"))).toEqual(sorted([[0], [9], ["Z"]]));
  });

  test("equality distinguishes types", () => {
    const db = new Datalog(`v(1). v("1"). v(true). w("1"). same(X) :- v(X), w(Y), X = Y.`);
    expect(db.tuples("same")).toEqual([["1"]]);
  });
});

describe("relations, facts and queries", () => {
  test("inserted facts in a derived relation", () => {
    const db = new Datalog(`
      reach(Y) :- reach(X), edge(X, Y).
      edge(1, 2). edge(2, 3).
    `);
    expect(db.size("reach")).toBe(0);
    db.insert("reach", [[1]]);
    expect(sorted(db.tuples("reach"))).toEqual(sorted([[1], [2], [3]]));
    db.insert("reach", [[2]]); // also derived
    db.retract("reach", [[1]]);
    expect(sorted(db.tuples("reach"))).toEqual(sorted([[2], [3]]));
    const changes = db.retract("reach", [[3]]); // derived, not inserted: no effect
    expect(changes).toEqual({ added: {}, removed: {} });
    expect(db.has("reach", [3])).toBe(true);
  });

  test("facts given at construction", () => {
    const db = new Datalog({
      rules: [],
      facts: [{ relation: "p", tuple: [1, "x"] }],
      relations: { q: 3 },
    });
    expect(db.relations()).toEqual([
      { name: "q", arity: 3, derived: false, size: 0 },
      { name: "p", arity: 2, derived: false, size: 1 },
    ]);
    expect(() => db.insert("q", [[1, 2]])).toThrow(TypeError);
  });

  test("insert creates unknown relations; other lookups reject them", () => {
    const db = new Datalog();
    db.insert("color", [["red"], ["blue"]]);
    expect(db.size("color")).toBe(2);
    expect(() => db.insert("color", [["red", 1]])).toThrow(/arity 1/);
    expect(() => db.size("colour")).toThrow(RangeError);
    expect(() => db.retract("colour", [["red"]])).toThrow(RangeError);
    expect(() => db.query("colour(X)")).toThrow(RangeError);
    expect(() => db.insert("Bad", [[1]])).toThrow(TypeError);
  });

  test("values are validated and -0 is normalized", () => {
    const db = new Datalog();
    expect(() => db.insert("p", [[NaN]])).toThrow(RangeError);
    expect(() => db.insert("p", [[Infinity]])).toThrow(RangeError);
    expect(() => db.insert("p", [[{}] as never])).toThrow(TypeError);
    expect(() => db.insert("p", ["x" as never])).toThrow(TypeError);
    db.insert("p", [[-0]]);
    expect(db.has("p", [0])).toBe(true);
    expect(Object.is(db.tuples("p")[0]![0], 0)).toBe(true);
    expect(Object.isFrozen(db.tuples("p")[0])).toBe(true);
  });

  test("an invalid batch changes nothing", () => {
    const db = new Datalog(`p(1).`);
    expect(() => db.update({ insert: { p: [[2], [NaN]] } })).toThrow(RangeError);
    expect(db.tuples("p")).toEqual([[1]]);
  });

  test("conjunctive queries", () => {
    const db = new Datalog(`
      edge(a, b). edge(b, c). edge(c, a). blocked(c).
      path(X, Y) :- edge(X, Y).
      path(X, Y) :- path(X, Z), edge(Z, Y).
    `);
    expect(db.query("path(a, X), !blocked(X)").map((b) => b.X).sort()).toEqual(["a", "b"]);
    expect(db.query("edge(X, Y), edge(Y, Z), X = Z")).toEqual([]);
    expect(db.query("edge(X, _)").length).toBe(3);
    expect(db.query("path(a, a)")).toEqual([{}]);
    expect(db.query("path(a, d)")).toEqual([]);
    const [X] = variables("X");
    expect(db.query(relation("edge")(X, "a"), not(relation("blocked")(X)))).toEqual([]);
    expect(() => db.query("edge(X, Y, Z)")).toThrow(TypeError);
  });

  test("query bindings are own data properties, whatever the variable name", () => {
    const db = new Datalog(`p(1).`);
    const [b] = db.query("p(__proto__)");
    expect(Object.keys(b!)).toEqual(["__proto__"]);
  });

  test("tuples with a pattern", () => {
    const db = new Datalog(`e(1, 1, 2). e(1, 2, 2). e(2, 2, 2). e(1, 3, 4).`);
    const [X, Y] = variables("X", "Y");
    const e = relation("e", 3);
    expect(sorted(db.tuples(e(1, X, Y)))).toEqual(sorted([[1, 1, 2], [1, 2, 2], [1, 3, 4]]));
    expect(sorted(db.tuples(e(X, X, _)))).toEqual(sorted([[1, 1, 2], [2, 2, 2]]));
    expect(db.tuples(e(1, 3, 4))).toEqual([[1, 3, 4]]);
    expect(sorted(db.tuples(e(_, X, X)))).toEqual(sorted([[1, 2, 2], [2, 2, 2]]));
  });

  test("zero-arity relations", () => {
    const db = new Datalog(`
      ok :- p(X), X > 1.
      bad :- !ok.
    `);
    expect(db.has("bad", [])).toBe(true);
    db.insert("p", [[2]]);
    expect(db.tuples("ok")).toEqual([[]]);
    expect(db.size("bad")).toBe(0);
  });

  test("rules with no positive atoms", () => {
    const db = new Datalog(`
      answer(42) :- 1 < 2.
      flag(X) :- X = "on", !off.
    `);
    expect(db.tuples("answer")).toEqual([[42]]);
    expect(db.tuples("flag")).toEqual([["on"]]);
    db.insert("off", [[]]);
    expect(db.size("flag")).toBe(0);
  });

  test("changes report base and derived relations", () => {
    const db = new Datalog(`q(X) :- p(X), X > 1.`);
    expect(db.insert("p", [[1], [2]])).toEqual({ added: { p: [[1], [2]], q: [[2]] }, removed: {} });
    expect(db.insert("p", [[2]])).toEqual({ added: {}, removed: {} });
    expect(db.update({ retract: { p: [[2]] }, insert: { p: [[3]] } })).toEqual({
      added: { p: [[3]], q: [[3]] },
      removed: { p: [[2]], q: [[2]] },
    });
  });
});

describe("limits", () => {
  test("maxIterations stops unbounded recursion", () => {
    const run = () => new Datalog(`nat(0). nat(Y) :- nat(X), Y = X + 1.`, { maxIterations: 50 });
    expect(run).toThrow(EvaluationLimitError);
    try {
      run();
    } catch (e) {
      expect((e as EvaluationLimitError).limit).toBe("maxIterations");
      expect((e as Error).message).toMatch(/nat/);
    }
  });

  test("an update that starts unbounded recursion is stopped and rolled back", () => {
    const db = new Datalog(
      `
      len(X, Y, 1) :- edge(X, Y).
      len(X, Z, N) :- len(X, Y, M), edge(Y, Z), N = M + 1.
      `,
      { maxIterations: 100 },
    );
    db.insert("edge", [[1, 2], [2, 3]]);
    expect(db.size("len")).toBe(3);
    const started = Date.now();
    expect(() => db.insert("edge", [[3, 3]])).toThrow(expect.objectContaining({ limit: "maxIterations" }));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(db.size("len")).toBe(3);
    expect(db.has("edge", [3, 3])).toBe(false);
  });

  test("maxFacts stops a large derivation", () => {
    expect(() =>
      new Datalog(`n(1). n(2). n(3). n(4). pair(X, Y) :- n(X), n(Y).`, { maxFacts: 10 }),
    ).toThrow(expect.objectContaining({ name: "EvaluationLimitError", limit: "maxFacts" }));
  });

  test("an update that hits a limit is rolled back", () => {
    const db = new Datalog(
      `
      path(X, Y) :- edge(X, Y).
      path(X, Y) :- path(X, Z), edge(Z, Y).
      count_paths(count()) :- path(_, _).
      `,
      { maxFacts: 12 },
    );
    db.insert("edge", [[1, 2], [2, 3], [3, 4]]);
    const before = sorted(db.tuples("path"));
    expect(() => db.insert("edge", [[4, 5], [5, 6]])).toThrow(EvaluationLimitError);
    expect(sorted(db.tuples("path"))).toEqual(before);
    expect(db.tuples("count_paths")).toEqual([[6]]);
    expect(sorted(db.tuples("edge"))).toEqual(sorted([[1, 2], [2, 3], [3, 4]]));
    expect(() => db.insert("fresh", [[1]])).not.toThrow();
    db.insert("edge", [[4, 5]]);
    expect(db.size("path")).toBe(10);
  });

  test("a failed insert into a new relation does not create it", () => {
    const db = new Datalog(`q(Z) :- p(X), Z = 10 / X.`);
    expect(() => db.update({ insert: { other: [[1]], p: [[0]] } })).toThrow(RangeError);
    expect(() => db.size("other")).toThrow(RangeError);
    expect(db.size("p")).toBe(0);
  });

  test("options are validated", () => {
    expect(() => new Datalog([], { maxIterations: 0 })).toThrow(RangeError);
    expect(() => new Datalog([], { maxFacts: 1.5 })).toThrow(RangeError);
    expect(() => new Datalog([], { maxFacts: Infinity, maxIterations: Infinity })).not.toThrow();
  });
});

describe("explain", () => {
  const shape = (d: Derivation): unknown => ({
    fact: `${d.relation}(${d.tuple.join(",")})`,
    ...(d.premises.length ? { from: d.premises.map(shape) } : {}),
    ...(d.absent.length ? { absent: d.absent.map((a) => a.relation) } : {}),
  });

  test("a recursive derivation bottoms out at inserted facts", () => {
    const db = new Datalog(`
      edge(1, 2). edge(2, 3). edge(1, 3).
      path(X, Y) :- edge(X, Y).
      path(X, Y) :- path(X, Z), edge(Z, Y).
    `);
    expect(shape(db.explain("path", [1, 3])!)).toEqual({ fact: "path(1,3)", from: [{ fact: "edge(1,3)" }] });
    expect(shape(db.explain("path", [2, 3])!)).toEqual({ fact: "path(2,3)", from: [{ fact: "edge(2,3)" }] });
    db.retract("edge", [[1, 3]]);
    const d = db.explain("path", [1, 3])!;
    expect(shape(d)).toEqual({
      fact: "path(1,3)",
      from: [{ fact: "path(1,2)", from: [{ fact: "edge(1,2)" }] }, { fact: "edge(2,3)" }],
    });
    expect(d.rule).toBe(db.rules[1]);
    expect(d.premises[1]!.rule).toBeUndefined();
    expect(db.explain("path", [3, 1])).toBeUndefined();
  });

  test("self-supporting rules still give a well-founded proof", () => {
    const db = new Datalog(`
      p(X) :- p(X).
      p(X) :- q(X).
      q(1).
    `);
    expect(shape(db.explain("p", [1])!)).toEqual({ fact: "p(1)", from: [{ fact: "q(1)" }] });
  });

  test("inserted facts of a derived relation", () => {
    const db = new Datalog(`r(Y) :- r(X), e(X, Y). e(1, 2).`);
    db.insert("r", [[1]]);
    expect(db.explain("r", [1])).toEqual({ relation: "r", tuple: [1], rule: undefined, premises: [], absent: [] });
    expect(shape(db.explain("r", [2])!)).toEqual({ fact: "r(2)", from: [{ fact: "r(1)" }, { fact: "e(1,2)" }] });
  });

  test("negations and aggregates", () => {
    const db = new Datalog(`
      node(a). node(b). edge(a, b).
      sink(X) :- node(X), !edge(X, _).
      deg(X, count()) :- edge(X, _).
    `);
    const sink = db.explain("sink", ["b"])!;
    expect(shape(sink)).toEqual({ fact: "sink(b)", from: [{ fact: "node(b)" }], absent: ["edge"] });
    expect(sink.absent[0]!.terms).toEqual(["b", _]);
    db.insert("edge", [["a", "c"]]);
    const deg = db.explain("deg", ["a", 2])!;
    expect(deg.rule).toBe(db.rules[1]);
    expect(deg.premises.map((p) => p.tuple).sort()).toEqual([["a", "b"], ["a", "c"]]);
  });
});
