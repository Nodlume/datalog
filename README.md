# @quokkaquery/datalog

> Built and maintained by [QuokkaQuery](https://quokkaquery.com). Source on [GitHub](https://github.com/Nodlume/datalog).

A Datalog engine for TypeScript. You write rules once, insert and retract facts whenever you like, and every derived relation stays materialized and up to date. After a change it maintains only what the change affects, without re-running the whole program.

- Semi-naive bottom-up evaluation with hash-indexed joins and a greedy join order
- Stratified negation (`!edge(X, _)`), with programs that negate through recursion rejected, naming the cycle
- Head aggregates `count()`, `sum(X)`, `min(X)`, `max(X)`, grouped by the head's other arguments; `sum` is exact and does not depend on order
- Comparisons and arithmetic bindings (`Z = X + Y`, `C <= 100`)
- Incremental maintenance: DRed (delete and rederive) for recursive and negated rules, per-group recomputation for aggregates
- Atomic updates that report the net changes to every relation, derived ones included
- Conjunctive queries, pattern lookups, and `explain` for one well-founded derivation tree of any fact
- A typed builder API and a conventional text syntax that produce the same rule objects, with `format` to print them back
- Range-restriction checks, and `maxIterations`/`maxFacts` limits against runaway arithmetic

## Install

```bash
npm install @quokkaquery/datalog
```

Pure TypeScript with no runtime dependencies.

## Quick start

```ts
import { Datalog } from "@quokkaquery/datalog";

const db = new Datalog(`
  edge(a, b). edge(b, c). edge(c, d).

  path(X, Y) :- edge(X, Y).
  path(X, Y) :- path(X, Z), edge(Z, Y).

  node(X) :- edge(X, _).
  node(Y) :- edge(_, Y).
  unreachable(X, Y) :- node(X), node(Y), X != Y, !path(X, Y).

  reach(X, count()) :- path(X, _).
`);

db.query("path(a, X)");     // [{ X: "b" }, { X: "c" }, { X: "d" }]
db.has("path", ["a", "d"]); // true
db.tuples("reach");         // [["a", 3], ["b", 2], ["c", 1]]

const changes = db.retract("edge", [["b", "c"]]);
changes.removed.path;       // [["b", "c"], ["a", "c"], ["b", "d"], ["a", "d"]]
changes.added.unreachable;  // [["b", "c"], ["a", "c"], ["b", "d"], ["a", "d"]]
db.tuples("reach");         // [["c", 1], ["a", 1]]
db.query("unreachable(a, X)"); // [{ X: "c" }, { X: "d" }]
```

## Usage

### Text syntax

```
// Line comments, and /* block comments */.
edge(a, b).                                // a fact: lowercase words are strings
person("Ada Lovelace", 1815, true).         // quoted strings, numbers, booleans
path(X, Y) :- edge(X, Y).                  // uppercase words are variables
path(X, Y) :- path(X, Z), edge(Z, Y).
sink(X) :- node(X), !edge(X, _).           // negation; _ matches anything
root(X) :- node(X), not edge(_, X).        // `not` works too
next(X, Y) :- num(X), Y = X + 1, Y <= 10.  // arithmetic and comparisons
degree(X, count()) :- edge(X, _).          // head aggregates
```

`parse(source)` returns `{ rules, facts }`, and `new Datalog(source)` parses for you. Syntax errors are `DatalogSyntaxError`s with `line` and `column`. A relation that rules define can also be given facts directly, as `reach(start).` is here alongside `reach(Y) :- reach(X), edge(X, Y).`: the relation then holds the union.

### Building rules in code

The builders return the same plain objects as the parser, so the two styles mix freely. `format` prints any rule back as text.

```ts
import { Datalog, relation, rule, variables, not, min, eq, add, le, format } from "@quokkaquery/datalog";

const [X, Y, Z, C, C1, C2] = variables("X", "Y", "Z", "C", "C1", "C2");
const road = relation("road", 3);
const cost = relation("cost", 3);
const cheapest = relation("cheapest", 3);
const closed = relation("closed", 1);

const db = new Datalog([
  rule(cost(X, Y, C), road(X, Y, C), not(closed(Y))),
  rule(cost(X, Z, C), cost(X, Y, C1), road(Y, Z, C2), not(closed(Z)), eq(C, add(C1, C2)), le(C, 100)),
  rule(cheapest(X, Y, min(C)), cost(X, Y, C)),
]);

db.insert("road", [["a", "b", 4], ["b", "c", 3], ["a", "c", 9]]);
db.query(cheapest("a", "c", C)); // [{ C: 7 }]
db.insert("closed", [["b"]]);
db.query(cheapest("a", "c", C)); // [{ C: 9 }]

format(db.rules[1]); // "cost(X, Z, C) :- cost(X, Y, C1), road(Y, Z, C2), !closed(Z), C = C1 + C2, C <= 100."
```

`relation(name, arity)` checks the number of arguments on every call. Use `atom(name, ...terms)` when you'd rather not declare one. The anonymous variable is exported as `_`.

### Updates

`insert` and `retract` take a relation name and an array of tuples. `update` applies retractions and then insertions for several relations in one pass. All three return the net changes, derived relations included:

```ts
const db = new Datalog(`q(X) :- p(X), X > 1.`);
db.update({ insert: { p: [[1], [2], [3]] } });
// { added: { q: [[2], [3]], p: [[1], [2], [3]] }, removed: {} }
db.update({ retract: { p: [[3]] }, insert: { p: [[5]] } });
// { added: { q: [[5]], p: [[5]] }, removed: { q: [[3]], p: [[3]] } }
```

Updates are atomic. Every tuple is validated before anything changes. If evaluation throws partway through (a limit, or division by zero in a rule), the database is restored exactly as it was. Inserting into an unknown relation creates it, with the arity of its first tuple.

### Queries

```ts
import { Datalog, relation, _ } from "@quokkaquery/datalog";

const db = new Datalog(`
  edge(a, b). edge(b, c). blocked(c).
  path(X, Y) :- edge(X, Y).
  path(X, Y) :- path(X, Z), edge(Z, Y).
`);

db.query("path(a, X), !blocked(X)");  // [{ X: "b" }]: any conjunction of literals
db.query("path(a, c)");               // [{}]: true, with no variables to bind
db.query("path(c, a)");               // []
db.tuples("path");                    // every tuple
db.tuples(relation("path")("a", _));  // [["a", "b"], ["a", "c"]]
db.has("path", ["a", "c"]);           // true
```

`query` accepts text or literals built in code, and returns the distinct bindings of its named variables. `tuples` takes a name or an atom pattern, in which constants must match and a repeated variable must have equal values in every position.

### Aggregates

An aggregate in a rule head groups by the head's other arguments. It ranges over every distinct assignment of the body's variables (anonymous ones included), so equal values from different facts all count:

```ts
const db = new Datalog(`
  salary(ann, eng, 120). salary(bob, eng, 120). salary(cy, ops, 90).
  payroll(D, sum(S)) :- salary(_, D, S).
  headcount(D, count()) :- salary(_, D, _).
  top(D, max(S)) :- salary(_, D, S).
`);
db.tuples("payroll"); // [["eng", 240], ["ops", 90]]
db.retract("salary", [["cy", "ops", 90]]);
db.tuples("payroll"); // [["eng", 240]]: an empty group has no fact
```

A head may hold several aggregates: `stats(G, count(), sum(V), min(V), max(V)) :- item(G, V).`. `sum` adds exactly and rounds once (Shewchuk's algorithm), so an incrementally recomputed group gives exactly the value a full evaluation would. `min` and `max` accept any constants, compared in the total order described below.

### Arithmetic and comparisons

`=` assigns when one side is a lone variable that nothing else binds and the other side is computable. Otherwise it is a test. The operators are `+ - * / %` on numbers, and `= != < <= > >=` on any constants.

```ts
const db = new Datalog(`
  nat(0).
  nat(Y) :- nat(X), Y = X + 1, Y <= 5.
  square(X, S) :- nat(X), S = X * X.
`);
db.size("nat");           // 6
db.query("square(4, S)"); // [{ S: 16 }]
```

Comparisons and negations run as soon as their variables are bound, so a guard such as `D != 0` takes effect before `R = N / D` whatever order you write them in.

### Explaining a fact

`explain` returns one derivation tree. Each node gives the rule that fired, the derivations of the facts it matched, and the negated atoms that held. Inserted facts are leaves with no rule.

```ts
const db = new Datalog(`
  edge(1, 2). edge(2, 3).
  path(X, Y) :- edge(X, Y).
  path(X, Y) :- path(X, Z), edge(Z, Y).
`);
const proof = db.explain("path", [1, 3])!;
proof.rule;                                  // the second rule
proof.premises.map((p) => p.relation);       // ["path", "edge"]
proof.premises[0].premises[0].tuple;         // [1, 2], an inserted edge
```

The tree is always well founded: a fact is never justified by itself through recursion.

### Limits

Rules with arithmetic can derive infinitely many facts (`nat(Y) :- nat(X), Y = X + 1.` never stops). Two options bound the work:

```ts
new Datalog(program, {
  maxIterations: 1000, // semi-naive rounds per recursive component and phase (default 1,000,000)
  maxFacts: 100_000,   // derived facts stored in total (default 10,000,000)
});
```

Exceeding either throws `EvaluationLimitError`, with `limit` naming which one. When that happens during an update, the update is rolled back.

## What is incremental

The program is split into strongly connected components of the relation dependency graph, evaluated in dependency order. An update applies the base-fact changes, then visits only the components whose inputs changed, passing each one the exact net additions and removals of everything below it:

- **Rules, recursive or not, with or without negation** use DRed (Gupta, Mumick & Subrahmanian 1993). Facts with a derivation that used a removed fact are overdeleted. Those that still have another derivation are put back. New derivations are then propagated semi-naively. Negation is handled the same way: a fact inserted into a negated relation acts like a deletion, and a removal acts like an insertion. This works because negated relations always belong to lower, already-updated components.
- **Aggregates**: the groups touched by a change are found by joining the changed facts against the rest of the body, and only those groups are recomputed.
- **Components whose inputs did not change** are skipped entirely.

Nothing is recomputed from scratch. The cost of a deletion still depends on the program, though. DRed overdeletes everything that *might* depend on a removed fact, so removing an edge in the middle of a long chain overdeletes every path through it before the rederive step restores what survives. Insertions cost about as much as the new derivations they cause.

## Gotchas

- **Relations are sets.** Inserting a fact twice stores it once, and `count()` counts distinct body assignments, not insertions.
- **`retract` only removes inserted facts.** A fact that rules derive stays as long as some derivation holds. For a relation that has rules and also inserted facts, retracting removes only the inserted copy.
- **Lowercase words are strings, uppercase words are variables.** In text, `bob` is the string `"bob"`, but `Bob` is a variable. Write `"Bob"` with quotes for a capitalized constant.
- **Types never compare equal across kinds.** `1`, `"1"` and `true` are three different values. Ordering comparisons and `min`/`max` use one total order: every number < every string < every boolean.
- **Arithmetic is numbers only and strict.** `"a" + 1` throws `TypeError`, division by zero throws `RangeError`, and `=` never solves equations (`X + 1 = 5` does not bind `X`).
- **Rules are fixed at construction.** To change the rules, build a new `Datalog` from `rules` plus the current base facts.
- **Inserting into a misspelled relation creates it.** Every other method throws `RangeError` for an unknown name, so a typo shows up as soon as you read from it. Declaring `relations: { edge: 2 }` up front catches a wrong arity on the first insert.
- **Result order is unspecified.** Sort if you need a stable order. Stored tuples are frozen arrays; don't cast them to mutable ones.
- **`explain` re-evaluates.** It evaluates each component the proof passes through from scratch, so call it for debugging rather than in a hot loop.

## API

See [API.md](./API.md) for full type signatures.

## Build & Test

```bash
npm run build       # tsc → dist/
npm test            # vitest run
npm run typecheck   # tsc --noEmit
```

## License

MIT © [QuokkaQuery](https://quokkaquery.com)

---

Part of the open-source tooling behind [QuokkaQuery](https://quokkaquery.com).
