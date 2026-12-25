/**
 * Another writer changes a store while an operation runs (#93, #94): a deleted record leaves no
 * membership behind, and undoing a half-done operation takes back nothing of theirs.
 */

import { describe, expect, it } from 'vitest';
import { compareOrder, createGroupSpace, createMemoryGroupStore, deleteNodeDelta, edgeId, edgesOf, makeEdge, nodeId, PROFILES, type EdgeDelta, type GroupStore } from '@zodal/groups-core';
import { createInMemoryProvider } from '@zodal/store';
import { fitUndo } from '../src/delta.js';
import { defineTaggedCollection } from '../src/index.js';
import { flakyProvider, groupsOf, interceptStore, items, type Item } from './helpers.js';

const N = nodeId;
const edge = (parent: string, child: string, more: Record<string, unknown> = {}) => makeEdge(N(parent), N(child), { id: edgeId(`${parent}>${child}`), ...more });
const write = async (store: GroupStore, delta: EdgeDelta): Promise<void> => {
  const r = await store.apply(delta);
  if (!r.ok) throw new Error(r.violations.map((v) => v.message).join('; '));
};

/** `store`, with `f` called before each read. */
const onLoad = (store: GroupStore, f: () => void): GroupStore => ({
  profile: store.profile,
  load: async () => { f(); return store.load(); },
  loadVersioned: async () => { f(); return store.loadVersioned!(); },
  apply: (...args) => store.apply(...args),
  getCapabilities: () => store.getCapabilities(),
});

describe('a record is deleted while another writer puts it in a group (#93)', () => {
  const setup = async () => {
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'b')] });
    const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: { groups: { edges: store } } });
    await tc.load();
    return { store, tc };
  };
  const left = async (store: GroupStore, id: string) => [...(await store.load()).edges.values()].filter((e) => e.child === id);

  it('deleteItem takes that membership out too', async () => {
    const { store, tc } = await setup();
    await write(store, { added: [edge('x', 'a')] });
    const r = await tc.deleteItem('a');
    expect(r.ok).toBe(true);
    expect(await left(store, 'a')).toEqual([]);
    expect((await tc.revert(r.inverse)).failed).toEqual([]);
    expect(groupsOf(tc, 'a')).toEqual(['x']);
  });

  it('mergeItems moves it to the one that stays', async () => {
    const { store, tc } = await setup();
    await write(store, { added: [edge('y', 'a')] });
    expect((await tc.mergeItems('a', 'c')).ok).toBe(true);
    expect(await left(store, 'a')).toEqual([]);
    expect(groupsOf(tc, 'c')).toEqual(['y']);
  });

  it('undoing a create does the same', async () => {
    const { store, tc } = await setup();
    const made = await tc.create({ id: 'e', title: 'New' });
    await write(store, { added: [edge('x', 'e')] });
    expect((await tc.revert(made.inverse)).ok).toBe(true);
    expect(await left(store, 'e')).toEqual([]);
  });

  it('a store that cannot be read then: refused before anything is written', async () => {
    let isDown = false;
    const store = onLoad(createMemoryGroupStore({ profile: 'polyhierarchy' }), () => { if (isDown) throw new Error('store is down'); });
    const inner = createInMemoryProvider<Item>(items());
    const calls: string[] = [];
    const provider = { ...inner, delete: (id: string) => { calls.push('delete'); return inner.delete(id); }, create: (x: Partial<Item>) => { calls.push('create'); return inner.create(x); } };
    const tc = defineTaggedCollection<Item>({ provider, spaces: { groups: { edges: store } } });
    await tc.load();
    isDown = true;
    await expect(tc.deleteItem('a')).rejects.toThrow('store is down');
    expect(calls).toEqual([]);
    isDown = false;
    expect((await tc.deleteItem('a')).ok).toBe(true);
  });

  it('an operation that has something to write does not read the store first', async () => {
    let loads = 0;
    const store = onLoad(createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'a')] }), () => { loads += 1; });
    const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: { groups: { edges: store } } });
    await tc.load();
    const before = loads;
    expect(before).toBeGreaterThan(0);
    expect((await tc.tag(['c'], 'x')).ok).toBe(true);
    expect(loads).toBe(before);
    expect((await tc.deleteItem('b')).ok).toBe(true); // in no group: that is asked of the store before its record is deleted, and after
    expect(loads).toBe(before + 2);
  });
});

