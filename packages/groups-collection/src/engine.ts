/**
 * The execution engine: one plan (items + how to build each space's delta), run with per-item
 * failure semantics.
 *
 * The order of every operation, and why:
 *
 * 1. **Read** each item's record (a missing record fails that item). Embedded caches are brought in
 *    step with what was read.
 * 2. **Dry run** every space: `applyDelta` on the current space is a pure validation, so profile
 *    rules, family cardinality and acyclicity are checked BEFORE anything is written. A violation
 *    that belongs to one item (its edge, its node) drops that item and the rest are re-checked; a
 *    violation that belongs to no item (a group-level rule) refuses the whole operation.
 * 3. **Record writes**, item by item (create, delete, or the embedded field). A failed write drops
 *    that item; nothing of it was applied, so nothing needs compensating.
 * 4. **Store writes**, one delta per space for the items still standing, with `expectedRevision`
 *    (and `expectedEpoch`). On `conflict` the space is reloaded, the delta rebuilt from the
 *    operation's intent and re-validated, and the write retried — up to `maxRetries` times. An item
 *    the fresh state refuses, or every item when retries run out, is **compensated**: its record
 *    write undone, its part of earlier spaces' writes inverted (never what another writer did since:
 *    `fitUndo`).
 * 5. **Embedded caches** take the delta for the items that made it.
 * 6. The **inverse** is split per item, so undoing has the same per-item semantics.
 *
 * Records before edges: the common failure (a record write) then needs no compensation at all;
 * compensation is reserved for a store refusing what the dry run accepted, which only a concurrent
 * writer can cause.
 */

import { applyDelta, edgesInto, nodeId, type Edge, type EdgeDelta, type EdgeId, type GroupSpace, type Node, type Violation } from '@zodal/groups-core';
import type { DataProvider } from '@zodal/store';
import { combine, fitUndo, isEmptyDelta, partition, sameData, type LeftOut } from './delta.js';
import { commit, fieldGroups, isRecordEdge, loadStore, nextField, recordEdgeGroup, resyncEmbedded, type FieldOrder, type SpaceRuntime } from './spaces.js';
import { readRecord, type RecordRead } from './records.js';
import type { CollectionInverse, Failure, FailureCode, ItemInverse, OperationResult, RecordOp } from './types.js';

/** One item of an operation. `id` is replaced by the provider's id after a create without one. */
export interface Unit<T> {
  id: string;
  readonly record?: RecordOp<T>;
  /** Revert only: the fields as they were (see `ItemInverse.fields`). */
  readonly fields?: Readonly<Record<string, { readonly value?: unknown }>>;
  /** Revert only: the fields as the operation left them (see `ItemInverse.fieldsAfter`). */
  readonly fieldsAfter?: Readonly<Record<string, { readonly value?: unknown }>>;
}

export interface Plan<T> {
  readonly operation: string;
  /** The items. Empty for a group-level operation (its failure is reported against `subject`). */
  readonly units: readonly Unit<T>[];
  /** The spaces written, in order. */
  readonly spaces: readonly SpaceRuntime[];
  /**
   * The delta for `ids` (a subset of the units' ids) against `current`. Called again after a
   * conflict, so it must compute from the operation's intent, not from a snapshot. Throws a `Refusal`
   * where the operation cannot be done at all.
   */
  readonly build: (rt: SpaceRuntime, current: GroupSpace, ids: readonly string[]) => EdgeDelta;
  /** Per space, nodes that must still look like this (a revert never overwrites a newer change). */
  readonly expect?: Readonly<Record<string, readonly Node[]>>;
  /**
   * Extra checks on the delta built for the live ids, besides `applyDelta`'s. Violations are owned
   * like `applyDelta`'s (by `edge.child` or `node`) and fail that item; a `conflict` fails it as one.
   */
  readonly check?: (rt: SpaceRuntime, space: GroupSpace, delta: EdgeDelta) => Violation[];
  /** Per space, edges that must still look like this (revert of a move): owned by `edge.child`. */
  readonly expectEdges?: Readonly<Record<string, readonly Edge[]>>;
  readonly subject?: string;
  /**
   * Ids of units that stand or fall together (a merge: the survivor's memberships and the record
   * deleted). When one is dropped, for whatever reason, the others are dropped with it, and a write
   * already made for them is undone, so a half-done merge is never left behind.
   */
  readonly together?: readonly string[];
}

export interface EngineContext<T> {
  readonly provider: DataProvider<T>;
  readonly idField: string;
  /** Records read per page. */
  readonly pageSize: number;
  /** Ids of the records, kept for embedded spaces (a record's node is never collected as an emptied group). */
  readonly recordIds: Set<string>;
  readonly maxRetries: number;
  /** Base delay before a retry after a conflict, in ms (exponential, with jitter, capped). */
  readonly retryDelayMs: number;
}

type FailureInfo = Omit<Failure, 'id'>;

interface Applied {
  readonly rt: SpaceRuntime;
  readonly delta: EdgeDelta;
  readonly inverse: EdgeDelta;
  readonly before: GroupSpace;
  /** The units this write was made for (the owners its inverse is partitioned by). */
  readonly owners: ReadonlySet<string>;
  /** Units whose part of this write was already undone (compensated). */
  readonly compensated: Set<string>;
}

