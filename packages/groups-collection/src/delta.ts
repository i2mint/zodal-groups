/**
 * Delta plumbing for the collection facade: splitting an `EdgeDelta` into per-item parts and a
 * shared (group-level) part, and putting a subset of those parts back together.
 *
 * Why split at all: an operation over N items is ONE delta per space (applying N single-edge deltas
 * costs O(N²), reconciliation §8.6), yet its failure semantics are per item — an item that cannot be
 * written is dropped and the others go ahead. Both hold if the delta is built for the whole set,
 * partitioned by the item each change belongs to, and recombined for the items still standing.
 *
 * Ownership rule: an edge belongs to its **child** when the child is one of the operation's items
 * (a membership of that item), a node to itself when it is one of the items; everything else —
 * group nodes, group-to-group edges, tombstones of emptied groups — is shared.
 */

import { applyDelta, canApply, compareOrder, edgesInto, edgesOf, orderBetween, type Edge, type EdgeDelta, type EdgeId, type GroupSpace, type Node, type NodeId } from '@zodal/groups-core';

/** A delta split by owner. */
export interface Partitioned {
  readonly items: ReadonlyMap<string, EdgeDelta>;
  readonly shared: EdgeDelta;
}

interface MutableDelta {
  added: Edge[];
  removed: EdgeId[];
  upsertNodes: Node[];
  addedNodes: Node[];
  removedNodes: Node[];
}

const emptyMutable = (): MutableDelta => ({ added: [], removed: [], upsertNodes: [], addedNodes: [], removedNodes: [] });

/** Drop the empty arrays, so a delta says only what it does. */
export function compact(d: MutableDelta | EdgeDelta): EdgeDelta {
  const out: { -readonly [K in keyof EdgeDelta]: EdgeDelta[K] } = {};
  if (d.added?.length) out.added = [...d.added];
  if (d.removed?.length) out.removed = [...d.removed];
  if (d.upsertNodes?.length) out.upsertNodes = [...d.upsertNodes];
  if (d.addedNodes?.length) out.addedNodes = [...d.addedNodes];
  if (d.removedNodes?.length) out.removedNodes = [...d.removedNodes];
  return out;
}

export function isEmptyDelta(d: EdgeDelta | undefined): boolean {
  return !d || !(d.added?.length || d.removed?.length || d.upsertNodes?.length || d.addedNodes?.length || d.removedNodes?.length);
}

/** Concatenate deltas field by field. */
export function concatDeltas(deltas: readonly (EdgeDelta | undefined)[]): EdgeDelta {
  const out = emptyMutable();
  for (const d of deltas) {
    if (!d) continue;
    out.added.push(...(d.added ?? []));
    out.removed.push(...(d.removed ?? []));
    out.upsertNodes.push(...(d.upsertNodes ?? []));
    out.addedNodes.push(...(d.addedNodes ?? []));
    out.removedNodes.push(...(d.removedNodes ?? []));
  }
  return compact(out);
}

/**
 * Split `delta` by owner. `lookup` resolves a removed edge id to the edge (from the space the delta
 * applies to, or — for an inverse — from the forward delta that added it); an id it cannot resolve
 * is shared (removing a missing edge is a no-op anyway).
 */
export function partition(
  delta: EdgeDelta,
  lookup: (id: EdgeId) => Edge | undefined,
  owners: ReadonlySet<string>,
): Partitioned {
  const items = new Map<string, MutableDelta>();
  const shared = emptyMutable();
  const bucket = (owner: string | undefined): MutableDelta => {
    if (owner === undefined || !owners.has(owner)) return shared;
    let b = items.get(owner);
    if (!b) items.set(owner, (b = emptyMutable()));
    return b;
  };
  for (const e of delta.added ?? []) bucket(e.child).added.push(e);
  for (const id of delta.removed ?? []) bucket(lookup(id)?.child).removed.push(id);
  for (const n of delta.upsertNodes ?? []) bucket(n.id).upsertNodes.push(n);
  for (const n of delta.addedNodes ?? []) bucket(n.id).addedNodes.push(n);
  for (const n of delta.removedNodes ?? []) bucket(n.id).removedNodes.push(n);
  return {
    items: new Map([...items].map(([k, v]) => [k, compact(v)])),
    shared: compact(shared),
  };
}

