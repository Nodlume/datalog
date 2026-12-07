/**
 * Bottom-up evaluation and incremental maintenance, one stratum at a time.
 *
 * From scratch, each stratum is evaluated by semi-naive iteration
 * (Bancilhon 1986; Abiteboul, Hull & Vianu 1995, section 13.1): one round
 * applies every rule to the full state, and each later round joins only the
 * facts that are new since the previous round (the delta) against the
 * state, once per recursive body atom.
 *
 * After an insertion or retraction of base facts, the strata are visited in
 * order and only those whose inputs changed are maintained. Each maintained
 * stratum receives the exact net changes (added and removed facts) of every
 * lower relation and produces the exact net changes of its own:
 *
 * - Ordinary strata, recursive or not, use DRed, delete and rederive
 *   (Gupta, Mumick & Subrahmanian 1993). (1) Overdelete: semi-naively
 *   enumerate, against the old state, every derivation that used a removed
 *   fact, or a negated atom that a newly added fact now matches, and mark
 *   its head. (2) Remove the marked facts. (3) Rederive: put back each marked
 *   fact that still has a derivation in the new state. (4) Insert: enumerate
 *   derivations that use an added fact, or a negated atom whose last match
 *   was removed, and propagate them semi-naively. Negation is incremental
 *   here because negated relations belong to lower strata, whose changes are
 *   already final.
 * - Aggregate strata hold a single aggregate rule over lower relations. The
 *   groups touched by a change are found by enumerating, in the old and new
 *   states, the body assignments that use a changed fact; only those groups
 *   are recomputed, each from its full body.
 *
 * Facts derived in a round are buffered and merged into the tables when the
 * round ends, so no scan observes facts produced by its own round. Every
 * phase is bounded by `maxIterations` rounds, and `maxFacts` counts stored
 * and buffered derived facts.
 */
import { GroupAccumulator } from "./aggregate.js";
import type { RelInfo, Stratum } from "./compile.js";
import { EvaluationLimitError } from "./errors.js";
import { CURRENT, execute, termValue, type ExecContext } from "./execute.js";
import type { CompiledRule } from "./plan.js";
import {
  checkFactLimit,
  OldView,
  Table,
  type FactCounter,
  type IndexSpec,
  type Source,
  type StepBudget,
} from "./table.js";
import type { Tuple, Value } from "./types.js";
import { encodeKey, type Key } from "./values.js";

/** Net changes of one relation. */
export interface Delta {
  readonly added: Table;
  readonly removed: Table;
}

/** Limits that apply during evaluation. */
export interface Limits {
  readonly maxIterations: number;
  readonly maxSteps?: number;
  /** Counter of stored derived facts, checked as rounds buffer new facts. */
  readonly counter?: FactCounter;
  /** Optional per-operation join step budget. */
  readonly budget?: StepBudget;
}

/** The state of one update: net changes so far, and old-state views. */
export class Update {
  readonly changes = new Map<RelInfo, Delta>();
  private readonly views = new Map<RelInfo, Source>();

  /** The contents `rel` had before this update. */
  old(rel: RelInfo): Source {
    let view = this.views.get(rel);
    if (!view) {
      const d = this.changes.get(rel);
      view = d ? new OldView(rel.table, d.added, d.removed) : rel.table;
      this.views.set(rel, view);
    }
    return view;
  }
}

type Deltas = Map<RelInfo, Table>;

function freshDeltas(s: Stratum): Deltas {
  return new Map(s.relations.map((r) => [r, new Table(r.arity)]));
}

function anyFacts(d: Deltas): boolean {
  for (const t of d.values()) if (t.size > 0) return true;
  return false;
}

function checkRounds(rounds: number, s: Stratum, limits: Limits): void {
  if (rounds > limits.maxIterations) {
    const names = [...new Set(s.relations.map((r) => r.name))].join(", ");
    throw new EvaluationLimitError(
      `Evaluation stopped: the recursion over ${names} did not converge within ${limits.maxIterations} rounds (maxIterations). ` +
        `Rules may derive unboundedly many facts, for example through arithmetic.`,
      "maxIterations",
      limits.maxIterations,
    );
  }
}

/** The head tuple of an ordinary rule under bindings `b`. */
export function headTuple(rule: CompiledRule, b: readonly Value[]): Value[] {
  const terms = rule.headTerms;
  const t = new Array<Value>(terms.length);
  for (let i = 0; i < terms.length; i++) t[i] = termValue(terms[i]!, b);
  return t;
}