/** Prefix of the stand-in id of a record created without one (until the provider assigns it). */
export const PENDING_ID = '\u0000pending:';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Thrown by a builder: the operation makes no sense in this view of the space (its group is gone, say). */
export class Refusal extends Error {
  constructor(readonly code: FailureCode, reason: string, readonly id: string) {
    super(reason);
  }
}

export const emptyInverse = <T>(): CollectionInverse<T> => ({ items: [], shared: {}, expect: {} });

export const isEmptyInverse = (inv: CollectionInverse<unknown>): boolean =>
  inv.items.length === 0 && Object.keys(inv.shared).length === 0;

/** A conflict (someone changed things since) is the root cause of whatever else it trips, so it leads. */
function violationFailure(violations: readonly Violation[]): FailureInfo {
  const conflict = violations.find((v) => v.code === 'conflict');
  return { code: conflict ? 'conflict' : 'violation', reason: (conflict ?? violations[0]!).message, violations };
}

/** Back off before retrying after a conflict: exponential, with jitter, capped (so writers spread out). */
const backoff = (base: number, attempt: number): Promise<void> =>
  base > 0 ? new Promise((r) => setTimeout(r, Math.min(base * 2 ** attempt, base * 40) * (0.5 + Math.random() / 2))) : Promise.resolve();

