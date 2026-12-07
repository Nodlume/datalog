/**
 * The `Datalog` database: a fixed set of rules over base facts that can be
 * inserted and retracted at any time, with every derived relation kept
 * materialized and up to date.
 *
 * Construction checks the rules (shape, range restriction, stratification),
 * loads the initial facts and evaluates every stratum from scratch with
 * semi-naive iteration. Each later `insert`, `retract` or `update` changes
 * the base facts and then maintains only the strata whose inputs changed
 * (see `evaluate.ts`). Updates are atomic: if evaluation throws, for example
 * because a limit was exceeded, every table is restored from an undo log.
 */
import { addBaseRelation, compileProgram, type Catalog, type Entry, type RelInfo } from "./compile.js";
import { execute, type ExecContext } from "./execute.js";
import { evaluateStratum, maintainStratum, Update, type Limits } from "./evaluate.js";
import { explainFact } from "./explain.js";
import { parse, parseQuery } from "./parser.js";
import { compileQuery } from "./plan.js";
import { canonicalizeLiteral, canonicalizeQuery } from "./safety.js";
import {
  bucketKey,
  indexSpec,
  makeStepBudget,
  rollback,
  Table,
  tickStep,
  type IndexSpec,
  type Source,
  type StepBudget,
  type Visitor,
} from "./table.js";
import type {
  Atom,
  Binding,
  Changes,
  DatalogOptions,
  Derivation,
  Fact,
  FactSet,
  Literal,
  ProgramInput,
  RelationInfo,
  Rule,
  Tuple,
  Value,
} from "./types.js";
import { checkRelationName, describe, encodeKey, isVariable, normalizeValue, type Key } from "./values.js";

const DEFAULT_MAX_ITERATIONS = 1_000_000;
const DEFAULT_MAX_FACTS = 10_000_000;
const DEFAULT_MAX_STEPS = Infinity;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readIterable<T>(value: unknown, label: string): T[] {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof (value as Iterable<T>)[Symbol.iterator] !== "function"
  ) {
    throw new TypeError(`${label}: expected an iterable, got ${describe(value)}`);
  }
  return [...(value as Iterable<T>)];
}

function makeQueryContext(
  useLocalIndex: boolean,
  budget: StepBudget | undefined,
): ExecContext {
  const sources = new Map<RelInfo, Source>();
  const localBuckets = new Map<string, Map<Key, Tuple[]>>();
  const emptyTuples: readonly Tuple[] = Object.freeze([]);

  const getLocalBucket = (rel: RelInfo, spec: IndexSpec, key: Key): readonly Tuple[] => {
    const cacheKey = `${rel.id}:${spec.id}`;
    let buckets = localBuckets.get(cacheKey);
    if (!buckets) {
      buckets = new Map<Key, Tuple[]>();
      for (const t of rel.table.values()) {
        tickStep(budget);
        const bk = bucketKey(t, spec.cols);
        let list = buckets.get(bk);
        if (!list) buckets.set(bk, (list = []));
        list.push(t);
      }
      localBuckets.set(cacheKey, buckets);
    }
    return buckets.get(key) ?? emptyTuples;
  };

  return {
    delta: null,
    budget,
    state(rel: RelInfo): Source {
      let src = sources.get(rel);
      if (!src) {
        const table = rel.table;
        src = {
          has(key: Key): boolean {
            return table.has(key);
          },
          each(spec: IndexSpec, key: Key, visit: Visitor): boolean {
            const cols = spec.cols;
            if (cols.length === 0 || cols.length === table.arity || table.hasIndex(spec)) {
              return table.each(spec, key, visit);
            }
            if (useLocalIndex) {
              const bucket = getLocalBucket(rel, spec, key);
              for (const t of bucket) {
                if (visit(t, encodeKey(t)) === true) return true;
              }
              return false;
            }
            for (const [k, t] of table.entries()) {
              tickStep(budget);
              if (bucketKey(t, cols) === key && visit(t, k) === true) return true;
            }
            return false;
          },
          *iter(spec: IndexSpec, key: Key): Iterator<Tuple> {
            const cols = spec.cols;
            if (cols.length === 0 || cols.length === table.arity || table.hasIndex(spec)) {
              const base = table.iter(spec, key);
              for (let n = base.next(); !n.done; n = base.next()) yield n.value;
              return;
            }
            if (useLocalIndex) {
              const bucket = getLocalBucket(rel, spec, key);
              for (const t of bucket) yield t;
              return;
            }
            for (const t of table.values()) {
              tickStep(budget);
              if (bucketKey(t, cols) === key) yield t;
            }
          },
        };
        sources.set(rel, src);
      }
      return src;
    },
  };
}