/** Two stores: the write to the second fails, right after `meanwhile` changed the first. */
const halfDone = async (options: { ordered?: boolean; first: ReturnType<typeof edge>[]; second?: ReturnType<typeof edge>[]; labels?: Record<string, string>; meanwhile: (first: GroupStore) => Promise<unknown> }) => {
  const profile = options.ordered ? { ...PROFILES.polyhierarchy, name: 'ranked', ordered: true } : 'polyhierarchy';
  const first = createMemoryGroupStore({ profile, edges: options.first });
  if (options.labels) await write(first, { upsertNodes: Object.entries(options.labels).map(([id, label]) => ({ id: N(id), label })) });
  const second = interceptStore(createMemoryGroupStore({ profile: 'polyhierarchy', edges: options.second ?? [] }), async () => {
    await options.meanwhile(first);
    throw new Error('disk full');
  });
  const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: { first: { edges: first }, second: { edges: second } }, retryDelayMs: 0 });
  await tc.load();
  return { tc, first };
};

describe('undoing a half-done operation leaves what another writer did (#94)', () => {
  it('deleteItem: a group they deleted does not come back, and the item says so', async () => {
    const { tc, first } = await halfDone({
      first: [edge('x', 'a'), edge('w', 'a'), edge('x', 'b')],
      second: [edge('y', 'a')],
      meanwhile: async (store) => write(store, deleteNodeDelta(await store.load(), N('x'))),
    });
    const r = await tc.deleteItem('a');
    expect(r.failed).toEqual([expect.objectContaining({ id: 'a', inconsistent: true, reason: expect.stringMatching(/disk full.*not put back in 'x'/) })]);
    const now = await first.load();
    expect(now.nodes.has(N('x'))).toBe(false);
    expect([...now.edges.keys()]).toEqual(['w>a']); // its other group has it again
    expect((await tc.provider.getOne('a')).title).toBe('Alpha');
  });

  it('deleteItem: a membership they put back is not doubled', async () => {
    const { tc, first } = await halfDone({
      first: [edge('x', 'a'), edge('x', 'b')],
      second: [edge('y', 'a')],
      meanwhile: (store) => write(store, { added: [edge('x', 'a', { id: edgeId('theirs') })] }),
    });
    const r = await tc.deleteItem('a');
    expect(r.failed[0]!.inconsistent).toBeUndefined();
    expect(edgesOf(await first.load(), N('x')).map((e) => e.id).sort()).toEqual(['theirs', 'x>b']);
  });

  const create = { groups: { first: ['x'], second: ['y'] } };

  it('create in an ordered group: a member they took out stays out', async () => {
    const { tc, first } = await halfDone({ ordered: true, first: [edge('x', 'b'), edge('x', 'c')], meanwhile: (store) => write(store, { removed: [edgeId('x>b')] }) });
    const r = await tc.create({ id: 'e', title: 'New' }, create);
    expect(r.failed).toEqual([expect.objectContaining({ id: 'e' })]);
    expect(edgesOf(await first.load(), N('x')).map((e) => e.child)).toEqual(['c']);
  });

  it('create in an ordered group: a member they moved stays where they put it', async () => {
    const { tc, first } = await halfDone({
      ordered: true,
      first: [edge('x', 'b'), edge('x', 'c')],
      meanwhile: async (store) => {
        const other = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: { first: { edges: store } } });
        await other.load();
        const moved = await other.moveInGroup('b', 'x', { after: 'c' });
        if (!moved.ok) throw new Error(moved.failed[0]!.reason);
      },
    });
    await tc.create({ id: 'e', title: 'New' }, create);
    const now = edgesOf(await first.load(), N('x'));
    expect(now.map((e) => e.child).sort()).toEqual(['b', 'c']);
    const rank = (child: string) => now.find((e) => e.child === child)!.order!;
    expect(rank('c') < rank('b')).toBe(true);
  });

  it('create in an ordered group nobody else touched: every rank is taken back', async () => {
    const before = [edge('x', 'b'), edge('x', 'c')];
    const { tc, first } = await halfDone({ ordered: true, first: before, meanwhile: (store) => write(store, { added: [edge('z', 'd')] }) });
    const r = await tc.create({ id: 'e', title: 'New' }, create);
    expect(r.failed[0]!.inconsistent).toBeUndefined();
    expect(edgesOf(await first.load(), N('x')).map((e) => ({ child: e.child, order: e.order })).sort((p, q) => p.child.localeCompare(q.child))).toEqual([{ child: 'b', order: undefined }, { child: 'c', order: undefined }]);
  });

  it('create that made a group they labelled: the group stays with its label, the membership goes', async () => {
    const { tc, first } = await halfDone({ first: [], meanwhile: (store) => write(store, { upsertNodes: [{ id: N('x'), label: 'Theirs' }] }) });
    const r = await tc.create({ id: 'e', title: 'New' }, create);
    expect(r.failed).toEqual([expect.objectContaining({ id: 'e' })]);
    expect(r.failed[0]!.inconsistent).toBeUndefined();
    const now = await first.load();
    expect(now.edges.size).toBe(0);
    expect(now.nodes.get(N('x'))?.label).toBe('Theirs');
  });

  it('create: a group they put the new item in is theirs, and the item says so', async () => {
    const { tc, first } = await halfDone({ first: [], meanwhile: (store) => write(store, { added: [edge('z', 'e')] }) });
    const r = await tc.create({ id: 'e', title: 'New' }, create);
    expect(r.failed).toEqual([expect.objectContaining({ id: 'e', inconsistent: true, reason: expect.stringContaining("still in 'z'") })]);
    expect([...(await first.load()).edges.keys()]).toEqual(['z>e']);
  });

  it('create: a membership that was there before the record stays, and is no trouble', async () => {
    const { tc, first } = await halfDone({ first: [edge('imported', 'e'), edge('e', 'b')], meanwhile: async () => undefined });
    const r = await tc.create({ id: 'e', title: 'New' }, create);
    expect(r.failed).toEqual([expect.objectContaining({ id: 'e' })]);
    expect(r.failed[0]!.inconsistent).toBeUndefined();
    expect([...(await first.load()).edges.keys()].sort()).toEqual(['e>b', 'imported>e']);
  });

  it('a half-done revert of a create gives back the ranks it took, whoever touched the group', async () => {
    const first = createMemoryGroupStore({ profile: { ...PROFILES.polyhierarchy, name: 'ranked', ordered: true }, edges: [edge('x', 'b'), edge('x', 'c'), edge('x', 'd', { order: 'V' })] });
    let isBroken = false;
    const second = interceptStore(createMemoryGroupStore({ profile: 'polyhierarchy' }), () => (isBroken ? write(first, { removed: [edgeId('x>d')] }).then(() => { throw new Error('disk full'); }) : undefined));
    const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: { first: { edges: first }, second: { edges: second } }, retryDelayMs: 0 });
    await tc.load();
    const made = await tc.create({ id: 'e', title: 'New' }, create);
    const order = async () => edgesOf(await first.load(), N('x')).filter((e) => e.child !== 'd').map((e) => e.child);
    const before = await order();
    isBroken = true;
    expect((await tc.revert(made.inverse)).ok).toBe(false);
    expect(await order()).toEqual(before);
    isBroken = false;
    expect((await tc.revert(made.inverse)).ok).toBe(true); // and can be asked again
  });
});

