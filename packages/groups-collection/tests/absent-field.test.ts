/**
 * A record that never had the field, over a provider that sends JSON (#107): `{ tags: undefined }` arrives as `{}`,
 * so taking the first tag back has to empty the field, and a restore that did not land is reported.
 */

import { describe, expect, it } from 'vitest';
import { createMemoryGroupStore, edgeId, makeEdge, nodeId, type GroupStore } from '@zodal/groups-core';
import { createInMemoryProvider, type DataProvider } from '@zodal/store';
import { defineTaggedCollection } from '../src/index.js';
import { interceptStore, type Item } from './helpers.js';

/** `inner`, reached over JSON: what a patch leaves undefined is not sent. `sent` are the patches as they arrive. */
const overJson = (inner: DataProvider<Item>) => {
  const sent: unknown[] = [];
  const json = <V>(value: V): V => JSON.parse(JSON.stringify(value)) as V;
  const provider: DataProvider<Item> = {
    ...inner,
    getOne: async (id) => json(await inner.getOne(id)),
    update: async (id, patch) => { sent.push(json(patch)); return json(await inner.update(id, json(patch))); },
    create: async (item) => json(await inner.create(json(item))),
  };
  return { provider, sent };
};
const spaces = { tags: { edges: { embedded: 'tags' } } } as const;
const memoryOf = (group: string, id = 'b') => createMemoryGroupStore({ edges: [makeEdge(nodeId(group), nodeId(id), { id: edgeId(`${group}>${id}`) })] });
const both = (g: GroupStore) => ({ ...spaces, folders: { edges: { embedded: 'folders' } }, g: { edges: g } }) as const;
const failing = (then: () => Promise<unknown>) =>
  interceptStore(createMemoryGroupStore({ edges: [makeEdge(nodeId('q'), nodeId('b'), { id: edgeId('q>b') })] }), async () => { await then(); throw new Error('disk full'); });

