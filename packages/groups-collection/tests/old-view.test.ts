/**
 * Two tabs over one store, both loaded; the other one writes, and then this one acts on what it saw
 * before (#107). Its answer is true of the store as it is now, not of its old view.
 */

import { describe, expect, it } from 'vitest';
import { createMemoryGroupStore, edgeId, EXCLUSIVE, makeEdge, nodeId, PROFILES, type Edge, type GroupStore, type Node } from '@zodal/groups-core';
import { createInMemoryProvider } from '@zodal/store';
import { defineTaggedCollection, type TaggedCollection } from '../src/index.js';
import { groupsOf, items, type Item } from './helpers.js';

const N = nodeId;
const edge = (parent: string, child: string, more: Partial<Edge> = {}) => makeEdge(N(parent), N(child), { id: edgeId(`${parent}>${child}`), ...more });
const members = async (store: GroupStore) => [...(await store.load()).edges.values()].map((e) => `${e.parent}>${e.child}`).sort();

/** One store, and two tabs that have loaded it. `reads` counts how often `one` reads the store after that. */
const setup = async (edges: Edge[], { nodes = [], ordered = false }: { nodes?: Node[]; ordered?: boolean } = {}) => {
  const store = createMemoryGroupStore({ profile: ordered ? { ...PROFILES.polyhierarchy, name: 'ranked', ordered: true } : 'polyhierarchy' });
  const seeded = await store.apply({ addedNodes: nodes, added: edges });
  if (!seeded.ok) throw new Error(seeded.violations[0]!.message);
  const provider = createInMemoryProvider<Item>(items());
  const count = { reads: 0 };
  const counted: GroupStore = {
    profile: store.profile,
    load: () => { count.reads += 1; return store.load(); },
    loadVersioned: () => { count.reads += 1; return store.loadVersioned!(); },
    apply: (...args) => store.apply(...args),
    getCapabilities: () => store.getCapabilities(),
  };
  const [one, two] = [counted, store].map((s) => defineTaggedCollection<Item>({ provider, spaces: { g: { edges: s } }, retryDelayMs: 0 })) as [TaggedCollection<Item>, TaggedCollection<Item>];
  await one.load();
  await two.load();
  count.reads = 0;
  return { store, one, two, count };
};

describe('nothing to do in the old view, but there is in the store', () => {
  it('untag: they tagged it', async () => {
    const { store, one, two } = await setup([edge('secret', 'b')]);
    await two.tag(['a'], 'secret');
    expect(await one.untag(['a'], 'secret')).toMatchObject({ ok: true, succeeded: ['a'] });
    expect(await members(store)).toEqual(['secret>b']);
  });

  it('tag: they untagged it', async () => {
    const { store, one, two } = await setup([edge('x', 'a'), edge('x', 'b')]);
    await two.untag(['a'], 'x');
    expect(await one.tag(['a'], 'x')).toMatchObject({ ok: true, succeeded: ['a'] });
    expect(await members(store)).toEqual(['x>a', 'x>b']);
  });

  it('renameGroup to the label it had: they gave it another', async () => {
    const { store, one, two } = await setup([edge('x', 'a')], { nodes: [{ id: N('x'), label: 'Old' }] });
    await two.renameGroup('x', 'Theirs');
    const r = await one.renameGroup('x', 'Old');
    expect(r).toMatchObject({ ok: true, succeeded: ['x'] });
    expect((await store.load()).nodes.get(N('x'))!.label).toBe('Old');
    await one.revert(r.inverse);
    expect((await store.load()).nodes.get(N('x'))!.label).toBe('Theirs');
  });

  it('setRule to none: they gave it one', async () => {
    const { store, one, two } = await setup([edge('x', 'a')]);
    await two.setRule('x', { field: 'title', operator: 'eq', value: 'Beta' });
    expect((await one.setRule('x', null)).ok).toBe(true);
    expect((await store.load()).nodes.get(N('x'))!.rule).toBeUndefined();
  });

  it('revert of an untag, done already by a later tag: they untagged it again', async () => {
    const { store, one, two } = await setup([edge('x', 'a'), edge('x', 'b')]);
    const untagged = await one.untag(['a'], 'x');
    await one.tag(['a'], 'x');
    await two.load();
    await two.untag(['a'], 'x');
    expect(await one.revert(untagged.inverse)).toMatchObject({ ok: true, succeeded: ['a'] });
    expect(await members(store)).toEqual(['x>a', 'x>b']);
  });

  it('costs one read of the store, and none where there is something to write or no item', async () => {
    const { one, count } = await setup([edge('x', 'a')], { nodes: [{ id: N('x'), label: 'X' }] });
    const readsOf = async (f: () => Promise<{ ok: boolean }>) => { count.reads = 0; expect((await f()).ok).toBe(true); return count.reads; };
    expect(await readsOf(() => one.tag(['a'], 'x'))).toBe(1);
    expect(await readsOf(() => one.renameGroup('x', 'X'))).toBe(1);
    expect(await readsOf(() => one.tag(['a', 'b'], 'x'))).toBe(0);
    expect(await readsOf(() => one.tag([], 'x'))).toBe(0);
  });

  it('a first operation reads the store once, though it has nothing to do', async () => {
    let reads = 0;
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'a')] });
    const counted: GroupStore = { profile: store.profile, load: () => { reads += 1; return store.load(); }, apply: (...args) => store.apply(...args), getCapabilities: () => store.getCapabilities() };
    const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: { g: { edges: counted } } });
    expect((await tc.tag(['a'], 'x')).ok).toBe(true);
    expect(reads).toBe(1);
  });
});

