/**
 * Stratification by the predicate dependency graph.
 *
 * Relation `p` depends on `q` when a rule for `p` mentions `q` in its body.
 * The dependency is negative when `q` is negated and aggregating when the
 * rule has a head aggregate. The strongly connected components of this
 * graph (Tarjan 1972), listed so that every component comes after the
 * components it depends on, give the evaluation order. A program is
 * stratified (Apt, Blair & Walker 1988; Van Gelder 1989) exactly when no
 * negative or aggregating dependency joins two relations of the same
 * component; otherwise the program is rejected with the offending cycle.
 *
 * Using each component as its own stratum, rather than merging components
 * into the coarsest strata, lets incremental maintenance skip every
 * component whose inputs did not change.
 */
import { StratificationError } from "./errors.js";

/** `from` depends on `to`. */
export interface Dependency {
  readonly from: number;
  readonly to: number;
  readonly kind: "positive" | "negative" | "aggregate";
}

/**
 * Tarjan's algorithm, iterative. With edges pointing from a node to the
 * nodes it depends on, components are returned dependencies first.
 */
export function stronglyConnectedComponents(adjacency: readonly (readonly number[])[]): number[][] {
  const n = adjacency.length;
  const index = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const components: number[][] = [];
  const work: [number, number][] = [];
  let counter = 0;
  for (let root = 0; root < n; root++) {
    if (index[root] !== -1) continue;
    index[root] = low[root] = counter++;
    stack.push(root);
    onStack[root] = 1;
    work.push([root, 0]);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const v = frame[0];
      const edges = adjacency[v]!;
      if (frame[1] < edges.length) {
        const w = edges[frame[1]++]!;
        if (index[w] === -1) {
          index[w] = low[w] = counter++;
          stack.push(w);
          onStack[w] = 1;
          work.push([w, 0]);
        } else if (onStack[w]) {
          low[v] = Math.min(low[v]!, index[w]!);
        }
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const u = work[work.length - 1]![0];
        low[u] = Math.min(low[u]!, low[v]!);
      }
      if (low[v] === index[v]) {
        const component: number[] = [];
        let w: number;
        do {
          w = stack.pop()!;
          onStack[w] = 0;
          component.push(w);
        } while (w !== v);
        components.push(component.reverse());
      }
    }
  }
  return components;
}

/**
 * Computes the components of the dependency graph in evaluation order and
 * checks stratification. `name` gives the display name of a node; nodes that
 * share a name (the parts of one relation) are shown once in a cycle.
 * Throws `StratificationError` naming the cycle.
 */
export function stratify(
  nodeCount: number,
  dependencies: readonly Dependency[],
  name: (node: number) => string,
): { components: number[][]; componentOf: Int32Array } {
  const adjacency: number[][] = Array.from({ length: nodeCount }, () => []);
  for (const d of dependencies) adjacency[d.from]!.push(d.to);
  const components = stronglyConnectedComponents(adjacency);
  const componentOf = new Int32Array(nodeCount);
  components.forEach((c, i) => {
    for (const node of c) componentOf[node] = i;
  });

  for (const d of dependencies) {
    if (d.kind === "positive" || componentOf[d.from] !== componentOf[d.to]) continue;
    const path = shortestPath(adjacency, componentOf, d.to, d.from);
    const cycle = collapse([d.from, ...path].map(name));
    if (cycle.length === 1) cycle.push(cycle[0]!);
    const head = name(d.from);
    const body = name(d.to);
    const arrow = d.kind === "negative" ? cycle.map((c, i) => (i === 1 ? `!${c}` : c)) : cycle;
    const relationText =
      head === body
        ? `"${head}" ${d.kind === "negative" ? "negates" : "aggregates over"} itself`
        : `"${head}" ${d.kind === "negative" ? "negates" : "aggregates over"} "${body}", which depends on "${head}"`;
    throw new StratificationError(
      `Program is not stratified: ${relationText} (cycle: ${arrow.join(" -> ")}). ` +
        `Negation and aggregation cannot pass through recursion.`,
      cycle,
    );
  }
  return { components, componentOf };
}

/** Breadth-first path from `from` to `to` inside one component, inclusive. */
function shortestPath(
  adjacency: readonly (readonly number[])[],
  componentOf: Int32Array,
  from: number,
  to: number,
): number[] {
  const component = componentOf[from];
  const previous = new Map<number, number>([[from, -1]]);
  const queue = [from];
  for (let i = 0; i < queue.length; i++) {
    const v = queue[i]!;
    if (v === to) break;
    for (const w of adjacency[v]!) {
      if (componentOf[w] !== component || previous.has(w)) continue;
      previous.set(w, v);
      queue.push(w);
    }
  }
  const path: number[] = [];
  for (let v = to; v !== -1; v = previous.get(v)!) path.push(v);
  return path.reverse();
}

function collapse(names: string[]): string[] {
  const out: string[] = [];
  for (const n of names) if (out[out.length - 1] !== n) out.push(n);
  return out;
}