describe('a record without the field, over JSON', () => {
  it('the undo of its first tag, a redo, and the undo of that', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A' }]);
    const { provider, sent } = overJson(inner);
    const tc = defineTaggedCollection<Item>({ provider, spaces });
    const tagged = await tc.tag(['a'], 'x');
    const undone = await tc.revert(tagged.inverse);
    expect(undone.failed).toEqual([]);
    expect(await inner.getOne('a')).toEqual({ id: 'a', title: 'A', tags: [] });
    expect(sent).toEqual([{ tags: ['x'] }, {}, { tags: [] }]);
    const redone = await tc.revert(undone.inverse);
    expect(redone.failed).toEqual([]);
    expect((await inner.getOne('a')).tags).toEqual(['x']);
    expect((await tc.revert(redone.inverse)).failed).toEqual([]);
    expect((await inner.getOne('a')).tags).toEqual([]);
  });

  it('where a provider can take a field away, it is absent again, as before', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A' }]);
    const tc = defineTaggedCollection<Item>({ provider: inner, spaces });
    await tc.revert((await tc.tag(['a'], 'x')).inverse);
    expect((await inner.getOne('a')).tags).toBeUndefined();
  });

  /** `mergeItems('b', 'a')`, whose store write fails after `meanwhile`: `a`, that had no tags, was given those of `b`. */
  const halfMerged = async (wrap: (provider: DataProvider<Item>) => DataProvider<Item> = (p) => p, meanwhile: (inner: DataProvider<Item>) => Promise<unknown> = async () => undefined) => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A' }, { id: 'b', title: 'B', tags: ['x'] }]);
    const tc = defineTaggedCollection<Item>({ provider: wrap(overJson(inner).provider), spaces: { ...spaces, g: { edges: failing(() => meanwhile(inner)) } }, retryDelayMs: 0 });
    const r = await tc.mergeItems('b', 'a');
    expect(r.failed.every((f) => f.reason.includes('disk full'))).toBe(true);
    return { inner, isInconsistent: r.failed.some((f) => f.inconsistent), reasons: r.failed.map((f) => f.reason).join() };
  };

  it('a merge that failed half-way takes the tag back', async () => {
    const { inner, isInconsistent } = await halfMerged();
    expect((await inner.getOne('a')).tags).toEqual([]);
    expect((await inner.getOne('b')).tags).toEqual(['x']);
    expect(isInconsistent).toBe(false);
  });

  it('and leaves the tag another writer gave it', async () => {
    const { inner, isInconsistent } = await halfMerged(undefined, (p) => p.update('a', { tags: ['x', 'theirs'] }));
    expect((await inner.getOne('a')).tags).toEqual(['theirs']);
    expect(isInconsistent).toBe(false);
  });

  it('a field that another writer has emptied meanwhile stays empty', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A', tags: ['k'] }, { id: 'b', title: 'B', tags: ['x'] }]);
    const tc = defineTaggedCollection<Item>({ provider: overJson(inner).provider, spaces: { ...spaces, g: { edges: failing(() => inner.update('a', { tags: [] })) } }, retryDelayMs: 0 });
    expect((await tc.mergeItems('b', 'a')).ok).toBe(false);
    expect((await inner.getOne('a')).tags).toEqual([]);
  });

  it('a tag that another writer gives it while the field is emptied stays too', async () => {
    const { inner, isInconsistent } = await halfMerged((p) => ({ ...p, update: async (id, patch) => { const r = await p.update(id, patch); if (id === 'a' && !('tags' in patch && patch.tags)) await p.update('a', { tags: ['x', 'theirs'] }); return r; } }));
    expect((await inner.getOne('a')).tags).toEqual(['theirs']);
    expect(isInconsistent).toBe(false);
  });

  it.each([['before', false], ['after', true]])('a restore whose answer is lost %s it landed: reported only where the tag is still there', async (_, isLanded) => {
    let writes = 0;
    const { inner, isInconsistent } = await halfMerged((p) => ({ ...p, update: async (id, patch) => {
      if (writes++ < 2) return p.update(id, patch); // the merge, and the restore that arrives empty
      if (isLanded) await p.update(id, patch);
      throw new Error('timeout');
    } }));
    expect((await inner.getOne('a')).tags).toEqual(isLanded ? [] : ['x']);
    expect(isInconsistent).toBe(!isLanded);
  });

  it('a server that refuses an empty patch', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A' }]);
    const { provider } = overJson(inner);
    const strict: DataProvider<Item> = { ...provider, update: async (id, patch) => { if (JSON.stringify(patch) === '{}') throw new Error('422: empty patch'); return provider.update(id, patch); } };
    const tc = defineTaggedCollection<Item>({ provider: strict, spaces });
    expect((await tc.revert((await tc.tag(['a'], 'x')).inverse)).failed).toEqual([]);
    expect((await inner.getOne('a')).tags).toEqual([]);
  });

  it('two fields, of which one was absent: only that one is emptied', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A', folders: ['f'] }, { id: 'b', title: 'B', tags: ['x'], folders: ['g'] }]);
    const { provider, sent } = overJson(inner);
    const tc = defineTaggedCollection<Item>({ provider, spaces: { ...spaces, folders: { edges: { embedded: 'folders' } } } });
    const merged = await tc.mergeItems('b', 'a');
    expect((await tc.revert(merged.inverse)).failed).toEqual([]);
    expect(await inner.getOne('a')).toEqual({ id: 'a', title: 'A', tags: [], folders: ['f'] });
    expect(sent.slice(1)).toEqual([{ folders: ['f'] }, { tags: [] }]);
  });

  it('an undone revert keeps the tag another writer gave the record while its field was emptied', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A' }, { id: 'b', title: 'B', tags: ['x'] }]);
    let isReverting = false;
    const { provider } = overJson(inner);
    const beside: DataProvider<Item> = { ...provider, update: async (id, patch) => { const r = await provider.update(id, patch); if (isReverting && !(patch as Item).tags) await inner.update(id, { tags: ['x', 'theirs'] }); return r; } };
    const store = interceptStore(createMemoryGroupStore({ edges: [makeEdge(nodeId('q'), nodeId('b'), { id: edgeId('q>b') })] }), () => { if (isReverting) throw new Error('disk full'); return undefined; });
    const tc = defineTaggedCollection<Item>({ provider: beside, spaces: { ...spaces, g: { edges: store } }, retryDelayMs: 0 });
    const merged = await tc.mergeItems('b', 'a');
    expect(merged.ok).toBe(true);
    isReverting = true;
    expect((await tc.revert(merged.inverse)).ok).toBe(false);
    expect([...(await inner.getOne('a')).tags!].sort()).toEqual(['theirs', 'x']);
  });

  /** `a` was given a tag, its first, and a folder; now that is reverted, over a provider that `wrap` changes. */
  const reverted = async (wrap: (provider: DataProvider<Item>, inner: DataProvider<Item>) => DataProvider<Item>, { store }: { store?: 'fails' } = {}) => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A', folders: ['f'] }, { id: 'b', title: 'B', tags: ['x'], folders: ['g'] }]);
    let provider = overJson(inner).provider;
    const merged = await defineTaggedCollection<Item>({ provider, spaces: both(memoryOf('q')) }).mergeItems('b', 'a');
    expect(merged.ok).toBe(true);
    provider = wrap(provider, inner);
    const g = store ? interceptStore(memoryOf('q', 'a'), () => { throw new Error('disk full'); }) : memoryOf('q', 'a');
    const inverse = JSON.parse(JSON.stringify(merged.inverse)) as typeof merged.inverse;
    const r = await defineTaggedCollection<Item>({ provider, spaces: both(g), retryDelayMs: 0 }).revert(inverse);
    return { r, a: await inner.getOne('a').catch(() => undefined) };
  };

  it.each([['before', false], ['after', true]])('an update that throws %s it landed is not sent again over a folder that another writer adds', async (_, isLanded) => {
    let writes = 0;
    const { r, a } = await reverted((p, inner) => ({ ...p, update: async (id, patch) => {
      if (writes++) return p.update(id, patch);
      if (isLanded) await p.update(id, patch);
      await inner.update('a', { folders: [...(await inner.getOne('a')).folders!, 'theirs'] });
      throw new Error('timeout');
    } }));
    expect(a!.folders).toContain('theirs');
    expect(r.ok).toBe(isLanded);
  });

  it('emptied in the order the space asks for', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A' }]);
    const { provider } = overJson(inner);
    const beside: DataProvider<Item> = { ...provider, update: async (id, patch) => { const r = await provider.update(id, patch); if (!(patch as Item).tags) await inner.update(id, { tags: ['x', 'z', 'm'] }); return r; } };
    const tc = defineTaggedCollection<Item>({ provider: beside, spaces: { tags: { edges: { embedded: 'tags', order: 'sorted' } } } });
    expect((await tc.revert((await tc.tag(['a'], 'x')).inverse)).failed).toEqual([]);
    expect((await inner.getOne('a')).tags).toEqual(['m', 'z']);
  });

  /** A revert whose store write fails, so that it is undone: `then` is told of the first update of that undo. */
  const undoneRevert = (then: (p: DataProvider<Item>, inner: DataProvider<Item>, send: () => Promise<Item>) => Promise<Item>) => {
    let isUndoing = false;
    return reverted((p, inner) => ({ ...p,
      update: async (id, patch) => { if ((patch as Item).tags?.length) { isUndoing = true; return then(p, inner, () => p.update(id, patch)); } return p.update(id, patch); },
      getOne: async (id) => { if (isUndoing && offline) throw new Error('offline'); return p.getOne(id); },
      getList: async (q) => { if (isUndoing && offline) throw new Error('offline'); return p.getList(q); },
    }), { store: 'fails' });
  };
  let offline = false;

  it('an undone revert gives the tag back in the order it had', async () => {
    const { r, a } = await undoneRevert((_p, _inner, send) => send());
    expect(r.ok).toBe(false);
    expect(r.failed.some((f) => f.inconsistent)).toBe(false);
    expect([a!.tags, a!.folders]).toEqual([['x'], ['f', 'g']]);
  });

  it('also when another writer had put its tags in another order since', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A' }, { id: 'b', title: 'B', tags: ['x', 'y', 'w'] }]);
    const { provider } = overJson(inner);
    const merged = await defineTaggedCollection<Item>({ provider, spaces: { ...spaces, g: { edges: memoryOf('q') } } }).mergeItems('b', 'a');
    expect(merged.ok).toBe(true);
    await inner.update('a', { tags: ['w', 'y', 'x'] });
    const g = interceptStore(memoryOf('q', 'a'), () => { throw new Error('disk full'); });
    const r = await defineTaggedCollection<Item>({ provider, spaces: { ...spaces, g: { edges: g } }, retryDelayMs: 0 }).revert(JSON.parse(JSON.stringify(merged.inverse)) as typeof merged.inverse);
    expect(r.ok).toBe(false);
    expect((await inner.getOne('a')).tags).toEqual(['w', 'y', 'x']);
  });

  it('that does not land, or cannot be read back, is reported', async () => {
    const ignored = await undoneRevert((p) => p.getOne('a'));
    expect(ignored.r.failed.map((f) => f.reason).join()).toMatch(/its 'tags' field still does not hold/);
    offline = true;
    try {
      const unread = await undoneRevert((_p, _inner, send) => send());
      expect(unread.r.failed.find((f) => f.id === 'a')).toMatchObject({ inconsistent: true, reason: expect.stringMatching(/reading it back failed: offline/) as unknown });
    } finally { offline = false; }
  });

  it('of a record that another writer deletes meanwhile is reported', async () => {
    const { r, a } = await undoneRevert(async (_p, inner, send) => { await inner.delete('a'); return send(); });
    expect(a).toBeUndefined();
    expect(r.failed.map((f) => f.reason).join()).toMatch(/another writer deleted it/);
    expect(r.failed.some((f) => f.inconsistent)).toBe(true);
  });

  it('a tag renamed meanwhile is reported, and the other field is put right all the same', async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A', folders: ['f'] }, { id: 'b', title: 'B', tags: ['x'], folders: ['g'] }]);
    const g = interceptStore(memoryOf('q'), async () => { await inner.update('a', { tags: ['n'] }); throw new Error('disk full'); });
    const r = await defineTaggedCollection<Item>({ provider: overJson(inner).provider, spaces: both(g), retryDelayMs: 0 }).mergeItems('b', 'a');
    expect(r.failed.some((f) => f.inconsistent)).toBe(true);
    expect(await inner.getOne('a')).toMatchObject({ tags: ['n'], folders: ['f'] });
  });

  it('a restore that does not land is reported', async () => {
    let writes = 0;
    const { inner, isInconsistent, reasons } = await halfMerged((p) => ({ ...p, update: async (id, patch) => (writes++ ? p.getOne(id) : p.update(id, patch)) }));
    expect((await inner.getOne('a')).tags).toEqual(['x']);
    expect(isInconsistent).toBe(true);
    expect(reasons).toMatch(/record could not be restored \(its 'tags' field still/);
  });
});
