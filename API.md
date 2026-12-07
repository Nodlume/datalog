# API Reference

Constants are strings, finite numbers and booleans. A fact is a tuple of constants in a named relation of fixed arity. Relations are sets: a fact is either present or not. Malformed arguments throw `TypeError` (wrong kind, wrong arity, bad name) or `RangeError` (non-finite number, unknown relation name, bad option). `-0` is stored as `0`, and stored tuples are frozen.

## Datalog

```ts
new Datalog(program?: string | readonly Rule[] | ProgramInput, options?: DatalogOptions)
```

Builds a database from program text (parsed with `parse`), an array of rules, or `{ rules, facts, relations }`. It checks every rule, loads the facts, and evaluates every relation from scratch. The rules cannot change afterwards.

Throws `DatalogSyntaxError` for bad text, `TypeError` for malformed rules or inconsistent arities, `SafetyError` for rules that are not range-restricted, `StratificationError` for negation or aggregation through recursion, `RangeError` for bad options, and `EvaluationLimitError` when the initial evaluation exceeds a limit. Arithmetic in rules can also throw `TypeError` (non-number operand) or `RangeError` (division by zero, overflow), and `sum` over a non-number throws `TypeError`.

A relation is *derived* if at least one rule has it as its head, and *base* otherwise. A derived relation can also receive inserted facts. Its contents are then the union of the inserted facts and the derived ones.

| Member | Description |
|---|---|
| `rules: readonly Rule[]` | The program's rules (read-only). |
| `relations(): RelationInfo[]` | Every known relation, in order of first mention: declared, then used in rules, then created by initial facts or inserts. |
| `size(relation: string): number` | Number of facts in the relation. |
| `has(relation: string, tuple: readonly Value[]): boolean` | Whether the relation contains the fact. |
| `tuples(pattern: string \| Atom): Tuple[]` | All facts of a relation given by name, or the facts matching an atom pattern. In a pattern, constants must match, a repeated variable must have equal values in every position, and `_` matches anything. Order unspecified. |
| `query(source: string): Binding[]` | Parses a query with `parseQuery` and answers it (see below). |
| `query(...body: Literal[]): Binding[]` | Answers a conjunctive query: positive atoms, negated atoms and comparisons over the current facts. Returns the distinct bindings of the named variables, in order of first appearance, `_` excluded. A query without variables returns `[{}]` when true and `[]` when false. The query must be range-restricted (`SafetyError`). |
| `insert(relation: string, tuples: Iterable<readonly Value[]>): Changes` | `update({ insert: { [relation]: tuples } })`. |
| `retract(relation: string, tuples: Iterable<readonly Value[]>): Changes` | `update({ retract: { [relation]: tuples } })`. |
| `update(changes: { insert?: FactSet; retract?: FactSet }): Changes` | Applies all retractions, then all insertions, then maintains every derived relation incrementally. Returns the net changes. Atomic: input is validated before anything changes, and if evaluation throws, every relation is restored. Inserting into an unknown relation creates a base relation with the arity of its first tuple. Retracting from an unknown relation throws `RangeError`. Retracting a fact that is not stored (including one that is only derived) does nothing. |
| `explain(relation: string, tuple: readonly Value[]): Derivation \| undefined` | One well-founded derivation tree for a stored fact, or undefined if it is absent. Each component the proof passes through is evaluated from scratch, without modifying the database. |

Every method that takes a relation name throws `RangeError` for an unknown name, except `insert` and `update` with insertions.

## Rule builders

```ts
variable(name: string): Variable          // A-Z or _ then letters, digits, _
variables(...names: string[]): Variable[] // typed as a tuple: const [X, Y] = variables("X", "Y")
const _: Variable                         // the anonymous variable; each occurrence is independent

atom(relation: string, ...terms: (Term | Aggregate)[]): Atom
relation(name: string, arity?: number): RelationBuilder
rule(head: Atom, ...body: Literal[]): Rule  // throws SafetyError when unsafe
not(atom: Atom): Negation

eq(left: Expression, right: Expression): Comparison   // =  (also assigns, see below)
neq(left, right): Comparison                          // !=
lt(left, right): Comparison                           // <
le(left, right): Comparison                           // <=
gt(left, right): Comparison                           // >
ge(left, right): Comparison                           // >=

add(left: Expression, right: Expression): BinaryExpression  // +
sub(left, right): BinaryExpression                          // -
mul(left, right): BinaryExpression                          // *
div(left, right): BinaryExpression                          // /  floating-point
mod(left, right): BinaryExpression                          // %  sign of the left operand

count(): Aggregate          // number of distinct body assignments in the group
sum(v: Variable): Aggregate // exact sum of v over the group's assignments
min(v: Variable): Aggregate // least value of v
max(v: Variable): Aggregate // greatest value of v
```