/**
 * Recombine the parts of `ids` (plus the shared part when `withShared`), then drop every tombstone
 * whose node would still be touched by an edge afterwards: when some items were dropped, the group
 * they still belong to must survive (an emptied group is only removed once it really is empty).
 */
export function combine(parts: Partitioned, ids: readonly string[], withShared: boolean, space: GroupSpace): EdgeDelta {
  const chosen = ids.map((id) => parts.items.get(id));
  return pruneTombstones(space, concatDeltas(withShared ? [parts.shared, ...chosen] : chosen));
}

/** Drop the tombstones of nodes that `delta` leaves touched by an edge (they would be refused as `danglingEdge`). */
export function pruneTombstones(space: GroupSpace, delta: EdgeDelta): EdgeDelta {
  if (!delta.removedNodes?.length) return delta;
  const removed = new Set<string>(delta.removed ?? []);
  const touchedByAdded = new Set<string>();
  for (const e of delta.added ?? []) {
    touchedByAdded.add(e.parent);
    touchedByAdded.add(e.child);
  }
  const stillTouched = (id: Node['id']): boolean =>
    touchedByAdded.has(id) || [...edgesOf(space, id), ...edgesInto(space, id)].some((e) => !removed.has(e.id));
  return compact({ ...delta, removedNodes: delta.removedNodes.filter((n) => !stillTouched(n.id)) });
}

/**
 * Leave out the memberships that are there already (someone put them back): re-adding one is a no-op, not a duplicate.
 */
export function alreadyThere(space: GroupSpace, delta: EdgeDelta): EdgeDelta {
  const removing = new Set<string>(delta.removed ?? []);
  const added = (delta.added ?? []).filter(
    (e) =>
      removing.has(e.id) ||
      !(space.edges.has(e.id) || edgesInto(space, e.child).some((x) => !removing.has(x.id) && x.parent === e.parent && x.kind === e.kind)),
  );
  return added.length === (delta.added ?? []).length ? delta : compact({ ...delta, added });
}

/** What an undo leaves as it is, and whose it is (an item or a node). */
export interface LeftOut {
  readonly id: string;
  readonly reason: string;
}

/**
 * Fit the undo of a write to what the space holds `now`: it takes back what the write did, and nothing
 * another writer did since. `left` is the space as the write left it; `gone` are the items that will
 * have no record.
 *
 * - The ranks a write gave to other members of a group (they change no order) are taken back only when
 *   nobody touched that group since: someone else's rank was chosen among them. One that the write changed or
 *   took away is given back, unless that membership itself changed since.
 * - A membership is not put back in a group that was deleted since, a node that changed since is neither
 *   restored nor removed: `leftOut` says what was not restored.
 * - An item that will have no record stays where the write did not put it: a membership may well be there before
 *   its record is. `leftOut` names those that came since.
 * - A membership that is taken back may be all that is left of one the item had before, in a group that was merged
 *   into this one since: `leftOut` says so.
 * - A membership the space now refuses (it would close a cycle, or break a family's rule) is left out, and the
 *   others are put back.
 * - A rank that another member was given since is given anew, right beside theirs. A tie that was there before stays.
 * - A member that comes back goes before those that had no rank, and so came after it, also when they keep the ranks
 *   the write gave them.
 *
 * A group deleted and made again under the same id is taken for the same group.
 */
