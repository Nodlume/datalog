import { describe, expect, test } from "vitest";
import { compareValues, Datalog, parse, type Changes, type Fact, type Literal, type Rule, type Value } from "./index.js";

/** Mulberry32: a tiny seeded PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Snapshot = Record<string, string[]>;

function snapshot(db: Datalog): Snapshot {
  const out: Snapshot = {};
  for (const { name } of db.relations()) {
    out[name] = db.tuples(name).map((t) => JSON.stringify(t)).sort();
  }
  return out;
}

/**
 * A deliberately simple reference evaluator, independent of the engine:
 * naive iteration to a fixpoint per hand-ordered group of rules, joining
 * body literals strictly left to right by scanning whole relations.
 */
function naive(groups: Rule[][], facts: readonly Fact[]): Snapshot {
  const db = new Map<string, Map<string, Value[]>>();
  const rel = (name: string) => {
    let r = db.get(name);
    if (!r) db.set(name, (r = new Map()));
    return r;
  };
  for (const f of facts) rel(f.relation).set(JSON.stringify(f.tuple), [...f.tuple]);

  type Env = Map<string, Value>;
  const value = (t: unknown, env: Env): Value | undefined =>
    typeof t === "object" ? env.get((t as { name: string }).name) : (t as Value);
  const evalExpr = (e: unknown, env: Env): Value => {
    if (typeof e === "object" && (e as { kind: string }).kind === "binary") {
      const b = e as { op: string; left: unknown; right: unknown };
      const l = evalExpr(b.left, env) as number;
      const r = evalExpr(b.right, env) as number;
      return b.op === "+" ? l + r : b.op === "-" ? l - r : b.op === "*" ? l * r : b.op === "/" ? l / r : l % r;
    }
    return value(e, env)!;
  };
  const unify = (terms: readonly unknown[], tuple: readonly Value[], env: Env): Env | undefined => {
    const next = new Map(env);
    for (let i = 0; i < terms.length; i++) {
      const t = terms[i];
      if (typeof t === "object" && (t as { name: string }).name === "_") continue;
      const v = value(t, next);
      if (v === undefined) next.set((t as { name: string }).name, tuple[i]!);
      else if (v !== tuple[i]) return undefined;
    }
    return next;
  };
  function* solve(body: readonly Literal[], i: number, env: Env): Generator<Env> {
    if (i === body.length) {
      yield env;
      return;
    }
    const lit = body[i]!;
    if (lit.kind === "atom") {
      for (const t of [...rel(lit.relation).values()]) {
        const next = unify(lit.terms, t, env);
        if (next) yield* solve(body, i + 1, next);
      }
    } else if (lit.kind === "not") {
      const blocked = [...rel(lit.atom.relation).values()].some((t) => unify(lit.atom.terms, t, env));
      if (!blocked) yield* solve(body, i + 1, env);
    } else {
      const lv = lit.left;
      if (lit.op === "=" && typeof lv === "object" && lv.kind === "variable" && !env.has(lv.name)) {
        yield* solve(body, i + 1, new Map(env).set(lv.name, evalExpr(lit.right, env)));
        return;
      }
      const c = compareValues(evalExpr(lit.left, env), evalExpr(lit.right, env));
      const ok = { "=": c === 0, "!=": c !== 0, "<": c < 0, "<=": c <= 0, ">": c > 0, ">=": c >= 0 }[lit.op];
      if (ok) yield* solve(body, i + 1, env);
    }
  }

  for (const group of groups) {
    for (let changed = true; changed; ) {
      changed = false;
      for (const r of group) {
        const aggregate = r.head.terms.some((t) => typeof t === "object" && t.kind === "aggregate");
        if (!aggregate) {
          for (const env of [...solve(r.body, 0, new Map())]) {
            const t = r.head.terms.map((term) => value(term, env)!);
            const k = JSON.stringify(t);
            if (!rel(r.head.relation).has(k)) {
              rel(r.head.relation).set(k, t);
              changed = true;
            }
          }
          continue;
        }
        const groupsByKey = new Map<string, Env[]>();
        for (const env of solve(r.body, 0, new Map())) {
          const key = JSON.stringify(r.head.terms.map((t) => (typeof t === "object" && t.kind === "aggregate" ? null : value(t, env))));
          groupsByKey.set(key, [...(groupsByKey.get(key) ?? []), env]);
        }
        for (const envs of groupsByKey.values()) {
          const t = r.head.terms.map((term) => {
            if (typeof term !== "object" || term.kind !== "aggregate") return value(term, envs[0]!)!;
            const vs = envs.map((e) => e.get(term.variable?.name ?? "")!);
            if (term.fn === "count") return envs.length;
            if (term.fn === "sum") return (vs as number[]).reduce((a, b) => a + b, 0);
            const sorted = [...vs].sort(compareValues);
            return term.fn === "min" ? sorted[0]! : sorted[sorted.length - 1]!;
          });
          const k = JSON.stringify(t);
          if (!rel(r.head.relation).has(k)) {
            rel(r.head.relation).set(k, t);
            changed = true;
          }
        }
      }
    }
  }
  const out: Snapshot = {};
  for (const [name, r] of db) out[name] = [...r.keys()].sort();
  return out;
}