/** Run a plan. `changed` says whether anything was written (for change notifications). */
export async function execute<T extends Record<string, unknown>>(
  ctx: EngineContext<T>,
  plan: Plan<T>,
): Promise<{ result: OperationResult<T>; changed: boolean }> {
  const groupLevel = plan.units.length === 0;
  const seen = new Set<string>();
  let units: Unit<T>[] = plan.units.filter((u) => !seen.has(u.id) && seen.add(u.id)).map((u) => ({ ...u }));
  const failed: Failure[] = [];
  const applied: Applied[] = [];
  const undoRecord = new Map<Unit<T>, () => Promise<unknown>>();
  const before = new Map<string, T>();
  let created: T | undefined;

  const ids = (): string[] => units.map((u) => u.id);
  const nothingLeft = (): boolean => (groupLevel ? failed.length > 0 : units.length === 0);
  const linked = (u: Unit<T>): Unit<T>[] =>
    plan.together?.includes(u.id) ? units.filter((x) => x !== u && plan.together!.includes(x.id)) : [];
  /** One unit out, with its own reason (`abandon` already lists a unit's linked ones itself). */
  const dropOne = (u: Unit<T>, f: FailureInfo): void => {
    failed.push({ id: u.id, ...f });
    units = units.filter((x) => x !== u);
  };
  const drop = (u: Unit<T>, f: FailureInfo): void => {
    if (!units.includes(u)) return; // already gone with a linked unit
    const others = linked(u);
    failed.push({ id: u.id, ...f });
    for (const o of others) failed.push({ id: o.id, ...f, reason: `Not done together with '${u.id}': ${f.reason}` });
    units = units.filter((x) => x !== u && !others.includes(x));
  };
  const dropAll = (f: FailureInfo): void => {
    for (const u of [...units]) drop(u, f);
    if (groupLevel) failed.push({ id: plan.subject ?? '', ...f });
  };

  const notFound = (id: string): FailureInfo => ({ code: 'notFound', reason: `No record '${id}'.` });
  const unread = (id: string, error: unknown): FailureInfo => ({
    code: 'recordRead',
    reason: `Record '${id}' could not be read (${message(error)}); nothing was written.`,
  });

  // ── validation: a pure dry run on the current space ──────────────────────
  const expectViolations = (rt: SpaceRuntime): Violation[] =>
    (plan.expect?.[rt.name] ?? [])
      .filter((n) => !sameData(rt.current.nodes.get(n.id), n))
      .map((n) => ({
        code: 'conflict' as const,
        node: n.id,
        message: `${n.id} changed since this operation (it is now ${JSON.stringify(rt.current.nodes.get(n.id) ?? null)}); undoing it would overwrite that change.`,
      }));

  /**
   * A revert of an embedded field change must find the field as the operation left it, for every
   * group the revert touches; otherwise someone changed it since, and undoing would overwrite them.
   */
  const fieldConflicts = (rt: SpaceRuntime, delta: EdgeDelta, live: readonly Unit<T>[]): Violation[] => {
    if (rt.mode !== 'embedded') return [];
    const out: Violation[] = [];
    const guarded = live.filter((u) => u.fieldsAfter?.[rt.field!]);
    if (!guarded.length) return out;
    const parts = partition(delta, (id) => rt.current.edges.get(id), new Set(guarded.map((u) => u.id)));
    for (const u of guarded) {
      const part = parts.items.get(u.id);
      if (!part) continue;
      const touched = new Set([
        ...(part.removed ?? []).map((id) => recordEdgeGroup(id)).filter((g): g is string => g !== undefined),
        ...(part.added ?? []).filter(isRecordEdge).map((e) => e.parent as string),
      ]);
      const left = new Set(fieldGroups(u.fieldsAfter![rt.field!]!.value));
      const now = new Set(fieldGroups(before.get(u.id)?.[rt.field!]));
      const changed = [...touched].filter((g) => left.has(g) !== now.has(g));
      if (changed.length) {
        out.push({
          code: 'conflict',
          node: nodeId(u.id),
          message: `Record '${u.id}': its '${rt.field}' field changed for ${changed.join(', ')} since this operation; undoing it would overwrite that change.`,
        });
      }
    }
    return out;
  };

  /** `plan.build`, with a throw (a `Refusal`, or e.g. ranks that tie in foreign data) turned into a failure. */
  const build = (rt: SpaceRuntime, ids: readonly string[]): { delta: EdgeDelta } | { error: FailureInfo } => {
    try {
      return { delta: plan.build(rt, rt.current, ids) };
    } catch (e) {
      if (e instanceof Refusal) return { error: { code: e.code, reason: e.message } };
      return { error: { code: 'violation', reason: `Space '${rt.name}': ${message(e)}` } };
    }
  };

  /** A move undone must find the edge as the move left it: not removed, not moved again since. */
  const edgeExpectations = (rt: SpaceRuntime): Violation[] =>
    (plan.expectEdges?.[rt.name] ?? []).flatMap((e) => {
      const live = rt.current.edges.get(e.id);
      if (live && sameData(live, e)) return [];
      return [
        {
          code: 'conflict' as const,
          edge: e,
          message: live
            ? `'${e.child}' was moved or changed in '${e.parent}' since this operation; undoing it would overwrite that.`
            : `'${e.child}' was removed from '${e.parent}' since this operation; undoing it would put it back.`,
        },
      ];
    });

  /**
   * Which items `rt`'s current space refuses: per item, or all of them; and whether there is `nothing` to
   * write for the others. Does not mutate `units`.
   */
  const validate = (rt: SpaceRuntime): { dropped: Array<[Unit<T>, FailureInfo]>; all?: FailureInfo; nothing?: boolean } => {
    let live = [...units];
    const dropped: Array<[Unit<T>, FailureInfo]> = [];
    for (;;) {
      const built = build(rt, live.map((u) => u.id));
      if ('error' in built) return { dropped, all: built.error };
      const delta = built.delta;
      const dry = isEmptyDelta(delta) ? undefined : applyDelta(rt.current, delta);
      const owned = [
        ...(plan.check?.(rt, rt.current, delta) ?? []),
        ...edgeExpectations(rt),
        ...fieldConflicts(rt, delta, live),
        ...(dry && !dry.ok ? dry.violations : []),
      ];
      const stale = expectViolations(rt);
      if (!owned.length && !stale.length) return { dropped, nothing: !dry };
      const byId = new Map(live.map((u) => [u.id, u]));
      const perUnit = new Map<Unit<T>, Violation[]>();
      const rest: Violation[] = [...stale];
      for (const v of owned) {
        const owner = (v.edge && byId.get(v.edge.child)) ?? (v.node !== undefined ? byId.get(v.node) : undefined);
        if (owner) perUnit.set(owner, [...(perUnit.get(owner) ?? []), v]);
        else rest.push(v);
      }
      // Items with their own violations go first: what is left of a group-level violation may be
      // theirs (a shared node they needed), and their own reason is the one worth reporting.
      if (rest.length && !perUnit.size) return { dropped, all: violationFailure(rest) };
      for (const [u, vs] of perUnit) dropped.push([u, violationFailure(vs)]);
      live = live.filter((u) => !perUnit.has(u));
      if (!live.length) return { dropped };
    }
  };

  // ── compensation: undo the applied part of some items ────────────────────
  const edgeLookup = (a: Applied): ((id: EdgeId) => Edge | undefined) => {
    const added = new Map((a.delta.added ?? []).map((e) => [e.id, e]));
    return (id) => a.before.edges.get(id) ?? added.get(id);
  };

  /**
   * Undo in a store space: the delta is built on what the store holds, again after each conflict.
   * Answers what it left as another writer made it, or `undefined` when nothing could be undone.
   */
  const undo = async (rt: SpaceRuntime, makeDelta: () => ReturnType<typeof fitUndo>): Promise<LeftOut[] | undefined> => {
    let { delta, leftOut } = makeDelta();
    /** Whether it can be undone in what the store holds now. An unreadable store: reported as not restored, and the rest of the compensation goes on. */
    const fits = async () => {
      try {
        await loadStore(rt);
      } catch {
        return false;
      }
      ({ delta, leftOut } = makeDelta());
      return isEmptyDelta(delta) || applyDelta(rt.current, delta).ok;
    };
    if (rt.stale && !(await fits())) return undefined;
    for (let attempt = 0; ; attempt++) {
      if (isEmptyDelta(delta)) return leftOut;
      const out = await commit(rt, delta);
      if (out.kind === 'ok') return leftOut;
      if (out.kind === 'io' || out.kind === 'unknown' || attempt >= ctx.maxRetries) return undefined;
      await backoff(ctx.retryDelayMs, attempt);
      if (!(await fits())) return undefined;
    }
  };

  /**
   * Undo, for the given units, every store write already made and every record write; then report
   * them failed, each with its own reason. When no unit would remain, the earlier writes are undone
   * whole (their group-level part too).
   */
  const abandon = async (entries: ReadonlyArray<readonly [Unit<T>, FailureInfo]>, groupFailure?: FailureInfo): Promise<void> => {
    // Units that stand with a failed one are undone with it (their own writes included).
    const withLinked = entries.flatMap(([u, f]) => [[u, f] as const, ...linked(u).filter((o) => !entries.some(([e]) => e === o)).map((o) => [o, { ...f, reason: `Not done together with '${u.id}': ${f.reason}` }] as const)]);
    entries = withLinked;
    const us = entries.map(([u]) => u);
    const everything = groupLevel || units.every((u) => us.includes(u));
    const problems = new Map<Unit<T> | 'group', string>();
    const problem = (of: Unit<T> | 'group', what: string): void => {
      const known = problems.get(of);
      if (!known?.includes(what)) problems.set(of, known ? `${known}; ${what}` : what);
    };
    for (const a of [...applied].reverse()) {
      const parts = partition(a.inverse, edgeLookup(a), a.owners);
      const undoIds = (everything ? [...a.owners] : us.map((u) => u.id)).filter((id) => a.owners.has(id) && !a.compensated.has(id));
      const written = applyDelta(a.before, a.delta);
      const left = written.ok ? written.value : a.before;
      const gone = new Set(us.filter((u) => u.record?.op === 'create' && undoIds.includes(u.id)).map((u) => u.id));
      const leftOut = await undo(a.rt, () => fitUndo(combine(parts, undoIds, everything, a.rt.current), { left, now: a.rt.current, gone }));
      const everyone = [...us, ...(groupLevel ? (['group'] as const) : [])];
      if (!leftOut) {
        for (const of of everyone) problem(of, `its edges in space '${a.rt.name}' could not be restored`);
        continue;
      }
      for (const { id, reason } of leftOut) {
        const owner = us.find((u) => u.id === id);
        for (const of of owner ? [owner] : everyone) problem(of, `in space '${a.rt.name}', ${reason}`);
      }
      for (const id of undoIds) a.compensated.add(id);
      if (everything) applied.splice(applied.indexOf(a), 1);
    }
    for (const u of us) {
      const undo = undoRecord.get(u);
      if (!undo) continue;
      try {
        await undo();
      } catch (e) {
        problem(u, `its record could not be restored (${message(e)})`);
      }
    }
    const withProblem = (f: FailureInfo, what: string | undefined): FailureInfo =>
      what ? { ...f, reason: `${f.reason} — and ${what}`, inconsistent: true } : f;
    for (const [u, f] of entries) dropOne(u, withProblem(f, problems.get(u)));
    if (groupLevel && groupFailure) failed.push({ id: plan.subject ?? '', ...withProblem(groupFailure, problems.get('group')) });
  };
  const abandonAll = (f: FailureInfo): Promise<void> => abandon(units.map((u) => [u, f] as const), f);

  const survivorGone = (u: Unit<T>, o: Unit<T>): FailureInfo => ({
    code: 'conflict',
    reason: `Another writer deleted record '${o.id}' meanwhile, so '${u.id}' was not deleted either.`,
  });
  /**
   * After `u`'s record was deleted: is the record it was merged into still there, with the groups it was given? Another
   * writer may be merging that one away, or have put it back as it was before. Each deletes first and looks then, so of
   * two that cross at least one sees it. A read that fails says nothing: the merge goes on, since undoing it would need
   * the same provider.
   */
  const lostSurvivor = async (u: Unit<T>): Promise<FailureInfo | undefined> => {
    for (const o of linked(u)) {
      const found = await readRecord(ctx, o.id);
      if ('missing' in found) return survivorGone(u, o);
      const given = patches.get(o.id);
      const [lost] = 'record' in found && given ? lostIn(found.record, given) : [];
      if (lost) return { code: 'conflict', reason: `Another writer changed the '${lost.field}' field of record '${o.id}' meanwhile, so '${u.id}' was not deleted.` };
    }
    return undefined;
  };
  /**
   * After the store writes: did they give memberships to a record that another writer has deleted since? Where these
   * are gone with it, that writer saw them, and has taken them along (a merge of the merged one): then both stand.
   * Where only some are gone, those stay where that writer put them, which is reported.
   */
  const strandedSurvivor = async (u: Unit<T>): Promise<FailureInfo | undefined> => {
    for (const o of linked(u)) {
      const given = applied.flatMap(({ rt, delta }) => (delta.added ?? []).filter((e) => e.child === o.id).map((e) => ({ rt, id: e.id })));
      if (!given.length || !('missing' in (await readRecord(ctx, o.id)))) continue;
      for (const rt of new Set(given.map((g) => g.rt))) {
        try {
          await loadStore(rt);
        } catch {
          return survivorGone(u, o); // cannot be told: the record comes back, and the undo says what it could not restore
        }
      }
      const left = given.filter((g) => g.rt.current.edges.has(g.id));
      if (left.length === given.length) return survivorGone(u, o);
      if (left.length) return { ...survivorGone(u, o), reason: `${survivorGone(u, o).reason} Some of the groups it was to give may have gone where that writer put them.`, inconsistent: true };
    }
    return undefined;
  };

  /**
   * Write the fields, and read the record back: a throw does not say whether it landed. A field that was absent is
   * restored as `undefined`, which a provider that sends JSON leaves out (or refuses, when nothing else is in the
   * patch): where our groups are still in it then, they are taken out of it instead.
   */
  const writeFields = async (id: string, write: FieldWrite): Promise<{ found: RecordRead<T>; threw?: { error: unknown } }> => {
    const send = async (patch: FieldWrite['patch']) => {
      let threw: { error: unknown } | undefined;
      try {
        await ctx.provider.update(id, patch as Partial<T>);
      } catch (error) {
        threw = { error };
      }
      return { found: await readRecord(ctx, id), threw };
    };
    const first = await send(write.patch);
    if (!('record' in first.found)) return first;
    const { record } = first.found;
    const lost = lostIn(record, write);
    // Where a field that was sent did not land either, the write failed, or another writer came between: not sent again.
    if (!lost.length || lost.some(({ field }) => write.patch[field] !== undefined)) return first;
    return send(Object.fromEntries(lost.map(({ field, leave, order }) => [field, nextField(record[field], new Set(leave), [], order)])));
  };

  /**
   * One unit's record write. A provider may write and THEN throw (a timeout on the response), so a
   * throw is never taken to mean "nothing happened": the record is read back, and the write counts
   * as done if its change is there, as failed if the record is as before, and as an unknown outcome
   * (failed, `inconsistent`) if that cannot be told.
   */
  const writeRecord = async (u: Unit<T>, written: FieldWrite | undefined): Promise<true | FailureInfo> => {
    const failedWrite = (e: unknown): FailureInfo => ({ code: 'recordWrite', reason: `Writing record '${u.id}' failed: ${message(e)}` });
    const unknown = (what: string, e: unknown): FailureInfo => ({
      code: 'recordWrite',
      reason: `Record '${u.id}': ${what}, so the write's outcome is unknown (${message(e)}). Re-read it before retrying.`,
      inconsistent: true,
    });

    if (u.record?.op === 'create') {
      let record: T;
      try {
        record = await ctx.provider.create(u.record.data);
      } catch (e) {
        if (u.id.startsWith(PENDING_ID)) return unknown('the create threw and the provider was to assign its id', e);
        const found = await readRecord(ctx, u.id);
        if ('error' in found) return unknown('the create threw and reading it back failed', found.error);
        if ('missing' in found) return failedWrite(e);
        record = found.record; // it landed
      }
      const id = String(record[ctx.idField]);
      u.id = id;
      created = record;
      ctx.recordIds.add(id);
      undoRecord.set(u, async () => {
        await ctx.provider.delete(id);
        ctx.recordIds.delete(id);
      });
      return true;
    }

    if (u.record?.op === 'delete') {
      // Read again right before it goes: this is what an undo gives back.
      const last = await readRecord(ctx, u.id);
      if ('error' in last) return unread(u.id, last.error);
      if ('missing' in last) {
        // Deleted, or merged into the same record: then its groups there are theirs too, and are not taken out again.
        const kept = linked(u).filter((o) => undoRecord.delete(o));
        if (!kept.length) return notFound(u.id);
        return { code: 'notFound', reason: `Another writer deleted record '${u.id}' meanwhile; '${kept[0]!.id}' keeps the groups it was given from it, since they may have merged the two as well.`, inconsistent: true };
      }
      const changed = plan.spaces.filter((rt) => rt.mode === 'embedded' && !sameGroups(before.get(u.id)![rt.field!], last.record[rt.field!]));
      if (changed.length && linked(u).length) {
        return { code: 'conflict', reason: `Another writer changed the '${changed[0]!.field}' field of record '${u.id}' meanwhile; it was not deleted. Re-read and retry.` };
      }
      const prev = last.record;
      before.set(u.id, prev);
      for (const rt of changed) resyncEmbedded(rt, new Map([[u.id, prev as Record<string, unknown>]]));
      try {
        await ctx.provider.delete(u.id);
      } catch (e) {
        const found = await readRecord(ctx, u.id);
        if ('error' in found) return unknown('the delete threw and reading it back failed', found.error);
        if ('record' in found) return failedWrite(e);
        // gone: it landed
      }
      ctx.recordIds.delete(u.id);
      undoRecord.set(u, async () => {
        await ctx.provider.create(prev);
        ctx.recordIds.add(u.id);
      });
      return (await lostSurvivor(u)) ?? true;
    }

    if (!written) return true;
    const prev = before.get(u.id)!;
    // A provider has no revision to write against: read back, so a throw that landed is not
    // reported as failed, and a concurrent writer that replaced the field is not believed to hold ours.
    const { found, threw } = await writeFields(u.id, written);
    if ('error' in found) {
      return unknown(threw ? 'the update threw and reading it back failed' : 'reading it back after the update failed', found.error);
    }
    if ('missing' in found) {
      return { code: 'conflict', reason: `Record '${u.id}' disappeared while it was written (another writer deleted it).`, inconsistent: true };
    }
    const lost = lostIn(found.record, written);
    if (!lost.length) {
      // Read, then written: a provider has no revision to write against, so a change made between the two is lost.
      undoRecord.set(u, async () => {
        const now = await readRecord(ctx, u.id);
        if ('error' in now) throw now.error;
        if ('missing' in now) throw new Error('another writer deleted it');
        const restore = fieldRestore(written, prev, now.record);
        if (restore.checks.length) {
          const { found: after, threw: failure } = await writeFields(u.id, restore);
          if ('error' in after) throw new Error(`reading it back failed: ${message(after.error)}`);
          if ('missing' in after) throw new Error('another writer deleted it');
          const [left] = lostIn(after.record, restore);
          if (left) throw failure?.error ?? new Error(`its '${left.field}' field still does not hold what it did`);
        }
        const moved = movedOn(written, prev, now.record);
        if (moved) throw new Error(moved);
      });
      return true;
    }
    if (threw) {
      const unchanged = Object.keys(written.patch).every((k) => sameData(found.record[k], prev[k]));
      return unchanged ? failedWrite(threw.error) : unknown('the update threw and the field now holds neither the old value nor ours', threw.error);
    }
    return {
      code: 'conflict',
      reason: `Another writer changed record '${u.id}' while it was written: its '${lost[0]!.field}' field no longer holds this change. Nothing more was done for it; re-read and retry (embedded spaces assume one writer per record).`,
      inconsistent: true,
    };
  };

  // 1. read ─────────────────────────────────────────────────────────────────
  for (const u of [...units]) {
    if (u.record?.op === 'create') {
      // The DataProvider contract says create rejects an existing id, but older providers overwrite
      // or duplicate: check, so a create never clobbers a record (or its memberships).
      if (u.id.startsWith(PENDING_ID)) continue;
      const found = await readRecord(ctx, u.id);
      if ('record' in found) drop(u, { code: 'exists', reason: `A record '${u.id}' already exists; nothing was written.` });
      else if ('error' in found) drop(u, unread(u.id, found.error));
      continue;
    }
    const found = await readRecord(ctx, u.id);
    if ('record' in found) before.set(u.id, found.record);
    else drop(u, 'missing' in found ? notFound(u.id) : unread(u.id, found.error));
  }
  if (before.size) {
    for (const rt of plan.spaces) if (rt.mode === 'embedded') resyncEmbedded(rt, before as Map<string, Record<string, unknown>>);
  }

  // 2. dry run ──────────────────────────────────────────────────────────────
  for (const rt of plan.spaces) {
    if (nothingLeft()) break;
    let checked = validate(rt);
    // The refusal may come from our last view of the store, not the store. So may "nothing to do": with nothing
    // written, no conflict would show what another writer did since. Look again before answering either.
    // A record that is to be deleted was read after the store, also when this operation read it: they may have come between.
    const isAboutNothing = groupLevel && plan.subject === undefined;
    const isOld = !rt.justRead || units.some((u) => u.record?.op === 'delete');
    if (rt.mode === 'store' && isOld && !isAboutNothing && (checked.all || checked.dropped.length || checked.nothing)) {
      await loadStore(rt);
      checked = validate(rt);
    }
    for (const [u, f] of checked.dropped) drop(u, f);
    if (checked.all) dropAll(checked.all);
  }

  // 3. record writes ────────────────────────────────────────────────────────
  let patches = new Map<string, FieldWrite>();
  if (!nothingLeft()) {
    patches = fieldPatches(plan, units, before, ids);
    for (const u of [...units]) {
      if (!units.includes(u)) continue; // dropped with a linked unit that failed
      const outcome = await writeRecord(u, patches.get(u.id));
      if (outcome === true) continue;
      if (linked(u).length) await abandon([[u, outcome]]);
      else drop(u, outcome);
    }
  }

  // 4. store writes, retried on conflict ────────────────────────────────────
  /** Read the space again and validate the operation on it; false when that ends the operation. */
  const lookAgain = async (rt: SpaceRuntime, unread: (e: unknown) => FailureInfo): Promise<boolean> => {
    try {
      await loadStore(rt);
    } catch (e) {
      await abandonAll(unread(e));
      return false;
    }
    const { dropped, all } = validate(rt);
    if (all) await abandonAll(all);
    else if (dropped.length) await abandon(dropped);
    return !all;
  };
  for (const rt of plan.spaces) {
    if (rt.mode !== 'store') continue;
    let hasLooked = false;
    for (let retries = 0; !nothingLeft(); ) {
      const built = build(rt, ids());
      if ('error' in built) {
        await abandonAll(built.error);
        break;
      }
      const delta = built.delta;
      if (isEmptyDelta(delta)) {
        // No write, so no conflict that shows what another writer gave a record until it was deleted: look once more.
        if (hasLooked || !units.some((u) => u.record?.op === 'delete')) break;
        hasLooked = true;
        if (await lookAgain(rt, (e) => ({ code: 'storeWrite', reason: `Space '${rt.name}': reading it again after the delete failed: ${message(e)}` }))) continue;
        break;
      }
      const out = await commit(rt, delta);
      if (out.kind === 'ok') {
        applied.push({ rt, delta, inverse: out.inverse, before: out.before, owners: new Set(ids()), compensated: new Set() });
        break;
      }
      if (out.kind === 'io') {
        await abandonAll({ code: 'storeWrite', reason: `Space '${rt.name}': the store write failed: ${message(out.error)}` });
        break;
      }
      if (out.kind === 'unknown') {
        await abandonAll({
          code: 'storeWrite',
          reason: `Space '${rt.name}': the store write failed (${message(out.error)}) and may have been applied — another writer changed the store before it could be checked. Re-read before retrying.`,
          inconsistent: true,
        });
        break;
      }
      if (retries++ >= ctx.maxRetries) {
        await abandonAll(
          out.kind === 'conflict'
            ? { code: 'conflict', reason: `Space '${rt.name}': still conflicting with other writers after ${ctx.maxRetries} retries.`, violations: out.violations }
            : violationFailure(out.violations),
        );
        break;
      }
      // Someone else wrote: back off, rebuild from the operation's intent on the fresh state, re-validate.
      await backoff(ctx.retryDelayMs, retries - 1);
      const refusal = out.kind === 'conflict' ? 'another writer changed the store' : `the store refused the write (${violationFailure(out.violations).reason})`;
      const unread = (e: unknown): FailureInfo => ({
        code: 'storeWrite',
        reason: `Space '${rt.name}': ${refusal}, and reading it again to retry failed: ${message(e)}`,
        violations: out.violations,
      });
      if (!(await lookAgain(rt, unread))) break;
    }
  }

  for (const u of units.filter((x) => x.record?.op === 'delete')) {
    const stranded = await strandedSurvivor(u);
    if (stranded) await abandon([[u, stranded]]);
  }

  // 5. embedded caches ──────────────────────────────────────────────────────
  for (const rt of plan.spaces) {
    if (rt.mode !== 'embedded' || nothingLeft()) continue;
    const built = build(rt, ids());
    if ('error' in built) {
      rt.stale = true; // records are written; re-derive the cache before the next operation
      continue;
    }
    const delta = built.delta;
    if (isEmptyDelta(delta)) continue;
    const out = await commit(rt, delta);
    if (out.kind === 'ok') applied.push({ rt, delta, inverse: out.inverse, before: out.before, owners: new Set(ids()), compensated: new Set() });
  }

  // What a record holds after an outcome that could not be told is not in the embedded caches.
  if (failed.some((f) => f.inconsistent)) for (const rt of plan.spaces) if (rt.mode === 'embedded') rt.stale = true;

  // 6. the inverse, split per item ──────────────────────────────────────────
  const finalIds = new Set(ids());
  const items = new Map<
    string,
    { id: string; record?: RecordOp<T>; edges: Record<string, EdgeDelta>; fields?: Record<string, { value?: unknown }>; fieldsAfter?: Record<string, { value?: unknown }> }
  >();
  for (const u of units) {
    const record: RecordOp<T> | undefined =
      u.record?.op === 'create' ? { op: 'delete' } : u.record?.op === 'delete' ? { op: 'create', data: before.get(u.id)! } : undefined;
    const written = patches.get(u.id);
    const fields = written && !u.record ? priorFields(before.get(u.id)!, Object.keys(written.patch)) : undefined;
    const fieldsAfter = written && !u.record ? priorFields(written.patch, Object.keys(written.patch)) : undefined;
    items.set(u.id, {
      id: u.id,
      ...(record ? { record } : {}),
      edges: {},
      ...(fields ? { fields, fieldsAfter } : {}),
    });
  }
  const shared: Record<string, EdgeDelta> = {};
  const expect: Record<string, Node[]> = {};
  const expectEdges: Record<string, Edge[]> = {};
  for (const a of applied) {
    // Partitioned by the units the write was made for: a compensated unit's part is already undone.
    const parts = partition(a.inverse, edgeLookup(a), a.owners);
    for (const [id, part] of parts.items) if (finalIds.has(id) && !isEmptyDelta(part)) items.get(id)!.edges[a.rt.name] = part;
    if (!isEmptyDelta(parts.shared)) shared[a.rt.name] = parts.shared;
    const after = (a.inverse.upsertNodes ?? []).flatMap((n) => {
      const live = a.rt.current.nodes.get(n.id);
      return live ? [live] : [];
    });
    if (after.length) expect[a.rt.name] = after;
    // Edges replaced under their own id (a new rank): as left, for the owners still standing.
    const replaced = new Set<string>(a.delta.removed ?? []);
    const left = (a.delta.added ?? []).filter((e) => replaced.has(e.id) && (finalIds.has(e.child) || !a.owners.has(e.child)));
    if (left.length) expectEdges[a.rt.name] = left;
  }
  const inverse: CollectionInverse<T> = {
    items: [...items.values()].filter((i) => i.record || Object.keys(i.edges).length) as ItemInverse<T>[],
    shared,
    expect,
    ...(Object.keys(expectEdges).length ? { expectEdges } : {}),
    // Undoing a linked pair is all-or-nothing too (the pair may be partly gone since).
    ...(plan.together?.some((id) => items.has(id)) ? { together: plan.together } : {}),
  };

  // A group operation names its group as succeeded iff the group-level change applied (no member was left behind).
  const subject = plan.subject !== undefined && !failed.length ? [plan.subject] : [];
  const succeeded = groupLevel ? subject : [...ids(), ...subject];
  const result: OperationResult<T> = {
    ok: failed.length === 0,
    succeeded,
    // A create that never reached the provider has no id yet: report it as ''.
    failed: failed.map((f) => (f.id.startsWith(PENDING_ID) ? { ...f, id: '' } : f)),
    inverse,
    ...(created && finalIds.has(String(created[ctx.idField])) ? { record: created } : {}),
  };
  return { result, changed: !isEmptyInverse(inverse) };
}