function groupValues(rule: CompiledRule, b: readonly Value[]): Value[] {
  return rule.groupCols.map((col) => termValue(rule.headTerms[col]!, b));
}

function aggregateTuple(rule: CompiledRule, group: readonly Value[], acc: GroupAccumulator): Tuple {
  const t = new Array<Value>(rule.headTerms.length);
  rule.groupCols.forEach((col, j) => (t[col] = group[j]!));
  rule.aggregates.forEach((agg, i) => (t[agg.col] = acc.result(i)));
  return Object.freeze(t);
}

function currentWithBudget(budget: StepBudget | undefined): ExecContext {
  return budget === undefined ? CURRENT : { state: CURRENT.state, delta: null, budget };
}

/**
 * Enumerates the body assignments of one group of an aggregate rule in the
 * current state. Returns the accumulator, or undefined for an empty group.
 */
export function evaluateGroup(
  rule: CompiledRule,
  group: readonly Value[],
  onAssignment?: (b: readonly Value[]) => void,
  budget?: StepBudget,
): GroupAccumulator | undefined {
  const b = new Array<Value>(rule.slotCount);
  rule.groupCols.forEach((col, j) => {
    const t = rule.headTerms[col]!;
    if (t.kind === "slot") b[t.slot] = group[j]!;
  });
  const acc = new GroupAccumulator(rule.aggregates);
  execute(rule.boundPlan(), currentWithBudget(budget), b, () => {
    acc.add(b);
    onAssignment?.(b);
  });
  return acc.count > 0 ? acc : undefined;
}

/** Whether `tuple` has a derivation by `rule` in the current state. */
function derivable(rule: CompiledRule, tuple: Tuple, budget?: StepBudget): boolean {
  const b = new Array<Value>(rule.slotCount);
  const terms = rule.headTerms;
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i]!;
    if (t.kind === "const") {
      if (t.value !== tuple[i]) return false;
    } else if (t.kind === "slot") {
      if (b[t.slot] === undefined) b[t.slot] = tuple[i]!;
      else if (b[t.slot] !== tuple[i]) return false;
    }
  }
  return execute(rule.boundPlan(), currentWithBudget(budget), b, () => true);
}

/**
 * Evaluates stratum `s` from scratch into `target` (default: the stored
 * tables, which must be empty). `onNew` sees the bindings of the first
 * derivation of every new fact.
 */
export function evaluateStratum(
  s: Stratum,
  limits: Limits,
  target?: ReadonlyMap<RelInfo, Table>,
  onNew?: (rule: CompiledRule, b: readonly Value[], key: Key) => void,
): void {
  if (s.aggregate) {
    if (target) throw new Error("Aggregate strata are evaluated into their stored table");
    evaluateAggregate(s.aggregate, limits);
    return;
  }
  const out = (r: RelInfo) => target?.get(r) ?? r.table;
  const state = target ? (r: RelInfo) => target.get(r) ?? r.table : CURRENT.state;
  const round = new Round(s, target ? undefined : limits.counter);
  const fire = (rule: CompiledRule, lit: number, delta: Source | null) => {
    const table = out(rule.head);
    const b = new Array<Value>(rule.slotCount);
    execute(rule.plan(lit), { state, delta, budget: limits.budget }, b, () => {
      const t = headTuple(rule, b);
      const k = encodeKey(t);
      if (table.has(k) || !round.add(rule.head, t, k)) return;
      onNew?.(rule, b, k);
    });
  };
  for (const rule of s.rules) fire(rule, -1, null);
  round.merge(out);
  for (let rounds = 2; s.recursive && round.hasFacts(); rounds++) {
    checkRounds(rounds, s, limits);
    const current = round.next();
    for (const rule of s.rules) {
      for (const i of rule.recursive) {
        const d = current.get((rule.body[i] as { rel: RelInfo }).rel)!;
        if (d.size > 0) fire(rule, i, d);
      }
    }
    round.merge(out);
  }
}

/**
 * The facts derived in one semi-naive round. They are buffered and merged
 * into the tables only when the round ends, so that no scan in the round
 * sees facts the same round produced. Otherwise a rule such as
 * `n(Y) :- n(X), Y = X + 1` could keep extending the relation it is
 * scanning and never finish a round.
 */
class Round {
  private facts: Deltas;
  private pending = 0;

  constructor(
    private readonly stratum: Stratum,
    private readonly counter: FactCounter | undefined,
  ) {
    this.facts = freshDeltas(stratum);
  }