function checkLimit(name: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (value === Infinity || (typeof value === "number" && Number.isInteger(value) && value >= 1)) return value as number;
  throw new RangeError(`${name} must be a positive integer or Infinity, got ${describe(value)}`);
}

function normalizeTuple(relation: string, arity: number | undefined, tuple: unknown): Tuple {
  if (!Array.isArray(tuple)) {
    throw new TypeError(`Relation "${relation}": a tuple must be an array, got ${describe(tuple)}`);
  }
  if (arity !== undefined && tuple.length !== arity) {
    throw new TypeError(`Relation "${relation}" has arity ${arity} but got a tuple of length ${tuple.length}`);
  }
  const out = new Array<Value>(tuple.length);
  for (let i = 0; i < tuple.length; i++) {
    if (!Object.hasOwn(tuple, i)) {
      throw new TypeError(`Relation "${relation}", column ${i}: sparse tuple array is not allowed`);
    }
    out[i] = normalizeValue(tuple[i], () => `Relation "${relation}", column ${i}`);
  }
  return Object.freeze(out);
}

/** A Datalog database with incrementally maintained derived relations. */
export class Datalog {
  readonly #catalog: Catalog;
  readonly #limits: Limits;
  #updating = false;

  /**
   * Builds a database from program text, a list of rules, or rules plus
   * initial facts. Throws `DatalogSyntaxError`, `TypeError`, `SafetyError`,
   * `StratificationError` or `EvaluationLimitError`.
   */
  constructor(program: string | readonly Rule[] | ProgramInput = [], options: DatalogOptions = {}) {
    if (!isPlainObject(options)) {
      throw new TypeError("options must be a plain object");
    }
    const maxIterations = checkLimit("maxIterations", options.maxIterations, DEFAULT_MAX_ITERATIONS);
    const maxFacts = checkLimit("maxFacts", options.maxFacts, DEFAULT_MAX_FACTS);
    const maxSteps = checkLimit("maxSteps", options.maxSteps, DEFAULT_MAX_STEPS);

    let rules: readonly Rule[];
    let facts: readonly Fact[] = [];
    let declared: Readonly<Record<string, number>> = {};
    if (typeof program === "string") {
      ({ rules, facts } = parse(program));
    } else if (Array.isArray(program)) {
      rules = program as readonly Rule[];
    } else if (isPlainObject(program)) {
      const input = program as ProgramInput;
      rules = input.rules === undefined ? [] : readIterable<Rule>(input.rules, "Program rules");
      facts = input.facts === undefined ? [] : readIterable<Fact>(input.facts, "Program facts");
      if (input.relations !== undefined) {
        if (!isPlainObject(input.relations)) {
          throw new TypeError(`Expected relations map to be a plain object, got ${describe(input.relations)}`);
        }
        declared = input.relations;
      }
    } else {
      throw new TypeError(`Expected program text, an array of rules or { rules, facts }, got ${describe(program)}`);
    }

    const catalog = compileProgram(rules, declared, maxFacts);
    this.#catalog = catalog;
    this.#limits = { maxIterations, maxSteps, counter: catalog.counter };
    for (const fact of facts) {
      if (typeof fact !== "object" || fact === null) throw new TypeError(`Expected a fact, got ${describe(fact)}`);
      const knownArity = this.#catalog.entries.get(fact.relation)?.input.arity;
      const tuple = normalizeTuple(fact.relation, knownArity, fact.tuple);
      const entry = this.#entryForInsert(fact.relation, tuple);
      entry.input.table.add(tuple, encodeKey(tuple));
    }
    const initLimits: Limits = { ...this.#limits, budget: makeStepBudget(maxSteps) };
    for (const s of catalog.strata) evaluateStratum(s, initLimits);
  }

  /** The program's rules. */
  get rules(): readonly Rule[] {
    return this.#catalog.rules;
  }

  /** Every relation the database knows, in order of first mention. */
  relations(): RelationInfo[] {
    return [...this.#catalog.entries].map(([name, { model }]) => ({
      name,
      arity: model.arity,
      derived: model.role === "derived",
      size: model.table.size,
    }));
  }

  /** Number of facts in a relation. Throws `RangeError` for an unknown relation. */
  size(relation: string): number {
    return this.#entry(relation).model.table.size;
  }

  /** Whether a relation contains `tuple`. */
  has(relation: string, tuple: readonly Value[]): boolean {
    const { model } = this.#entry(relation);
    return model.table.has(encodeKey(normalizeTuple(relation, model.arity, tuple)));
  }

  /**
   * The facts of a relation, or those matching an atom pattern such as
   * `path(1, Y)` (constants must match, repeated variables must agree).
   * Order is unspecified.
   */
  tuples(pattern: string | Atom): Tuple[] {
    if (typeof pattern === "string") return [...this.#entry(pattern).model.table.values()];
    if (
      typeof pattern !== "object" ||
      pattern === null ||
      (pattern as { kind?: unknown }).kind !== "atom"
    ) {
      throw new TypeError(`Expected an atom, got ${describe(pattern)}`);
    }
    const clean = canonicalizeLiteral(pattern) as Atom;
    const { model } = this.#entry(clean.relation);
    if (clean.terms.length !== model.arity) {
      throw new TypeError(`Relation "${clean.relation}" has arity ${model.arity} but the pattern has ${clean.terms.length} terms`);
    }
    const cols: number[] = [];
    const values: Value[] = [];
    const repeated = new Map<string, number[]>();
    clean.terms.forEach((t, col) => {
      if (isVariable(t)) {
        if (t.name !== "_") repeated.set(t.name, [...(repeated.get(t.name) ?? []), col]);
      } else {
        cols.push(col);
        values.push(t as Value);
      }
    });
    const groups = [...repeated.values()].filter((g) => g.length > 1);
    const out: Tuple[] = [];
    model.table.scanAdHoc(indexSpec(cols), encodeKey(values), (t) => {
      for (const g of groups) for (const c of g) if (t[c] !== t[g[0]!]) return;
      out.push(t);
    });
    return out;
  }

  /**
   * Answers a conjunctive query: positive atoms, negations and comparisons
   * over the current facts. Returns the distinct bindings of the named
   * variables (anonymous `_` excluded), in unspecified order.
   *
   * ```ts
   * db.query("path(a, X), !blocked(X)");
   * db.query(path("a", X), not(blocked(X)));
   * ```
   */
  query(source: string): Binding[];
  query(...body: Literal[]): Binding[];
  query(...args: unknown[]): Binding[] {
    const rawBody: readonly unknown[] = args.length === 1 && typeof args[0] === "string" ? parseQuery(args[0]) : args;
    const body = canonicalizeQuery(rawBody);
    const compiled = compileQuery(body, (atom) => {
      const { model } = this.#entry(atom.relation);
      if (atom.terms.length !== model.arity) {
        throw new TypeError(`Relation "${atom.relation}" has arity ${model.arity} but the query uses ${atom.terms.length} terms`);
      }
      return model;
    });
    const scanCount = compiled.plan.steps.filter((s) => s.kind === "scan").length;
    const hasAbsent = compiled.plan.steps.some((s) => s.kind === "absent");
    const queryCtx = makeQueryContext(scanCount > 1 || (scanCount === 1 && hasAbsent), makeStepBudget(this.#limits.maxSteps));
    const b = new Array<Value>(compiled.slotCount);
    const seen = new Set<Key>();
    const out: Binding[] = [];
    execute(compiled.plan, queryCtx, b, () => {
      if (compiled.named.length === 0) {
        out.push(Object.create(null) as Binding);
        return true;
      }
      const values = compiled.named.map(([, slot]) => b[slot]!);
      const key = JSON.stringify(values);
      if (seen.has(key)) return;
      seen.add(key);
      const binding = Object.create(null) as Binding;
      for (let i = 0; i < compiled.named.length; i++) {
        binding[compiled.named[i]![0]] = values[i]!;
      }
      out.push(binding);
    });
    return out;
  }

  /** Inserts facts into a relation. See `update`. */
  insert(relation: string, tuples: Iterable<readonly Value[]>): Changes {
    return this.update({ insert: { [relation]: tuples } });
  }

  /** Retracts inserted facts from a relation. See `update`. */
  retract(relation: string, tuples: Iterable<readonly Value[]>): Changes {
    return this.update({ retract: { [relation]: tuples } });
  }

  /**
   * Applies retractions, then insertions, of base facts, and maintains every
   * derived relation incrementally. Inserting into an unknown relation
   * creates it with the arity of its first tuple. Facts inserted into a
   * derived relation are added to those its rules derive; retracting such a
   * fact removes only the inserted copy. Returns the net changes, including
   * those of derived relations. Atomic: on any error nothing changes.
   */
  update(changes: { readonly insert?: FactSet; readonly retract?: FactSet }): Changes {
    if (this.#updating) {
      throw new Error("Re-entrant update() during an active update is not allowed");
    }
    if (!isPlainObject(changes)) {
      throw new TypeError("update() expects { insert?, retract? }");
    }
    this.#updating = true;
    try {
      const catalog = this.#catalog;
      const removals = this.#collect(changes.retract, false);
      const additions = this.#collect(changes.insert, true);

      const created: string[] = [];
      const prevRelationsLen = catalog.relations.length;
      const resolve = (name: string, tuples: readonly Tuple[]): RelInfo => {
        let entry = catalog.entries.get(name);
        if (!entry) {
          entry = addBaseRelation(catalog, name, tuples[0]!.length);
          created.push(name);
        }
        return entry.input;
      };

      const u = new Update();
      const deltaOf = (rel: RelInfo) => {
        let d = u.changes.get(rel);
        if (!d) u.changes.set(rel, (d = { added: new Table(rel.arity), removed: new Table(rel.arity) }));
        return d;
      };
      catalog.journal.active = true;
      try {
        for (const [name, tuples] of removals) {
          const rel = resolve(name, tuples);
          for (const t of tuples) {
            const k = encodeKey(t);
            const stored = rel.table.get(k);
            if (stored === undefined) continue;
            rel.table.delete(k);
            deltaOf(rel).removed.add(stored, k);
          }
        }
        for (const [name, tuples] of additions) {
          const rel = resolve(name, tuples);
          for (const t of tuples) {
            const k = encodeKey(t);
            if (rel.table.has(k)) continue;
            const d = deltaOf(rel);
            const removed = d.removed.get(k);
            if (removed !== undefined) {
              d.removed.delete(k); // retracted and inserted again: no net change
              rel.table.add(removed, k);
            } else {
              rel.table.add(t, k);
              d.added.add(t, k);
            }
          }
        }
        for (const [rel, d] of [...u.changes]) if (d.added.size === 0 && d.removed.size === 0) u.changes.delete(rel);

        const runLimits: Limits = { ...this.#limits, budget: makeStepBudget(this.#limits.maxSteps) };
        for (const s of catalog.strata) {
          if (s.inputs.some((r) => u.changes.has(r))) maintainStratum(s, u, runLimits);
        }
      } catch (error) {
        rollback(catalog.journal, catalog.counter);
        for (const name of created) catalog.entries.delete(name);
        catalog.relations.length = prevRelationsLen;
        throw error;
      } finally {
        catalog.journal.active = false;
        catalog.journal.entries.length = 0;
      }

      const added = Object.create(null) as Record<string, Tuple[]>;
      const removed = Object.create(null) as Record<string, Tuple[]>;
      for (const [name, { model }] of catalog.entries) {
        const d = u.changes.get(model);
        if (!d) continue;
        if (d.added.size > 0) {
          added[name] = [...d.added.values()];
        }
        if (d.removed.size > 0) {
          removed[name] = [...d.removed.values()];
        }
      }
      return { added, removed };
    } finally {
      this.#updating = false;
    }
  }

  /**
   * One derivation tree for a fact, or undefined if the relation does not
   * contain it. Costs a from-scratch evaluation of each stratum involved.
   */
  explain(relation: string, tuple: readonly Value[]): Derivation | undefined {
    const { model } = this.#entry(relation);
    const key = encodeKey(normalizeTuple(relation, model.arity, tuple));
    if (!model.table.has(key)) return undefined;
    return explainFact(model, key, { ...this.#limits, budget: makeStepBudget(this.#limits.maxSteps) });
  }

  #entry(relation: string): Entry {
    const entry = typeof relation === "string" ? this.#catalog.entries.get(relation) : undefined;
    if (!entry) throw new RangeError(`Unknown relation ${describe(relation)}`);
    return entry;
  }

  #entryForInsert(relation: string, tuple: Tuple): Entry {
    const known = this.#catalog.entries.get(relation);
    if (known) return known;
    return addBaseRelation(this.#catalog, relation, tuple.length);
  }

  /** Validates a fact set up front, so an update fails before changing anything. */
  #collect(set: FactSet | undefined, inserting: boolean): [string, Tuple[]][] {
    if (set === undefined) return [];
    if (!isPlainObject(set)) {
      throw new TypeError(`Expected facts grouped by relation, got ${describe(set)}`);
    }
    const out: [string, Tuple[]][] = [];
    for (const [name, tuples] of Object.entries(set)) {
      const entry = this.#catalog.entries.get(name);
      if (!entry) {
        if (!inserting) throw new RangeError(`Unknown relation ${describe(name)}`);
        checkRelationName(name);
      }
      if (
        tuples === null ||
        tuples === undefined ||
        typeof tuples === "string" ||
        typeof (tuples as Iterable<unknown>)[Symbol.iterator] !== "function"
      ) {
        throw new TypeError(`Relation "${name}": expected an iterable of tuples, got ${describe(tuples)}`);
      }
      let arity = entry?.input.arity;
      const list: Tuple[] = [];
      for (const t of tuples) {
        const tuple = normalizeTuple(name, arity, t);
        arity ??= tuple.length;
        list.push(tuple);
      }
      if (list.length > 0) out.push([name, list]);
    }
    return out;
  }
}
