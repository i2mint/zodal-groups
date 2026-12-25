/**
 * `defineTaggedCollection` — one CRUD object over a collection of item records and one or more
 * group spaces over those items, kept consistent.
 *
 * Every operation is a plan for the engine (`./engine.ts`): which items, which spaces, and how to
 * build each space's delta from the operation's *intent* (so it can be rebuilt after a conflict).
 * The builders below are the only place the operations differ.
 */

import {
  closureIds,
  compareOrder,
  createListenerSet,
  deleteNodeDelta,
  edgesInto,
  edgesOf,
  isGroup,
  EXCLUDES,
  fluidExtent,
  isExcluded,
  isMembershipKind,
  mergeDelta,
  newEpoch,
  nodeId,
  orderBetween,
  resolveAlias,
  type Edge,
  type EdgeDelta,
  type EdgeId,
  type EdgeKind,
  type GroupSpace,
  type Node,
  type NodeId,
} from '@zodal/groups-core';
import type { FilterExpression } from '@zodal/core';
import type { DataProvider } from '@zodal/store';
import { createCommands, operations } from './commands.js';
import { readAll } from './records.js';
import { canPushFilter, filterProblem, localFilter } from './rule.js';
import { alreadyThere, combine, concatDeltas, partition } from './delta.js';
import { emptyInverse, execute, PENDING_ID, Refusal, type EngineContext, type Plan, type Unit } from './engine.js';
import {
  createSpaceRuntime,
  deriveEmbedded,
  fieldGroups,
  isRecordEdge,
  loadStore,
  nextField,
  recordEdgeId,
  uniqueEdgeId,
  type SpaceRuntime,
} from './spaces.js';
import type {
  CollectionChange,
  CollectionInverse,
  DefineTaggedCollectionOptions,
  FailureCode,
  OperationResult,
  Position,
  SetRuleOptions,
  SpaceConfig,
  TaggedCollection,
} from './types.js';


const DEFAULT_SPACES: Readonly<Record<string, SpaceConfig>> = Object.freeze({ groups: { edges: { embedded: 'groups' } } });

/**
 * Create a tagged collection.
 *
 * @example One space, embedded on the records (works over any DataProvider).
 * const tc = defineTaggedCollection({ provider, spaces: { tags: { profile: 'flatTags', edges: { embedded: 'tags' } } } });
 * const r = await tc.tag(['a', 'b'], 'urgent');   // → { ok, succeeded, failed, inverse }
 * await tc.revert(r.inverse);                      // the app's undo history calls this
 *
 * @example Several spaces over one item universe (Zotero: collections and tags).
 * defineTaggedCollection({
 *   provider,
 *   spaces: {
 *     tags: { profile: 'flatTags', edges: { embedded: 'tags' } },
 *     collections: { edges: createFsGroupStore({ path: './.collections.json', profile: 'polyhierarchy' }) },
 *   },
 * });
 */
