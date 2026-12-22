/**
 * A GroupStore that cannot be read again in the middle of an operation (#91). The operation resolves
 * and says what happened: before its write, everything is undone and the items are failed; after its
 * write, the write stands. The next operation on that space reads the store before anything else.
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
    const tc = defineTaggedCollection<Item>({ provider, spaces: { g: { edges: store } }, retryDelayMs: 0, maxRetries: 0 });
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

describe('one store that cannot be read', () => {
  it('stops only the operations that need its space', async () => {
    let down = false;
    let lists = 0;
    const bad = unreadable(createMemoryGroupStore(), () => down);
    const { provider } = flakyProvider(items());
    const list = provider.getList;
    provider.getList = (params) => ((lists += 1), list(params));
    const tc = defineTaggedCollection<Item>({
      provider,
      spaces: { tags: { edges: { embedded: 'tags' } }, good: { edges: createMemoryGroupStore() }, bad: { edges: bad } },
      retryDelayMs: 0,
    });
    const first = await tc.tag(['a'], 'x', { space: 'good' });
    down = true;
    await expect(tc.load()).rejects.toThrow('share gone');

    lists = 0;
    expect((await tc.tag(['b'], 'x', { space: 'good' })).ok).toBe(true);
    expect((await tc.revert(first.inverse)).ok).toBe(true);
    expect(await tc.extent('x', { space: 'good' })).toEqual(['b']);
    expect(lists).toBe(0); // and the records are not all read again
    expect((await tc.tag(['b'], 'y', { space: 'tags' })).ok).toBe(true);
    expect((await tc.create({ id: 'n', title: 'N' }, { groups: { good: ['x'] } })).ok).toBe(true);

    await expect(tc.tag(['b'], 'x', { space: 'bad' })).rejects.toThrow('share gone');
    await expect(tc.extent('x', { space: 'bad' })).rejects.toThrow('share gone');
    await expect(tc.deleteItem('b')).rejects.toThrow('share gone'); // leaves every space
    down = false;
    expect((await tc.deleteItem('b')).ok).toBe(true);
  });

  it('a failed load leaves no space on its old view, whatever their order', async () => {
    let down = false;
    const inner = createMemoryGroupStore();
    const good = createMemoryGroupStore();
    const { provider } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: { bad: { edges: unreadable(inner, () => down) }, good: { edges: good } }, retryDelayMs: 0 });
    await tc.load();
    await good.apply({ added: [makeEdge(nodeId('x'), nodeId('a'))] }); // another writer
    down = true;
    await expect(tc.load()).rejects.toThrow('share gone');
    expect(await tc.extent('x', { space: 'good' })).toEqual(['a']);
    // A space named with nothing to put in it is not used.
    expect((await tc.create({ id: 'n', title: 'N' }, { groups: { good: ['x'], bad: [] } })).ok).toBe(true);
  });

  it('wrong arguments are a rejection, not a throw', async () => {
    const tc = defineTaggedCollection<Item>({ provider: flakyProvider(items()).provider });
    await expect(tc.revert({} as never)).rejects.toThrow('expected a CollectionInverse');
    await expect((tc.bulkTag as any)(['a'])).rejects.toThrow();
    await expect((tc.moveInGroup as any)('a', 'x')).rejects.toThrow();
  });

  it('undoing a create refuses a space it does not know, before it writes', async () => {
    const { provider } = flakyProvider(items());
    const old = defineTaggedCollection<Item>({ provider, spaces: { old: { edges: createMemoryGroupStore() } } });
    const { inverse } = await old.create({ id: 'n', title: 'N' }, { groups: { old: ['x'] } });
    const renamed = defineTaggedCollection<Item>({ provider, spaces: { now: { edges: createMemoryGroupStore() } } });
    await expect(renamed.revert(JSON.parse(JSON.stringify(inverse)))).rejects.toThrow("Unknown space 'old'");
    expect(await provider.getOne('n')).toMatchObject({ title: 'N' });
  });

  it('after a refusal that is no conflict, the store\'s reason is kept', async () => {
    let down = false;
    const store = unreadable(createMemoryGroupStore(), () => down, async () => {
      down = true;
      return { ok: false, violations: [{ code: 'custom', message: 'the group is frozen' }] } as never;
    });
    const { provider } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: { g: { edges: store } }, retryDelayMs: 0 });
    const [failure] = (await tc.tag(['a'], 'x')).failed;
    expect(failure).toMatchObject({ id: 'a', code: 'storeWrite', violations: [{ message: 'the group is frozen' }] });
    expect(failure!.reason).toMatch(/refused the write \(.*frozen.*\).*share gone/);
    expect(failure!.reason).not.toMatch(/another writer/);
  });
});

describe('a compensation in a space that is stale', () => {
  it('reads the store first, so it needs no retry', async () => {
    const inner = createMemoryGroupStore();
    let failRead = false;
    const first = unreadable(inner, () => failRead && !(failRead = false)); // one failed read
    const apply = first.apply;
    // Returns no space, and a revision the caller does not expect: it has to read the store back.
    first.apply = async (delta, options) => {
      const out = await apply.call(first, delta, options);
      if (!out.ok || first.applies > 1) return out;
      const { space: _space, ...rest } = out.value;
      failRead = true;
      await inner.apply({ added: [makeEdge(nodeId('x'), nodeId('c'))] }); // another writer, right after, in the group just made
      return { ok: true, value: { ...rest, revision: rest.revision + 1 } } as typeof out;
    };
    const second = interceptStore(createMemoryGroupStore(), () => Promise.reject(new Error('EACCES')));
    const { provider } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: { one: { edges: first }, two: { edges: second } }, retryDelayMs: 0, maxRetries: 0 });
    const r = await tc.create({ id: 'n', title: 'N' }, { groups: { one: ['x'], two: ['y'] } });
    expect(r.failed).toMatchObject([{ id: 'n', code: 'storeWrite' }]);
    expect(r.failed[0]!.inconsistent).toBeUndefined();
    expect(await edgeIds(inner)).toEqual(['x>c']);
  });
});

describe('a record write whose outcome is unknown', () => {
  it('the next operation on an embedded space reads the records again', async () => {
    const { provider, inner } = flakyProvider(items());
    let down = false;
    const over = {
      ...provider,
      create: async (record: Partial<Item>) => {
        await inner.create(record);
        down = true;
        throw new Error('timeout');
      },
      getOne: (id: string) => (down ? Promise.reject(new Error('timeout')) : inner.getOne(id)),
      getList: (params: Parameters<typeof inner.getList>[0]) => (down ? Promise.reject(new Error('timeout')) : inner.getList(params)),
    };
    const tc = defineTaggedCollection<Item>({ provider: over, spaces: { tags: { edges: { embedded: 'tags' } } }, retryDelayMs: 0 });
    expect((await tc.create({ id: 'n', title: 'N' }, { groups: ['x'] })).failed).toMatchObject([{ id: 'n', inconsistent: true }]);
    down = false;
    expect((await tc.deleteGroup('x')).ok).toBe(true);
    expect((await inner.getOne('n')).tags).toEqual([]);
  });
});

describe('create in an ordered store', () => {
  it('goes last in a group whose members have no rank yet', async () => {
    const store = createMemoryGroupStore({ edges: [makeEdge(nodeId('work'), nodeId('a')), makeEdge(nodeId('work'), nodeId('b'))], profile: 'polyhierarchy', overrides: { ordered: true } });
    const { provider } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: { g: { edges: store } }, retryDelayMs: 0 });
    expect((await tc.create({ id: 'n', title: 'N' }, { groups: { g: ['work'] } })).failed).toEqual([]);
    expect(await tc.extent('work')).toEqual(['a', 'b', 'n']);
  });
});
