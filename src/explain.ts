/**
 * Derivation trees: one proof of why a fact holds.
 *
 * A proof must be well founded: a fact may not be justified by itself
 * through recursion. Taking any rule instance whose body currently holds
 * does not guarantee that (in `p(X) :- p(X)` every fact justifies itself),
 * so the stratum of the fact is re-evaluated from scratch, recording for
 * each fact the first rule instance that derived it. Every premise of that
 * instance was derived earlier in the same evaluation or belongs to a lower
 * stratum, so following the records always ends at inserted facts. This is
 * the "first derivation" idea behind provenance in semi-naive evaluation
 * (see Green, Karvounarakis & Tannen 2007 for the general provenance view).
 *
 * The cost of one explanation is a from-scratch evaluation of each stratum
 * the proof passes through; the stored model is not modified.
 */
import { _ } from "./builders.js";
import type { RelInfo, Stratum } from "./compile.js";
import { evaluateGroup, evaluateStratum, type Limits } from "./evaluate.js";
import { termValue } from "./execute.js";
import { format } from "./format.js";
import type { CompiledRule } from "./plan.js";
import { checkFactLimit, Table, type FactCounter } from "./table.js";
import type { Atom, Derivation, Rule, Tuple, Value } from "./types.js";
import { encodeKey, type Key } from "./values.js";

interface Record {
  readonly rule: CompiledRule;
  readonly premises: readonly (readonly [RelInfo, Tuple])[];
  readonly absent: readonly Atom[];
}

interface Node {
  relation: string;
  tuple: Tuple;
  rule: Rule | undefined;
  premises: Derivation[];
  absent: readonly Atom[];
}

function makeRecord(rule: CompiledRule, b: readonly Value[]): Record {
  const premises: (readonly [RelInfo, Tuple])[] = [];
  const absent: Atom[] = [];
  for (const lit of rule.body) {
    if (lit.kind === "atom") {
      const t = lit.terms.map((term) => termValue(term, b));
      premises.push([lit.rel, lit.rel.table.get(encodeKey(t)) ?? Object.freeze(t)]);
    } else if (lit.kind === "not") {
      absent.push(
        Object.freeze({
          kind: "atom",
          relation: lit.rel.name,
          terms: Object.freeze(lit.terms.map((t) => (t.kind === "any" ? _ : termValue(t, b)))),
        }),
      );
    }
  }
  return { rule, premises, absent };
}

function recordStratum(s: Stratum, limits: Limits): Map<RelInfo, Map<Key, Record>> {
  const target = new Map(s.relations.map((r) => [r, new Table(r.arity)]));
  const records = new Map(s.relations.map((r) => [r, new Map<Key, Record>()]));
  const scratchCounter: FactCounter | undefined = limits.counter
    ? { count: 0, limit: limits.counter.limit, enabled: limits.counter.enabled }
    : undefined;
  evaluateStratum(
    s,
    { maxIterations: limits.maxIterations, counter: scratchCounter, budget: limits.budget },
    target,
    (rule, b, key) => {
      if (scratchCounter) {
        scratchCounter.count++;
        checkFactLimit(scratchCounter, 0, rule.head.name);
      }
      records.get(rule.head)!.set(key, makeRecord(rule, b));
    },
  );
  return records;
}

function aggregateRecord(rel: RelInfo, key: Key, limits: Limits): Record {
  const rule = rel.rules[0]!;
  const tuple = rel.table.get(key)!;
  const group = rule.groupCols.map((col) => tuple[col]!);
  const premises = new Map<string, readonly [RelInfo, Tuple]>();
  const absent = new Map<string, Atom>();
  evaluateGroup(
    rule,
    group,
    (b) => {
      const r = makeRecord(rule, b);
      for (const p of r.premises) premises.set(`${p[0].id}:${JSON.stringify(p[1])}`, p);
      for (const a of r.absent) absent.set(format(a), a);
    },
    limits.budget,
  );
  return { rule, premises: [...premises.values()], absent: [...absent.values()] };
}

/** One derivation tree for the stored fact `key` of relation `rel`. */
export function explainFact(
  rel: RelInfo,
  key: Key,
  limits: Limits = { maxIterations: Infinity },
): Derivation {
  const strata = new Map<Stratum, Map<RelInfo, Map<Key, Record>>>();
  const recordFor = (r: RelInfo, k: Key): Record | undefined => {
    for (;;) {
      if (r.role === "base" || r.role === "input") return undefined;
      if (r.role === "aggregate") return aggregateRecord(r, k, limits);
      const s = r.stratum!;
      let records = strata.get(s);
      if (!records) strata.set(s, (records = recordStratum(s, limits)));
      const record = records.get(r)!.get(k);
      if (!record) throw new Error(`No derivation found for a fact of "${r.name}"`);
      if (!record.rule.identity) return record;
      r = record.premises[0]![0]; // a copy rule: follow it to the inserted or aggregate fact
    }
  };

  const nodes = new Map<RelInfo, Map<Key, Node>>();
  const queue: [RelInfo, Key, Node][] = [];
  const nodeFor = (r: RelInfo, k: Key): Node => {
    let byKey = nodes.get(r);
    if (!byKey) nodes.set(r, (byKey = new Map()));
    let node = byKey.get(k);
    if (!node) {
      node = { relation: r.name, tuple: r.table.get(k)!, rule: undefined, premises: [], absent: [] };
      byKey.set(k, node);
      queue.push([r, k, node]);
    }
    return node;
  };

  const root = nodeFor(rel, key);
  while (queue.length > 0) {
    const [r, k, node] = queue.pop()!;
    const record = recordFor(r, k);
    if (!record) continue;
    node.rule = record.rule.source!;
    node.premises = record.premises.map(([pr, pt]) => nodeFor(pr, encodeKey(pt)));
    node.absent = record.absent;
  }
  return root;
}