Relation names are a lowercase letter followed by letters, digits or `_`, and may not be `not`, `true` or `false`. Builders validate their arguments and return frozen plain objects equal to what `parse` produces. A `RelationBuilder` is a function `(...terms) => Atom` with read-only properties `relation: string` and `arity: number | undefined`. When `arity` is given, a call with a different number of terms throws `TypeError`.

## Text syntax

```ts
parse(source: string): Program
parseQuery(source: string): Literal[]
format(node: Rule | Fact | Literal | Expression | Aggregate): string
formatValue(value: Value): string
```

`parse` reads a sequence of clauses. A clause is a fact (`edge(a, b).`, which must be ground) or a rule (`head :- literal, literal.` or `head :- .` for a ground empty-body rule). `parseQuery` reads literals separated by commas, optionally ending with a period. Both throw `DatalogSyntaxError`. Safety and arity are checked later, by `new Datalog`.

| Element | Syntax |
|---|---|
| Comments | `// to end of line`, `/* block */` |
| Variable | Starts with `A`-`Z` or `_`; `_` alone is anonymous |
| String | Bare lowercase identifier (`alice`), or a double-quoted JSON string (`"Alice"`, `"a\nb"`) |
| Number | `42`, `-3`, `2.5`, `1e-9` (a minus sign directly before a number makes it negative) |
| Boolean | `true`, `false` |
| Atom | `rel(t1, ..., tn)`. Zero arity: `rel` or `rel()` |
| Negation | `!rel(...)` or `not rel(...)` |
| Comparison | `expr op expr` with `op` one of `= != < <= > >=`; comparisons do not chain |
| Arithmetic | `+ - * / %`, with `* / %` binding tighter, all left-associative, and parentheses |
| Aggregate (head only) | `count()`, `sum(V)`, `min(V)`, `max(V)` |

`format` prints a node in this syntax. Rules and facts end with a period; other nodes do not. Strings print bare when they look like lowercase identifiers (and are not `not`, `true` or `false`), and quoted otherwise. Arithmetic prints with the fewest parentheses needed. `parse(format(rule))` rebuilds an equal rule.

## Values

```ts
compareValues(a: Value, b: Value): number
```

The total order on constants that `<`, `<=`, `>`, `>=`, `min` and `max` follow. Every number sorts before every string, and every string before every boolean. Numbers compare numerically, strings by UTF-16 code units, and `false` before `true`. `=` and `!=` are strict equality, so `1`, `"1"` and `true` are all different.

## Semantics

**Range restriction.** In every rule, each variable in the head, in a negated atom, in a comparison or in an aggregate must be bound. A variable is bound if it appears in a positive body atom, or if it is the lone variable on one side of an `=` whose other side contains only bound variables (applied repeatedly, so assignments can chain). `_` may not appear in heads or comparisons. In a negated atom, `_` is existential: `!edge(X, _)` holds when `X` has no edges at all. A rule with an empty body must have a ground head. Violations throw `SafetyError`.

**Assignment.** When the planner reaches an `=` whose one side is a lone unbound variable and whose other side is bound, the variable takes the value of that side. Otherwise `=` is an equality test. Equations are never solved.

**Stratification.** Relation `p` depends on `q` when a rule for `p` mentions `q`. The dependency is negative when `q` is negated, and aggregating when the rule has an aggregate. Strongly connected components of this graph are evaluated in dependency order. A negative or aggregating dependency inside a component throws `StratificationError`, which carries the cycle.

**Aggregates.** A head with aggregates groups by its other arguments. Each group's aggregates range over the distinct satisfying assignments of all body variables, anonymous ones included. `count()` is the number of assignments, `sum` adds the variable's value over them (exactly, rounded once), and `min`/`max` take the extremes in the total order. A group with no assignments produces no fact.