describe('undoing in a field of the record, or where the space changed (#97)', () => {
  /** `mergeItems('a', 'b')` whose store write fails, after `meanwhile` changed the records. */
  const halfMerged = async (order: 'insertion' | 'sorted', meanwhile: (provider: ReturnType<typeof createInMemoryProvider<Item>>) => Promise<unknown>) => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A', tags: ['x', { odd: 1 }] }, { id: 'b', title: 'B', tags: ['y'] }]);
    const groups = interceptStore(createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('g', 'a'), edge('g', 'b')] }), async () => {
      await meanwhile(inner);
      throw new Error('disk full');
    });
    const tc = defineTaggedCollection<Item>({ provider: inner, spaces: { tags: { edges: { embedded: 'tags', order } }, groups: { edges: groups } }, retryDelayMs: 0 });
    await tc.load();
    const r = await tc.mergeItems('a', 'b');
    expect(r.ok).toBe(false);
    return { r, tags: async (id: string) => (await inner.getOne(id)).tags };
  };

  it.each(['insertion', 'sorted'] as const)('keeps the tag another writer gave the record (%s)', async (order) => {
    const survivor = ['a', 'b'];
    const { r, tags } = await halfMerged(order, async (inner) => {
      for (const id of survivor) {
        const now = await inner.getOne(id).catch(() => undefined);
        if (now) await inner.update(id, { tags: [...now.tags!, 'theirs'] });
      }
    });
    const all = [await tags('a'), await tags('b')];
    expect(all.flat().filter((g) => g === 'theirs').length).toBeGreaterThan(0);
    expect(all.map((own) => own!.filter((g) => g !== 'theirs'))).toEqual([['x', { odd: 1 }], ['y']]);
    expect(r.failed.every((f) => !f.inconsistent)).toBe(true);
  });

  it('puts the field back as it was when nobody else changed it', async () => {
    const { tags } = await halfMerged('insertion', async () => undefined);
    expect([await tags('a'), await tags('b')]).toEqual([['x', { odd: 1 }], ['y']]);
  });

  it('says so when the record cannot be read again', async () => {
    const { provider } = flakyProvider<Item>([{ id: 'a', title: 'A', tags: ['x'] }, { id: 'b', title: 'B', tags: ['y'] }]);
    let isDown = false;
    const groups = interceptStore(createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('g', 'a'), edge('g', 'b')] }), () => { isDown = true; throw new Error('disk full'); });
    const tc = defineTaggedCollection<Item>({
      provider: { ...provider, getOne: async (id) => { if (isDown) throw new Error('no network'); return provider.getOne(id); }, getList: async (q) => { if (isDown) throw new Error('no network'); return provider.getList(q); } },
      spaces: { tags: { edges: { embedded: 'tags' } }, groups: { edges: groups } },
      retryDelayMs: 0,
    });
    await tc.load();
    const r = await tc.mergeItems('a', 'b');
    expect(r.failed.some((f) => f.inconsistent && /record could not be restored \(no network\)/.test(f.reason))).toBe(true);
  });

  it('one membership that would now close a cycle does not stop the others', async () => {
    const { tc, first } = await halfDone({
      first: [edge('x', 'a'), edge('w', 'a'), edge('x', 'b')],
      second: [edge('y', 'a')],
      meanwhile: (store) => write(store, { added: [edge('a', 'x')] }),
    });
    const r = await tc.deleteItem('a');
    expect(r.failed).toEqual([expect.objectContaining({ id: 'a', inconsistent: true, reason: expect.stringMatching(/not put back in 'x'/) })]);
    expect(r.failed[0]!.reason).not.toMatch(/could not be restored/);
    expect([...(await first.load()).edges.keys()].sort()).toEqual(['a>x', 'w>a', 'x>b']);
  });

  it('a rank that somebody took meanwhile is given anew, and the group can still be ordered', async () => {
    const { tc, first } = await halfDone({
      ordered: true,
      first: [edge('x', 'a', { order: 'V' }), edge('x', 'b', { order: 'W' })],
      second: [edge('y', 'a')],
      meanwhile: (store) => write(store, { added: [edge('x', 'c', { order: 'V' })] }),
    });
    await tc.deleteItem('a');
    const now = [...edgesOf(await first.load(), N('x'))].sort((p, q) => compareOrder(p.order, q.order));
    expect(now.map((e) => e.child)).toEqual(['c', 'a', 'b']);
    expect(new Set(now.map((e) => e.order)).size).toBe(3);
  });

  it('a group node that lost its label is reported', async () => {
    const { tc, first } = await halfDone({
      first: [edge('x', 'a'), edge('x', 'b'), edge('a', 'c')],
      second: [edge('y', 'a')],
      meanwhile: async (store) => write(store, deleteNodeDelta(await store.load(), N('a'))),
      labels: { a: 'Label' },
    });
    const r = await tc.deleteItem('a');
    expect((await first.load()).edges.has(edgeId('x>a'))).toBe(true);
    expect(r.failed).toEqual([expect.objectContaining({ id: 'a', inconsistent: true, reason: expect.stringMatching(/deleted as a group.*no label/) })]);
  });

  it('a group renamed by id keeps what the undone write put there, and the item says so', async () => {
    const rename = async (store: GroupStore) => {
      const space = await store.load();
      const members = edgesOf(space, N('x'));
      await write(store, { ...deleteNodeDelta(space, N('x')), added: members.map((e) => edge('renamed', e.child)) });
    };
    const { tc, first } = await halfDone({ first: [edge('x', 'b')], second: [edge('y', 'c')], meanwhile: rename });
    const r = await tc.create({ id: 'e', title: 'New' }, { groups: { first: ['x'], second: ['y'] } });
    expect((await first.load()).edges.has(edgeId('renamed>e'))).toBe(true);
    expect(r.failed).toEqual([expect.objectContaining({ id: 'e', inconsistent: true, reason: expect.stringMatching(/still in 'renamed'/) })]);
  });

  it('merged: the survivor is said to be in a group renamed by id', async () => {
    const rename = async (store: GroupStore) => {
      const space = await store.load();
      await write(store, { ...deleteNodeDelta(space, N('x')), added: edgesOf(space, N('x')).map((e) => edge('renamed', e.child)) });
    };
    const { tc } = await halfDone({ first: [edge('x', 'a'), edge('x', 'c'), edge('w', 'b')], second: [edge('y', 'a')], meanwhile: rename });
    const r = await tc.mergeItems('a', 'b');
    expect(r.failed.some((f) => f.inconsistent && /'renamed'/.test(f.reason)), JSON.stringify(r.failed)).toBe(true);
  });
});