/** An embedded field write: the patch, and what it must leave in each field (checked by reading back). */
interface FieldWrite {
  readonly patch: Record<string, unknown>;
  readonly checks: ReadonlyArray<{ readonly field: string; readonly join: readonly string[]; readonly leave: readonly string[]; readonly order: FieldOrder }>;
}

/** The fields in which `record` does not hold what `write` was to leave there. */
const lostIn = (record: Readonly<Record<string, unknown>>, write: FieldWrite): FieldWrite['checks'] =>
  write.checks.filter(({ field, join, leave }) => {
    const groups = new Set(fieldGroups(record[field]));
    return join.some((g) => !groups.has(g)) || leave.some((g) => groups.has(g));
  });

/**
 * What to write to undo `written` in the record as it is `now`: a field nobody changed since is as it was before, order
 * and all. In one that another writer changed, only the groups this write put in or took out are put right.
 */
function fieldRestore(written: FieldWrite, prev: Readonly<Record<string, unknown>>, now: Readonly<Record<string, unknown>>): FieldWrite {
  const patch: Record<string, unknown> = {};
  const checks: Array<FieldWrite['checks'][number]> = [];
  for (const { field, join, leave, order } of written.checks) {
    const had = new Set(fieldGroups(prev[field]));
    const [out, back] = [join.filter((g) => !had.has(g)), leave.filter((g) => had.has(g))];
    // Taken away, and emptied where the provider cannot do that (`writeFields`).
    const isEmptied = written.patch[field] === undefined && Array.isArray(now[field]) && !(now[field] as unknown[]).length;
    const next = isEmptied || sameData(now[field], written.patch[field]) ? prev[field] : nextField(now[field], new Set(out), back, order);
    if (sameData(now[field], next)) continue;
    patch[field] = next;
    checks.push({ field, join: back, leave: out, order });
  }
  return { patch, checks };
}

