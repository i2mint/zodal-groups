/**
 * Another writer changes or deletes a record while an operation deletes one (#107): of two merges that
 * cross, no record is lost; and a delete that is undone gives back the record as they left it.
 */

import { describe, expect, it } from 'vitest';
import { createMemoryGroupStore, edgeId, makeEdge, nodeId, type GroupStore } from '@zodal/groups-core';
import { createInMemoryProvider, type DataProvider } from '@zodal/store';
import { defineTaggedCollection } from '../src/index.js';
import { interceptStore, type Item } from './helpers.js';

const edge = (parent: string, child: string) => makeEdge(nodeId(parent), nodeId(child), { id: edgeId(`${parent}>${child}`) });
const records = (): Item[] => ['a', 'b', 'c', 'd'].map((id) => ({ id, title: id }));
const members = async (store: GroupStore) => [...(await store.load()).edges.values()].map((e) => `${e.parent}>${e.child}`).sort();
const idsIn = async (provider: DataProvider<Item>) => (await provider.getList({})).data.map((r) => r.id).sort();
const failing = (edges: ReturnType<typeof edge>[], then: () => Promise<unknown> | undefined = () => undefined) =>
  interceptStore(createMemoryGroupStore({ edges }), async () => { await then(); throw new Error('disk full'); });

/** `provider`, with `f` run before each delete. */
const beforeDelete = (provider: DataProvider<Item>, f: (id: string) => Promise<unknown>): DataProvider<Item> => ({ ...provider, delete: async (id) => { await f(id); return provider.delete(id); } });
/** `provider`, with `f` run after each delete. */
const afterDelete = (provider: DataProvider<Item>, f: (id: string) => Promise<unknown>): DataProvider<Item> => ({ ...provider, delete: async (id) => { await provider.delete(id); await f(id); } });

const signal = () => {
  let give!: () => void;
  const given = new Promise<void>((resolve) => { give = resolve; });
  return { give, given };
};
/** Resolves for everyone once `n` have come. */
const meeting = (n: number) => {
  const all = signal();
  return () => { if (--n === 0) all.give(); return all.given; };
};

