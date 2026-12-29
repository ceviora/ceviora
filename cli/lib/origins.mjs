// Which direct dependencies the packages of a lockfile come from (ADR-0033 section 2): the `paths` of a check request.
// No dependencies, like lockfile.mjs. The readers of the lockfiles give the graph.

/** The most direct dependencies named as where a package comes from (ADR-0033 section 2). */
export const MAX_ORIGINS = 3;

/**
 * Where the packages that are not direct come from (ADR-0033 section 2): `via` has a row `[package, origin, ..]` of
 * positions in `components` for each one that a sent direct dependency leads to, with the first MAX_ORIGINS of them in
 * the order of `components`, and `more` the packages that come in through others too, one that is not sent included.
 * Undefined when there is nothing to say: no package is known to be direct, or all are.
 *
 * `nodes` is the graph of the lockfile, what is not sent included: `{component?, direct?, next}`. A node takes at most
 * one origin more than is named, in order, and passes on what it takes, so each is visited MAX_ORIGINS + 1 times at
 * most: once it is full, so is all it leads to. Dependencies that form a circle end the same way. A package of the
 * project itself is not `direct` here (what it asks for is).
 */
function originsOf(components, nodes) {
  if (!components.some(c => c.direct) || components.every(c => c.direct))
    return undefined;
  const position = new Map(components.map((c, i) => [c, i]));
  // One origin per name: the versions of a direct dependency start from the same position
  const originOf = new Map();
  components.forEach((c, i) => {
    if (c.direct) originOf.set(c.name, i);
  });
  const starts = components.map(() => []);
  const unsent = [];
  for (const node of nodes)
    if (node.direct)
      (position.has(node.component)
        ? starts[originOf.get(node.component.name)]
        : unsent
      ).push(node);
  const taken = new Map(nodes.map(node => [node, []]));
  const spread = (from, take) => {
    const open = from.filter(take);
    while (open.length > 0)
      for (const next of open.pop().next) if (take(next)) open.push(next);
  };
  starts.forEach((from, origin) =>
    spread(from, node => {
      const own = taken.get(node);
      if (own.length > MAX_ORIGINS || own.at(-1) === origin) return false;
      own.push(origin);
      return true;
    })
  );
  const hidden = new Set();
  spread(unsent, node => !hidden.has(node) && hidden.add(node) !== undefined);

  // A package can be in the lockfile more than once
  const origins = components.map(() => new Set());
  const more = new Set();
  for (const node of nodes) {
    const at = position.get(node.component);
    if (at === undefined || components[at].direct) continue;
    for (const origin of taken.get(node)) origins[at].add(origin);
    if (hidden.has(node)) more.add(at);
  }
  const via = [];
  origins.forEach((of, at) => {
    if (of.size === 0) return more.delete(at);
    const sorted = [...of].sort((a, b) => a - b);
    via.push([at, ...sorted.slice(0, MAX_ORIGINS)]);
    if (sorted.length > MAX_ORIGINS) more.add(at);
  });
  return { via, more: [...more].sort((a, b) => a - b) };
}

/**
 * The result of a reader with where its packages come from, when the reader knows (`graph` gives the nodes, or null).
 * They are only shown: an error in working them out leaves them out (`originsFailed`), and the packages are checked.
 */
export function withOrigins(result, graph) {
  try {
    const nodes = graph();
    const paths = nodes && originsOf(result.components, nodes);
    return paths ? { ...result, paths } : result;
  } catch {
    return { ...result, originsFailed: true };
  }
}

/**
 * The nodes for `withOrigins` from the entries of a lockfile, or null when a dependency of one names no entry: then
 * nothing is said about any of them. `describe`: `{component, direct}` of an entry, `component` as it is in the result
 * (undefined for one that is not sent), `direct` false for a package of the project itself (what it asks for is
 * direct). `named`: the entries an entry depends on, or null.
 */
export function graphOf(entries, describe, named) {
  const nodes = new Map(
    entries.map(entry => [entry, { ...describe(entry), next: [] }])
  );
  for (const [entry, node] of nodes) {
    const targets = named(entry)?.map(target => nodes.get(target));
    if (!targets?.every(Boolean)) return null;
    node.next = targets;
  }
  return [...nodes.values()];
}
