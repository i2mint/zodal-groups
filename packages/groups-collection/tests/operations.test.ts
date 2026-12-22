/**
 * Every operation, over every backing (embedded field, memory GroupStore, fs GroupStore): its
 * effect, and that its inverse undoes it EXACTLY (records and spaces) and the inverse of that redoes
 * it exactly.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createInMemoryProvider } from '@zodal/store';
import { nodeId } from '@zodal/groups-core';
import { defineTaggedCollection, type OperationResult, type TaggedCollection } from '../src/index.js';
import { BACKINGS, groupsOf, items, state, type Backing, type Item } from './helpers.js';

/** Run `op`, check it, then: revert restores the start exactly, and reverting the revert restores the result exactly. */
async function undoable(
  tc: TaggedCollection<Item>,
  op: () => Promise<OperationResult<Item>>,
  check: (r: OperationResult<Item>) => void | Promise<void> = () => undefined,
): Promise<OperationResult<Item>> {
  const start = await state(tc);
  const r = await op();
  expect(r.failed).toEqual([]);
  await check(r);
  const after = await state(tc);
  const undo = await tc.revert(r.inverse);
  expect(undo.failed).toEqual([]);
  expect(await state(tc)).toEqual(start);
  const redo = await tc.revert(undo.inverse);
  expect(redo.failed).toEqual([]);
  expect(await state(tc)).toEqual(after);
  return r;
}

