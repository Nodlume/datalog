/**
 * Relation storage: a hash set of tuples with lazily built hash indexes.
 *
 * Each index is keyed by a fixed list of columns. It is built the first time
 * a lookup binds exactly those columns and is then maintained on every
 * insertion and deletion, so a join step that knows some columns costs one
 * hash probe plus the size of the matching bucket (the hash-join access path
 * of Ullman 1988, chapter 11). A lookup that binds every column is a direct
 * probe of the tuple set.
 *
 * `OldView` presents the contents a table had before the current update
 * (`current - added + removed`) without copying it. Incremental maintenance
 * reads it to enumerate derivations that held in the old state.
 *
 * Persistent tables can record every insertion and deletion in a journal so
 * that a failed update can be undone exactly.
 */
import { EvaluationLimitError } from "./errors.js";
import type { Tuple } from "./types.js";
import type { Key } from "./values.js";

/** A list of columns that a lookup binds, interned so it can key a `Map`. */
export interface IndexSpec {
  readonly id: string;
  /** Ascending, distinct column positions. */
  readonly cols: readonly number[];
}

const MAX_INTERNED_SPECS = 4_096;
const MAX_INDEXES_PER_TABLE = 32;
const specs = new Map<string, IndexSpec>();

/** The interned spec for `cols` (ascending, distinct). */
export function indexSpec(cols: readonly number[]): IndexSpec {
  const id = cols.join(",");
  let spec = specs.get(id);
  if (!spec) {
    if (specs.size >= MAX_INTERNED_SPECS) {
      const oldest = specs.keys().next().value;
      if (oldest !== undefined && oldest !== "") specs.delete(oldest);
    }
    spec = Object.freeze({ id, cols: Object.freeze([...cols]) });
    specs.set(id, spec);
  }
  return spec;
}

/** The spec that binds no column: a full scan. */
export const SCAN: IndexSpec = indexSpec([]);

/** Called per matching tuple; returning `true` stops the enumeration. */
export type Visitor = (tuple: Tuple, key: Key) => boolean | void;

/** Anything a join can read from. */
export interface Source {
  has(key: Key): boolean;
  /**
   * Visits every tuple whose values at `spec.cols` encode to `key` (every
   * tuple for `SCAN`). Returns `true` if a visitor stopped the enumeration.
   */
  each(spec: IndexSpec, key: Key, visit: Visitor): boolean;
  /**
   * Returns an iterator over every tuple whose values at `spec.cols` encode to
   * `key` (every tuple for `SCAN`).
   */
  iter(spec: IndexSpec, key: Key): Iterator<Tuple>;
}

/** Undo log for one update. */
export interface Journal {
  active: boolean;
  readonly entries: { table: Table; added: boolean; key: Key; tuple: Tuple }[];
}

/** Shared count of stored derived facts, checked against `maxFacts`. */
export interface FactCounter {
  count: number;
  limit: number;
  enabled: boolean;
}

/**
 * Throws `EvaluationLimitError` if storing `pending` more derived facts
 * would exceed the counter's limit.
 */
export function checkFactLimit(counter: FactCounter, pending: number, relation: string): void {
  if (counter.enabled && counter.count + pending > counter.limit) {
    throw new EvaluationLimitError(
      `Evaluation stopped: more than ${counter.limit} derived facts (maxFacts) while deriving "${relation}". ` +
        `Rules may derive unboundedly many facts, for example through arithmetic.`,
      "maxFacts",
      counter.limit,
    );
  }
}

/** Shared per-operation join-step counter, checked against `maxSteps`. */
export interface StepBudget {
  steps: number;
  readonly limit: number;
}

export function makeStepBudget(limit: number | undefined): StepBudget | undefined {
  return limit === undefined || limit === Infinity ? undefined : { steps: 0, limit };
}

export function tickStep(budget: StepBudget | undefined): void {
  if (budget !== undefined && ++budget.steps > budget.limit) {
    throw new EvaluationLimitError(
      `Evaluation stopped: more than ${budget.limit} join steps (maxSteps).`,
      "maxSteps",
      budget.limit,
    );
  }
}

