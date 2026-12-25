/**
 * A record that never had the field, over a provider that sends JSON (#107): `{ tags: undefined }` arrives as `{}`,
 * so taking the first tag back has to empty the field, and a restore that did not land is reported.
 */

import { describe, expect, it } from 'vitest';
import { createMemoryGroupStore, edgeId, makeEdge, nodeId } from '@zodal/groups-core';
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

  it('a restore that does not land is reported', async () => {
    let writes = 0;
    const { inner, isInconsistent, reasons } = await halfMerged((p) => ({ ...p, update: async (id, patch) => (writes++ ? p.getOne(id) : p.update(id, patch)) }));
    expect((await inner.getOne('a')).tags).toEqual(['x']);
    expect(isInconsistent).toBe(true);
    expect(reasons).toMatch(/record could not be restored \(its 'tags' field still/);
  });
});
