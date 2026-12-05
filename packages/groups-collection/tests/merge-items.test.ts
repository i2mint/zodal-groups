/**
 * `mergeItems` (issue #73): the survivor gets the union of memberships, the other record is deleted,
 * one inverse restores both; and the two writes stand or fall together.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryGroupStore, makeEdge, nodeId } from '@zodal/groups-core';
import { createInMemoryProvider } from '@zodal/store';
import { defineTaggedCollection, type TaggedCollection } from '../src/index.js';
import { BACKINGS, flakyProvider, groupsOf, items, state, type Backing, type Item } from './helpers.js';

for (const { name, make } of BACKINGS) {
  describe(`mergeItems — ${name}`, () => {
    let backing: Backing;
    let tc: TaggedCollection<Item>;

    beforeEach(async () => {
      backing = await make();
      tc = defineTaggedCollection<Item>({
        provider: createInMemoryProvider(items()),
        spaces: { tags: await backing.space({ seed: items() }) },
      });
      await tc.load();
    });
    afterEach(() => backing.dispose());

    it('gives the survivor the union, deletes the other, and one inverse undoes both exactly', async () => {
      // a: [work]; b: [urgent, work]; c: []
      await tc.tag(['a'], 'solo');
      const start = await state(tc);
      const r = await tc.mergeItems('a', 'b');
      expect(r.ok).toBe(true);
      expect(r.succeeded).toEqual(['b', 'a']);
      expect(groupsOf(tc, 'b')).toEqual(['solo', 'urgent', 'work']); // work once
      expect(groupsOf(tc, 'a')).toEqual([]);
      await expect(tc.provider.getOne('a')).rejects.toBeTruthy();
      expect((await tc.provider.getOne('b')).title).toBe('Beta'); // the survivor keeps its own fields
      const after = await state(tc);

      const undo = await tc.revert(r.inverse);
      expect(undo.failed).toEqual([]);
      expect(await state(tc)).toEqual(start);
      const redo = await tc.revert(undo.inverse);
      expect(redo.failed).toEqual([]);
      expect(await state(tc)).toEqual(after);
    });

    it('a group only the deleted record was in survives, now holding the survivor', async () => {
      const r = await tc.mergeItems('b', 'c');
      expect(r.ok).toBe(true);
      expect(groupsOf(tc, 'c')).toEqual(['urgent', 'work']);
      expect(tc.space().nodes.has('urgent' as never)).toBe(true);
    });

    it('refuses merging into itself, and reports a missing record without deleting the other', async () => {
      await expect(tc.mergeItems('a', 'a')).rejects.toThrow(/itself/);
      const start = await state(tc);
      const r = await tc.mergeItems('a', 'nope');
      expect(r.ok).toBe(false);
      expect(r.failed.map((f) => f.id).sort()).toEqual(['a', 'nope']);
      expect(await state(tc)).toEqual(start);
      const r2 = await tc.mergeItems('nope', 'a');
      expect(r2.ok).toBe(false);
      expect(await state(tc)).toEqual(start);
    });
  });
}

const embeddedTags = { tags: { edges: { embedded: 'tags' } } } as const;

describe('mergeItems — failures and spaces', () => {

  it('a failing delete leaves the survivor as it was', async () => {
    const { provider, failing } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: embeddedTags });
    const start = await state(tc);
    failing.delete.add('a');
    const r = await tc.mergeItems('a', 'c');
    expect(r.ok).toBe(false);
    expect(r.succeeded).toEqual([]);
    expect(r.inverse.items).toEqual([]);
    failing.delete.clear();
    expect(await state(tc)).toEqual(start);
    expect((await provider.getOne('c')).tags).toEqual([]);
  });

  it('a failing survivor write keeps the other record', async () => {
    const { provider, failing } = flakyProvider(items());
    const tc = defineTaggedCollection<Item>({ provider, spaces: embeddedTags });
    const start = await state(tc);
    failing.update.add('c');
    const r = await tc.mergeItems('a', 'c');
    expect(r.ok).toBe(false);
    failing.update.clear();
    expect(await state(tc)).toEqual(start);
    expect((await provider.getOne('a')).title).toBe('Alpha');
  });

  it('a profile violation on the survivor is refused before any write', async () => {
    const { provider, calls } = flakyProvider<Item>([
      { id: 'a', title: 'A', tags: ['x'] },
      { id: 'c', title: 'C', tags: ['y'] },
    ]);
    const tc = defineTaggedCollection<Item>({ provider, spaces: { tags: { edges: { embedded: 'tags' }, profile: 'filesystem' } } });
    const start = await state(tc);
    const r = await tc.mergeItems('a', 'c'); // c would have two parents under a single-parent profile
    expect(r.ok).toBe(false);
    expect(r.failed.map((f) => f.id).sort()).toEqual(['a', 'c']);
    expect(calls.delete).toEqual([]);
    expect(calls.update).toEqual([]);
    expect(await state(tc)).toEqual(start);
  });

  it('carries only the named spaces; the deleted record leaves every space', async () => {
    const tc = defineTaggedCollection<Item>({
      provider: createInMemoryProvider(items()),
      spaces: { tags: { edges: { embedded: 'tags' } }, folders: { edges: { embedded: 'folders' } } },
    });
    await tc.tag(['b'], 'inbox', { space: 'folders' });
    const r = await tc.mergeItems('b', 'a', { spaces: ['folders'] });
    expect(r.ok).toBe(true);
    expect(groupsOf(tc, 'a', 'folders')).toEqual(['inbox']);
    expect(groupsOf(tc, 'a', 'tags')).toEqual(['work']); // b's 'urgent' did not come along
    expect(groupsOf(tc, 'b', 'tags')).toEqual([]);
    await expect(tc.mergeItems('a', 'c', { spaces: ['nope'] })).rejects.toThrow(/Unknown space/);
  });

  it('both records missing: each is reported once', async () => {
    const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: embeddedTags });
    const r = await tc.mergeItems('x', 'y');
    expect(r.failed.map((f) => f.id).sort()).toEqual(['x', 'y']);
  });

  it('an ordered store with unranked members merges, ranking the survivor after the existing members', async () => {
    const store = createMemoryGroupStore({ profile: 'polyhierarchy', overrides: { ordered: true } });
    const seed = (parent: string, child: string) => makeEdge(parent, child);
    await store.apply({ added: [seed('g', 'a'), seed('g', 'other'), seed('h', 'a')] } as never);
    const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: { tags: { edges: store } } });
    const start = await state(tc);
    const r = await tc.mergeItems('a', 'c');
    expect(r.failed).toEqual([]);
    expect(groupsOf(tc, 'c')).toEqual(['g', 'h']);
    expect(groupsOf(tc, 'a')).toEqual([]);
    const undo = await tc.revert(r.inverse);
    expect(undo.failed).toEqual([]);
    expect(await state(tc)).toEqual(start);
    expect(nodeId('g')).toBe('g');
  });

  it('an undo is all-or-nothing: if the deleted record came back since, the survivor keeps the union', async () => {
    const tc = defineTaggedCollection<Item>({ provider: createInMemoryProvider(items()), spaces: embeddedTags });
    const r = await tc.mergeItems('a', 'c');
    expect(r.inverse.together).toEqual(['c', 'a']);
    await tc.create({ id: 'a', title: 'Again' });
    const mid = await state(tc);
    const undo = await tc.revert(r.inverse);
    expect(undo.ok).toBe(false);
    expect(await state(tc)).toEqual(mid);
    expect(groupsOf(tc, 'c')).toEqual(['work']);
  });
});