describe('the undo of any half-done create or delete, whatever another writer did', () => {
  it('leaves the store as if only the other writer had been there', async () => {
    // Every change they can make to a small space, on its own.
    const changes: Record<string, (store: GroupStore) => Promise<void>> = {
      nothing: async () => undefined,
      'untag b': (s) => write(s, { removed: [edgeId('x>b')] }),
      'tag c': (s) => write(s, { added: [edge('x', 'c')] }),
      'delete x': async (s) => write(s, deleteNodeDelta(await s.load(), N('x'))),
      'label x': (s) => write(s, { upsertNodes: [{ id: N('x'), label: 'L' }] }),
      'new group': (s) => write(s, { added: [edge('z', 'c')] }),
    };
    const shape = (space: Awaited<ReturnType<GroupStore['load']>>) => ({
      nodes: [...space.nodes.values()].map((n) => ({ ...n })).sort((p, q) => p.id.localeCompare(q.id)),
      edges: [...space.edges.values()].map((e) => `${e.parent}>${e.child}`).sort(),
    });
    for (const [name, change] of Object.entries(changes)) {
      for (const operation of ['create', 'deleteItem'] as const) {
        const first = [edge('x', 'a'), edge('x', 'b')];
        const { tc, first: store } = await halfDone({ first, second: [edge('y', 'a')], meanwhile: change });
        const r = operation === 'create' ? await tc.create({ id: 'e', title: 'New' }, { groups: { first: ['x'], second: ['y'] } }) : await tc.deleteItem('a');
        expect(r.ok).toBe(false);
        const alone = createMemoryGroupStore({ profile: 'polyhierarchy', edges: first });
        await change(alone);
        expect(shape(await store.load()), `${operation} / ${name}`).toEqual(shape(await alone.load()));
      }
    }
  });
});