  /** Buffers a new fact unless already buffered; returns whether it was new. */
  add(rel: RelInfo, t: Value[] | Tuple, k: Key): boolean {
    const d = this.facts.get(rel)!;
    if (d.has(k)) return false;
    d.add(Object.freeze(t), k);
    this.pending++;
    if (this.counter) checkFactLimit(this.counter, this.pending, rel.name);
    return true;
  }

  /** Copies the buffered facts into the tables given by `out`. */
  merge(out: (r: RelInfo) => Table, also?: Deltas): void {
    for (const [r, d] of this.facts) {
      const table = out(r);
      const extra = also?.get(r);
      for (const [k, t] of d.entries()) {
        table.add(t, k);
        extra?.add(t, k);
      }
    }
    this.pending = 0;
  }

  hasFacts(): boolean {
    return anyFacts(this.facts);
  }

  /** Returns this round's facts (the next delta) and starts a new round. */
  next(): Deltas {
    const current = this.facts;
    this.facts = freshDeltas(this.stratum);
    return current;
  }
}

function evaluateAggregate(rule: CompiledRule, limits: Limits): void {
  const groups = new Map<Key, { group: Value[]; acc: GroupAccumulator }>();
  const b = new Array<Value>(rule.slotCount);
  execute(rule.plan(-1), currentWithBudget(limits.budget), b, () => {
    const group = groupValues(rule, b);
    const gk = encodeKey(group);
    let entry = groups.get(gk);
    if (!entry) {
      if (limits.counter) checkFactLimit(limits.counter, groups.size + 1, rule.head.name);
      groups.set(gk, (entry = { group, acc: new GroupAccumulator(rule.aggregates) }));
    }
    entry.acc.add(b);
  });
  for (const { group, acc } of groups.values()) {
    const t = aggregateTuple(rule, group, acc);
    rule.head.table.add(t, encodeKey(t));
  }
}

/** Maintains stratum `s` after its inputs changed as recorded in `u`. */
export function maintainStratum(s: Stratum, u: Update, limits: Limits): void {
  if (s.aggregate) maintainAggregate(s.aggregate, u, limits);
  else maintainRules(s, u, limits);
}

/**
 * For each body literal of `rule` reading a changed lower relation, calls
 * `visit` with the literal's position and the facts that changed in the
 * direction given: `"lost"` yields facts whose change can invalidate a
 * derivation (removed facts for positive atoms, added facts for negated
 * ones), `"gained"` the opposite.
 */
function changedInputs(
  rule: CompiledRule,
  s: Stratum,
  u: Update,
  direction: "lost" | "gained",
  visit: (lit: number, facts: Table) => void,
): void {
  rule.body.forEach((lit, i) => {
    if (lit.kind === "comparison" || lit.rel.stratum === s) return;
    const d = u.changes.get(lit.rel);
    if (!d) return;
    const positive = lit.kind === "atom";
    const facts = (direction === "lost") === positive ? d.removed : d.added;
    if (facts.size > 0) visit(i, facts);
  });
}

