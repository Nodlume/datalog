/**
 * Error types. Malformed arguments raise the built-in `TypeError` and
 * `RangeError`; the classes here carry structured details for the failures
 * specific to Datalog: syntax errors with a source position, unsafe rules
 * (range restriction), programs that cannot be stratified, and evaluation
 * that exceeds its configured limits.
 */

/** A parse error, with the 1-based line and column where it was detected. */
export class DatalogSyntaxError extends SyntaxError {
  readonly line: number;
  readonly column: number;

  constructor(message: string, line: number, column: number) {
    super(`${message} (line ${line}, column ${column})`);
    this.name = "DatalogSyntaxError";
    this.line = line;
    this.column = column;
  }
}

/**
 * A rule or query that is not range-restricted: some variable in its head,
 * a negated atom, a comparison or an aggregate is not bound by a positive
 * body atom (directly, or through `=` from bound variables). Such a rule
 * could derive infinitely many facts, so it is rejected.
 */
export class SafetyError extends Error {
  /** The offending variable's name. */
  readonly variable: string;

  constructor(message: string, variable: string) {
    super(message);
    this.name = "SafetyError";
    this.variable = variable;
  }
}

/**
 * A program with negation or aggregation through recursion: a relation
 * depends on itself through a negated atom or an aggregate, so no
 * stratification exists.
 */
export class StratificationError extends Error {
  /** The dependency cycle, starting and ending with the same relation. */
  readonly cycle: readonly string[];

  constructor(message: string, cycle: readonly string[]) {
    super(message);
    this.name = "StratificationError";
    this.cycle = cycle;
  }
}

/**
 * Evaluation exceeded `maxIterations`, `maxFacts`, or `maxSteps`, usually
 * because rules with arithmetic derive unboundedly many facts or a join
 * explores too many combinations. An update that throws this is rolled back,
 * leaving the database as it was before the call.
 */
export class EvaluationLimitError extends RangeError {
  /** Which limit was exceeded. */
  readonly limit: "maxIterations" | "maxFacts" | "maxSteps";
  /** The configured value of that limit. */
  readonly value: number;

  constructor(message: string, limit: "maxIterations" | "maxFacts" | "maxSteps", value: number) {
    super(message);
    this.name = "EvaluationLimitError";
    this.limit = limit;
    this.value = value;
  }
}