function restrict(s: Snapshot, names: Iterable<string>): Snapshot {
  const out: Snapshot = {};
  for (const n of names) out[n] = s[n] ?? [];
  return out;
}

function diff(before: Snapshot, after: Snapshot): { added: Snapshot; removed: Snapshot } {
  const added: Snapshot = {};
  const removed: Snapshot = {};
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = new Set(before[name] ?? []);
    const a = new Set(after[name] ?? []);
    const plus = [...a].filter((x) => !b.has(x)).sort();
    const minus = [...b].filter((x) => !a.has(x)).sort();
    if (plus.length) added[name] = plus;
    if (minus.length) removed[name] = minus;
  }
  return { added, removed };
}

function normalizeChanges(c: Changes): { added: Snapshot; removed: Snapshot } {
  const norm = (r: Record<string, readonly (readonly Value[])[]>) =>
    Object.fromEntries(Object.entries(r).map(([k, ts]) => [k, ts.map((t) => JSON.stringify(t)).sort()]));
  return { added: norm(c.added), removed: norm(c.removed) };
}

interface Scenario {
  name: string;
  source: string;
  /** Rule groups in a valid evaluation order, for the naive reference. */
  groups: (rules: readonly Rule[]) => Rule[][];
  /** Random base facts: relation name and a tuple generator. */
  relations: { name: string; make: (rand: () => number) => Value[] }[];
}

const int = (rand: () => number, n: number) => Math.floor(rand() * n);

const graph: Scenario = {
  name: "recursion, negation and aggregates over a graph",
  source: `
    reach(X, Y) :- edge(X, Y).
    reach(X, Y) :- reach(X, Z), edge(Z, Y).
    node(X) :- edge(X, _).
    node(Y) :- edge(_, Y).
    node(X) :- extra(X).
    unreach(X, Y) :- node(X), node(Y), !reach(X, Y).
    sink(X) :- node(X), !edge(X, _).
    cyclic(X) :- reach(X, X).
    acyclic(X) :- node(X), !cyclic(X).
    outdeg(X, count()) :- edge(X, _).
    reachable(X, count()) :- reach(X, _).
    lowest(X, min(Y)) :- reach(X, Y).
    highest(X, max(Y)) :- reach(X, Y).
    weight(X, sum(W)) :- wedge(X, _, W).
    heavy(X) :- weight(X, S), S >= 10.
    light(X) :- node(X), !heavy(X).
  `,
  groups: (r) => [
    r.slice(0, 2), // reach
    r.slice(2, 5), // node
    [r[5]!], // unreach
    [r[6]!], // sink
    [r[7]!], // cyclic
    [r[8]!], // acyclic
    [r[9]!],
    [r[10]!],
    [r[11]!],
    [r[12]!],
    [r[13]!],
    [r[14]!],
    [r[15]!],
  ],
  relations: [
    { name: "edge", make: (rand) => [int(rand, 6), int(rand, 6)] },
    { name: "edge", make: (rand) => [int(rand, 6), int(rand, 6)] },
    { name: "extra", make: (rand) => [int(rand, 8)] },
    { name: "wedge", make: (rand) => [int(rand, 4), int(rand, 3), int(rand, 7)] },
  ],
};