function maintainRules(s: Stratum, u: Update, limits: Limits): void {
  const inStratum = (r: RelInfo) => r.stratum === s;
  const oldCtx = (delta: Source): ExecContext => ({
    state: (r) => (inStratum(r) ? r.table : u.old(r)),
    delta,
    budget: limits.budget,
  });
  const newCtx = (delta: Source): ExecContext => ({ state: CURRENT.state, delta, budget: limits.budget });

  // 1. Overdelete, against the old state.
  const marked = freshDeltas(s);
  let frontier = freshDeltas(s);
  const overdelete = (rule: CompiledRule, lit: number, delta: Source) => {
    const head = rule.head;
    const mark = marked.get(head)!;
    const b = new Array<Value>(rule.slotCount);
    execute(rule.plan(lit), oldCtx(delta), b, () => {
      const k = encodeKey(headTuple(rule, b));
      if (mark.has(k)) return;
      const stored = head.table.get(k);
      if (stored === undefined) return;
      mark.add(stored, k);
      frontier.get(head)!.add(stored, k);
    });
  };
  for (const rule of s.rules) changedInputs(rule, s, u, "lost", (i, facts) => overdelete(rule, i, facts));
  for (let rounds = 2; s.recursive && anyFacts(frontier); rounds++) {
    checkRounds(rounds, s, limits);
    const current = frontier;
    frontier = freshDeltas(s);
    for (const rule of s.rules) {
      for (const i of rule.recursive) {
        const d = current.get((rule.body[i] as { rel: RelInfo }).rel)!;
        if (d.size > 0) overdelete(rule, i, d);
      }
    }
  }

  // 2. Remove every marked fact.
  for (const [r, mark] of marked) for (const k of mark.keys()) r.table.delete(k);

  // 3. Rederive marked facts that still have a derivation. They join the
  // first insertion round, so the propagation below also covers them.
  const added = freshDeltas(s);
  const round = new Round(s, limits.counter);
  for (const [r, mark] of marked) {
    for (const [k, t] of mark.entries()) {
      if (r.rules.some((rule) => derivable(rule, t, limits.budget))) round.add(r, t, k);
    }
  }

  // 4. Insert, against the new state, and propagate semi-naively.
  const insert = (rule: CompiledRule, lit: number, delta: Source) => {
    const head = rule.head;
    const b = new Array<Value>(rule.slotCount);
    execute(rule.plan(lit), newCtx(delta), b, () => {
      const t = headTuple(rule, b);
      const k = encodeKey(t);
      if (!head.table.has(k)) round.add(head, t, k);
    });
  };
  const stored = (r: RelInfo) => r.table;
  for (const rule of s.rules) changedInputs(rule, s, u, "gained", (i, facts) => insert(rule, i, facts));
  round.merge(stored, added);
  for (let rounds = 2; s.recursive && round.hasFacts(); rounds++) {
    checkRounds(rounds, s, limits);
    const current = round.next();
    for (const rule of s.rules) {
      for (const i of rule.recursive) {
        const d = current.get((rule.body[i] as { rel: RelInfo }).rel)!;
        if (d.size > 0) insert(rule, i, d);
      }
    }
    round.merge(stored, added);
  }

  // Net changes: marked facts that stayed out, added facts that were not
  // merely put back.
  for (const r of s.relations) {
    const mark = marked.get(r)!;
    const plus = new Table(r.arity);
    const minus = new Table(r.arity);
    for (const [k, t] of added.get(r)!.entries()) if (!mark.has(k)) plus.add(t, k);
    for (const [k, t] of mark.entries()) if (!r.table.has(k)) minus.add(t, k);
    if (plus.size > 0 || minus.size > 0) u.changes.set(r, { added: plus, removed: minus });
  }
}

function maintainAggregate(rule: CompiledRule, u: Update, limits: Limits): void {
  const head = rule.head;
  const s = head.stratum!;
  const affected = new Map<Key, Value[]>();
  const collect = (lit: number, delta: Source, old: boolean) => {
    const b = new Array<Value>(rule.slotCount);
    const ctx: ExecContext = {
      state: old ? (r) => u.old(r) : CURRENT.state,
      delta,
      budget: limits.budget,
    };
    execute(rule.plan(lit), ctx, b, () => {
      const group = groupValues(rule, b);
      const gk = encodeKey(group);
      if (!affected.has(gk)) {
        if (limits.counter && !old && firstMatch(head.table, rule.groupSpec, gk) === undefined) {
          checkFactLimit(limits.counter, affected.size + 1, head.name);
        }
        affected.set(gk, group);
      }
    });
  };
  changedInputs(rule, s, u, "lost", (i, facts) => collect(i, facts, true));
  changedInputs(rule, s, u, "gained", (i, facts) => collect(i, facts, false));

  const plus = new Table(head.arity);
  const minus = new Table(head.arity);
  let netGrowth = 0;
  for (const [gk, group] of affected) {
    const old = firstMatch(head.table, rule.groupSpec, gk);
    const acc = evaluateGroup(rule, group, undefined, limits.budget);
    const t = acc && aggregateTuple(rule, group, acc);
    const k = t && encodeKey(t);
    if (old !== undefined && k === old[0]) continue;
    if (old !== undefined) {
      head.table.delete(old[0]);
      minus.add(old[1], old[0]);
      netGrowth--;
    }
    if (t !== undefined) {
      netGrowth++;
      if (limits.counter && netGrowth > 0) checkFactLimit(limits.counter, netGrowth, head.name);
      head.table.add(t, k!);
      plus.add(t, k!);
    }
  }
  if (plus.size > 0 || minus.size > 0) u.changes.set(head, { added: plus, removed: minus });
}

function firstMatch(table: Table, spec: IndexSpec, key: Key): [Key, Tuple] | undefined {
  let found: [Key, Tuple] | undefined;
  table.each(spec, key, (t, k) => {
    found = [k, t];
    return true;
  });
  return found;
}