export function defineTaggedCollection<T extends Record<string, unknown>>(
  options: DefineTaggedCollectionOptions<T>,
): TaggedCollection<T> {
  const { provider } = options;
  if (!provider || typeof provider.getOne !== 'function') {
    throw new Error('defineTaggedCollection: `provider` (a @zodal/store DataProvider) is required.');
  }
  const idField = options.idField ?? options.collection?.idField ?? 'id';
  const configs = options.spaces ?? DEFAULT_SPACES;
  const names = Object.keys(configs);
  if (!names.length) throw new Error('defineTaggedCollection: `spaces` declares no space.');
  const runtimes = new Map<string, SpaceRuntime>(names.map((n) => [n, createSpaceRuntime(n, configs[n]!)]));
  checkFields(runtimes, idField, options.collection?.schema);
  const defaultSpace = options.defaultSpace ?? names[0]!;
  if (!runtimes.has(defaultSpace)) {
    throw new Error(`defineTaggedCollection: defaultSpace '${defaultSpace}' is not one of the spaces (${names.join(', ')}).`);
  }
  const maxRetries = options.maxRetries ?? 3;
  const pageSize = options.loadPageSize ?? 1000;
  const recordIds = new Set<string>();
  const ctx: EngineContext<T> = { provider, idField, pageSize, recordIds, maxRetries, retryDelayMs: options.retryDelayMs ?? 5 };
  const listeners = createListenerSet<CollectionChange<T>>(options.onListenerError);

  // ── lifecycle ─────────────────────────────────────────────────────────────
  let loaded = false;
  let queue: Promise<unknown> = Promise.resolve();
  /** Operations on one instance run one at a time: each builds on the state the previous left. */
  const serialize = <R>(fn: () => Promise<R>): Promise<R> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };

  const embedded = [...runtimes.values()].filter((rt) => rt.mode === 'embedded');
  const loadEmbedded = async (): Promise<void> => {
    if (!embedded.length) return;
    const records = await readAll(provider, { pageSize, idField });
    recordIds.clear();
    for (const r of records) recordIds.add(String(r[idField]));
    for (const rt of embedded) deriveEmbedded(rt, configs[rt.name]!, records, idField);
  };
  const loadNow = async (): Promise<void> => {
    for (const rt of runtimes.values()) rt.stale = true; // also those after one that cannot be read
    await loadEmbedded();
    for (const rt of runtimes.values()) if (rt.mode === 'store') await loadStore(rt);
    loaded = true;
  };
  /**
   * Everything is loaded once. After that, read again what is stale among the spaces `used`: one
   * that cannot be read stops only the operations that need it.
   */
  const ensureLoaded = async (used: readonly SpaceRuntime[]): Promise<void> => {
    if (!loaded) return loadNow();
    if (used.some((rt) => rt.mode === 'embedded' && rt.stale)) await loadEmbedded();
    for (const rt of used) if (rt.mode === 'store' && rt.stale) await loadStore(rt);
  };

  const runtime = (name: string | undefined): SpaceRuntime => {
    const rt = runtimes.get(name ?? defaultSpace);
    if (!rt) throw new Error(`Unknown space '${name}'. Spaces: ${names.join(', ')}.`);
    return rt;
  };

  /** Run an operation on these spaces (by name): load, plan (or refuse outright), execute, notify. */
  const run = (operation: string, spaces: readonly (string | undefined)[], makePlan: () => Plan<T> | OperationResult<T>): Promise<OperationResult<T>> =>
    serialize(async () => {
      const used = spaces.map((name) => runtime(name));
      for (const rt of used) rt.justRead = false;
      await ensureLoaded(used);
      const old = used.filter((rt) => rt.mode === 'store' && !rt.justRead);
      let planned: Plan<T> | OperationResult<T> | undefined;
      try {
        planned = planOrRefuse(makePlan);
      } catch (e) {
        if (!old.length) throw e;
      }
      if (old.length && (!planned || 'ok' in planned)) {
        // Refused, or done already, by our last view of the store: look again before saying so.
        for (const rt of old) await loadStore(rt);
        planned = undefined;
      }
      planned ??= planOrRefuse(makePlan);
      if ('ok' in planned) return planned;
      const unread = planned.spaces.find((rt) => !used.includes(rt));
      if (unread) throw new Error(`${operation}: space '${unread.name}' was not read first (a bug in this package).`);
      const { result, changed } = await execute(ctx, planned);
      if (changed) listeners.emit({ operation, result });
      return result;
    });

  const refuse = (id: string, code: FailureCode, reason: string): OperationResult<T> => ({
    ok: false,
    succeeded: [],
    failed: [{ id, code, reason }],
    inverse: emptyInverse(),
  });
  /** `makePlan`, with a `Refusal` turned into the operation's result. */
  const planOrRefuse = (makePlan: () => Plan<T> | OperationResult<T>): Plan<T> | OperationResult<T> => {
    try {
      return makePlan();
    } catch (e) {
      if (e instanceof Refusal) return refuse(e.id, e.code, e.message);
      throw e;
    }
  };
  /** The node of `group` in this view of the space; refuses the operation where there is none. */
  const groupIn = (rt: SpaceRuntime, space: GroupSpace, group: string): Node => {
    const node = space.nodes.get(nodeId(group));
    if (!node) throw new Refusal('notFound', `No group '${group}' in space '${rt.name}'.`, group);
    return node as Node;
  };
  const done = (id: string): OperationResult<T> => ({ ok: true, succeeded: [id], failed: [], inverse: emptyInverse() });
  const units = (ids: readonly string[]): Unit<T>[] => [...new Set(ids.map(String))].map((id) => ({ id }));

  // ── builders ──────────────────────────────────────────────────────────────
  /** Embedded spaces drop a group nobody is in any more (a reload would not derive it either). */
  const collectEmptied = (rt: SpaceRuntime, space: GroupSpace, delta: EdgeDelta): EdgeDelta => {
    if (rt.mode !== 'embedded') return delta;
    const removed = new Set<string>(delta.removed ?? []);
    const touchedByAdded = new Set((delta.added ?? []).flatMap((e) => [e.parent as string, e.child as string]));
    const gone = new Set((delta.removedNodes ?? []).map((n) => n.id as string));
    const tombstones: Node[] = [];
    for (const id of removed) {
      const g = space.edges.get(id as EdgeId)?.parent;
      if (!g || gone.has(g) || rt.vocabularyNodes.has(g) || recordIds.has(g) || touchedByAdded.has(g)) continue;
      const left = [...edgesOf(space, g), ...edgesInto(space, g)].some((e) => !removed.has(e.id));
      const node = space.nodes.get(g);
      if (!left && node) {
        tombstones.push(node as Node);
        gone.add(g);
      }
    }
    return tombstones.length ? concatDeltas([delta, { removedNodes: tombstones }]) : delta;
  };

  /** An item leaving a space: its memberships, and its node unless it is itself a group (deleteGroup removes that). */
  const dropItemDelta = (rt: SpaceRuntime, space: GroupSpace, itemId: string, keep: ReadonlySet<string> = new Set()): EdgeDelta => {
    const n = nodeId(itemId);
    const node = space.nodes.get(n);
    const removed = edgesInto(space, n).map((e) => e.id).filter((id) => !keep.has(id));
    const tombstone = node && !edgesOf(space, n).length ? { removedNodes: [node as Node] } : {};
    return collectEmptied(rt, space, { removed, ...tombstone });
  };

  /**
   * New memberships of `group`. In an ordered space each gets a rank: at the end, or — with
   * `position` — just before/after a member.
   */
  const tagDelta = (
    rt: SpaceRuntime,
    space: GroupSpace,
    ids: readonly string[],
    group: string,
    kind: EdgeKind,
    position?: Position,
    leaving: ReadonlySet<string> = new Set(),
  ): EdgeDelta => {
    const fresh = ids.filter((id) => !edgesInto(space, nodeId(id)).some((e) => e.parent === group && e.kind === kind));
    if (!isRanked(rt) || !fresh.length) return { added: fresh.map((id) => rt.mintEdge(group, id, kind)) };
    // `leaving` members are going away in this same delta: not ranked, not re-added.
    const { ordered, reranked } = ranking(space, group, new Set([...fresh, ...leaving]));
    let [lo, hi] = slot(ordered, position);
    const added = fresh.map((id) => {
      lo = orderBetween(lo, hi);
      return { ...rt.mintEdge(group, id, kind), order: lo };
    });
    return concatDeltas([rerankDelta(reranked), { added }]);
  };

  /**
   * The members of an ordered group in rank order (minus `moving`), every unranked member given a
   * rank after the ranked ones, in its current place — seeded data, or a profile made ordered later.
   * Unranked members sort last, so without this an appended member would land before them.
   * `reranked` are those edges with their new rank (same id), to put in the delta.
   */
  const ranking = (space: GroupSpace, group: string, moving: ReadonlySet<string>): { ordered: Edge[]; reranked: Edge[] } => {
    // Memberships only: an alias or a `related` link is not a ranked sibling.
    const sorted = edgesOf(space, nodeId(group))
      .filter((e) => !moving.has(e.child) && isMembershipKind(space.profile, e.kind))
      .sort((x, y) => compareOrder(x.order, y.order));
    let last = sorted.filter((e) => e.order !== undefined).at(-1)?.order;
    const reranked: Edge[] = [];
    const ordered = sorted.map((e) => {
      if (e.order !== undefined) return e;
      last = orderBetween(last, undefined);
      const ranked = { ...e, order: last };
      reranked.push(ranked);
      return ranked;
    });
    return { ordered, reranked };
  };

  /** Re-ranked edges are replaced under their own ids (removed and re-added), so the inverse restores them. */
  const rerankDelta = (reranked: readonly Edge[]): EdgeDelta => ({ removed: reranked.map((e) => e.id), added: [...reranked] });

  /** The ranks a member goes between: at the end, or around the `position` anchor. Throws on a tie (orderBetween). */
  const slot = (ordered: readonly Edge[], position: Position | undefined): [string | undefined, string | undefined] => {
    const anchor = position && (position.before ?? position.after);
    const at = anchor === undefined ? -1 : ordered.findIndex((e) => e.child === anchor);
    if (at < 0) return [ordered.at(-1)?.order, undefined];
    return position!.before !== undefined ? [ordered[at - 1]?.order, ordered[at]!.order] : [ordered[at]!.order, ordered[at + 1]?.order];
  };

  /**
   * After a merge into `into` in an ordered space, the moved memberships keep `from`'s ranks, which
   * may tie with `into`'s: rank them after `into`'s last member instead, in their old order.
   */
  const rankMerge = (rt: SpaceRuntime, space: GroupSpace, into: string, delta: EdgeDelta): EdgeDelta => {
    if (!isRanked(rt)) return delta;
    const moved = (delta.added ?? []).filter((e) => e.parent === into).sort((x, y) => compareOrder(x.order, y.order));
    if (!moved.length) return delta;
    const { ordered, reranked } = ranking(space, into, new Set());
    let last = ordered.at(-1)?.order;
    const ranks = new Map(
      moved.map((e) => {
        last = orderBetween(last, undefined);
        return [e.id, { ...e, order: last }] as const;
      }),
    );
    return concatDeltas([{ ...delta, added: (delta.added ?? []).map((e) => ranks.get(e.id) ?? e) }, rerankDelta(reranked)]);
  };

  /** Does this space keep ranks? A store under an `ordered` profile; never an embedded field (it cannot hold one). */
  const isRanked = (rt: SpaceRuntime): boolean => rt.mode === 'store' && rt.profile.ordered;

  const checkPosition = (rt: SpaceRuntime, position: Position | undefined): void => {
    if (!position) return;
    if (!isRanked(rt)) {
      throw new Error(`Space '${rt.name}' is not ordered (profile '${rt.profile.name}'${rt.mode === 'embedded' ? `; an embedded field cannot hold a rank within a group` : ''}); use an ordered GroupStore space for positions.`);
    }
    if ((position.before === undefined) === (position.after === undefined)) {
      throw new Error('A position needs exactly one of `before` or `after`.');
    }
  };

  /** The membership of `id` in `group`, if any: an `excludes` edge (D36) or an alias is none (#66). */
  const memberEdge = (space: GroupSpace, group: string, id: string): Edge | undefined =>
    edgesOf(space, nodeId(group)).find((e) => e.child === id && isMembershipKind(space.profile, e.kind));

  /** Refuses a place beside something that is not in the group. */
  const checkAnchor = (space: GroupSpace, group: string, position: Position | undefined): void => {
    const anchor = position?.before ?? position?.after;
    if (anchor === undefined || memberEdge(space, group, anchor)) return;
    throw new Refusal('notFound', `'${anchor}' is not in '${group}', so nothing can be placed next to it.`, anchor);
  };

  /** Memberships only: an associative link (`related`, a custom `membership: false` kind) is not "in the group" and stays. */
  const untagDelta = (rt: SpaceRuntime, space: GroupSpace, ids: readonly string[], group: string): EdgeDelta => ({
    removed: ids.flatMap((id) =>
      edgesInto(space, nodeId(id))
        .filter((e) => e.parent === group && isMembershipKind(space.profile, e.kind) && (rt.mode === 'store' || isRecordEdge(e)))
        .map((e) => e.id),
    ),
  });

  const checkKind = (rt: SpaceRuntime, kind: EdgeKind | undefined): EdgeKind => {
    const k = kind ?? 'contains';
    if (rt.mode === 'embedded' && k !== 'contains') {
      throw new Error(`Space '${rt.name}' is embedded in the '${rt.field}' field, which can only say 'contains'; kind '${k}' needs a GroupStore space.`);
    }
    return k;
  };

  /** The record members of `group` in an embedded space (the items whose field names it). */
  const recordMembers = (space: GroupSpace, group: NodeId): string[] =>
    edgesOf(space, group).filter((e) => isRecordEdge(e) && recordIds.has(e.child)).map((e) => e.child as string);

  /**
   * Restrict a group-level delta to some members: each member's own part, and the group-level part
   * (the tombstone, re-pointed group edges) only once every member made it — until then the group
   * stays, holding the members that could not be moved.
   */
  const perMember = (full: (space: GroupSpace) => EdgeDelta, members: readonly string[]) => {
    const all = new Set(members);
    return (rt: SpaceRuntime, space: GroupSpace, ids: readonly string[]): EdgeDelta => {
      const delta = full(space);
      if (rt.mode === 'store') return delta;
      return combine(partition(delta, (id) => space.edges.get(id), all), ids, ids.length === all.size, space);
    };
  };

  const notAGroupRecord = (rt: SpaceRuntime, group: string, verb: string): OperationResult<T> | undefined => {
    if (rt.mode !== 'embedded') return undefined;
    if (recordIds.has(group)) {
      return refuse(
        group,
        'unsupported',
        `'${group}' is a record of this collection, and in embedded space '${rt.name}' every record is a node; ${verb} it as a group would leave the record without its node. Untag its members instead, or deleteItem the record.`,
      );
    }
    if (rt.vocabularyNodes.has(group)) {
      return refuse(
        group,
        'unsupported',
        `'${group}' is declared in the vocabulary of embedded space '${rt.name}' (in code); ${verb} it here would not last — it comes back on the next load. Change the vocabulary instead.`,
      );
    }
    return undefined;
  };

  /** Mint ids for a merge: record edges stay record edges (derivable from the field); the rest are unique. */
  const mergeIds = (rt: SpaceRuntime, space: GroupSpace, from: string) => (parent: NodeId, child: NodeId): EdgeId =>
    rt.mode === 'embedded' && space.edges.has(recordEdgeId(from, child)) ? recordEdgeId(parent, child) : uniqueEdgeId(parent, child);

  // ── the facade ────────────────────────────────────────────────────────────
  const tc: TaggedCollection<T> = {
    provider,
    idField,
    spaceNames: names,
    defaultSpace,

    load: () => serialize(loadNow),

    storesLabels: (name) => runtime(name).mode === 'store',

    space(name) {
      if (!loaded) throw new Error('The tagged collection is not loaded yet: `await tc.load()` (or run any operation) first.');
      return runtime(name).current;
    },

    scope(group, opts = {}) {
      const rt = runtime(opts.space);
      if (rt.mode !== 'embedded') {
        throw new Error(`Space '${rt.name}' keeps its edges in a GroupStore, not on the records, so there is no field to filter on. Use closureIds(tc.space('${rt.name}'), group) to get the members.`);
      }
      const g = nodeId(group);
      const space = tc.space(rt.name);
      const value =
        (opts.expand ?? 'closure') === 'closure'
          ? closureIds(space, g).filter((id) => id === g || isGroup(space, id))
          : [g];
      return { field: rt.field!, operator: 'arrayContainsAny', value };
    },

    create(item, opts = {}) {
      const groups: Record<string, readonly string[]> = Array.isArray(opts.groups)
        ? { [defaultSpace]: opts.groups as readonly string[] }
        : { ...((opts.groups as Record<string, readonly string[]> | undefined) ?? {}) };
      const used = Object.keys(groups).filter((name) => groups[name]?.length);
      return run('create', [...embedded.map((rt) => rt.name), ...used], () => {
        const data: Record<string, unknown> = { ...item };
        for (const [name, gs] of Object.entries(groups)) {
          const rt = runtime(name);
          if (rt.mode === 'embedded') data[rt.field!] = nextField(data[rt.field!], new Set(), gs, rt.fieldOrder);
        }
        const given = data[idField];
        const id = given === undefined || given === null || given === '' ? `${PENDING_ID}${newEpoch()}` : String(given);
        const spaces = [...runtimes.values()].filter((rt) => rt.mode === 'embedded' || groups[rt.name]?.length);
        return {
          operation: 'create',
          units: [{ id, record: { op: 'create', data: data as T } }],
          spaces,
          build: (rt, space, ids) => {
            if (!ids.length) return {};
            const itemId = ids[0]!;
            if (rt.mode === 'store') {
              const names = new Set((groups[rt.name] ?? []).map((g) => resolveAlias(space, nodeId(g)) as string));
              return concatDeltas([...names].map((g) => tagDelta(rt, space, [itemId], g, 'contains')));
            }
            return {
              ...(space.nodes.has(nodeId(itemId)) ? {} : { addedNodes: [{ id: nodeId(itemId) }] }),
              added: fieldGroups(data[rt.field!]).map((g) => rt.mintEdge(g, itemId)),
            };
          },
        };
      });
    },

    tag(ids, alias, opts = {}) {
      return run('tag', [opts.space], () => {
        const rt = runtime(opts.space);
        const group = canonical(rt, alias);
        const kind = checkKind(rt, opts.kind);
        checkPosition(rt, opts.position);
        checkAnchor(rt.current, group, opts.position);
        return {
          operation: 'tag',
          units: units(ids),
          spaces: [rt],
          // Resolved again on the space the write is built on: a retry after a conflict sees new aliases.
          build: (r, space, live) => {
            const g = resolveAlias(space, nodeId(alias));
            checkAnchor(space, g, opts.position);
            return tagDelta(r, space, live, g, kind, opts.position);
          },
        };
      });
    },

    untag(ids, group, opts = {}) {
      return run('untag', [opts.space], () => untagPlan('untag', ids, group, opts.space));
    },

    removeFromGroup(id, group, opts = {}) {
      return run('removeFromGroup', [opts.space], () => untagPlan('removeFromGroup', [id], group, opts.space));
    },

    bulkTag(ids, change) {
      return run('bulkTag', [change?.space], () => {
        const rt = runtime(change.space);
        const kind = checkKind(rt, change.kind);
        /** The change in terms of this view of the space: its aliases resolved. */
        const changeIn = (space: GroupSpace) => {
          const resolved = (groups: readonly string[] | undefined): string[] => [...new Set((groups ?? []).map((g) => resolveAlias(space, nodeId(g)) as string))];
          const [add, remove] = [resolved(change.add), resolved(change.remove)];
          const both = add.filter((g) => remove.includes(g));
          if (both.length) throw new Error(`bulkTag: ${both.join(', ')} is both added and removed.`);
          // Labels for groups this change creates. A label equal to the id says nothing new.
          const labels = Object.entries(change.labels ?? {})
            .map(([g, label]) => [resolveAlias(space, nodeId(g)) as string, label] as const)
            .filter(([g, label]) => label !== g && add.includes(g));
          return { add, remove, labels };
        };
        const { labels } = changeIn(rt.current);
        if (labels.length && rt.mode === 'embedded') {
          throw new Error(
            `bulkTag: space '${rt.name}' is embedded in the '${rt.field}' field, which stores ids, not labels ` +
              `(${labels.map(([g, l]) => `${g} → ${l}`).join(', ')}); make the id the label, or use a GroupStore space.`,
          );
        }
        return {
          operation: 'bulkTag',
          units: units(ids),
          spaces: [rt],
          build: (r, space, live) => {
            const { add, remove, labels } = changeIn(space);
            // Label a group only when this change creates it: a label never renames an existing group.
            const created = live.length ? labels.filter(([g]) => !space.nodes.has(nodeId(g))) : [];
            return collectEmptied(
              r,
              space,
              concatDeltas([
                { upsertNodes: created.map(([g, label]) => ({ id: nodeId(g), label })) },
                ...add.map((g) => tagDelta(r, space, live, g, kind)),
                ...remove.map((g) => untagDelta(r, space, live, g)),
              ]),
            );
          },
        };
      });
    },

    deleteItem(id) {
      return run('deleteItem', names, () => ({
        operation: 'deleteItem',
        units: [{ id: String(id), record: { op: 'delete' } }],
        spaces: [...runtimes.values()],
        build: (rt, space, ids) => concatDeltas(ids.map((itemId) => dropItemDelta(rt, space, itemId))),
      }));
    },

    mergeItems(from, into, opts = {}) {
      return run('mergeItems', names, () => {
        if (String(from) === String(into)) throw new Error(`mergeItems: cannot merge '${from}' into itself.`);
        const [f, survivor] = [String(from), String(into)];
        // The spaces whose memberships are carried over; `from` leaves every space regardless.
        const carried = new Set((opts.spaces ?? names).map((n) => runtime(n).name));
        return {
          operation: 'mergeItems',
          // Together: if the survivor cannot take the memberships, the record is not deleted (and vice versa).
          units: [{ id: survivor }, { id: f, record: { op: 'delete' } }],
          together: [survivor, f],
          spaces: [...runtimes.values()],
          build: (rt, space, live) => {
            if (!live.includes(f) || !live.includes(survivor)) return {};
            const n = nodeId(f);
            const node = space.nodes.get(n);
            const sources = carried.has(rt.name)
              ? edgesInto(space, n).filter((e) => isMembershipKind(space.profile, e.kind) && (rt.mode === 'store' || isRecordEdge(e)))
              : [];
            const seen = new Set<string>();
            const added = sources.flatMap((e) => {
              const key = `${e.parent}\u0000${e.kind}`;
              if (seen.has(key)) return [];
              seen.add(key);
              const fresh = tagDelta(rt, space, [survivor], e.parent as string, e.kind, undefined, new Set([f]));
              // The edge's own name (a store keeps it on the edge) goes with the membership.
              if (e.label === undefined || rt.mode !== 'store') return [fresh];
              return [{ ...fresh, added: (fresh.added ?? []).map((a) => (a.child === survivor && a.parent === e.parent ? { ...a, label: e.label } : a)) }];
            });
            const leaving: EdgeDelta = {
              removed: edgesInto(space, n).map((e) => e.id),
              ...(node && !edgesOf(space, n).length ? { removedNodes: [node as Node] } : {}),
            };
            return collectEmptied(rt, space, concatDeltas([leaving, ...added]));
          },
        };
      });
    },

    deleteGroup(group, opts = {}) {
      return run('deleteGroup', [opts.space], () => {
        const rt = runtime(opts.space);
        const g = groupIn(rt, rt.current, group).id;
        const refused = notAGroupRecord(rt, group, 'deleting');
        if (refused) return refused;
        const members = rt.mode === 'embedded' ? recordMembers(rt.current, g) : [];
        return {
          operation: 'deleteGroup',
          units: units(members),
          spaces: [rt],
          subject: group,
          build: perMember((space) => deleteNodeDelta(space, groupIn(rt, space, group).id), members),
        };
      });
    },

    mergeGroups(from, alias, opts = {}) {
      return run('mergeGroups', [opts.space], () => {
        const rt = runtime(opts.space);
        /** The group that takes the members, in this view of the space. */
        const target = (space: GroupSpace): NodeId => {
          const into = resolveAlias(space, nodeId(alias));
          if (from === into) throw new Error(`mergeGroups: cannot merge '${from}' into itself.`);
          return into;
        };
        target(rt.current);
        const f = groupIn(rt, rt.current, from).id;
        const refused = notAGroupRecord(rt, from, 'merging away');
        if (refused) return refused;
        const members = rt.mode === 'embedded' ? recordMembers(rt.current, f) : [];
        return {
          operation: 'mergeGroups',
          units: units(members),
          spaces: [rt],
          subject: from,
          build: perMember((space) => {
            const into = target(space);
            return rankMerge(rt, space, into, mergeDelta(space, groupIn(rt, space, from).id, into, { mintId: mergeIds(rt, space, from) }));
          }, members),
        };
      });
    },

    renameGroup(group, name, opts = {}) {
      return run('renameGroup', [opts.space], () => {
        const rt = runtime(opts.space);
        const by = opts.by ?? (rt.mode === 'embedded' ? 'id' : 'label');
        const g = nodeId(group);
        groupIn(rt, rt.current, group);
        if (by === 'label') {
          if (rt.mode === 'embedded') {
            throw new Error(`renameGroup: space '${rt.name}' stores group ids in the '${rt.field}' field, so a label cannot be persisted; rename by id.`);
          }
          return {
            operation: 'renameGroup',
            units: [],
            spaces: [rt],
            subject: group,
            build: (_r, space) => (groupIn(rt, space, group).label === name ? {} : { upsertNodes: [{ id: g, label: name }] }),
          };
        }
        if (name === group) return done(group);
        const refused = notAGroupRecord(rt, group, 'renaming');
        if (refused) return refused;
        const to = nodeId(name);
        /** The group, where it can take the new id. */
        const renamed = (space: GroupSpace): Node => {
          const live = groupIn(rt, space, group);
          if (!space.nodes.has(to)) return live;
          throw new Refusal(
            'groupExists',
            `'${name}' already exists in space '${rt.name}'; renaming '${group}' to it would merge them. If that is meant — or a previous rename was partly applied (some members already moved) — finish it with mergeGroups('${group}', '${name}').`,
            group,
          );
        };
        renamed(rt.current);
        const members = rt.mode === 'embedded' ? recordMembers(rt.current, g) : [];
        return {
          operation: 'renameGroup',
          units: units(members),
          spaces: [rt],
          subject: group,
          build: (r, space, ids) => {
            const live = renamed(space);
            // A rename by id is a merge into a new node that keeps the old one's label, payload and
            // family. The new node is created even when only some members move, so a partly applied
            // rename is completed by mergeGroups(from, to) without losing those fields.
            const moved = perMember((s2) => rankMerge(rt, s2, name, mergeDelta(s2, g, to, { mintId: mergeIds(rt, s2, group) })), members)(r, space, ids);
            return concatDeltas([{ addedNodes: [{ ...live, id: to } as Node] }, moved]);
          },
        };
      });
    },

    setRule(group, rule, opts: SetRuleOptions = {}) {
      return run('setRule', [opts.space], () => {
        const rt = runtime(opts.space);
        if (rt.mode === 'embedded') {
          throw new Error(`setRule: space '${rt.name}' stores group ids in the '${rt.field}' field, so a rule cannot be persisted; declare it on a vocabulary node, or use a GroupStore space.`);
        }
        const problem = rule === null ? undefined : filterProblem(rule);
        if (problem) throw new Error(`setRule: ${problem}.`);
        return {
          operation: 'setRule',
          units: [],
          spaces: [rt],
          // Asked for after the write: by the view it was built on.
          get subject() { return canonical(rt, group); },
          // Resolved again on the space the write is built on: a retry after a conflict sees new aliases.
          build: (_r, space) => {
            const g = resolveAlias(space, nodeId(group));
            const live = space.nodes.get(g);
            if (!live) return rule === null ? {} : { upsertNodes: [{ id: g, rule, ...(opts.label !== undefined ? { label: opts.label } : {}) }] };
            if (rule === null) {
              if (live.rule === undefined) return {};
              // Clearing the rule of a node that is nothing else (no label, payload, family, edge) drops it.
              const { id: _id, rule: _rule, ...rest } = live;
              const bare = !Object.values(rest).some((x) => x !== undefined) && !edgesOf(space, g).length && !edgesInto(space, g).length;
              return bare ? { removedNodes: [live as Node] } : { upsertNodes: [{ id: g, rule: undefined }] };
            }
            return { upsertNodes: [{ id: g, rule }] };
          },
        };
      });
    },

    exclude(ids, alias, opts = {}) {
      return run('exclude', [opts.space], () => {
        const rt = runtime(opts.space);
        checkKind(rt, EXCLUDES);
        return {
          operation: 'exclude',
          units: units(ids),
          spaces: [rt],
          build: (r, space, live) => {
            const g = resolveAlias(space, nodeId(alias));
            const fresh = live.filter((id) => !isExcluded(space, g, nodeId(id)));
            // A pin and an exclusion are disjoint: the pin goes in the same write.
            return concatDeltas([untagDelta(r, space, live, g), { added: fresh.map((id) => r.mintEdge(g, id, EXCLUDES)) }]);
          },
        };
      });
    },

    unexclude(ids, alias, opts = {}) {
      return run('unexclude', [opts.space], () => {
        const rt = runtime(opts.space);
        checkKind(rt, EXCLUDES);
        return {
          operation: 'unexclude',
          units: units(ids),
          spaces: [rt],
          build: (_r, space, live) => {
            const g = resolveAlias(space, nodeId(alias));
            return { removed: live.flatMap((id) => edgesInto(space, nodeId(id)).filter((e) => e.parent === g && e.kind === EXCLUDES).map((e) => e.id)) };
          },
        };
      });
    },

    extent(group, opts = {}) {
      return serialize(async () => {
        const rt = runtime(opts.space);
        await ensureLoaded([rt]);
        const space = rt.current;
        const g = resolveAlias(space, nodeId(group));
        const rule = space.nodes.get(g)?.rule as FilterExpression | undefined;
        const problem = rule === undefined ? undefined : filterProblem(rule);
        if (problem) throw new Error(`extent: group '${g}' carries a malformed rule (${problem}); replace it with setRule.`);
        const records = !rule ? [] : canPushFilter(provider, rule) ? await readAll(provider, { pageSize, idField, filter: rule }) : localFilter(await readAll(provider, { pageSize, idField }), rule);
        const matches = records.map((r) => nodeId(String(r[idField])));
        return fluidExtent(space, g, matches).map(String);
      });
    },

    moveInGroup(id, alias, opts) {
      return run('moveInGroup', [opts?.space], () => {
        const rt = runtime(opts.space);
        const position: Position = opts.before !== undefined ? { before: opts.before } : { after: opts.after! };
        checkPosition(rt, { before: opts.before, after: opts.after } as Position);
        const anchor = (position.before ?? position.after)!;
        /** The member to move and its group, in this view of the space. */
        const memberIn = (space: GroupSpace): { group: string; edge: Edge } => {
          const group = resolveAlias(space, nodeId(alias));
          const edge = memberEdge(space, group, id);
          if (!edge) throw new Refusal('notFound', `'${id}' is not in '${group}'.`, id);
          checkAnchor(space, group, position);
          return { group, edge };
        };
        memberIn(rt.current);
        if (anchor === id) return done(id);
        return {
          operation: 'moveInGroup',
          units: units([id]),
          spaces: [rt],
          build: (_r, space, ids) => {
            if (!ids.length) return {};
            const { group, edge } = memberIn(space);
            const { ordered, reranked } = ranking(space, group, new Set([edge.child as string]));
            const [lo, hi] = slot(ordered, position);
            // Same edge, new rank: removed and re-added under its id, so the inverse restores it exactly.
            return concatDeltas([rerankDelta(reranked), { removed: [edge.id], added: [{ ...edge, order: orderBetween(lo, hi) }] }]);
          },
        };
      });
    },

    async revert(inverse) {
      return run('revert', spacesOf(inverse), () => revertPlan(inverse));
    },

    subscribe: (listener) => listeners.add(listener),

    operations,
    get commands() {
      return commands;
    },
  };

  /** The name a tag is written under: an alias (`to-do alias_of todo`) resolves to `todo` (#43). */
  function canonical(rt: { readonly current: GroupSpace }, group: string): string {
    return resolveAlias(rt.current, nodeId(group));
  }

  function untagPlan(operation: string, ids: readonly string[], alias: string, space: string | undefined): Plan<T> {
    const rt = runtime(space);
    return {
      operation,
      units: units(ids),
      spaces: [rt],
      // The canonical group, and the alias name itself: a membership filed under it before the
      // alias was declared must stay removable by the name the user sees.
      build: (r, s, live) => {
        const names = [...new Set([resolveAlias(s, nodeId(alias)) as string, alias])];
        return collectEmptied(r, s, { removed: names.flatMap((g) => untagDelta(r, s, live, g).removed ?? []) });
      },
    };
  }

  /** The spaces a revert touches; undoing a create deletes the record, which leaves every space. */
  function spacesOf(inverse: CollectionInverse<T>): string[] {
    if (!inverse || !Array.isArray(inverse.items) || typeof inverse.shared !== 'object') {
      throw new Error('revert: expected a CollectionInverse ({ items, shared, expect }) returned by an operation.');
    }
    const undoesCreate = inverse.items.some((i) => i.record?.op === 'delete');
    return [...new Set([...Object.keys(inverse.shared), ...inverse.items.flatMap((i) => Object.keys(i.edges)), ...(undoesCreate ? names : [])])];
  }

  function revertPlan(inverse: CollectionInverse<T>): Plan<T> {
    const spaces = spacesOf(inverse).map((name) => runtime(name));
    const ownerIds = new Set(inverse.items.map((i) => i.id));
    const records = new Map(inverse.items.flatMap((i) => (i.record ? [[i.id, i.record] as const] : [])));
    const sharedNode = Object.values(inverse.shared).flatMap((d) => [...(d.upsertNodes ?? []), ...(d.addedNodes ?? []), ...(d.removedNodes ?? [])])[0];
    // Redoing a merge deletes a record again: the one it goes into has to be there, also when nothing is written for it.
    const isMerge = [...records.values()].some((r) => r.op === 'delete');
    const others = isMerge ? (inverse.together ?? []).filter((id) => !ownerIds.has(id)) : [];
    return {
      operation: 'revert',
      units: [
        ...others.map((id) => ({ id })),
        ...inverse.items.map((i) => ({
          id: i.id,
          ...(i.record ? { record: i.record } : {}),
          ...(i.fields ? { fields: i.fields } : {}),
          ...(i.fieldsAfter ? { fieldsAfter: i.fieldsAfter } : {}),
        })),
      ],
      // A re-added membership must not bring back a group deleted since (the edge would create it
      // implicitly, past the tombstone guard) — unless the inverse itself restores that group.
      check: (rt, space, delta) => {
        const restored = new Set([...(delta.addedNodes ?? []), ...(delta.upsertNodes ?? [])].map((x) => x.id as string));
        return (delta.added ?? [])
          .filter((e) => !space.nodes.has(e.parent) && !restored.has(e.parent))
          .map((e) => ({
            code: 'conflict' as const,
            edge: e,
            message:
              rt.mode === 'embedded'
                ? `Group '${e.parent}' is gone since this operation — deleted, or emptied (an embedded space keeps a group only while something is in it); undoing would bring it back. Tag the item again if that is meant.`
                : `Group '${e.parent}' was deleted after this operation; undoing it would bring the group back. Re-create the group first if that is meant.`,
          }));
      },
      expectEdges: inverse.expectEdges ?? {},
      ...(inverse.together ? { together: inverse.together } : {}),
      spaces,
      expect: inverse.expect ?? {},
      ...(inverse.items.length ? {} : { subject: (sharedNode?.id as string | undefined) ?? 'revert' }),
      build: (rt, space, ids) => {
        const live = ids.filter((id) => ownerIds.has(id));
        const delta = combine(
          {
            items: new Map(inverse.items.flatMap((i) => (i.edges[rt.name] ? [[i.id, i.edges[rt.name]!] as const] : []))),
            shared: inverse.shared[rt.name] ?? {},
          },
          live,
          true,
          space,
        );
        // Undoing a create deletes the record: every membership it has NOW goes with it (as deleteItem
        // does), not only those the create made — or a later tag would outlive its record.
        const deleting = live.filter((id) => records.get(id)?.op === 'delete');
        // (Embedded spaces decide this by the field check instead: their edge ids are derived from the
        // record, so "already there" is a change someone else made.)
        if (!deleting.length) return rt.mode === 'store' ? alreadyThere(space, delta) : delta;
        const already = new Set<string>(delta.removed ?? []);
        const merged = concatDeltas([delta, ...deleting.map((id) => dropItemDelta(rt, space, id, already))]);
        // A node may be tombstoned by both halves (the item's own node): once is enough.
        const tombstones = new Map((merged.removedNodes ?? []).map((x) => [x.id, x]));
        return { ...merged, ...(tombstones.size ? { removedNodes: [...tombstones.values()] } : {}) };
      },
    };
  }

  const commands = createCommands(tc, { namespace: options.commandNamespace ?? 'groups' });
  return tc;
}

/** Embedded fields must be distinct, not the id field, and (when a schema is given) declared in it. */
function checkFields(runtimes: ReadonlyMap<string, SpaceRuntime>, idField: string, schema: unknown): void {
  const seen = new Map<string, string>();
  const shape = (schema as { shape?: Record<string, unknown> } | undefined)?.shape;
  for (const rt of runtimes.values()) {
    if (rt.mode !== 'embedded') continue;
    const field = rt.field!;
    if (field === idField) throw new Error(`Space '${rt.name}': the embedded field cannot be the id field '${idField}'.`);
    const other = seen.get(field);
    if (other) throw new Error(`Spaces '${other}' and '${rt.name}' both embed their edges in the '${field}' field; give each space its own field.`);
    seen.set(field, rt.name);
    if (shape && typeof shape === 'object' && !(field in shape)) {
      throw new Error(`Space '${rt.name}': the collection's schema has no '${field}' field to embed the edges in (fields: ${Object.keys(shape).join(', ')}).`);
    }
  }
}
