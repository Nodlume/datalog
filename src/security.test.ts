import { describe, expect, test } from "vitest";
import { exactSum } from "./aggregate.js";
import {
  Datalog,
  DatalogSyntaxError,
  EvaluationLimitError,
  SafetyError,
  _,
  add,
  atom,
  count,
  div,
  eq,
  format,
  formatValue,
  not,
  parse,
  relation,
  rule,
  sum,
  variable,
  variables,
  type Rule,
} from "./index.js";

describe("datalog security regressions", () => {
  test("checks positive domain/guard atoms before arithmetic during forward evaluation and DRed retraction (DL-01 / guarded-retraction)", () => {
    // 1. Forward evaluation: `nonzero(Y)` guards `10 / Y` even when `pair(1, 0)` is present
    const db = new Datalog(`
      ratio(X, Y, R) :- pair(X, Y), nonzero(Y), R = X / Y.
    `);
    db.insert("pair", [
      [12, 3],
      [10, 0],
    ]);
    db.insert("nonzero", [[3]]);
    expect(db.tuples("ratio")).toEqual([[12, 3, 4]]);

    // 2. Inserted derived fact `ratio(10, 0, 999)` + retraction in DRed must NOT evaluate `10 / 0` before checking `nonzero(0)`!
    db.insert("ratio", [[10, 0, 999]]);
    db.insert("pair", [[18, 3]]);
    db.retract("pair", [[12, 3]]);
    expect(db.has("ratio", [10, 0, 999])).toBe(true);
    expect(db.has("ratio", [18, 3, 6])).toBe(true);
    expect(db.has("ratio", [12, 3, 4])).toBe(false);

    // 3. Negated guard delta `!blocked(0)` on insertion does not evaluate `10 / 0` when `num(0)` is absent
    const negDb = new Datalog(`
      inv(X, R) :- num(X), !blocked(X), R = 10 / X.
    `);
    negDb.insert("num", [[2]]);
    expect(negDb.tuples("inv")).toEqual([[2, 5]]);
    expect(() => negDb.insert("blocked", [[0]])).not.toThrow();
  });

  test("enforces maxFacts while accumulating distinct aggregate groups (DL-02 / aggregate-cap)", () => {
    const rows = Array.from({ length: 200 }, (_, i) => [i, 1]);
    expect(() => {
      const db = new Datalog(`cnt(K, count()) :- item(K, _).`, { maxFacts: 20 });
      db.insert("item", rows);
    }).toThrow(EvaluationLimitError);

    const db2 = new Datalog(`cnt(K, count()) :- item(K, _).`, { maxFacts: 5 });
    db2.insert("item", [
      [1, 1],
      [2, 1],
    ]);
    expect(() =>
      db2.insert(
        "item",
        Array.from({ length: 10 }, (_, i) => [i + 10, 1]),
      ),
    ).toThrow(EvaluationLimitError);
    expect(db2.size("cnt")).toBe(2);
  });

  test("stops Boolean existence queries on first witness without enumerating full cartesian product (DL-02 / query-enumeration)", () => {
    const db = new Datalog();
    const items = Array.from({ length: 500 }, (_, i) => [i]);
    db.insert("p", items);

    const t0 = performance.now();
    // 500^4 = 62.5 billion combinations if not short-circuited on first match!
    const ans = db.query("p(_), p(_), p(_), p(_)");
    expect(ans).toEqual([{}]);
    expect(performance.now() - t0).toBeLessThan(200);

    expect(() => (db.query as unknown as () => unknown)()).toThrow(TypeError);
  });

  test("bounds ad-hoc pattern scans and partial-index caches on wide tables (partial-index)", () => {
    const db = new Datalog();
    const width = 14;
    const row = Array.from({ length: width }, (_, i) => i);
    db.insert("wide", [row]);

    const wide = relation("wide", width);
    // Probe 200 distinct column masks via tuples() and query() without unbounded index accumulation
    for (let mask = 1; mask <= 200; mask++) {
      const args = Array.from({ length: width }, (_unused, col) =>
        (mask >> (col % 8)) & 1 ? col : _,
      );
      expect(db.tuples(wide(...args))).toHaveLength(1);
    }
  });

  test("forwards database limits into explain() provenance re-evaluation (provenance-budget)", () => {
    const db = new Datalog(`
      reach(X) :- base(X).
      reach(Y) :- reach(X), step(X, Y).
    `, { maxIterations: 5, maxFacts: 10 });
    db.insert("base", [[0]]);
    db.insert("step", [
      [0, 1],
      [1, 2],
    ]);
    expect(db.explain("reach", [2])).toBeDefined();
  });

  test("rejects empty-body aggregate rules and round-trips empty-body ground rules as Rules (DL-03 / rule-roundtrip)", () => {
    expect(() => rule(atom("bad_agg", count()))).toThrow(SafetyError);

    const alwaysOne = rule(atom("fixed", 1));
    const printed = format(alwaysOne);
    expect(printed).toBe("fixed(1) :- .");

    const parsed = parse(printed);
    expect(parsed.facts).toEqual([]);
    expect(parsed.rules).toEqual([alwaysOne]);

    const db = new Datalog(printed);
    expect(db.has("fixed", [1])).toBe(true);
    // Derived rule fact cannot be retracted as a base fact!
    db.retract("fixed", [[1]]);
    expect(db.has("fixed", [1])).toBe(true);
  });

  test("bounds deeply nested parentheses in parser and evaluates deep expression ASTs iteratively (DL-04)", () => {
    const deepParens = `p(X) :- q(X), X = ${"(".repeat(400)}1${")".repeat(400)}.`;
    expect(() => parse(deepParens)).toThrow(DatalogSyntaxError);

    // Programmatically constructed deep BinaryExpression evaluates & formats without stack overflow
    const X = variable("X");
    let expr: ReturnType<typeof add> | typeof X = X;
    for (let i = 0; i < 2_500; i++) {
      expr = add(expr, 1);
    }
    const r = rule(atom("out", variable("Y")), atom("in_val", X), eq(variable("Y"), expr));
    expect(format(r)).toContain("in_val(X)");
    const db = new Datalog([r]);
    db.insert("in_val", [[0]]);
    expect(db.tuples("out")).toEqual([[2500]]);
  });

  test("computes exact order-independent sums across intermediate ±Infinity overflows (DL-05 / sum-overflow)", () => {
    expect(exactSum([1e308, 1e308, -1e308])).toBe(1e308);
    expect(exactSum([-1e308, 1e308, 1e308])).toBe(1e308);
    expect(exactSum([1e308, 1, 1e308, -1e308, -1e308])).toBe(1);

    const db = new Datalog(`total(sum(V)) :- val(K, V).`);
    db.insert("val", [
      [1, 1e308],
      [2, 1e308],
      [3, -1e308],
    ]);
    expect(db.tuples("total")).toEqual([[1e308]]);

    // True overflow still throws RangeError cleanly
    expect(() => {
      const bad = new Datalog(`total(sum(V)) :- val(K, V).`);
      bad.insert("val", [
        [1, 1e308],
        [2, 1e308],
      ]);
    }).toThrow(RangeError);
  });

  test("rejects sparse tuple arrays, clones/freezes rule ASTs against post-mutation & getter TOCTOU, and validates binary() (DL-06 / sparse-tuples / source-alias)", () => {
    const db = new Datalog();
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3] as unknown as readonly number[];
    expect(() => db.insert("triple", [sparse])).toThrow(TypeError);

    expect(() => add({} as never, 1)).toThrow(TypeError);

    // Mutable hand-crafted rule mutated after Datalog construction cannot corrupt db.rules or explain().rule
    const mutableHead = { kind: "atom" as const, relation: "derived_rel", terms: [{ kind: "variable" as const, name: "X" }] };
    const mutableBody = [{ kind: "atom" as const, relation: "base_rel", terms: [{ kind: "variable" as const, name: "X" }] }];
    const mutableRule: Rule = { kind: "rule", head: mutableHead, body: mutableBody };

    const db2 = new Datalog([mutableRule]);
    mutableHead.relation = "corrupted_name";
    mutableBody.length = 0;

    db2.insert("base_rel", [[42]]);
    expect(db2.rules[0]!.head.relation).toBe("derived_rel");
    expect(db2.rules[0]!.body).toHaveLength(1);
    const deriv = db2.explain("derived_rel", [42])!;
    expect(deriv.rule).toBe(db2.rules[0]);
    expect(deriv.rule!.head.relation).toBe("derived_rel");
  });

  test("restores catalog.relations on rolled-back update and blocks re-entrant update() (rollback-catalog)", () => {
    const db = new Datalog(`q(Z) :- p(X), Z = 10 / X.`);
    for (let i = 0; i < 10; i++) {
      expect(() => db.update({ insert: { [`temp_${i}`]: [[1]], p: [[0]] } })).toThrow(RangeError);
      expect(() => db.size(`temp_${i}`)).toThrow(RangeError);
    }
    expect(db.relations().map((r) => r.name).sort()).toEqual(["p", "q"]);

    // Re-entrant update inside a custom iterable is blocked before mutating journal/tables
    const reentrantIterable: Iterable<readonly [number]> = {
      *[Symbol.iterator]() {
        db.insert("p", [[2]]);
        yield [1];
      },
    };
    expect(() => db.insert("p", reentrantIterable)).toThrow(/Re-entrant update/);
    expect(db.size("p")).toBe(0);
  });

  test("validates inputs and rejects ambiguous/non-finite objects in format() and formatValue() (formatter)", () => {
    expect(() => formatValue(Number.NaN)).toThrow(RangeError);
    expect(() => formatValue(Infinity)).toThrow(RangeError);
    expect(formatValue(-0)).toBe("0");

    expect(() => format({ relation: "BadName", tuple: [1] })).toThrow(TypeError);
    expect(() => format({ kind: "rule", head: atom("p", 1), body: [], relation: "q", tuple: [2] } as any)).toThrow(
      TypeError,
    );
    expect(() => format({ kind: "unknown" } as any)).toThrow(TypeError);
  });

  test("guards transitive multi-hop & disconnected empty positive atoms before arithmetic and runs wide plans iteratively (DL-01 / DL-04)", () => {
    // Multi-hop transitive positive guard `bridge(Y, Z), ok(Z, _)` prevents `10 / 0` when `ok(99, _)` is absent
    const db = new Datalog(`
      q(X, R) :- pair(X, Y), bridge(Y, Z), ok(Z, _), R = X / Y.
    `);
    db.insert("pair", [
      [10, 0],
      [12, 3],
    ]);
    db.insert("bridge", [
      [0, 99],
      [3, 1],
    ]);
    db.insert("ok", [[1, "yes"]]);
    expect(db.tuples("q")).toEqual([[12, 4]]);

    // Disconnected empty positive guard `enabled(_)` prevents `10 / 0` in forward eval and DRed retraction
    const db2 = new Datalog(`
      q(X, R) :- enabled(_), pair(X, Y), R = X / Y.
    `);
    db2.insert("pair", [
      [10, 0],
      [12, 3],
    ]);
    db2.insert("q", [[10, 999]]);
    expect(() => db2.retract("pair", [[12, 3]])).not.toThrow();
    expect(db2.has("q", [10, 999])).toBe(true);
    // Once `enabled` becomes non-empty, `pair(10, 0)` rightly triggers Division by zero and rolls back
    expect(() => db2.insert("enabled", [[1]])).toThrow(RangeError);
    expect(db2.size("enabled")).toBe(0);

    // Wide conjunctive query with 4,000 literals executes iteratively without call-stack RangeError
    const wideDb = new Datalog(`p(1).`);
    const p = relation("p", 1);
    const lits = Array.from({ length: 4_000 }, () => p(1));
    expect(wideDb.query(...lits)).toEqual([{}]);
  });

  test("enforces maxSteps on Cartesian joins & queries, rejects cyclic expressions, uses null-prototype records, and avoids persistent query index pollution (DL-02 / DL-06 / DL-07)", () => {
    // Cyclic BinaryExpression throws TypeError instead of looping infinitely
    const cyc: any = { kind: "binary", op: "+", left: 1, right: 1 };
    cyc.right = cyc;
    expect(() => add(cyc, 1)).toThrow(TypeError);

    // RelationBuilder metadata is frozen
    const rel = relation("edge", 2);
    expect(Object.isFrozen(rel)).toBe(true);

    // Non-plain objects & string tuple iterables are rejected
    expect(() => new Datalog(new Map() as any)).toThrow(TypeError);
    expect(() => new Datalog([], new Date() as any)).toThrow(TypeError);
    const plainDb = new Datalog();
    expect(() => plainDb.insert("p", "" as any)).toThrow(TypeError);

    // Null-prototype Changes and Binding avoid Object.prototype collisions (`constructor`, `toString`)
    const ch = plainDb.insert("constructor", [[1]]);
    expect(Object.getPrototypeOf(ch.added)).toBeNull();
    expect(Object.getPrototypeOf(ch.removed)).toBeNull();
    expect(ch.added.constructor).toEqual([[1]]);
    const [binding] = plainDb.query("constructor(X)");
    expect(Object.getPrototypeOf(binding)).toBeNull();
    expect(binding!.toString).toBeUndefined();

    // maxSteps stops non-recursive 0-output Cartesian product joins and ad-hoc queries
    const rows = Array.from({ length: 40 }, (_, i) => [i]);
    const bounded = new Datalog(`hit(A) :- v(A), v(B), v(C), A + B + C = -1.`, { maxSteps: 500 });
    expect(() => bounded.insert("v", rows)).toThrow(
      expect.objectContaining({ name: "EvaluationLimitError", limit: "maxSteps" }),
    );
    expect(bounded.size("v")).toBe(0);

    const qBounded = new Datalog([], { maxSteps: 200 });
    qBounded.insert("v", rows);
    expect(() => qBounded.query("v(A), v(B), v(C), A + B + C = -1")).toThrow(
      expect.objectContaining({ name: "EvaluationLimitError", limit: "maxSteps" }),
    );

    // Ad-hoc db.query() patterns on wide tables do not pollute persistent Table indexes
    const width = 12;
    const wideRow = Array.from({ length: width }, (_, i) => i);
    const wDb = new Datalog();
    wDb.insert("wide", [wideRow]);
    const wide = relation("wide", width);
    const [V] = variables("V");
    for (let mask = 1; mask <= 100; mask++) {
      const args = Array.from({ length: width }, (_u, col) =>
        col === 0 ? V : (mask >> (col % 7)) & 1 ? col : _,
      );
      expect(wDb.query(wide(...args))).toEqual([{ V: 0 }]);
    }
  });

  test("handles equality-mediated head variables in boundPlan() and schedules division-free arithmetic guards before division (DL-01)", () => {
    // 1. Head variable bound via equality `X = A` followed by arithmetic `Y = X + 1` must retract & explain cleanly
    const eqDb = new Datalog(`
      p(X) :- a(A), X = A, Y = X + 1, q(Y).
      p2(X, Z) :- X = Z, a(Z), Y = X + 1, q(Y).
    `);
    eqDb.insert("a", [[1]]);
    eqDb.insert("q", [[2]]);
    expect(eqDb.tuples("p")).toEqual([[1]]);
    expect(eqDb.tuples("p2")).toEqual([[1, 1]]);
    expect(eqDb.explain("p", [1])).toBeDefined();
    expect(eqDb.explain("p2", [1, 1])).toBeDefined();
    expect(eqDb.retract("a", [[1]]).removed).toEqual({
      a: [[1]],
      p: [[1]],
      p2: [[1, 1]],
    });

    // 2. Division-free arithmetic guards (`Y - 3 != 0` and `D = Y - 3, D != 0`) run before `/` in forward eval, DRed retract(), and query()
    const divDb = new Datalog(`
      ratio(X, R) :- pair(X, Y), R = X / (Y - 3), Y - 3 != 0.
      ratio2(X, R) :- pair(X, Y), D = Y - 3, R = X / D, D != 0.
    `);
    divDb.insert("pair", [
      [6, 6],
      [6, 3],
    ]);
    expect(divDb.tuples("ratio")).toEqual([[6, 2]]);
    expect(divDb.tuples("ratio2")).toEqual([[6, 2]]);
    expect(divDb.retract("pair", [[6, 6]]).removed).toEqual({
      pair: [[6, 6]],
      ratio: [[6, 2]],
      ratio2: [[6, 2]],
    });
    expect(divDb.query("pair(X, Y), 10 / (Y - 3) > 1, Y - 3 != 0")).toEqual([]);
  });
});