const EMPTY_TUPLE_ARRAY: readonly Tuple[] = Object.freeze([]);

export function bucketKey(tuple: Tuple, cols: readonly number[]): Key {
  if (cols.length === 1) return tuple[cols[0]!]!;
  const values = new Array<unknown>(cols.length);
  for (let i = 0; i < cols.length; i++) values[i] = tuple[cols[i]!];
  return JSON.stringify(values);
}

/** A set of tuples of one arity with hash indexes. */
export class Table implements Source {
  readonly arity: number;
  private readonly rows = new Map<Key, Tuple>();
  private readonly indexes = new Map<string, { readonly cols: readonly number[]; readonly buckets: Map<Key, Map<Key, Tuple>> }>();
  private readonly journal: Journal | undefined;
  private readonly counter: FactCounter | undefined;
  private readonly label: string;

  constructor(arity: number, options: { journal?: Journal; counter?: FactCounter; label?: string } = {}) {
    this.arity = arity;
    this.journal = options.journal;
    this.counter = options.counter;
    this.label = options.label ?? "";
  }

  get size(): number {
    return this.rows.size;
  }

  has(key: Key): boolean {
    return this.rows.has(key);
  }

  get(key: Key): Tuple | undefined {
    return this.rows.get(key);
  }

  /** Inserts `tuple` under `key`. Returns false if it was already present. */
  add(tuple: Tuple, key: Key): boolean {
    if (this.rows.has(key)) return false;
    this.rows.set(key, tuple);
    for (const { cols, buckets } of this.indexes.values()) {
      const bk = bucketKey(tuple, cols);
      let bucket = buckets.get(bk);
      if (!bucket) buckets.set(bk, (bucket = new Map()));
      bucket.set(key, tuple);
    }
    if (this.journal?.active) this.journal.entries.push({ table: this, added: true, key, tuple });
    if (this.counter) {
      this.counter.count++;
      checkFactLimit(this.counter, 0, this.label);
    }
    return true;
  }

  /** Removes the tuple stored under `key`. Returns false if absent. */
  delete(key: Key): boolean {
    const tuple = this.rows.get(key);
    if (tuple === undefined) return false;
    this.rows.delete(key);
    for (const { cols, buckets } of this.indexes.values()) {
      const bk = bucketKey(tuple, cols);
      const bucket = buckets.get(bk);
      if (bucket) {
        bucket.delete(key);
        if (bucket.size === 0) buckets.delete(bk);
      }
    }
    if (this.journal?.active) this.journal.entries.push({ table: this, added: false, key, tuple });
    if (this.counter) this.counter.count--;
    return true;
  }

  /** True if a partial index on `spec` is already materialized. */
  hasIndex(spec: IndexSpec): boolean {
    return this.indexes.has(spec.id);
  }

  /** Scans matching rows without allocating a persistent index when none exists yet. */
  scanAdHoc(spec: IndexSpec, key: Key, visit: Visitor): boolean {
    const cols = spec.cols;
    if (cols.length === 0 || cols.length === this.arity || this.indexes.has(spec.id)) {
      return this.each(spec, key, visit);
    }
    for (const [k, t] of this.rows) {
      if (bucketKey(t, cols) === key && visit(t, k) === true) return true;
    }
    return false;
  }

  each(spec: IndexSpec, key: Key, visit: Visitor): boolean {
    const cols = spec.cols;
    if (cols.length === 0) {
      for (const [k, t] of this.rows) if (visit(t, k) === true) return true;
      return false;
    }
    if (cols.length === this.arity) {
      const t = this.rows.get(key);
      return t !== undefined && visit(t, key) === true;
    }
    const indexed = this.indexes.get(spec.id) ?? this.buildIndex(spec);
    const bucket = indexed.buckets.get(key);
    if (!bucket) return false;
    for (const [k, t] of bucket) if (visit(t, k) === true) return true;
    return false;
  }