export function fitUndo(
  delta: EdgeDelta,
  { left, now, gone }: { left: GroupSpace; now: GroupSpace; gone: ReadonlySet<string> },
): { delta: EdgeDelta; leftOut: LeftOut[] } {
  const leftOut: LeftOut[] = [];
  const isAsLeft = (id: NodeId): boolean => sameData(now.nodes.get(id), left.nodes.get(id));

  const touched = new Map<string, boolean>();
  const isTouched = (group: NodeId): boolean => {
    let answer = touched.get(group);
    if (answer === undefined) {
      const was = edgesOf(left, group);
      answer = was.length !== edgesOf(now, group).length || was.some((e) => !sameData(now.edges.get(e.id), e));
      touched.set(group, answer);
    }
    return answer;
  };
  const removing = new Set<string>(delta.removed ?? []);
  const isChanged = (id: EdgeId): boolean => !sameData(now.edges.get(id), left.edges.get(id));
  const keepsRank = new Set<string>(
    (delta.added ?? []).filter((e) => removing.has(e.id) && (e.order === undefined ? isTouched(e.parent) : isChanged(e.id))).map((e) => e.id),
  );

  const addedNodes = (delta.addedNodes ?? []).filter((n) => {
    const live = now.nodes.get(n.id);
    if (live && !sameData(live, n)) leftOut.push({ id: n.id, reason: `'${n.id}' was created again by another writer, and is left as they made it` });
    return !live;
  });
  const upsertNodes = (delta.upsertNodes ?? []).filter((n) => {
    if (isAsLeft(n.id)) return true;
    leftOut.push({ id: n.id, reason: `'${n.id}' was changed by another writer, and is left as they made it` });
    return false;
  });
  const restored = new Set<string>([...addedNodes, ...upsertNodes].map((n) => n.id));
  const added = (delta.added ?? []).filter((e) => {
    if (keepsRank.has(e.id)) return false;
    if (now.nodes.has(e.parent) || restored.has(e.parent)) {
      const was = left.nodes.get(e.child);
      if (was && !now.nodes.has(e.child) && !restored.has(e.child) && !sameData(was, { id: was.id })) {
        leftOut.push({ id: e.child, reason: `'${e.child}' was deleted as a group by another writer, and has no label or rules any more` });
      }
      return true;
    }
    leftOut.push({ id: e.child, reason: `it was not put back in '${e.parent}', which another writer deleted` });
    return false;
  });
  const removed = (delta.removed ?? []).filter((id) => !keepsRank.has(id));
  for (const id of gone) {
    for (const e of edgesInto(now, id as NodeId)) {
      if (!removing.has(e.id) && !left.edges.has(e.id)) leftOut.push({ id, reason: `it is still in '${e.parent}', by another writer's change` });
    }
  }
  for (const id of removed) {
    const e = left.edges.get(id);
    if (!e || now.edges.has(id) || now.nodes.has(e.parent) || gone.has(e.child)) continue; // `gone`: said above
    // Its group is gone: deleted, or renamed or merged, and then the membership went along. Which of these cannot be told.
    for (const other of edgesInto(now, e.child)) {
      if (left.edges.has(other.id)) continue;
      leftOut.push({ id: e.child, reason: `it is now in '${other.parent}', by another writer's change, and '${e.parent}', where this write put it, is gone: check whether it belongs there` });
    }
  }
  // Taken out again, and a group it was in before is gone: where that one was merged into this one, the item's own
  // membership went into the one this write gave it.
  const back = new Set<string>((delta.added ?? []).map((e) => e.id));
  const isOnlyRemoved = (id: string): boolean => removing.has(id) && !back.has(id);
  const membersOf = (space: GroupSpace) => {
    const known = new Map<string, ReadonlySet<string>>();
    return (group: NodeId): ReadonlySet<string> => {
      if (!known.has(group)) known.set(group, new Set(edgesOf(space, group).map((e) => e.child)));
      return known.get(group)!;
    };
  };
  const [were, are] = [membersOf(left), membersOf(now)];
  /** Those of its members that were not in `into` tell a merge from a deletion. Without any it cannot be told: undefined. */
  const isMerged = (group: NodeId, into: NodeId): boolean | undefined => {
    let answer: boolean | undefined;
    for (const child of were(group)) {
      if (were(into).has(child)) continue;
      if (are(into).has(child)) return true;
      answer = false;
    }
    return answer;
  };
  const takenOutOf = new Map<NodeId, NodeId[]>();
  for (const id of removed) {
    const e = left.edges.get(id);
    if (!e || back.has(id) || !now.edges.has(id)) continue;
    if (!takenOutOf.has(e.child)) takenOutOf.set(e.child, []);
    takenOutOf.get(e.child)!.push(e.parent);
  }
  for (const [child, groups] of takenOutOf) {
    const before = edgesInto(left, child);
    const lost = before.filter((e) => !isOnlyRemoved(e.id) && !now.nodes.has(e.parent)).map((e) => e.parent);
    if (!lost.length) continue;
    const had = new Set(before.map((e) => e.parent));
    // As many new groups as it lost: these were renamed, or merged into those.
    const isExplained = edgesInto(now, child).filter((e) => !had.has(e.parent)).length >= lost.length;
    for (const group of lost) {
      const into = groups.find((g) => isMerged(group, g) ?? !isExplained);
      if (into) leftOut.push({ id: child, reason: `it was in '${group}', which another writer deleted, or merged into '${into}': check whether it belongs there` });
    }
  }
  // Before the pruning: a tombstone of a node that is no longer as it was is someone else's node now.
  const removedNodes = (delta.removedNodes ?? []).filter((n) => !now.nodes.has(n.id) || sameData(now.nodes.get(n.id), n));
  const isNewRank = (e: Edge): boolean => keepsRank.has(e.id) || left.edges.get(e.id)?.order !== e.order;
  /** The ranks before the write of the members that keep the one it gave them. */
  const wasRanked = new Map((delta.added ?? []).filter((e) => keepsRank.has(e.id)).map((e) => [e.id, { order: e.order }]));
  /** Of those, the ones that had none, and that nobody moved since: they came after every member with a rank. */
  const wasLast = (e: Edge): boolean => wasRanked.has(e.id) && wasRanked.get(e.id)!.order === undefined && !isChanged(e.id);
  const staysIn = (group: NodeId): Edge[] => edgesOf(now, group).filter((e) => !removing.has(e.id) || keepsRank.has(e.id));
  const fitted = alreadyThere(now, compact({ added: freshRanks(added, { staysIn, isNewRank, wasLast, wasRanked: (e) => wasRanked.get(e.id) }), removed, upsertNodes, addedNodes, removedNodes }));
  const pruned = pruneTombstones(now, fitted);
  const violations = canApply(now, pruned);
  if (!violations.length) return { delta: pruned, leftOut };

  // What a violation names is the item, and one of its memberships: not always the one at fault. So each is tried.
  const blamed = new Set(violations.map((v) => v.edge?.child));
  // Nor always one that is put back: when a group comes back into another, it is a member of it that is one too many
  // there. Then every membership is tried. In halves: those that are fine together need no more than one try.
  const comesBack = (e: Edge): boolean => !removing.has(e.id);
  for (const isDoubtful of [(e: Edge): boolean => comesBack(e) && blamed.has(e.child), comesBack]) {
    const doubtful = (fitted.added ?? []).filter(isDoubtful);
    const others = (fitted.added ?? []).filter((e) => !isDoubtful(e));
    const base = applyDelta(now, compact({ ...pruned, added: others }));
    if (!base.ok || !doubtful.length) continue;
    const back: Edge[] = [];
    let space = base.value;
    /** Those that are back and not in `space` yet: to put them there copies all of it. */
    let waiting: Edge[] = [];
    const putBack = (edges: readonly Edge[]): void => {
      const [refusal] = canApply(space, { added: [...waiting, ...edges] });
      if (!refusal) {
        waiting.push(...edges);
        back.push(...edges);
        const next = waiting.length > MOST_WAITING ? applyDelta(space, { added: waiting }) : undefined;
        if (next?.ok) [space, waiting] = [next.value, []];
      } else if (edges.length > 1) {
        const half = Math.ceil(edges.length / 2);
        putBack(edges.slice(0, half));
        putBack(edges.slice(half));
      } else leftOut.push({ id: edges[0]!.child, reason: `it was not put back in '${edges[0]!.parent}': ${refusal.message}` });
    };
    putBack(doubtful);
    return { delta: pruneTombstones(now, compact({ ...fitted, added: [...others, ...back] })), leftOut };
  }
  return { delta: pruned, leftOut }; // not for a membership to put back: the caller reports it
}