describe('undoing a half-done operation: ranks, rules and groups that went (#97)', () => {
  const ranked = { ...PROFILES.polyhierarchy, name: 'ranked', ordered: true };
  /** Two spaces: the write to the second one fails, after `meanwhile` has changed the first. */
  const half = async ({ profile = 'polyhierarchy', nodes, first: firstEdges, second: secondEdges = [], meanwhile = async () => undefined }: { profile?: 'polyhierarchy' | typeof ranked; nodes?: EdgeDelta['addedNodes']; first: EdgeDelta['added']; second?: EdgeDelta['added']; meanwhile?: (store: GroupStore) => Promise<unknown> }) => {
    const first = createMemoryGroupStore({ profile });
    await write(first, { ...(nodes ? { addedNodes: nodes } : {}), added: firstEdges });
    const second = interceptStore(createMemoryGroupStore({ profile: 'polyhierarchy', edges: secondEdges }), async () => {
      await meanwhile(first);
      throw new Error('disk full');
    });
    const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: { first: { edges: first }, second: { edges: second } }, retryDelayMs: 0 });
    await tc.load();
    return { tc, first };
  };
  const elsewhere = async (store: GroupStore) => {
    const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: { first: { edges: store } } });
    await tc.load();
    return tc;
  };
  const members = async (store: GroupStore, group: string) => [...edgesOf(await store.load(), N(group))].sort((p, q) => compareOrder(p.order, q.order)).map((e) => ({ id: e.child as string, order: e.order }));
  const groupsIn = async (store: GroupStore, id: string) => [...(await store.load()).edges.values()].filter((e) => e.child === id).map((e) => e.parent as string).sort();

  it('a rank the write gave to a member that keeps it is not given twice', async () => {
    const { tc, first } = await half({
      profile: ranked,
      first: [edge('x', 'a', { order: 'V' }), edge('x', 'c')],
      second: [edge('y', 'a')],
      meanwhile: (s) => write(s, { added: [edge('x', 'd', { order: 'z' })] }),
    });
    expect((await tc.mergeItems('a', 'b')).ok).toBe(false);
    const now = await members(first, 'x');
    expect(now.map((m) => m.id)).toEqual(['a', 'c', 'd']); // `a` before `c`, as it was
    expect(new Set(now.map((m) => m.order)).size).toBe(3);
  });

  it('members that come back beside one with their rank keep their order', async () => {
    const [left, now] = [createMemoryGroupStore({ profile: ranked }), createMemoryGroupStore({ profile: ranked, edges: [edge('x', 'd', { order: 'V' }), edge('x', 'e', { order: 'W' })] })];
    const added = ['a', 'b', 'c'].map((id) => edge('x', id, { order: 'V' }));
    const { delta } = fitUndo({ added }, { left: await left.load(), now: await now.load(), gone: new Set() });
    await write(now, delta);
    expect((await members(now, 'x')).map((m) => m.id)).toEqual(['d', 'a', 'b', 'c', 'e']);
  });

  it('members that come back go before those that had no rank, though these keep the one they were given (#100)', async () => {
    const { tc, first } = await half({
      profile: ranked,
      first: [edge('x', 'm', { order: 'W' }), edge('x', 'a', { order: 'z' }), edge('x', 'c'), edge('x', 'e')],
      second: [edge('y', 'a')],
      meanwhile: (s) => write(s, { added: [edge('x', 'd', { order: 'zz' })] }),
    });
    expect((await tc.mergeItems('a', 'b')).ok).toBe(false);
    expect((await members(first, 'x')).map((m) => m.id)).toEqual(['m', 'a', 'c', 'e', 'd']);
  });

  /** What the undo makes of `x`, which another writer touched since: `added` comes back, and `kept` had no rank before the write. */
  const undone = async (added: ReturnType<typeof edge>[], kept: Record<string, string>, theirs: ReturnType<typeof edge>[]) => {
    const given = Object.entries(kept).map(([id, order]) => edge('x', id, { order }));
    const [left, now] = [given, [...given, ...theirs]].map((edges) => createMemoryGroupStore({ profile: ranked, edges }));
    const back = [...added, ...given.map(({ order: _, ...e }) => e)];
    const { delta } = fitUndo({ added: back, removed: given.map((e) => e.id) }, { left: await left!.load(), now: await now!.load(), gone: new Set() });
    await write(now!, delta);
    const all = await members(now!, 'x');
    expect(new Set(all.map((m) => m.order)).size).toBe(all.length);
    return all.map((m) => m.id);
  };

  it('several that come back keep their order, whichever comes first in the delta (#100)', async () => {
    const back = [edge('x', 'b', { order: 'z' }), edge('x', 'a', { order: 'k' }), edge('x', 'm', { order: '3' })];
    expect(await undone(back, { c: 'V', e: 'k' }, [edge('x', 'd', { order: 'zz' })])).toEqual(['m', 'a', 'b', 'c', 'e', 'd']);
  });

  it('a member without a rank that somebody moved to the front does not draw the others there (#100)', async () => {
    const [left, now] = ['V', '1'].map((order) => createMemoryGroupStore({ profile: ranked, edges: [edge('x', 'm', { order: '5' }), edge('x', 'c', { order })] }));
    const { delta } = fitUndo({ added: [edge('x', 'a', { order: 'k' }), edge('x', 'c')], removed: [edge('x', 'c').id] }, { left: await left!.load(), now: await now!.load(), gone: new Set() });
    await write(now!, delta);
    expect((await members(now!, 'x')).map((m) => m.id)).toEqual(['c', 'm', 'a']);
  });

  it('where no rank fits beside the member, the undo puts it as near as it can (#101)', async () => {
    expect(await undone([edge('x', 'a', { order: 'V' })], { c: 'V0' }, [edge('x', 'd', { order: 'V' })])).toEqual(['a', 'd', 'c']);
    expect(await undone([edge('x', 'a', { order: 'V' })], { c: '0' }, [edge('x', 'd', { order: 'k' })])).toEqual(['c', 'a', 'd']);
    expect(await undone([edge('x', 'a', { order: 'V' })], { c: 'A0' }, [edge('x', 'd', { order: 'A' })])).toEqual(['a', 'd', 'c']);
  });

  it('thousands of memberships of which one breaks a rule: the others come back (#100)', async () => {
    // `a` comes back into `status` while its member `c` is in `done`: what the rule names is `c`, so all are tried.
    const nodes = [{ id: N('status'), family: { maxPerItem: 1 } }];
    const edges = [edge('status', 'done'), edge('a', 'c')];
    const [left, now] = [createMemoryGroupStore({ profile: 'polyhierarchy' }), createMemoryGroupStore({ profile: 'polyhierarchy' })];
    await write(left, { addedNodes: [...nodes, { id: N('w') }], added: edges });
    await write(now, { addedNodes: [...nodes, { id: N('w') }], added: [...edges, edge('done', 'c')] });
    const ids = Array.from({ length: 4000 }, (_, i) => `i${i}`);
    const added = ids.map((id) => edge('w', id));
    added.splice(1234, 0, edge('status', 'a'));
    const { delta, leftOut } = fitUndo({ added }, { left: await left.load(), now: await now.load(), gone: new Set() });
    expect(delta.added!.map((e) => e.child)).toEqual(ids);
    expect(leftOut).toMatchObject([{ id: 'a', reason: expect.stringMatching(/not put back in 'status'/) }]);
  });

  it('a tie that was there before is given back as it was', async () => {
    const { tc, first } = await half({ profile: ranked, first: [edge('x', 'a', { order: 'V' }), edge('x', 'b', { order: 'V' })], second: [edge('y', 'a')] });
    await tc.deleteItem('a');
    expect((await members(first, 'x')).map((m) => m.order)).toEqual(['V', 'V']);
  });

  it.each([[['todo', 'w']], [['w', 'todo']]])('a family rule leaves out the membership that breaks it, and no other: %s', async (groups) => {
    const { tc, first } = await half({
      nodes: [{ id: N('status'), family: { maxPerItem: 1 } }],
      first: [edge('status', 'todo'), edge('status', 'done'), edge('done', 'c'), edge('todo', 'b'), edge('w', 'c'), ...groups.map((g) => edge(g, 'a'))],
      second: [edge('y', 'a')],
      meanwhile: (s) => write(s, { added: [edge('done', 'a')] }),
    });
    const r = await tc.deleteItem('a');
    expect(await groupsIn(first, 'a')).toEqual(['done', 'w']);
    expect(r.failed[0]!.reason).toMatch(/not put back in 'todo'/);
    expect(r.failed[0]!.reason).not.toMatch(/not put back in 'w'/);
  });

  it('a family rule broken by a member of the item, which is a group too, costs one membership', async () => {
    const { tc, first } = await half({
      nodes: [{ id: N('status'), family: { maxPerItem: 1 } }],
      first: [edge('status', 'a'), edge('w', 'a'), edge('w', 'b'), edge('a', 'c'), edge('status', 'done'), edge('done', 'd')],
      second: [edge('y', 'a')],
      meanwhile: (s) => write(s, { added: [edge('done', 'c')] }),
    });
    const r = await tc.deleteItem('a');
    expect(await groupsIn(first, 'a')).toContain('w');
    expect(await groupsIn(first, 'c')).toContain('done');
    expect([...(await groupsIn(first, 'a')), ...(await groupsIn(first, 'c'))]).toHaveLength(3);
    const reasons = r.failed.map((f) => f.reason).join();
    expect(reasons.match(/not put back in/g)).toHaveLength(1);
    expect(reasons).not.toMatch(/not put back in 'w'/);
  });

  it('a group merged into one that was there: the item says where it is now', async () => {
    const { tc, first } = await half({
      first: [edge('x', 'a'), edge('x', 'b'), edge('w', 'c')],
      second: [edge('y', 'a')],
      meanwhile: async (s) => { expect((await (await elsewhere(s)).mergeGroups('x', 'w')).ok).toBe(true); },
    });
    const r = await tc.mergeItems('a', 'd');
    expect(await groupsIn(first, 'd')).toEqual(['w']);
    expect(r.failed.find((f) => f.id === 'd')).toMatchObject({ inconsistent: true, reason: expect.stringMatching(/now in 'w'.*'x'.* is gone/) });
  });

  it('an item whose own group was merged into the one this write put it in is said to be out of both', async () => {
    const { tc, first } = await half({
      first: [edge('y', 'a'), edge('old', 'c'), edge('old', 'd')],
      second: [edge('q', 'a')],
      meanwhile: async (s) => { expect((await (await elsewhere(s)).mergeGroups('old', 'y')).ok).toBe(true); },
    });
    const r = await tc.mergeItems('a', 'd');
    expect(await groupsIn(first, 'd')).toEqual([]);
    expect(r.failed.find((f) => f.id === 'd')).toMatchObject({ inconsistent: true, reason: expect.stringMatching(/was in 'old'.*'y'/) });
  });

  type Edges = ReturnType<typeof edge>[];
  /** `mergeItems('a', 'd')` undone, after they merged `old` into `y`, or deleted it: what is said of `old`. */
  const saidOfOld = async (first: Edges, how: 'merge' | 'delete' | ((other: Awaited<ReturnType<typeof elsewhere>>) => Promise<{ ok: boolean }>), profile: 'polyhierarchy' | typeof ranked = 'polyhierarchy') => {
    const { tc, first: store } = await half({ profile, first, second: [edge('q', 'a')], meanwhile: async (s) => {
      const other = await elsewhere(s);
      expect((await (typeof how === 'function' ? how(other) : how === 'merge' ? other.mergeGroups('old', 'y') : other.deleteGroup('old'))).ok).toBe(true);
    } });
    const r = await tc.mergeItems('a', 'd');
    expect(r.ok).toBe(false);
    return { said: r.failed.filter((f) => /was in 'old'/.test(f.reason)).map((f) => f.id), d: await groupsIn(store, 'd') };
  };

  it('nor is one that only this write had put in that group', async () => {
    for (const how of ['merge', 'delete'] as const) {
      expect(await saidOfOld([edge('y', 'a'), edge('old', 'a'), edge('old', 'c')], how)).toEqual({ said: [], d: [] });
    }
  });

  it('nor a member that was given a rank, and stays where it is', async () => {
    const both = ['y', 'old'].flatMap((g) => ['b', 'c'].map((id) => edge(g, id)));
    expect((await saidOfOld([edge('y', 'a'), edge('old', 'a'), ...both], 'delete', ranked)).said).toEqual([]);
  });

  it('a member of both groups says nothing of a merge; the only member is said, for it cannot be told', async () => {
    const own = [edge('y', 'a'), edge('old', 'd')];
    expect((await saidOfOld([...own, edge('old', 'c'), edge('old', 'b'), edge('y', 'b')], 'delete')).said).toEqual([]);
    expect((await saidOfOld([...own, edge('old', 'c'), edge('old', 'b'), edge('y', 'b')], 'merge')).said).toEqual(['d']);
    expect((await saidOfOld(own, 'delete')).said).toEqual(['d']);
  });

  it('nor the only member of a group that was renamed, or merged into a third one', async () => {
    const own = [edge('y', 'a'), edge('old', 'd'), edge('z', 'c')];
    expect(await saidOfOld(own, (other) => other.renameGroup('old', 'new', { by: 'id' }))).toEqual({ said: [], d: ['new'] });
    expect(await saidOfOld(own, (other) => other.mergeGroups('old', 'z'))).toEqual({ said: [], d: ['z'] });
  });

  it('merged into this one, and the item given another group as well: said', async () => {
    const own = [edge('y', 'a'), edge('old', 'd'), edge('old', 'c')];
    expect((await saidOfOld(own, async (other) => { await other.mergeGroups('old', 'y'); return other.tag(['d'], 'z'); })).said).toEqual(['d']);
  });

  it('nor one that they took out of it themselves', async () => {
    const own = [edge('y', 'a'), edge('old', 'd'), edge('old', 'c')];
    expect((await saidOfOld(own, async (other) => { await other.mergeGroups('old', 'y'); return other.untag(['d'], 'y'); })).said).toEqual([]);
  });

  it('is said once for each group, also for an item in thousands of them', () => {
    const [mine, own] = ['y', 'old'].map((g) => Array.from({ length: 2000 }, (_, i) => edge(`${g}${i}`, 'd')));
    const left = createGroupSpace({ profile: 'polyhierarchy', edges: [...mine!, ...own!] });
    const now = createGroupSpace({ profile: 'polyhierarchy', edges: mine! });
    const started = performance.now();
    const said = fitUndo({ removed: mine!.map((e) => e.id) }, { left, now, gone: new Set() }).leftOut;
    expect(said).toHaveLength(2000);
    expect(performance.now() - started).toBeLessThan(2000); // four million entries before
  });

  it('of two groups that are gone, one new one explains one: both are said', () => {
    const was = [edge('y', 'd'), edge('old', 'd'), edge('older', 'd')];
    const [left, now] = [was, [was[0]!, edge('new', 'd')]].map((edges) => createGroupSpace({ profile: 'polyhierarchy', edges }));
    const { leftOut } = fitUndo({ removed: [was[0]!.id] }, { left: left!, now: now!, gone: new Set() });
    expect(leftOut.map((l) => /it was in '(\w+)'/.exec(l.reason)?.[1]).sort()).toEqual(['old', 'older']);
  });

  it('merged into the second of the groups this write gave it', () => {
    const mine = [edge('y1', 'd'), edge('y2', 'd')];
    const left = createGroupSpace({ profile: 'polyhierarchy', edges: [...mine, edge('old', 'd'), edge('old', 'c')] });
    const now = createGroupSpace({ profile: 'polyhierarchy', edges: [...mine, edge('y2', 'c')] });
    const { leftOut } = fitUndo({ removed: mine.map((e) => e.id) }, { left, now, gone: new Set() });
    expect(leftOut.map((l) => l.reason)).toEqual([expect.stringMatching(/it was in 'old'.*merged into 'y2'/)]);
  });

  it('also where this write gave it a rank in its own group', () => {
    const was = [edge('y', 'd'), edge('old', 'd', { order: 'V' })];
    const left = createGroupSpace({ profile: 'polyhierarchy', edges: was });
    const now = createGroupSpace({ profile: 'polyhierarchy', edges: [was[0]!] });
    const { leftOut } = fitUndo({ removed: was.map((e) => e.id), added: [edge('old', 'd')] }, { left, now, gone: new Set() });
    expect(leftOut.filter((l) => /it was in 'old'/.test(l.reason))).toHaveLength(1);
  });

  it('an item whose own group was deleted, not merged, is no trouble', async () => {
    const { tc, first } = await half({
      first: [edge('y', 'a'), edge('old', 'c'), edge('old', 'd')],
      second: [edge('q', 'a')],
      meanwhile: async (s) => { expect((await (await elsewhere(s)).deleteGroup('old')).ok).toBe(true); },
    });
    const r = await tc.mergeItems('a', 'd');
    expect(await groupsIn(first, 'd')).toEqual([]);
    expect(r.failed.some((f) => f.inconsistent)).toBe(false);
  });

  it('a create whose group was renamed says so once', async () => {
    const { tc } = await half({
      first: [edge('x', 'b')],
      second: [edge('y', 'c')],
      meanwhile: async (s) => { expect((await (await elsewhere(s)).renameGroup('x', 'renamed', { by: 'id' })).ok).toBe(true); },
    });
    const r = await tc.create({ id: 'e', title: 'New' }, { groups: { first: ['x'], second: ['y'] } });
    expect(r.failed[0]!.reason.match(/in 'renamed'/g)).toHaveLength(1);
  });
});