describe('a record that cannot be read', () => {
  const make = async () => {
    const inner = createInMemoryProvider<Item>([{ id: 'a', title: 'A' } as Item], { idField: 'id' });
    const calls = { lists: 0, writes: 0 };
    const answer: { getOne?: () => Promise<Item>; getList?: () => ReturnType<typeof inner.getList> } = {};
    const provider = {
      ...inner,
      getOne: (id: string) => (answer.getOne ?? (() => inner.getOne(id)))(),
      getList: (params: Parameters<typeof inner.getList>[0]) => (calls.lists++, (answer.getList ?? (() => inner.getList(params)))()),
      create: (item: Partial<Item>) => (calls.writes++, inner.create(item)),
      update: (id: string, patch: Partial<Item>) => (calls.writes++, inner.update(id, patch)),
      delete: (id: string) => (calls.writes++, inner.delete(id)),
    };
    const tc = defineTaggedCollection<Item>({ provider, spaces: { tags: { profile: 'flatTags', edges: { embedded: 'tags' } } } } as never);
    await tc.tag(['a'], 'work'); // the spaces are read
    Object.assign(calls, { lists: 0, writes: 0 });
    return { tc, calls, answer };
  };

  it('is a failed read, not a missing or a free id: nothing is written', async () => {
    const { tc, calls, answer } = await make();
    answer.getOne = answer.getList = () => Promise.reject(new TypeError('fetch failed'));
    const failure = [{ id: 'a', code: 'recordRead', reason: expect.stringContaining('fetch failed') }];
    expect((await tc.create({ id: 'a', title: 'again' } as Item)).failed).toMatchObject(failure);
    expect((await tc.tag(['a'], 'urgent')).failed).toMatchObject(failure);
    expect((await tc.deleteItem('a')).failed).toMatchObject(failure);
    expect(calls.writes).toBe(0);
  });

  it('NotFound is believed; another rejection is confirmed with getList', async () => {
    const { tc, calls, answer } = await make();
    answer.getOne = () => Promise.reject(Object.assign(new Error('x'), { name: 'NotFound' }));
    expect((await tc.tag(['zz'], 'urgent')).failed).toMatchObject([{ id: 'zz', code: 'notFound' }]);
    expect(calls.lists).toBe(0);
    answer.getOne = () => Promise.reject(new Error('no such row'));
    expect((await tc.tag(['zz'], 'urgent')).failed).toMatchObject([{ id: 'zz', code: 'notFound' }]);
    expect((await tc.create({ id: 'a', title: 'again' } as Item)).failed).toMatchObject([{ id: 'a', code: 'exists' }]); // the list has it
    expect(calls).toEqual({ lists: 2, writes: 0 });
  });

  it('a list that proves nothing does not make an id free: a filter that is ignored or refused, a number for an id', async () => {
    const down = () => Promise.reject(new TypeError('fetch failed'));
    const all = { data: [{ id: 'z' }, { id: 'a' }], total: 2 };
    const providers = {
      ignores: { getList: async ({ pagination: p }: { pagination?: { page: number; pageSize: number } }) => ({ ...all, data: p ? all.data.slice((p.page - 1) * p.pageSize, p.page * p.pageSize) : all.data }) },
      refuses: { getList: async ({ filter }: { filter?: unknown }) => (filter ? Promise.reject(new Error('no filters')) : all) },
      'says it cannot': { getList: async ({ filter }: { filter?: unknown }) => (filter ? { data: [], total: 0 } : all), getCapabilities: () => ({ serverFilter: false }) },
    };
    for (const [name, over] of Object.entries(providers)) {
      let writes = 0;
      const provider = { ...createInMemoryProvider<Item>([]), getCapabilities: undefined, getOne: down, create: async (x: Item) => (writes++, x), ...over };
      const tc = defineTaggedCollection<Item>({ provider, spaces: { tags: { profile: 'flatTags', edges: { embedded: 'tags' } } } } as never);
      expect((await tc.create({ id: 'a', title: 'again' } as Item)).failed, name).toMatchObject([{ id: 'a', code: 'exists' }]);
      expect(writes, name).toBe(0);
      expect((await tc.create({ id: 'new', title: 'N' } as Item)).failed, name).toEqual([]);
    }
    // Lists that count more records than they give: that the id is not among them says nothing.
    const short = {
      'an empty answer that counts one': async ({ filter }: { filter?: unknown }) => ({ data: [], total: filter ? 1 : 7 }),
      'a full read cut short': async ({ filter }: { filter?: unknown }) => (filter ? Promise.reject(new Error('no filters')) : { data: [{ id: 'z' }], total: 9 }),
    };
    for (const [name, getList] of Object.entries(short)) {
      const provider = { ...createInMemoryProvider<Item>([]), getOne: down, getList };
      const tc = defineTaggedCollection<Item>({ provider, spaces: { tags: { profile: 'flatTags', edges: { embedded: 'tags' } } } } as never);
      expect((await tc.create({ id: 'a', title: 'again' } as Item)).failed, name).toMatchObject([{ id: 'a', code: 'recordRead' }]);
    }
    // A server that caps its pages: the records behind the first page are read too.
    const many = createInMemoryProvider<Item>(Array.from({ length: 25 }, (_, i) => ({ id: `r${i}`, title: `${i}` }) as Item), { idField: 'id' });
    const capped = {
      ...many,
      getOne: down,
      getCapabilities: () => ({ ...many.getCapabilities!(), serverPagination: true, serverSort: false, serverFilter: false }),
      getList: ({ pagination: p, ...rest }: Parameters<typeof many.getList>[0]) => many.getList({ ...rest, pagination: { page: p?.page ?? 1, pageSize: Math.min(p?.pageSize ?? 10, 10) } }),
    };
    const far = defineTaggedCollection<Item>({ provider: capped, spaces: { tags: { profile: 'flatTags', edges: { embedded: 'tags' } } } } as never);
    expect((await far.create({ id: 'r17', title: 'again' } as Item)).failed).toMatchObject([{ id: 'r17', code: 'exists' }]);

    // A `total` that is wrong: too low, it is not the end; and it never makes an id free.
    const estimate = { ...capped, getList: async (params: Parameters<typeof many.getList>[0]) => ({ ...(await capped.getList(params)), total: 20 }) };
    const guessed = defineTaggedCollection<Item>({ provider: estimate, spaces: { tags: { profile: 'flatTags', edges: { embedded: 'tags' } } } } as never);
    expect((await guessed.create({ id: 'r23', title: 'again' } as Item)).failed).toMatchObject([{ id: 'r23', code: 'exists' }]);
    expect((await guessed.create({ id: 'new', title: 'N' } as Item)).failed).toMatchObject([{ id: 'new', code: 'recordRead' }]);

    const numbers = { ...createInMemoryProvider([{ id: 1, title: 'one' }] as never[], { idField: 'id' }), getOne: down };
    const tc = defineTaggedCollection<Item>({ provider: numbers, spaces: { tags: { profile: 'flatTags', edges: { embedded: 'tags' } } } } as never);
    expect((await tc.create({ id: 1, title: 'again' } as never)).failed).toMatchObject([{ id: '1', code: 'exists' }]);
  });

  describe('reading page by page', () => {
    const rowsTo = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, title: `${i}` }) as Item);
    const refusal = (status: number) => Promise.reject(Object.assign(new Error(`HTTP ${status}`), { status }));
    /** A collection over a server that pages, and the pages asked of it. */
    const over = (getPage: (page: number, size: number) => { data: Item[]; total?: number } | Promise<never>) => {
      const asked: number[] = [];
      const inner = createInMemoryProvider<Item>([]);
      const provider = {
        ...inner,
        getOne: () => Promise.reject(new Error('no such row')),
        getCapabilities: () => ({ ...inner.getCapabilities!(), serverPagination: true, serverSort: false, serverFilter: false }),
        getList: async ({ pagination }: Parameters<typeof inner.getList>[0]) => {
          const page = pagination?.page ?? 1;
          asked.push(page);
          return (await getPage(page, pagination?.pageSize ?? 100)) as { data: Item[]; total: number };
        },
      };
      const tc = defineTaggedCollection<Item>({ provider, loadPageSize: 100, spaces: { tags: { profile: 'flatTags', edges: { embedded: 'tags' } } } } as never);
      /** How many records `load` read. */
      const read = () => rowsTo(1000).filter((r) => tc.space().nodes.has(nodeId(r.id))).length;
      return { tc, asked, read };
    };
    const slice = (rows: Item[], page: number, size: number) => rows.slice((page - 1) * size, page * size);

    it('a server that ignores the page asked for does not hold `load`', async () => {
      const { tc, asked } = over(() => ({ data: rowsTo(5), total: 9000 }));
      await tc.load();
      expect(asked.length).toBeLessThanOrEqual(3);
    });

    it('a page refused while the count says there is more fails `load`: it never gives a part as the whole', async () => {
      for (const status of [400, 404, 503]) {
        const { tc } = over((page, size) => (page > 1 ? refusal(status) : { data: slice(rowsTo(250), page, size), total: 250 }));
        await expect(tc.load(), String(status)).rejects.toThrow(String(status));
      }
    });

    it('a page the server says is past the end is the end, when the count was an estimate too', async () => {
      for (const past of [{ status: 416 }, { code: 'PGRST103' }]) {
        const { tc, read } = over((page, size) => (page > 2 ? Promise.reject(Object.assign(new Error('range'), past)) : { data: slice(rowsTo(200), page, size), total: 250 }));
        await tc.load();
        expect(read()).toBe(200);
      }
    });

    it('a provider that gives no `total` is read to its end', async () => {
      const { tc, read } = over((page, size) => ({ data: slice(rowsTo(250), page, size) }));
      await tc.load();
      expect(read()).toBe(250);
      const refusing = over((page, size) => (page > 2 ? refusal(404) : { data: slice(rowsTo(200), page, size) }));
      await refusing.tc.load();
      expect(refusing.read()).toBe(200);
      for (const status of [400, 422]) {
        const few = over((page, size) => (page > 1 ? refusal(status) : { data: slice(rowsTo(5), page, size) }));
        await few.tc.load();
        expect(few.read()).toBe(5);
        // A window the server does not page beyond: a part is not given as the whole.
        const windowed = over((page, size) => (page > 2 ? refusal(status) : { data: slice(rowsTo(350), page, size) }));
        await expect(windowed.tc.load()).rejects.toThrow();
      }
      const capped = over((page, size) => ({ data: slice(rowsTo(250), page, Math.min(size, 50)) }));
      await capped.tc.load();
      expect(capped.read()).toBe(250);
      // An outage answered as an empty list, without a count, does not make an id free.
      const empty = over(() => ({ data: [] }));
      expect((await empty.tc.create({ id: 'r1', title: 'F' } as Item)).failed).toMatchObject([{ id: 'r1', code: 'recordRead' }]);
    });

    it('more rows than asked for, then a 404 past the end: all that is counted is there', async () => {
      const { tc, read } = over((page) => (page > 1 ? refusal(404) : { data: rowsTo(150), total: 150 }));
      await tc.load();
      expect(read()).toBe(150);
    });

    it('a page with nothing new now and then is not the end', async () => {
      const pages = [0, 0, 1, 1, 2].map((n) => rowsTo(300).slice(n * 100, (n + 1) * 100));
      const { tc, read } = over((page) => ({ data: pages[page - 1] ?? [], total: 500 }));
      await tc.load();
      expect(read()).toBe(300);
    });

    it('the page after the last refused as such: an id that is not there is free', async () => {
      for (const status of [404, 416]) {
        const { tc } = over((page, size) => (page > 2 ? refusal(status) : { data: slice(rowsTo(200), page, size), total: 200 }));
        expect((await tc.create({ id: 'new', title: 'N' } as Item)).failed, String(status)).toEqual([]);
      }
    });

    it('a page that could not be read never makes an id free, also when the count was reached', async () => {
      const failures = [400, 401, 403, 429, 503].map((status) => ({ status }));
      for (const failure of [...failures, {}]) {
        // 250 records, a count that stops at 200, and the page behind it does not come.
        const { tc } = over((page, size) => (page > 2 ? Promise.reject(Object.assign(new Error('fetch failed'), failure)) : { data: slice(rowsTo(250), page, size), total: 200 }));
        expect((await tc.create({ id: 'r220', title: 'again' } as Item)).failed, JSON.stringify(failure)).toMatchObject([{ id: 'r220', code: 'recordRead' }]);
      }
    });
  });

  for (const { name, make: backing } of BACKINGS) {
    it(`fails alone, and with what it is linked to (${name})`, async () => {
      const b = await backing();
      const inner = createInMemoryProvider<Item>(items(), { idField: 'id' });
      const bad = new Set<string>();
      let writes = 0;
      const provider = {
        ...inner,
        getOne: (id: string) => (bad.has(id) ? Promise.reject(new Error('403')) : inner.getOne(id)),
        getList: (p: Parameters<typeof inner.getList>[0]) => (bad.size ? Promise.reject(new Error('403')) : inner.getList(p)),
        update: (id: string, patch: Partial<Item>) => (writes++, inner.update(id, patch)),
        delete: (id: string) => (writes++, inner.delete(id)),
      };
      const tc = defineTaggedCollection<Item>({ provider, spaces: { tags: await b.space({ seed: items() }) } } as never);
      await tc.load();
      bad.add('b');
      const r = await tc.tag(['a', 'b', 'c'], 'new');
      expect(r.succeeded).toEqual(['a', 'c']);
      expect(r.failed).toMatchObject([{ id: 'b', code: 'recordRead' }]);
      expect([groupsOf(tc, 'a'), groupsOf(tc, 'b')].map((g) => g.includes('new'))).toEqual([true, false]);
      writes = 0;
      const merged = await tc.mergeItems('b', 'a');
      expect(merged.failed.map((f) => f.code)).toEqual(['recordRead', 'recordRead']);
      expect(writes).toBe(0);
      expect(groupsOf(tc, 'b')).toContain('urgent');
      await b.dispose();
    });
  }
});