**Evaluation.** From scratch, each component is evaluated semi-naively: one round over the full state, then rounds that join only the previous round's new facts. Facts are buffered until the round ends. Joins probe hash indexes on the bound columns. The planner applies filters as soon as their variables are bound, and otherwise picks the atom with the most bound columns, preferring lower-stratum relations among equals.

**Incremental maintenance.** An update visits only the components whose inputs changed. Rule components use DRed: overdelete, rederive, then insert semi-naively. Negated inputs are handled the same way, because they come from lower components that are already up to date. Aggregate components recompute only the groups a change touched. Each component receives the exact net changes of its inputs and produces the exact net changes of its own relations.

## Errors

```ts
class DatalogSyntaxError extends SyntaxError {
  readonly line: number;   // 1-based
  readonly column: number; // 1-based, in UTF-16 code units
}

class SafetyError extends Error {
  readonly variable: string; // the unbound variable ("_" for a misplaced anonymous variable)
}

class StratificationError extends Error {
  readonly cycle: readonly string[]; // relation names, first and last equal, e.g. ["p", "q", "p"]
}

class EvaluationLimitError extends RangeError {
  readonly limit: "maxIterations" | "maxFacts" | "maxSteps";
  readonly value: number; // the configured limit
}
```

## Types

```ts
type Value = string | number | boolean;
type Tuple = readonly Value[];

interface Variable { readonly kind: "variable"; readonly name: string }
type Term = Variable | Value;

type ArithmeticOperator = "+" | "-" | "*" | "/" | "%";
interface BinaryExpression {
  readonly kind: "binary";
  readonly op: ArithmeticOperator;
  readonly left: Expression;
  readonly right: Expression;
}
type Expression = Term | BinaryExpression;

type AggregateFunction = "count" | "sum" | "min" | "max";
interface Aggregate {
  readonly kind: "aggregate";
  readonly fn: AggregateFunction;
  readonly variable?: Variable; // absent for count
}

interface Atom {
  readonly kind: "atom";
  readonly relation: string;
  readonly terms: readonly (Term | Aggregate)[]; // aggregates only in rule heads
}
interface Negation { readonly kind: "not"; readonly atom: Atom }
type ComparisonOperator = "=" | "!=" | "<" | "<=" | ">" | ">=";
interface Comparison {
  readonly kind: "comparison";
  readonly op: ComparisonOperator;
  readonly left: Expression;
  readonly right: Expression;
}
type Literal = Atom | Negation | Comparison;

interface Rule { readonly kind: "rule"; readonly head: Atom; readonly body: readonly Literal[] }
interface Fact { readonly relation: string; readonly tuple: Tuple }
interface Program { readonly rules: readonly Rule[]; readonly facts: readonly Fact[] }

interface ProgramInput {
  readonly rules?: Iterable<Rule>;
  readonly facts?: Iterable<Fact>;
  readonly relations?: Readonly<Record<string, number>>; // arities to declare up front
}

interface DatalogOptions {
  maxIterations?: number; // semi-naive rounds per component per phase; positive integer or Infinity; default 1,000,000
  maxFacts?: number;      // derived facts stored in total; positive integer or Infinity; default 10,000,000
  maxSteps?: number;      // join steps per evaluation/update/query/explain call; positive integer or Infinity; default Infinity
}

type Binding = Record<string, Value>;
type FactSet = Readonly<Record<string, Iterable<readonly Value[]>>>; // tuples by relation name

interface Changes {
  readonly added: Record<string, Tuple[]>;   // only relations that changed
  readonly removed: Record<string, Tuple[]>;
}

interface RelationInfo {
  readonly name: string;
  readonly arity: number;
  readonly derived: boolean; // defined by at least one rule
  readonly size: number;
}

interface Derivation {
  readonly relation: string;
  readonly tuple: Tuple;
  readonly rule: Rule | undefined;          // undefined for an inserted fact
  readonly premises: readonly Derivation[]; // facts matched by the rule's positive atoms, in body order;
                                            // for an aggregate, every distinct contributing fact
  readonly absent: readonly Atom[];         // the rule's negated atoms, instantiated; wildcards stay _
}
```

A `Changes` value reports net changes. A fact that was removed and then derived again within one update does not appear. When an aggregate result changes, the old fact appears in `removed` and the new one in `added`.