const layered: Scenario = {
  name: "mutual recursion, arithmetic, recursion above aggregates, inserted facts in derived relations",
  source: `
    even(X) :- zero(X).
    even(Y) :- odd(X), succ(X, Y).
    odd(Y) :- even(X), succ(X, Y).
    len(X, Y, 1) :- edge(X, Y).
    len(X, Z, N) :- len(X, Y, M), edge(Y, Z), N = M + 1, N <= 4.
    shortest(X, Y, min(N)) :- len(X, Y, N).
    paths(X, count()) :- len(X, _, _).
    total(sum(N)) :- shortest(_, _, N).
    hub(X) :- paths(X, C), C >= 3.
    spread(X, Y) :- hub(X), edge(X, Y).
    spread(X, Z) :- spread(X, Y), edge(Y, Z), !blocked(Z).
    quiet(X) :- even(X), !spread(_, X).
  `,
  groups: (r) => [
    r.slice(0, 3), // even, odd
    r.slice(3, 5), // len
    [r[5]!],
    [r[6]!],
    [r[7]!],
    [r[8]!],
    r.slice(9, 11), // spread
    [r[11]!],
  ],
  relations: [
    { name: "edge", make: (rand) => [int(rand, 6), int(rand, 6)] },
    { name: "edge", make: (rand) => [int(rand, 6), int(rand, 6)] },
    { name: "succ", make: (rand) => { const x = int(rand, 6); return [x, x + 1]; } },
    { name: "zero", make: (rand) => [int(rand, 2)] },
    { name: "blocked", make: (rand) => [int(rand, 6)] },
    { name: "spread", make: (rand) => [int(rand, 6), int(rand, 6)] }, // inserted facts of a derived relation
    { name: "even", make: (rand) => [int(rand, 7)] },
  ],
};

const generations: Scenario = {
  name: "same generation",
  source: `
    person(X) :- parent(X, _).
    person(Y) :- parent(_, Y).
    sg(X, X) :- person(X).
    sg(X, Y) :- parent(X, XP), sg(XP, YP), parent(Y, YP).
    cousins(X, count()) :- sg(X, Y), X != Y.
  `,
  groups: (r) => [r.slice(0, 2), r.slice(2, 4), [r[4]!]],
  relations: [{ name: "parent", make: (rand) => [int(rand, 9), int(rand, 9)] }],
};

function runScenario(scenario: Scenario, seed: number, steps: number): void {
  const rand = prng(seed);
  const program = parse(scenario.source);
  const groups = scenario.groups(program.rules);
  expect(groups.flat()).toHaveLength(program.rules.length);
  const db = new Datalog(program.rules);
  const base = new Map<string, Map<string, Value[]>>();
  const names = new Set(db.relations().map((r) => r.name));

  const baseFacts = (): Fact[] =>
    [...base].flatMap(([relation, ts]) => [...ts.values()].map((tuple) => ({ relation, tuple })));

  for (let step = 0; step < steps; step++) {
    const insert: Record<string, Value[][]> = {};
    const retract: Record<string, Value[][]> = {};
    const ops = 1 + int(rand, 4);
    for (let i = 0; i < ops; i++) {
      const spec = scenario.relations[int(rand, scenario.relations.length)]!;
      const current = base.get(spec.name);
      if (current && current.size > 0 && rand() < 0.45) {
        const pick = [...current.values()][int(rand, current.size)]!;
        (retract[spec.name] ??= []).push(pick);
      } else {
        (insert[spec.name] ??= []).push(spec.make(rand));
      }
    }

    const before = snapshot(db);
    const changes = db.update({ insert, retract });
    const after = snapshot(db);

    for (const [name, ts] of Object.entries(retract)) {
      for (const t of ts) base.get(name)?.delete(JSON.stringify(t));
    }
    for (const [name, ts] of Object.entries(insert)) {
      if (!base.has(name)) base.set(name, new Map());
      for (const t of ts) base.get(name)!.set(JSON.stringify(t), t);
    }

    const scratch = new Datalog({ rules: program.rules, facts: baseFacts() });
    const fresh = snapshot(scratch);
    for (const name of Object.keys(fresh)) names.add(name);
    const context = `${scenario.name}, seed ${seed}, step ${step}: insert ${JSON.stringify(insert)} retract ${JSON.stringify(retract)}`;
    expect(restrict(after, names), context).toEqual(restrict(fresh, names));
    expect(restrict(after, names), context).toEqual(restrict(naive(groups, baseFacts()), names));
    expect(normalizeChanges(changes), context).toEqual(diff(restrict(before, names), restrict(after, names)));
  }
}