for (const { name, make } of BACKINGS) {
  describe(`operations — ${name}`, () => {
    let backing: Backing;
    let tc: TaggedCollection<Item>;
    const embedded = name === 'embedded';
    const record = async (id: string) => tc.provider.getOne(id);

    beforeEach(async () => {
      backing = await make();
      tc = defineTaggedCollection<Item>({
        provider: createInMemoryProvider(items()),
        spaces: { tags: await backing.space({ seed: items() }) },
      });
      await tc.load();
    });
    afterEach(() => backing.dispose());

    it('loads the memberships', () => {
      expect(groupsOf(tc, 'a')).toEqual(['work']);
      expect(groupsOf(tc, 'b')).toEqual(['urgent', 'work']);
      expect(groupsOf(tc, 'c')).toEqual([]);
    });

    it('tag: bulk, one undo step', async () => {
      await undoable(
        tc,
        () => tc.tag(['a', 'c', 'd'], 'urgent'),
        async (r) => {
          expect(r.succeeded).toEqual(['a', 'c', 'd']);
          expect(groupsOf(tc, 'a')).toEqual(['urgent', 'work']);
          expect(groupsOf(tc, 'd')).toEqual(['urgent']);
          if (embedded) {
            expect((await record('a')).tags).toEqual(['work', 'urgent']); // appended, order kept
            expect((await record('d')).tags).toEqual(['urgent']);
          }
        },
      );
    });

    it('tag: an item already in the group is a success that changes nothing', async () => {
      const r = await tc.tag(['b'], 'work');
      expect(r).toMatchObject({ ok: true, succeeded: ['b'], failed: [] });
      expect(r.inverse.items).toEqual([]);
    });

    it('tag: a missing record fails alone', async () => {
      const r = await tc.tag(['a', 'nope'], 'urgent');
      expect(r.succeeded).toEqual(['a']);
      expect(r.failed).toMatchObject([{ id: 'nope', code: 'notFound' }]);
      expect(groupsOf(tc, 'a')).toContain('urgent');
    });

    it('untag', async () => {
      await undoable(
        tc,
        () => tc.untag(['a', 'b'], 'work'),
        async () => {
          expect(groupsOf(tc, 'a')).toEqual([]);
          expect(groupsOf(tc, 'b')).toEqual(['urgent']);
          if (embedded) {
            expect((await record('b')).tags).toEqual(['urgent']);
            // Nobody is in `work` any more, and a reload would not derive it: it goes.
            expect(tc.space().nodes.has('work' as never)).toBe(false);
          } else {
            // A store's group is a real node: it stays, empty.
            expect(tc.space().nodes.has('work' as never)).toBe(true);
          }
        },
      );
    });

    it('bulkTag: add and remove several groups on several items, as one operation', async () => {
      await undoable(
        tc,
        () => tc.bulkTag(['a', 'b', 'c'], { add: ['later', 'home'], remove: ['work'] }),
        () => {
          expect(groupsOf(tc, 'a')).toEqual(['home', 'later']);
          expect(groupsOf(tc, 'b')).toEqual(['home', 'later', 'urgent']);
          expect(groupsOf(tc, 'c')).toEqual(['home', 'later']);
        },
      );
    });

    it('removeFromGroup is membership only: the record, the group and the other memberships stay', async () => {
      await undoable(
        tc,
        () => tc.removeFromGroup('b', 'work'),
        async () => {
          expect(groupsOf(tc, 'b')).toEqual(['urgent']);
          expect(groupsOf(tc, 'a')).toEqual(['work']);
          expect((await record('b')).title).toBe('Beta');
        },
      );
    });

    it('create with groups: the record and its edges together', async () => {
      await undoable(
        tc,
        () => tc.create({ id: 'e', title: 'Epsilon' }, { groups: ['work', 'new'] }),
        async (r) => {
          expect(r.succeeded).toEqual(['e']);
          expect(r.record).toMatchObject({ id: 'e', title: 'Epsilon' });
          expect(groupsOf(tc, 'e')).toEqual(['new', 'work']);
          if (embedded) expect((await record('e')).tags).toEqual(['work', 'new']);
        },
      );
    });

    it('create without an id: the provider assigns one, and the edges use it', async () => {
      const r = await tc.create({ title: 'Anonymous' } as Item, { groups: ['work'] });
      expect(r.ok).toBe(true);
      const id = String(r.record!.id);
      expect(r.succeeded).toEqual([id]);
      expect(groupsOf(tc, id)).toEqual(['work']);
      await tc.revert(r.inverse);
      await expect(tc.provider.getOne(id)).rejects.toThrow();
      expect(groupsOf(tc, id)).toEqual([]);
    });

    it('create of an existing id fails, writing nothing', async () => {
      const before = await state(tc);
      const r = await tc.create({ id: 'a', title: 'again' }, { groups: ['x'] });
      expect(r.failed).toMatchObject([{ id: 'a', code: 'exists' }]);
      expect(await state(tc)).toEqual(before);
    });

    it('deleteItem: the record and its memberships', async () => {
      await undoable(
        tc,
        () => tc.deleteItem('b'),
        async () => {
          await expect(record('b')).rejects.toThrow();
          expect(tc.space().nodes.has('b' as never)).toBe(false);
          expect(groupsOf(tc, 'b')).toEqual([]);
          expect(groupsOf(tc, 'a')).toEqual(['work']);
        },
      );
    });

    it('deleteGroup: the node and every edge touching it; the members stay', async () => {
      await undoable(
        tc,
        () => tc.deleteGroup('work'),
        async (r) => {
          expect(r.ok).toBe(true);
          expect(r.succeeded).toContain('work'); // the group, in either mode
          if (embedded) expect(r.succeeded).toEqual(['a', 'b', 'work']); // and the members it rewrote
          expect(tc.space().nodes.has('work' as never)).toBe(false);
          expect(groupsOf(tc, 'a')).toEqual([]);
          expect(groupsOf(tc, 'b')).toEqual(['urgent']);
          expect((await record('a')).title).toBe('Alpha');
          if (embedded) expect((await record('b')).tags).toEqual(['urgent']);
        },
      );
    });

    it('deleteGroup of an unknown group fails as notFound', async () => {
      const r = await tc.deleteGroup('nope');
      expect(r.failed).toMatchObject([{ id: 'nope', code: 'notFound' }]);
    });

    it('mergeGroups: memberships re-pointed (no duplicates), the merged group deleted', async () => {
      await tc.tag(['c'], 'todo');
      await undoable(
        tc,
        () => tc.mergeGroups('work', 'urgent'),
        async () => {
          expect(tc.space().nodes.has('work' as never)).toBe(false);
          expect(groupsOf(tc, 'a')).toEqual(['urgent']);
          expect(groupsOf(tc, 'b')).toEqual(['urgent']); // was in both: once
          expect(groupsOf(tc, 'c')).toEqual(['todo']);
          if (embedded) {
            expect((await record('a')).tags).toEqual(['urgent']);
            expect((await record('b')).tags).toEqual(['urgent']);
          }
        },
      );
    });

    it('renameGroup by id: the members follow, in place', async () => {
      await undoable(
        tc,
        () => tc.renameGroup('work', 'job', { by: 'id' }),
        async (r) => {
          expect(r.ok).toBe(true);
          expect(tc.space().nodes.has('work' as never)).toBe(false);
          expect(groupsOf(tc, 'a')).toEqual(['job']);
          expect(groupsOf(tc, 'b')).toEqual(['job', 'urgent']);
          if (embedded) expect((await record('b')).tags).toEqual(['job', 'urgent']); // took work's place
        },
      );
    });

    it('renameGroup to an existing group is refused (that is a merge)', async () => {
      const r = await tc.renameGroup('work', 'urgent', { by: 'id' });
      expect(r.failed).toMatchObject([{ id: 'work', code: 'groupExists' }]);
    });

    if (embedded) {
      it('renameGroup by label is refused: the field stores ids', async () => {
        await expect(tc.renameGroup('work', 'Work', { by: 'label' })).rejects.toThrow(/rename by id/);
      });
    } else {
      it('renameGroup by label (the store default): the id and every edge stay', async () => {
        await undoable(
          tc,
          () => tc.renameGroup('work', 'Work & Career'),
          () => {
            expect(tc.space().nodes.get('work' as never)?.label).toBe('Work & Career');
            expect(groupsOf(tc, 'a')).toEqual(['work']);
          },
        );
      });

      it('a rename undone after someone renamed again is refused, not overwritten', async () => {
        const r = await tc.renameGroup('work', 'Work');
        await tc.renameGroup('work', 'Job');
        const undo = await tc.revert(r.inverse);
        expect(undo.ok).toBe(false);
        expect(undo.failed[0]).toMatchObject({ code: 'conflict' });
        expect(undo.failed[0]!.reason).toMatch(/changed since/);
        expect(tc.space().nodes.get('work' as never)?.label).toBe('Job');
      });

      it('tag with an edge kind (store spaces only)', async () => {
        const r = await tc.tag(['c'], 'work', { kind: 'is_a' });
        expect(r.ok).toBe(true);
        expect([...tc.space().edges.values()].some((e) => e.child === 'c' && e.kind === 'is_a')).toBe(true);
      });
    }

    it('several operations undone in reverse order (as an app history does) restore the start', async () => {
      const start = await state(tc);
      const steps = [
        await tc.tag(['a', 'c'], 'urgent'),
        await tc.create({ id: 'e', title: 'Epsilon' }, { groups: ['urgent'] }),
        await tc.mergeGroups('urgent', 'work'),
        await tc.deleteItem('a'),
        await tc.untag(['b'], 'work'),
      ];
      for (const s of steps) expect(s.failed).toEqual([]);
      for (const s of steps.reverse()) expect((await tc.revert(s.inverse)).failed).toEqual([]);
      expect(await state(tc)).toEqual(start);
    });
  });
}
