/**
 * Turns a list of rules into the catalog the evaluator works on: one record
 * per relation, compiled rules, and strata in evaluation order.
 *
 * Every relation has one user-visible record. A relation defined by rules
 * (derived) may also receive inserted facts; they are kept in a separate
 * input relation joined to the derived one by a copy rule
 * `p(X1..Xn) :- input_p(X1..Xn)`. Each aggregate rule writes to its own
 * result relation, likewise copied into the user-visible one. These
 * rewrites keep every stratum uniform: an aggregate stratum holds exactly
 * one aggregate rule over strictly lower relations, and every other stratum
 * holds ordinary rules, so insertion and retraction need no special cases
 * for inserted facts of derived relations or for aggregate results.
 */
import { canonicalizeRule } from "./safety.js";
import { compileRule, copyRule, type CompiledRule } from "./plan.js";
import { stratify, type Dependency } from "./stratify.js";
import { Table, type FactCounter, type Journal } from "./table.js";
import type { Atom, Rule } from "./types.js";
import { checkRelationName, describe } from "./values.js";

/**
 * `base`: facts only. `derived`: defined by rules (the user-visible record).
 * `input`: inserted facts of a derived relation. `aggregate`: results of one
 * aggregate rule.
 */
export type Role = "base" | "derived" | "input" | "aggregate";

/** Bookkeeping for one stored relation. */
export interface RelInfo {
  readonly id: number;
  /** The user-visible name. Input and aggregate-result relations share their owner's name. */
  readonly name: string;
  readonly arity: number;
  readonly role: Role;
  readonly table: Table;
  /** The stratum that computes this relation; null for base and input relations. */
  stratum: Stratum | null;
  /** Rules whose head is this relation. */
  readonly rules: CompiledRule[];
}

/** One strongly connected component of the dependency graph that has rules. */
export interface Stratum {
  readonly index: number;
  readonly relations: readonly RelInfo[];
  readonly rules: readonly CompiledRule[];
  /** Whether any rule reads a relation of this same stratum. */
  readonly recursive: boolean;
  /** The aggregate rule, when this is an aggregate stratum. */
  readonly aggregate: CompiledRule | null;
  /** Relations read by this stratum's rules that belong to lower strata. */
  readonly inputs: readonly RelInfo[];
}

/** The user-visible record of a relation and where its inserted facts go. */
export interface Entry {
  readonly model: RelInfo;
  readonly input: RelInfo;
}

/** A compiled program. */
export interface Catalog {
  readonly relations: RelInfo[];
  readonly entries: Map<string, Entry>;
  strata: readonly Stratum[];
  readonly rules: readonly Rule[];
  readonly journal: Journal;
  readonly counter: FactCounter;
}

function makeRelation(catalog: Catalog, name: string, arity: number, role: Role): RelInfo {
  const rel: RelInfo = {
    id: catalog.relations.length,
    name,
    arity,
    role,
    table: new Table(arity, {
      journal: catalog.journal,
      counter: role === "derived" ? catalog.counter : undefined,
      label: name,
    }),
    stratum: null,
    rules: [],
  };
  catalog.relations.push(rel);
  return rel;
}

/** Registers a new base relation (for an insert into an unknown name). */
export function addBaseRelation(catalog: Catalog, name: string, arity: number): Entry {
  checkRelationName(name);
  const rel = makeRelation(catalog, name, arity, "base");
  const entry = { model: rel, input: rel };
  catalog.entries.set(name, entry);
  return entry;
}

/**
 * Checks and compiles `rules`. Throws `TypeError` for malformed rules or
 * inconsistent arities, `SafetyError` for unsafe rules and
 * `StratificationError` for negation or aggregation through recursion.
 */