describe("incremental maintenance matches from-scratch evaluation", () => {
  for (const scenario of [graph, layered, generations]) {
    test(scenario.name, () => {
      for (const seed of [1, 2, 3, 4, 5, 6]) runScenario(scenario, seed, 120);
    });
  }

  test("batches that retract and re-insert the same fact are no-ops", () => {
    const db = new Datalog(`
      edge(1, 2). edge(2, 3).
      path(X, Y) :- edge(X, Y).
      path(X, Y) :- path(X, Z), edge(Z, Y).
    `);
    const changes = db.update({ retract: { edge: [[1, 2]] }, insert: { edge: [[1, 2]] } });
    expect(changes).toEqual({ added: {}, removed: {} });
    expect(db.size("path")).toBe(3);
  });

  test("deleting a fact with an alternative derivation keeps it (rederivation)", () => {
    const db = new Datalog(`
      edge(a, b). edge(b, c). edge(a, c).
      path(X, Y) :- edge(X, Y).
      path(X, Y) :- path(X, Z), edge(Z, Y).
    `);
    const changes = db.retract("edge", [["a", "c"]]);
    expect(db.has("path", ["a", "c"])).toBe(true);
    expect(changes.removed).toEqual({ edge: [["a", "c"]] });
    expect(changes.added).toEqual({});
  });

  test("a cycle that loses its only entry point is fully removed", () => {
    const db = new Datalog(`
      start(a).
      link(a, b). link(b, c). link(c, b).
      on(X) :- start(X).
      on(Y) :- on(X), link(X, Y).
    `);
    expect(db.size("on")).toBe(3);
    db.retract("link", [["a", "b"]]);
    expect(db.tuples("on")).toEqual([["a"]]);
    db.insert("link", [["a", "c"]]);
    expect(db.size("on")).toBe(3);
  });

  test("large random graph: incremental and from-scratch agree", () => {
    const rand = prng(99);
    const source = `
      reach(X, Y) :- edge(X, Y).
      reach(X, Y) :- reach(X, Z), edge(Z, Y).
      fanout(X, count()) :- reach(X, _).
      isolated(X) :- vertex(X), !reach(X, _), !reach(_, X).
    `;
    const edges = new Map<string, number[]>();
    const vertices = Array.from({ length: 60 }, (_, i) => ({ relation: "vertex", tuple: [i] }));
    const db = new Datalog({ rules: parse(source).rules, facts: vertices });
    for (let step = 0; step < 40; step++) {
      const ins: number[][] = [];
      const del: number[][] = [];
      for (let i = 0; i < 5; i++) {
        if (edges.size > 0 && rand() < 0.4) del.push([...edges.values()][int(rand, edges.size)]!);
        else ins.push([int(rand, 60), int(rand, 60)]);
      }
      db.update({ insert: { edge: ins }, retract: { edge: del } });
      for (const e of del) edges.delete(JSON.stringify(e));
      for (const e of ins) edges.set(JSON.stringify(e), e);
    }
    const facts = [...vertices, ...[...edges.values()].map((tuple) => ({ relation: "edge", tuple }))];
    expect(snapshot(db)).toEqual(snapshot(new Datalog({ rules: parse(source).rules, facts })));
  });
});
