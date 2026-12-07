/**
 * Public entry point: the `Datalog` database, rule builders, the text
 * parser and printer, and error types.
 */
export type {
  Value,
  Tuple,
  Variable,
  Term,
  ArithmeticOperator,
  BinaryExpression,
  Expression,
  AggregateFunction,
  Aggregate,
  Atom,
  Negation,
  ComparisonOperator,
  Comparison,
  Literal,
  Rule,
  Fact,
  Program,
  ProgramInput,
  DatalogOptions,
  Binding,
  FactSet,
  Changes,
  RelationInfo,
  Derivation,
} from "./types.js";

export { Datalog } from "./database.js";
export {
  variable,
  variables,
  _,
  atom,
  relation,
  rule,
  not,
  eq,
  neq,
  lt,
  le,
  gt,
  ge,
  add,
  sub,
  mul,
  div,
  mod,
  count,
  sum,
  min,
  max,
} from "./builders.js";
export type { RelationBuilder } from "./builders.js";
export { parse, parseQuery } from "./parser.js";
export { format, formatValue } from "./format.js";
export { compareValues } from "./values.js";
export { DatalogSyntaxError, SafetyError, StratificationError, EvaluationLimitError } from "./errors.js";