describe('renameGroup by id to one they have made since', () => {
  const nodes: Node[] = [{ id: N('old'), label: 'Old', payload: { colour: 'red' }, family: EXCLUSIVE }];

  it('is refused, and neither group is touched', async () => {
    const { store, one } = await setup([edge('old', 'a'), edge('old', 'b')], { nodes });
    await store.apply({ addedNodes: [{ id: N('new'), label: 'Theirs' }], added: [edge('new', 'c')] });
    const r = await one.renameGroup('old', 'new', { by: 'id' });
    expect(r.ok).toBe(false);
    expect(r.failed).toEqual([{ id: 'old', code: 'groupExists', reason: expect.stringMatching(/^'new' already exists.*mergeGroups\('old', 'new'\)/) }]);
    expect(await members(store)).toEqual(['new>c', 'old>a', 'old>b']);
    const now = await store.load();
    expect([now.nodes.get(N('old')), now.nodes.get(N('new'))]).toEqual([nodes[0], { id: 'new', label: 'Theirs' }]);
  });

  it('beside another change it goes through', async () => {
    const { store, one, two } = await setup([edge('old', 'a')], { nodes });
    await two.tag(['b'], 'old');
    expect((await one.renameGroup('old', 'new', { by: 'id' })).ok).toBe(true);
    expect(await members(store)).toEqual(['new>a', 'new>b']);
    expect((await store.load()).nodes.get(N('new'))).toEqual({ ...nodes[0], id: 'new' });
  });

  it('in a field of the records too', async () => {
    const provider = createInMemoryProvider<Item>([{ id: 'a', title: 'a', tags: ['old'] }, { id: 'b', title: 'b', tags: ['old'] }]);
    const tc = defineTaggedCollection<Item>({ provider, spaces: { tags: { edges: { embedded: 'tags' } } } });
    await tc.load();
    await provider.update('b', { tags: ['old', 'new'] });
    const r = await tc.renameGroup('old', 'new');
    expect(new Set(r.failed.map((f) => f.code))).toEqual(new Set(['groupExists']));
    expect((await provider.getList({})).data.map((x) => x.tags)).toEqual([['old'], ['old', 'new']]);
  });
});

describe('something they deleted since: not found, as with a fresh view', () => {
  const cases: Record<string, (tc: TaggedCollection<Item>) => ReturnType<TaggedCollection<Item>['tag']>> = {
    'renameGroup by label': (tc) => tc.renameGroup('x', 'New'),
    'renameGroup by id': (tc) => tc.renameGroup('x', 'new', { by: 'id' }),
    mergeGroups: (tc) => tc.mergeGroups('x', 'y'),
    deleteGroup: (tc) => tc.deleteGroup('x'),
  };
  it.each(Object.entries(cases))('%s', async (_, act) => {
    const { store, one, two } = await setup([edge('x', 'a'), edge('y', 'b')]);
    await two.deleteGroup('x');
    const r = await act(one);
    expect(r).toMatchObject({ ok: false, succeeded: [], failed: [{ id: 'x', code: 'notFound', reason: "No group 'x' in space 'g'." }] });
    expect(await members(store)).toEqual(['y>b']);
  });

  it('moveInGroup', async () => {
    const { one, two } = await setup([edge('x', 'a', { order: 'V' }), edge('x', 'b', { order: 'W' })], { ordered: true });
    await two.untag(['a'], 'x');
    expect(await one.moveInGroup('a', 'x', { after: 'b' })).toMatchObject({ ok: false, failed: [{ id: 'a', code: 'notFound', reason: "'a' is not in 'x'." }] });
  });
});

describe('something they made since: found', () => {
  const cases: Record<string, readonly [(tc: TaggedCollection<Item>) => ReturnType<TaggedCollection<Item>['tag']>, string[]]> = {
    'renameGroup by id': [(tc) => tc.renameGroup('x', 'new', { by: 'id' }), ['new>a', 'y>b']],
    mergeGroups: [(tc) => tc.mergeGroups('x', 'y'), ['y>a', 'y>b']],
    deleteGroup: [(tc) => tc.deleteGroup('x'), ['y>b']],
  };
  it.each(Object.entries(cases))('%s', async (_, [act, expected]) => {
    const { store, one, two } = await setup([edge('y', 'b')]);
    await two.tag(['a'], 'x');
    expect((await act(one)).failed).toEqual([]);
    expect(await members(store)).toEqual(expected);
    expect(groupsOf(one, 'b')).toEqual(['y']);
  });

  it('moveInGroup, and a position beside a member', async () => {
    const { store, one, two } = await setup([edge('x', 'a', { order: 'V' })], { ordered: true });
    await two.tag(['b', 'c'], 'x');
    expect((await one.moveInGroup('c', 'x', { before: 'a' })).failed).toEqual([]);
    await two.load();
    await two.tag(['d'], 'x');
    expect((await one.tag(['e2'], 'x', { position: { before: 'd' } })).failed.map((f) => f.code)).toEqual(['notFound']); // the record, not the anchor
    const now = [...(await store.load()).edges.values()].sort((p, q) => (p.order! < q.order! ? -1 : 1));
    expect(now.map((e) => e.child)).toEqual(['c', 'a', 'b', 'd']);
  });
});