/** How many memberships are tried together with the next before they are put in the space (see `fitUndo`). */
const MOST_WAITING = 200;

/**
 * `added`, with a new rank where its own is another member's by now (`isNewRank`): right beside it, before a member
 * that came after it by its rank of before (`wasRanked`), else after. And where its own is not before that of a
 * member that came after all with a rank (`wasLast`): right before the first of these. `staysIn` gives the members a
 * group has besides those that are added.
 */
function freshRanks(
  added: readonly Edge[],
  { staysIn, isNewRank, wasLast, wasRanked }: {
    staysIn: (group: NodeId) => Edge[];
    isNewRank: (e: Edge) => boolean;
    wasLast: (e: Edge) => boolean;
    wasRanked: (e: Edge) => Pick<Edge, 'order'> | undefined;
  },
): Edge[] {
  interface Ranks {
    /** The ranks given since, each with the member that has it. */
    taken: Map<string, Edge>;
    ranks: string[];
    /** The first rank of a member that came after all with a rank. */
    end: string | undefined;
    /** The last rank given in place of a taken one: the next goes after it. */
    given: Map<string, string>;
  }
  const groups = new Map<NodeId, Ranks>();
  const ranksOf = (group: NodeId): Ranks => {
    let found = groups.get(group);
    if (!found) {
      const ranked = staysIn(group).filter((e) => e.order !== undefined);
      const [end] = ranked.filter(wasLast).map((e) => e.order!).sort(compareOrder);
      found = { taken: new Map(ranked.filter(isNewRank).map((e) => [e.order!, e])), ranks: ranked.map((e) => e.order!), end, given: new Map() };
      groups.set(group, found);
    }
    return found;
  };
  /** The rank right before `next`. A rank from elsewhere may leave no room there (`orderBetween`): then further up, else after it. */
  const before = (ranks: string[], next: string): string => {
    const lower = ranks.filter((r) => r < next).sort(compareOrder);
    for (let at = next; ; at = lower.pop()!) {
      const rank = between(lower.at(-1), at);
      if (rank !== undefined) return rank;
      if (!lower.length) return after(ranks, next);
    }
  };
  /** The rank right after `from`; when there is no room, right before it, or further down. */
  const after = (ranks: string[], from: string): string => {
    const higher = ranks.filter((r) => r > from).sort(compareOrder);
    const beside = between(from, higher[0]) ?? between(ranks.filter((r) => r < from).sort(compareOrder).at(-1), from);
    if (beside !== undefined) return beside;
    for (let at = from; ; at = higher.shift()!) {
      const rank = between(at, higher[0]);
      if (rank !== undefined) return rank;
    }
  };
  for (const e of added) if (e.order !== undefined) ranksOf(e.parent).ranks.push(e.order);
  const fresh = new Map<Edge, string>();
  // In their order of before: each goes after the one that went before it.
  for (const e of added.filter((x) => x.order !== undefined).sort((x, y) => compareOrder(x.order, y.order))) {
    const { taken, ranks, end, given } = ranksOf(e.parent);
    const own = e.order!;
    const other = taken.get(own);
    const isPastEnd = end !== undefined && own >= end;
    if (!isPastEnd && !other) continue;
    const was = other && wasRanked(other);
    const isBefore = was !== undefined && compareOrder(own, was.order) < 0;
    const order = isPastEnd ? before(ranks, end) : isBefore ? before(ranks, own) : after(ranks, given.get(own) ?? own);
    ranks.push(order);
    given.set(own, order);
    fresh.set(e, order);
  }
  return added.map((e) => (fresh.has(e) ? { ...e, order: fresh.get(e)! } : e));
}

/** `orderBetween`, or none where no rank fits. */
function between(before: string | undefined, after: string | undefined): string | undefined {
  try {
    return orderBetween(before, after);
  } catch {
    return undefined;
  }
}

/** Deep equality for plain JSON-like data (node fields). */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => sameData((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