describe('two merges that cross', () => {
  const tab = (provider: DataProvider<Item>, store: GroupStore) => defineTaggedCollection<Item>({ provider, spaces: { g: { edges: store } }, retryDelayMs: 0 });
  const tags = (provider: DataProvider<Item>) => defineTaggedCollection<Item>({ provider, spaces: { tags: { edges: { embedded: 'tags' } } } });

  it('a into b, and b into a, at the same moment: neither record is lost', async () => {
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'a'), edge('y', 'b')] });
    const inner = createInMemoryProvider<Item>(records());
    const met = meeting(2);
    const provider = afterDelete(inner, met);
    const [one, two] = [tab(provider, store), tab(provider, store)];
    await Promise.all([one.load(), two.load()]);
    const [p, q] = await Promise.all([one.mergeItems('a', 'b'), two.mergeItems('b', 'a')]);
    expect(await idsIn(inner)).toEqual(['a', 'b', 'c', 'd']);
    expect(await members(store)).toEqual(['x>a', 'y>b']);
    for (const r of [p, q]) {
      expect(r.succeeded).toEqual([]);
      expect(r.failed.map((f) => f.code)).toEqual(['conflict', 'conflict']);
      expect(r.failed.some((f) => f.inconsistent)).toBe(false);
    }
  });

  it('the same with records that have no group at all', async () => {
    const inner = createInMemoryProvider<Item>(records());
    const provider = afterDelete(inner, meeting(2));
    const [p, q] = await Promise.all([tags(provider).mergeItems('a', 'b'), tags(provider).mergeItems('b', 'a')]);
    expect(await idsIn(inner)).toEqual(['a', 'b', 'c', 'd']);
    expect([p, q].map((r) => r.failed.map((f) => f.code))).toEqual([['conflict', 'conflict'], ['conflict', 'conflict']]);
  });

  it('the one that stays was put back by them without the tag it was given: refused, and the tag is not lost', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'a', tags: ['x'] }, { id: 'b', title: 'b' }]);
    const older = await inner.getOne('b');
    // Their undo, of a merge of `b` that began before the tag came.
    const provider = afterDelete(inner, async () => { await inner.delete('b'); await inner.create(older); });
    const r = await tags(provider).mergeItems('a', 'b');
    expect(r.failed.map((f) => [f.id, f.code, f.inconsistent])).toEqual([['a', 'conflict', undefined], ['b', 'conflict', undefined]]);
    expect((await inner.getOne('a')).tags).toEqual(['x']);
  });

  it('the second one comes to its delete after the first has ended: the first holds, the second fails', async () => {
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'a'), edge('y', 'b')] });
    const inner = createInMemoryProvider<Item>(records());
    const one = tab(inner, store);
    const first: unknown[] = [];
    const two = tab(beforeDelete(inner, async () => first.push((await one.mergeItems('a', 'b')).ok)), store);
    await Promise.all([one.load(), two.load()]);
    const r = await two.mergeItems('b', 'a');
    expect(first).toEqual([true]);
    expect(r.failed.map((f) => [f.id, f.code])).toEqual([['b', 'conflict'], ['a', 'conflict']]);
    expect(await idsIn(inner)).toEqual(['b', 'c', 'd']);
    expect(await members(store)).toEqual(['x>b', 'y>b']);
  });

  it('tags on the records: the one that stays has those of both', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'a', tags: ['x'] }, { id: 'b', title: 'b', tags: ['y'] }]);
    const one = tags(inner);
    let isFirst = true;
    // The other merge runs whole, right before this one starts to write.
    const provider: DataProvider<Item> = { ...inner, update: async (id, patch) => { if (isFirst) { isFirst = false; expect((await one.mergeItems('a', 'b')).ok).toBe(true); } return inner.update(id, patch); } };
    const r = await tags(provider).mergeItems('b', 'a');
    expect(r.ok).toBe(false);
    const { data } = await inner.getList({});
    expect(data.map((x) => [x.id, [...x.tags!].sort()])).toEqual([['b', ['x', 'y']]]);
  });

  it('a chain, c into d while d goes into b: c is not lost in d', async () => {
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'c'), edge('y', 'd')] });
    const inner = createInMemoryProvider<Item>(records());
    const two = tab(inner, store);
    const one = tab(inner, interceptStore(store, (call, ...args) => (call === 1 ? two.mergeItems('d', 'b').then((r) => { expect(r.ok).toBe(true); return store.apply(...args); }) : undefined)));
    await Promise.all([one.load(), two.load()]);
    const r = await one.mergeItems('c', 'd');
    expect(r.failed.map((f) => [f.id, f.code, f.inconsistent])).toEqual([['c', 'conflict', undefined], ['d', 'conflict', undefined]]);
    expect(await idsIn(inner)).toEqual(['a', 'b', 'c']);
    expect(await members(store)).toEqual(['x>c', 'y>b']);
  });

  it('a into b, and then b into c while the first ends: both stand, and c has the groups of all', async () => {
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'a'), edge('y', 'b')] });
    const inner = createInMemoryProvider<Item>(records());
    const two = tab(inner, store);
    const one = tab(inner, interceptStore(store, (call, ...args) => (call === 1 ? store.apply(...args).then(async (written) => { expect((await two.mergeItems('b', 'c')).ok).toBe(true); return written; }) : undefined)));
    await one.load();
    expect((await one.mergeItems('a', 'b')).failed).toEqual([]);
    expect(await idsIn(inner)).toEqual(['c', 'd']);
    expect(await members(store)).toEqual(['x>c', 'y>c']);
  });

  it('b into c is half done when the first one looks: undone, and it says that something is left over', async () => {
    const [g, h] = [createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'a')] }), createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('y', 'a')] })];
    const inner = createInMemoryProvider<Item>(records());
    const spaces = (second: GroupStore) => ({ g: { edges: g }, h: { edges: second } });
    const [half, looked] = [signal(), signal()];
    // Theirs has written to `g`, and waits with `h` until the first one has ended.
    const two = defineTaggedCollection<Item>({ provider: inner, spaces: spaces(interceptStore(h, (_, ...args) => { half.give(); return looked.given.then(() => h.apply(...args)); })), retryDelayMs: 0 });
    let theirs: ReturnType<typeof two.mergeItems> | undefined;
    const one = defineTaggedCollection<Item>({ provider: inner, spaces: spaces(interceptStore(h, (call, ...args) => (call === 1 ? h.apply(...args).then(async (written) => { theirs = two.mergeItems('b', 'c'); await half.given; return written; }) : undefined))), retryDelayMs: 0 });
    const r = await one.mergeItems('a', 'b');
    looked.give();
    await theirs;
    expect(r.failed.map((f) => [f.code, f.inconsistent])).toEqual([['conflict', true], ['conflict', true]]);
    expect(await idsIn(inner)).toEqual(['a', 'c', 'd']);
  });

  it.each([['renamed', true], ['taken out', false]])('a tag that they have %s in the one that stays: undone, and said when theirs may be left over', async (_, isRenamed) => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'a', tags: ['x'] }, { id: 'b', title: 'b', tags: ['z'] }]);
    const two = tags(inner);
    const provider = afterDelete(inner, async () => { expect((await (isRenamed ? two.renameGroup('x', 'n') : two.untag(['b'], 'x'))).ok).toBe(true); });
    const r = await tags(provider).mergeItems('a', 'b');
    expect(r.failed.map((f) => f.code)).toEqual(['conflict', 'conflict']);
    expect(r.failed.some((f) => f.inconsistent)).toBe(isRenamed);
    if (isRenamed) expect(r.failed.map((f) => f.reason).join()).toMatch(/'x'.*'n'/);
    expect((await inner.getList({})).data.map((x) => [x.id, x.tags])).toEqual(expect.arrayContaining([['a', ['x']], ['b', isRenamed ? ['z', 'n'] : ['z']]]));
  });

  it('the store cannot be read when the first one looks: undone, and it says that it could not be', async () => {
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'a')] });
    const inner = createInMemoryProvider<Item>(records());
    let isDown = false;
    const down: GroupStore = {
      profile: store.profile,
      load: async () => { if (isDown) throw new Error('offline'); return store.load(); },
      getCapabilities: () => store.getCapabilities(),
      apply: async (...args) => { if (isDown) throw new Error('offline'); const written = await store.apply(...args); await inner.delete('b'); isDown = true; return written; },
    };
    const r = await tab(inner, down).mergeItems('a', 'b');
    expect(r.failed.map((f) => [f.code, f.inconsistent])).toEqual([['conflict', true], ['conflict', true]]);
    expect(await idsIn(inner)).toEqual(['a', 'c', 'd']);
  });

  it('two into the same one, of which the other loses a tag of this one: said, for its undo takes out one they rely on', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'a', tags: ['x', 'y'] }, { id: 'b', title: 'b' }]);
    // Theirs, of a record with `x`, was written over ours.
    const provider = afterDelete(inner, () => inner.update('b', { tags: ['x'] }));
    const r = await tags(provider).mergeItems('a', 'b');
    expect(r.failed.map((f) => f.code)).toEqual(['conflict', 'conflict']);
    expect(r.failed.map((f) => (f.inconsistent ? f.reason : '')).join()).toMatch(/'y'.*'x'/);
  });

  it('a redo of a merge that moved no group: the one that stays has to be there still', async () => {
    const inner = createInMemoryProvider<Item>(records());
    const tc = tags(inner);
    const undone = await tc.revert((await tc.mergeItems('a', 'b')).inverse);
    expect(undone.failed).toEqual([]);
    const redone = await tc.revert(undone.inverse);
    expect(redone.failed).toEqual([]);
    const again = await tc.revert(redone.inverse);
    await inner.delete('b');
    expect((await tc.revert(again.inverse)).failed.map((f) => [f.id, f.code])).toEqual([['b', 'notFound'], ['a', 'notFound']]);
    expect(await idsIn(inner)).toEqual(['a', 'c', 'd']);
  });

  it('its undo gives the record back, though the one that stayed was deleted since', async () => {
    const inner = createInMemoryProvider<Item>(records());
    const tc = tags(inner);
    const merged = await tc.mergeItems('a', 'b');
    await tc.deleteItem('b');
    expect((await tc.revert(merged.inverse)).failed).toEqual([]);
    expect(await idsIn(inner)).toEqual(['a', 'c', 'd']);
  });

  it.each([['chained, and theirs has nothing to write', 'b'], ['deleted', undefined]])('the one that stays goes after the first look (%s): seen at the end', async (_, into) => {
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'c'), edge('z', 'a')] });
    const inner = createInMemoryProvider<Item>(records());
    const two = tab(inner, store);
    const one = tab(inner, interceptStore(store, (call, ...args) => (call === 1 ? (into ? two.mergeItems('d', into) : two.deleteItem('d')).then((r) => { expect(r.ok).toBe(true); return store.apply(...args); }) : undefined)));
    await Promise.all([one.load(), two.load()]);
    const before = await store.load();
    const r = await one.mergeItems('c', 'd');
    expect(r.failed.map((f) => [f.id, f.code, f.inconsistent])).toEqual([['c', 'conflict', undefined], ['d', 'conflict', undefined]]);
    expect(await idsIn(inner)).toEqual(['a', 'b', 'c']);
    const now = await store.load();
    expect([[...now.nodes.keys()].sort(), await members(store)]).toEqual([[...before.nodes.keys()].sort(), ['x>c', 'z>a']]);
  });

  it('the same merge in two tabs: the one that stays keeps the tags of the other', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'a', tags: ['x'] }, { id: 'b', title: 'b', tags: ['y'] }]);
    const two = tags(inner);
    const theirs: boolean[] = [];
    const provider: DataProvider<Item> = { ...inner, update: async (id, patch) => { if (!theirs.length) theirs.push((await two.mergeItems('a', 'b')).ok); return inner.update(id, patch); } };
    const r = await tags(provider).mergeItems('a', 'b');
    expect(theirs).toEqual([true]);
    expect(r.failed.map((f) => [f.id, f.code, f.inconsistent])).toEqual([['a', 'notFound', true], ['b', 'notFound', true]]);
    expect(r.failed[0]!.reason).toMatch(/'b' keeps the groups/);
    expect((await inner.getList({})).data).toEqual([{ id: 'b', title: 'b', tags: ['y', 'x'] }]);
  });

  it('the other one is deleted meanwhile, and no field was written: not found, and nothing is left over', async () => {
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'a')] });
    const inner = createInMemoryProvider<Item>(records());
    const two = tab(inner, store);
    let reads = 0;
    const provider: DataProvider<Item> = { ...inner, getOne: async (id) => { if (id === 'a' && ++reads === 2) await two.deleteItem('a'); return inner.getOne(id); } };
    const r = await tab(provider, store).mergeItems('a', 'b');
    expect(r.failed.map((f) => [f.id, f.code, f.inconsistent])).toEqual([['a', 'notFound', undefined], ['b', 'notFound', undefined]]);
    expect(await members(store)).toEqual([]);
  });

  it('the one that stays cannot be read after the delete: the merge goes on', async () => {
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', edges: [edge('x', 'a')] });
    const inner = createInMemoryProvider<Item>(records());
    let isDown = false;
    const down = <R>(f: () => Promise<R>) => (isDown ? Promise.reject(new Error('no network')) : f());
    const provider: DataProvider<Item> = { ...afterDelete(inner, async () => { isDown = true; }), getOne: (id) => down(() => inner.getOne(id)), getList: (q) => down(() => inner.getList(q)) };
    expect((await tab(provider, store).mergeItems('a', 'b')).failed).toEqual([]);
    expect(await members(store)).toEqual(['x>b']);
  });
});