  iter(spec: IndexSpec, key: Key): Iterator<Tuple> {
    const cols = spec.cols;
    if (cols.length === 0) return this.rows.values();
    if (cols.length === this.arity) {
      const t = this.rows.get(key);
      return t === undefined ? EMPTY_TUPLE_ARRAY[Symbol.iterator]() : [t][Symbol.iterator]();
    }
    const indexed = this.indexes.get(spec.id) ?? this.buildIndex(spec);
    const bucket = indexed.buckets.get(key);
    return bucket ? bucket.values() : EMPTY_TUPLE_ARRAY[Symbol.iterator]();
  }

  /** Entries as `[key, tuple]` pairs. */
  entries(): IterableIterator<[Key, Tuple]> {
    return this.rows.entries();
  }

  values(): IterableIterator<Tuple> {
    return this.rows.values();
  }

  keys(): IterableIterator<Key> {
    return this.rows.keys();
  }

  private buildIndex(spec: IndexSpec): { readonly cols: readonly number[]; readonly buckets: Map<Key, Map<Key, Tuple>> } {
    if (this.indexes.size >= MAX_INDEXES_PER_TABLE) {
      const oldest = this.indexes.keys().next().value;
      if (oldest !== undefined) this.indexes.delete(oldest);
    }
    const buckets = new Map<Key, Map<Key, Tuple>>();
    for (const [key, tuple] of this.rows) {
      const bk = bucketKey(tuple, spec.cols);
      let bucket = buckets.get(bk);
      if (!bucket) buckets.set(bk, (bucket = new Map()));
      bucket.set(key, tuple);
    }
    const entry = { cols: spec.cols, buckets };
    this.indexes.set(spec.id, entry);
    return entry;
  }
}

/**
 * The contents of `table` before the current update: its current tuples
 * minus `added`, plus `removed`.
 */
export class OldView implements Source {
  constructor(
    private readonly table: Table,
    private readonly added: Table,
    private readonly removed: Table,
  ) {}

  has(key: Key): boolean {
    return (this.table.has(key) && !this.added.has(key)) || this.removed.has(key);
  }

  each(spec: IndexSpec, key: Key, visit: Visitor): boolean {
    const added = this.added;
    const stopped =
      added.size === 0
        ? this.table.each(spec, key, visit)
        : this.table.each(spec, key, (t, k) => (added.has(k) ? false : visit(t, k)));
    if (stopped) return true;
    return this.removed.size > 0 && this.removed.each(spec, key, visit);
  }

  *iter(spec: IndexSpec, key: Key): Iterator<Tuple> {
    const added = this.added;
    const cols = spec.cols;
    if (added.size === 0) {
      const baseIt = this.table.iter(spec, key);
      for (let n = baseIt.next(); !n.done; n = baseIt.next()) yield n.value;
    } else if (cols.length === 0) {
      for (const [k, t] of this.table.entries()) if (!added.has(k)) yield t;
    } else if (cols.length === this.table.arity) {
      const t = this.table.get(key);
      if (t !== undefined && !added.has(key)) yield t;
    } else {
      const out: Tuple[] = [];
      this.table.each(spec, key, (t, k) => {
        if (!added.has(k)) out.push(t);
      });
      for (const t of out) yield t;
    }
    if (this.removed.size > 0) {
      const remIt = this.removed.iter(spec, key);
      for (let n = remIt.next(); !n.done; n = remIt.next()) yield n.value;
    }
  }
}

/** Undoes every journaled change, newest first, and clears the journal. */
export function rollback(journal: Journal, counter: FactCounter): void {
  const wasEnabled = counter.enabled;
  journal.active = false;
  counter.enabled = false;
  try {
    for (let i = journal.entries.length - 1; i >= 0; i--) {
      const e = journal.entries[i]!;
      if (e.added) e.table.delete(e.key);
      else e.table.add(e.tuple, e.key);
    }
  } finally {
    journal.entries.length = 0;
    counter.enabled = wasEnabled;
  }
}