/**
 * Whether another writer may have moved on what `written` put in the record as it is `now` (they renamed or merged the
 * group), or wrote over it: a group it put in is gone, and there is one it knows nothing of, or another one it put in.
 * The undo cannot tell the first from their own; and the second, which it takes out, they may have put in too.
 */
function movedOn(written: FieldWrite, prev: Readonly<Record<string, unknown>>, now: Readonly<Record<string, unknown>>): string | undefined {
  for (const { field, join } of written.checks) {
    const [had, has] = [new Set(fieldGroups(prev[field])), new Set(fieldGroups(now[field]))];
    const gone = join.filter((g) => !had.has(g) && !has.has(g));
    const theirs = [...has].filter((g) => !had.has(g) && !join.includes(g));
    const ours = join.filter((g) => !had.has(g) && has.has(g));
    if (gone.length && !theirs.length && ours.length) return `another writer took '${gone.join("', '")}' out of its '${field}' field, and may have put in '${ours.join("', '")}', which this took out: check whether that belongs there`;
    if (gone.length && theirs.length) return `another writer took '${gone.join("', '")}' out of its '${field}' field and put in '${theirs.join("', '")}': check whether that belongs there`;
  }
  return undefined;
}

/**
 * The embedded field writes, per item: the record's current field, minus the groups its record
 * edges leave, plus the groups they join. Computed from the record (the source of truth), so order
 * and entries this package does not understand survive. Items with a record op carry their fields
 * in the record itself.
 */
