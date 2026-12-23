/**
 * Another writer changes a store while an operation runs (#93, #94): a deleted record leaves no
 * membership behind, and undoing a half-done operation takes back nothing of theirs.
 */

import { describe, expect, it } from 'vitest';
import { createMemoryGroupStore, deleteNodeDelta, edgeId, edgesOf, makeEdge, nodeId, PROFILES, type EdgeDelta, type GroupStore } from '@zodal/groups-core';
import { createInMemoryProvider } from '@zodal/store';
import { defineTaggedCollection } from '../src/index.js';
import { groupsOf, interceptStore, items, type Item } from './helpers.js';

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

  it('an operation that deletes no record reads the store no more than before', async () => {
    let loads = 0;
    const store = onLoad(createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'a')] }), () => { loads += 1; });
    const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: { groups: { edges: store } } });
    await tc.load();
    const before = loads;
    expect(before).toBeGreaterThan(0);
    expect((await tc.tag(['a'], 'x')).ok).toBe(true);
    expect(loads).toBe(before);
    expect((await tc.deleteItem('b')).ok).toBe(true); // in no group: that is asked of the store, once
    expect(loads).toBe(before + 1);
  });
});

/** Two stores: the write to the second fails, right after `meanwhile` changed the first. */
const halfDone = async (options: { ordered?: boolean; first: ReturnType<typeof edge>[]; second?: ReturnType<typeof edge>[]; meanwhile: (first: GroupStore) => Promise<unknown> }) => {
  const profile = options.ordered ? { ...PROFILES.polyhierarchy, name: 'ranked', ordered: true } : 'polyhierarchy';
  const first = createMemoryGroupStore({ profile, edges: options.first });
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
