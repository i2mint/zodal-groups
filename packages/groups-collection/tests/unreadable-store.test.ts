/**
 * A GroupStore that cannot be read again in the middle of an operation (#91). The operation resolves
 * and says what happened: before its write, everything is undone and the items are failed; after its
 * write, the write stands. The next operation reads the store before anything else.
 */

import { describe, expect, it } from 'vitest';
import { createMemoryGroupStore, makeEdge, nodeId, type GroupStore } from '@zodal/groups-core';
import { defineTaggedCollection } from '../src/index.js';
import { flakyProvider, groupsOf, interceptStore, items, type Item } from './helpers.js';

type Apply = Parameters<typeof interceptStore>[1];

const CONFLICT = {
  ok: false as const,
  violations: [{ code: 'conflict' as const, message: 'someone else got there first', expectedRevision: 0, actualRevision: 1 }],
};

/** A store whose reads fail while `down()` says so. */
function unreadable(inner: GroupStore, down: () => boolean, apply?: Apply) {
  const store = interceptStore(inner, apply);
  store.load = () => (down() ? Promise.reject(new Error('EIO: share gone')) : inner.load());
  return store;
}

const edgeIds = async (store: GroupStore) => [...(await store.load()).edges.values()].map((e) => `${e.parent}>${e.child}`).sort();

describe('the read after a conflict fails', () => {
  it('create: the record is deleted again and the item is reported failed', async () => {
    let down = false;
    const store = unreadable(createMemoryGroupStore(), () => down, async () => {
      down = true;
      return CONFLICT;
    });
    const { provider, calls } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: { g: { edges: store } }, retryDelayMs: 0 });

    const r = await tc.create({ id: 'n', title: 'N' }, { groups: { g: ['work'] } });
    expect(r.failed).toMatchObject([{ id: 'n', code: 'storeWrite' }]);
    expect(r.failed[0]!.reason).toMatch(/share gone/);
    expect(r.failed[0]!.inconsistent).toBeUndefined();
    expect(r.succeeded).toEqual([]);
    expect(r.inverse.items).toEqual([]);
    expect(calls.delete).toEqual(['n']);
    await expect(provider.getOne('n')).rejects.toThrow();
  });

  it('deleteItem: the record is created again', async () => {
    let down = false;
    const inner = createMemoryGroupStore({ edges: [makeEdge(nodeId('work'), nodeId('a'))] });
    const store = unreadable(inner, () => down, async () => {
      down = true;
      return CONFLICT;
    });
    const { provider } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: { g: { edges: store } }, retryDelayMs: 0 });
    const r = await tc.deleteItem('a');
    expect(r.failed).toMatchObject([{ id: 'a', code: 'storeWrite' }]);
    expect(await provider.getOne('a')).toMatchObject({ title: 'Alpha' });
    expect(await edgeIds(inner)).toEqual(['work>a']);
  });

  it('two stores: the write to the first one is undone too', async () => {
    let down = false;
    const first = createMemoryGroupStore();
    const second = unreadable(createMemoryGroupStore(), () => down, async () => {
      down = true;
      return CONFLICT;
    });
    const { provider } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: { one: { edges: first }, two: { edges: second } }, retryDelayMs: 0 });
    const r = await tc.create({ id: 'n', title: 'N' }, { groups: { one: ['x'], two: ['y'] } });
    expect(r.failed).toMatchObject([{ id: 'n', code: 'storeWrite' }]);
    expect(await edgeIds(first)).toEqual([]);
    await expect(provider.getOne('n')).rejects.toThrow();
  });

  it('the next operation reads the store first, and works once it answers', async () => {
    let down = false;
    let conflicts = 1;
    const inner = createMemoryGroupStore();
    const store = unreadable(inner, () => down, () => {
      if (!conflicts) return undefined;
      conflicts -= 1;
      down = true;
      return Promise.resolve(CONFLICT);
    });
    const { provider } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: { g: { edges: store } }, retryDelayMs: 0 });
    expect((await tc.tag(['a'], 'x')).failed).toMatchObject([{ id: 'a', code: 'storeWrite' }]);
    await inner.apply({ added: [makeEdge(nodeId('x'), nodeId('c'))] }); // the other writer
    down = false;
    expect((await tc.tag(['b'], 'x')).ok).toBe(true);
    expect(store.applies).toBe(2); // read first, so no second conflict
    expect(groupsOf(tc, 'c')).toEqual(['x']);
    expect(await edgeIds(inner)).toEqual(['x>b', 'x>c']);
  });
});

describe('the read during a compensation fails', () => {
  it('the item is reported inconsistent, and its record is still undone', async () => {
    let down = false;
    // The first store takes the write, then refuses the compensation with a conflict and goes away.
    const first = unreadable(createMemoryGroupStore(), () => down, (call) => {
      if (call === 1) return undefined;
      down = true;
      return Promise.resolve(CONFLICT);
    });
    const second = interceptStore(createMemoryGroupStore(), () => Promise.reject(new Error('EACCES')));
    const { provider } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: { one: { edges: first }, two: { edges: second } }, retryDelayMs: 0 });
    const r = await tc.create({ id: 'n', title: 'N' }, { groups: { one: ['x'], two: ['y'] } });
    expect(r.failed).toMatchObject([{ id: 'n', code: 'storeWrite', inconsistent: true }]);
    expect(r.failed[0]!.reason).toMatch(/EACCES.*space 'one' could not be restored/);
    await expect(provider.getOne('n')).rejects.toThrow();
  });
});

describe('the read after a write that landed fails', () => {
  it('the operation succeeds, its inverse undoes it, and the next operation reads the store', async () => {
    let down = false;
    let loads = 0;
    const inner = createMemoryGroupStore();
    const store = interceptStore(inner);
    store.load = () => {
      loads += 1;
      return down ? Promise.reject(new Error('EIO: share gone')) : inner.load();
    };
    const apply = store.apply;
    // A store that returns no space, and counts revisions in its own way: the caller has to read it back.
    store.apply = async (delta, options) => {
      const out = await apply.call(store, delta, options);
      if (!out.ok) return out;
      const { space: _space, ...rest } = out.value;
      down = store.applies === 1;
      return { ok: true, value: { ...rest, revision: rest.revision + 100 } } as typeof out;
    };
    const { provider } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: { g: { edges: store } }, retryDelayMs: 0 });
    const r = await tc.create({ id: 'n', title: 'N' }, { groups: { g: ['work'] } });
    expect(r).toMatchObject({ ok: true, succeeded: ['n'] });
    expect(groupsOf(tc, 'n')).toEqual(['work']);
    expect(await edgeIds(inner)).toEqual(['work>n']);

    down = false;
    const before = loads;
    expect((await tc.revert(r.inverse)).ok).toBe(true);
    expect(loads).toBeGreaterThan(before);
    expect(await edgeIds(inner)).toEqual([]);
    await expect(provider.getOne('n')).rejects.toThrow();
  });
});
