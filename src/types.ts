/**
 * The data model shared by every module: constants and tuples, the abstract
 * syntax of rules (terms, expressions, atoms, literals, aggregates), and the
 * shapes returned by the database (bindings, change sets, derivation trees).
 *
 * Rules are plain immutable objects. The builders in `builders.ts` and the
 * parser in `parser.ts` both produce them, so a program written in either
 * form evaluates identically and can be printed back with `format`.
 */

/** A constant: a string, a finite number or a boolean. */
export type Value = string | number | boolean;

/** The arguments of one fact, in column order. Stored tuples are frozen. */
export type Tuple = readonly Value[];

/**
 * A logic variable. Names start with an uppercase letter or `_`. The name
 * `_` alone is the anonymous variable: every occurrence is a fresh variable.
 */
export interface Variable {
  readonly kind: "variable";
  readonly name: string;
}

/** An argument of an atom: a variable or a constant. */
export type Term = Variable | Value;

/** Arithmetic operators. All operands must be numbers. */
export type ArithmeticOperator = "+" | "-" | "*" | "/" | "%";

/** An arithmetic expression node, such as `X + 1`. */
export interface BinaryExpression {
  readonly kind: "binary";
  readonly op: ArithmeticOperator;
  readonly left: Expression;
  readonly right: Expression;
}

/** A term or an arithmetic expression over terms. */
export type Expression = Term | BinaryExpression;

/** Aggregate functions allowed in rule heads. */
export type AggregateFunction = "count" | "sum" | "min" | "max";

/**
 * An aggregate in a rule head, such as `count()` or `sum(S)`. The head's
 * other arguments are the grouping key. `count` has no variable; `sum`,
 * `min` and `max` aggregate the named variable.
 */
export interface Aggregate {
  readonly kind: "aggregate";
  readonly fn: AggregateFunction;
  readonly variable?: Variable;
}

/**
 * A relation applied to arguments, such as `edge(X, Y)`. Aggregates may
 * appear only in rule heads.
 */
export interface Atom {
  readonly kind: "atom";
  readonly relation: string;
  readonly terms: readonly (Term | Aggregate)[];
}

/** A negated body atom, such as `!edge(X, Y)`: true when no fact matches. */
export interface Negation {
  readonly kind: "not";
  readonly atom: Atom;
}

/** Comparison operators. `=` also binds a variable (see `Comparison`). */
export type ComparisonOperator = "=" | "!=" | "<" | "<=" | ">" | ">=";

/**
 * A comparison between two expressions. When one side of `=` is a single
 * variable not bound elsewhere and the other side is bound, the comparison
 * assigns the variable (`Z = X + Y`).
 */
export interface Comparison {
  readonly kind: "comparison";
  readonly op: ComparisonOperator;
  readonly left: Expression;
  readonly right: Expression;
}

/** A body element: a positive atom, a negated atom or a comparison. */
export type Literal = Atom | Negation | Comparison;

/** `head :- body`. A rule with an empty body and a ground head is a fact rule. */
export interface Rule {
  readonly kind: "rule";
  readonly head: Atom;
  readonly body: readonly Literal[];
}

/** A ground fact, as produced by the parser for clauses such as `edge(1, 2).` */
export interface Fact {
  readonly relation: string;
  readonly tuple: Tuple;
}

/** The result of parsing a source text. */
export interface Program {
  readonly rules: readonly Rule[];
  readonly facts: readonly Fact[];
}

/** Everything a `Datalog` database can be built from. */
export interface ProgramInput {
  /** The rules. Fixed for the lifetime of the database. */
  readonly rules?: Iterable<Rule>;
  /** Initial facts, evaluated from scratch at construction. */
  readonly facts?: Iterable<Fact>;
  /**
   * Relation arities to declare up front, such as `{ edge: 2 }`. Useful for
   * relations that no rule mentions, so a wrong arity is caught on insert.
   */
  readonly relations?: Readonly<Record<string, number>>;
}

/** Guards against runaway evaluation. */
export interface DatalogOptions {
  /**
   * Maximum semi-naive rounds in one recursive component during one
   * evaluation or update phase. Default 1,000,000. Positive integer or
   * Infinity.
   */
  maxIterations?: number;
  /**
   * Maximum number of derived facts stored across all derived relations.
   * Default 10,000,000. Positive integer or Infinity.
   */
  maxFacts?: number;
  /**
   * Maximum number of join steps performed during one evaluation, update,
   * query, or explanation call. Default Infinity. Positive integer or Infinity.
   */
  maxSteps?: number;
}

/** One query answer: each named query variable mapped to its value. */
export type Binding = Record<string, Value>;

/** Facts grouped by relation name, for `update`. */
export type FactSet = Readonly<Record<string, Iterable<readonly Value[]>>>;

/**
 * Net changes made by an update, per relation. Only relations that changed
 * appear. Derived relations report changes to their full contents.
 */
export interface Changes {
  readonly added: Record<string, Tuple[]>;
  readonly removed: Record<string, Tuple[]>;
}

/** A relation known to the database. */
export interface RelationInfo {
  readonly name: string;
  readonly arity: number;
  /** True when at least one rule defines the relation. */
  readonly derived: boolean;
  /** Number of facts currently in the relation. */
  readonly size: number;
}

/** One derivation tree for a fact, as returned by `Datalog.explain`. */
export interface Derivation {
  readonly relation: string;
  readonly tuple: Tuple;
  /** The rule that derived the fact; undefined when the fact was inserted. */
  readonly rule: Rule | undefined;
  /**
   * Derivations of the facts matched by the rule's positive body atoms, in
   * body order. For an aggregate, every distinct fact that contributed to the
   * group.
   */
  readonly premises: readonly Derivation[];
  /**
   * The rule's negated atoms with their variables replaced by the values of
   * this derivation. Each held because no matching fact existed. Anonymous
   * positions stay `_`.
   */
  readonly absent: readonly Atom[];
}