describe('a record changed right before it is deleted', () => {
  it('a delete that is undone gives it back with their edit', async () => {
    const inner = createInMemoryProvider<Item>(records());
    const first = createMemoryGroupStore({ profile: 'polyhierarchy' });
    let isArmed = false;
    // An item in no group: the store is read again before the record is deleted, and that takes a while.
    const slow: GroupStore = { profile: first.profile, getCapabilities: () => first.getCapabilities(), apply: (...args) => first.apply(...args), load: async () => { if (isArmed) { isArmed = false; await inner.update('a', { title: 'Theirs' }); } return first.load(); } };
    const tc = defineTaggedCollection<Item>({ provider: inner, spaces: { first: { edges: slow }, second: { edges: failing([edge('q', 'a')]) } }, retryDelayMs: 0 });
    await tc.load();
    isArmed = true;
    expect((await tc.deleteItem('a')).failed).toMatchObject([{ id: 'a', reason: expect.stringMatching(/disk full/) }]);
    expect((await inner.getOne('a')).title).toBe('Theirs');
  });

  /** `getOne` of `id`, with `f` run after its first call. */
  const afterFirstRead = (inner: DataProvider<Item>, id: string, f: () => Promise<unknown>): DataProvider<Item> => {
    let reads = 0;
    return { ...inner, getOne: async (x) => { const found = await inner.getOne(x); if (x === id && ++reads === 1) await f(); return found; } };
  };

  it('its undo has their edit and their tag', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'a', tags: ['x'] }]);
    const provider = afterFirstRead(inner, 'a', () => inner.update('a', { title: 'Theirs', tags: ['x', 'theirs'] }));
    const tc = defineTaggedCollection<Item>({ provider, spaces: { tags: { edges: { embedded: 'tags' } } } });
    const r = await tc.deleteItem('a');
    expect(r.ok).toBe(true);
    expect([...tc.space().edges.values()]).toEqual([]);
    expect((await tc.revert(r.inverse)).failed).toEqual([]);
    expect(await inner.getOne('a')).toEqual({ id: 'a', title: 'Theirs', tags: ['x', 'theirs'] });
    expect([...tc.space().edges.values()].map((e) => e.parent).sort()).toEqual(['theirs', 'x']);
  });

  it('merged away with a tag they just gave it: refused, and nothing is lost', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'a', tags: ['x'] }, { id: 'b', title: 'b', tags: ['y'] }]);
    const provider = afterFirstRead(inner, 'a', () => inner.update('a', { tags: ['x', 'theirs'] }));
    const tc = defineTaggedCollection<Item>({ provider, spaces: { tags: { edges: { embedded: 'tags' } } } });
    const r = await tc.mergeItems('a', 'b');
    expect(r.failed.map((f) => [f.id, f.code, f.inconsistent])).toEqual([['a', 'conflict', undefined], ['b', 'conflict', undefined]]);
    expect((await inner.getList({})).data.map((x) => [x.id, x.tags])).toEqual([['a', ['x', 'theirs']], ['b', ['y']]]);
    expect((await tc.mergeItems('a', 'b')).ok).toBe(true); // asked again, with what is there now
    expect((await inner.getOne('b')).tags).toEqual(['y', 'x', 'theirs']);
  });

  it('cannot be read right before it is deleted: it is not deleted', async () => {
    const inner = createInMemoryProvider<Item>(records());
    let isDown = false;
    const down = <R>(f: () => Promise<R>) => (isDown ? Promise.reject(new Error('no network')) : f());
    const provider = afterFirstRead({ ...inner, getList: (q) => down(() => inner.getList(q)), getOne: (id) => down(() => inner.getOne(id)) }, 'a', async () => { isDown = true; });
    const r = await defineTaggedCollection<Item>({ provider, spaces: { tags: { edges: { embedded: 'tags' } } } }).deleteItem('a');
    expect(r.failed).toMatchObject([{ id: 'a', code: 'recordRead' }]);
    expect(await idsIn(inner)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('deleted by them already: not found, as with a fresh view, and nothing to undo', async () => {
    const inner = createInMemoryProvider<Item>(records());
    const tc = defineTaggedCollection<Item>({ provider: afterFirstRead(inner, 'a', () => inner.delete('a')), spaces: { tags: { edges: { embedded: 'tags' } } } });
    const r = await tc.deleteItem('a');
    expect(r.failed.map((f) => [f.id, f.code])).toEqual([['a', 'notFound']]);
    expect(r.inverse.items).toEqual([]);
  });
});