function fieldPatches<T extends Record<string, unknown>>(
  plan: Plan<T>,
  units: readonly Unit<T>[],
  before: ReadonlyMap<string, T>,
  ids: () => string[],
): Map<string, FieldWrite> {
  const patches = new Map<string, FieldWrite>();
  const plain = new Set(units.filter((u) => !u.record).map((u) => u.id));
  const hints = new Map(units.flatMap((u) => (u.fields ? [[u.id, u.fields] as const] : [])));
  for (const rt of plan.spaces) {
    if (rt.mode !== 'embedded') continue;
    const space = rt.current;
    const delta = plan.build(rt, space, ids());
    const parts = partition(delta, (id) => space.edges.get(id), plain);
    for (const [id, part] of parts.items) {
      const leave = (part.removed ?? [])
        .map((eid) => space.edges.get(eid))
        .filter((e): e is Edge => !!e && isRecordEdge(e) && e.child === id)
        .map((e) => e.parent as string);
      const join = (part.added ?? []).filter((e) => isRecordEdge(e) && e.child === id).map((e) => e.parent as string);
      if (!leave.length && !join.length) continue;
      const current = before.get(id)?.[rt.field!];
      let next: unknown = nextField(current, new Set(leave), join, rt.fieldOrder);
      // A revert carries the field as it was: write it verbatim when it says the same thing (order survives undo).
      const hint = hints.get(id)?.[rt.field!];
      if (hint && sameGroups(hint.value, next)) next = hint.value;
      if (sameData(current, next)) continue;
      const prior = patches.get(id);
      patches.set(id, {
        patch: { ...(prior?.patch ?? {}), [rt.field!]: next },
        checks: [...(prior?.checks ?? []), { field: rt.field!, join, leave, order: rt.fieldOrder }],
      });
    }
  }
  return patches;
}

/** Do two field values name the same groups (as sets)? */
function sameGroups(a: unknown, b: unknown): boolean {
  const x = new Set(fieldGroups(a));
  const y = fieldGroups(b);
  return x.size === new Set(y).size && y.every((g) => x.has(g));
}

/** The fields' values before a write, absent fields as `{}` (JSON keeps the difference). */
function priorFields(record: Record<string, unknown>, keys: readonly string[]): Record<string, { value?: unknown }> {
  return Object.fromEntries(keys.map((k) => [k, record[k] === undefined ? {} : { value: record[k] }]));
}