export function compileProgram(
  rules: readonly Rule[],
  declared: Readonly<Record<string, number>>,
  maxFacts: number,
): Catalog {
  const canonicalRules: Rule[] = new Array(rules.length);
  for (let i = 0; i < rules.length; i++) {
    if (!Object.hasOwn(rules, i)) throw new TypeError("Program rules cannot be a sparse array");
    canonicalRules[i] = canonicalizeRule(rules[i]);
  }

  const arities = new Map<string, number>();
  const note = (name: string, arity: number) => {
    const known = arities.get(name);
    if (known === undefined) arities.set(name, arity);
    else if (known !== arity) {
      throw new TypeError(`Relation "${name}" is used with arity ${known} and with arity ${arity}`);
    }
  };
  for (const [name, arity] of Object.entries(declared)) {
    checkRelationName(name);
    if (!(Number.isInteger(arity) && arity >= 0)) {
      throw new RangeError(`Relation "${name}": arity must be a non-negative integer, got ${describe(arity)}`);
    }
    note(name, arity);
  }
  const derivedNames = new Set<string>();
  for (const rule of canonicalRules) {
    note(rule.head.relation, rule.head.terms.length);
    derivedNames.add(rule.head.relation);
    for (const lit of rule.body) {
      if (lit.kind === "atom") note(lit.relation, lit.terms.length);
      else if (lit.kind === "not") note(lit.atom.relation, lit.atom.terms.length);
    }
  }

  const catalog: Catalog = {
    relations: [],
    entries: new Map(),
    strata: [],
    rules: Object.freeze(canonicalRules),
    journal: { active: false, entries: [] },
    counter: { count: 0, limit: maxFacts, enabled: true },
  };
  for (const [name, arity] of arities) {
    if (derivedNames.has(name)) {
      const model = makeRelation(catalog, name, arity, "derived");
      const input = makeRelation(catalog, name, arity, "input");
      model.rules.push(copyRule(input, model));
      catalog.entries.set(name, { model, input });
    } else {
      addBaseRelation(catalog, name, arity);
    }
  }

  const resolve = (atom: Atom) => catalog.entries.get(atom.relation)!.model;
  for (const rule of canonicalRules) {
    const model = resolve(rule.head);
    if (rule.head.terms.some((t) => typeof t === "object" && t.kind === "aggregate")) {
      const results = makeRelation(catalog, model.name, model.arity, "aggregate");
      const aggregate = compileRule(rule, results, resolve);
      results.rules.push(aggregate);
      model.rules.push(copyRule(results, model));
    } else {
      model.rules.push(compileRule(rule, model, resolve));
    }
  }
  const dependencies: Dependency[] = [];
  for (const rule of catalog.relations.flatMap((r) => r.rules)) {
    const aggregate = rule.aggregates.length > 0;
    for (const lit of rule.body) {
      if (lit.kind === "comparison") continue;
      dependencies.push({
        from: rule.head.id,
        to: lit.rel.id,
        kind: aggregate ? "aggregate" : lit.kind === "not" ? "negative" : "positive",
      });
    }
  }
  const { components } = stratify(catalog.relations.length, dependencies, (id) => catalog.relations[id]!.name);

  const strata: Stratum[] = [];
  for (const component of components) {
    const members = component.map((id) => catalog.relations[id]!);
    const stratumRules = members.flatMap((r) => r.rules);
    if (stratumRules.length === 0) continue;
    const memberSet = new Set(members);
    const inputs = new Set<RelInfo>();
    let recursive = false;
    for (const rule of stratumRules) {
      const own: number[] = [];
      rule.body.forEach((lit, i) => {
        if (lit.kind === "comparison") return;
        if (memberSet.has(lit.rel)) {
          if (lit.kind === "atom") own.push(i);
        } else {
          inputs.add(lit.rel);
        }
      });
      rule.recursive = own;
      if (own.length > 0) recursive = true;
    }
    const aggregate = stratumRules.find((r) => r.aggregates.length > 0) ?? null;
    const stratum: Stratum = {
      index: strata.length,
      relations: members,
      rules: stratumRules,
      recursive,
      aggregate,
      inputs: [...inputs],
    };
    for (const m of members) m.stratum = stratum;
    strata.push(stratum);
  }
  catalog.strata = strata;
  return catalog;
}
