/**
 * Label families (`@zodal/ui/logic`) stored as membership edges: the round trip, the slot rule, the
 * controller's undo over a store, and a second writer.
 */

import { describe, expect, it, vi } from 'vitest';
import { createLabelController, defineLabelScheme, TRIAGE_LABEL_SCHEME, type LabelScheme } from '@zodal/ui/logic';
import {
  allLabels,
  createLabelBinding,
  labelItemDelta,
  labelsOf,
  labelSchemeDelta,
  labelSchemePlan,
  LabelSaveError,
  LabelSchemeError,
} from '../src/labels.js';
import { applyDelta, createGroupSpace, createMemoryGroupStore, isGroup, nodeId, type GroupSpace } from '../src/index.js';

const scheme: LabelScheme = defineLabelScheme({
  families: [
    { id: 'archive', name: 'Archive', slot: 'triage', labels: [{ id: 'archive/done', name: 'Done' }, { id: 'archive/later', name: 'Later' }] },
    { id: 'save', name: 'Save', slot: 'triage', labels: [{ id: 'save/read', name: 'Read' }] },
    { id: 'star', name: 'Star' },
  ],
  marks: [{ id: 'copied', name: 'Copied' }],
});

const space0 = (): GroupSpace => createGroupSpace({ profile: 'labels' });
const apply = (space: GroupSpace, delta: ReturnType<typeof labelItemDelta>): GroupSpace => {
  const r = applyDelta(space, delta);
  if (!r.ok) throw new Error(r.violations.map((v) => v.message).join('; '));
  return r.value;
};

describe('the scheme as nodes and edges', () => {
  it('a family is a node, its labels its children, and the slot a root with an exclusive family rule', () => {
    const s = apply(space0(), labelSchemeDelta(space0(), scheme));
    expect(s.nodes.get(nodeId('slot:triage'))?.family).toEqual({ maxPerItem: 1 });
    expect(isGroup(s, nodeId('archive'))).toBe(true);
    expect([...s.edges.values()].map((e) => `${e.parent}>${e.child}`).sort()).toEqual([
      'archive>archive/done', 'archive>archive/later', 'labels:free>copied', 'save>save/read', 'slot:triage>archive', 'slot:triage>save',
    ]);
  });

  it('installing it again changes nothing', () => {
    const s = apply(space0(), labelSchemeDelta(space0(), scheme));
    expect(labelSchemeDelta(s, scheme)).toEqual({});
  });
});

describe('an item\'s labels, read and written', () => {
  it('round trips a flat list: specific labels, a family alone, a mark, a free label', () => {
    const lists = [['archive/done', 'star', 'copied'], ['save'], ['star', 'urgent'], []];
    for (const labels of lists) {
      const s = apply(space0(), labelItemDelta(space0(), scheme, 'msg-1', labels));
      expect(labelsOf(s, scheme, 'msg-1').sort()).toEqual([...labels].sort());
    }
  });

  it('a typed label under a family becomes a child of it, a typed free label a child of the free root', () => {
    const s = apply(space0(), labelItemDelta(space0(), scheme, 'm', ['archive/q3', 'urgent']));
    expect(s.nodes.get(nodeId('archive/q3'))?.payload).toEqual({ zodalLabel: true });
    expect(s.edges.has(`label:${JSON.stringify(['archive', 'archive/q3'])}` as never)).toBe(true);
    expect(s.edges.has(`label:${JSON.stringify(['labels:free', 'urgent'])}` as never)).toBe(true);
    expect(labelsOf(s, scheme, 'm').sort()).toEqual(['archive/q3', 'urgent']);
  });

  it('groups that are not labels do not show up in an item\'s labels', () => {
    let s = apply(space0(), labelItemDelta(space0(), scheme, 'm', ['star']));
    s = apply(s, { addedNodes: [{ id: nodeId('project-x') }], added: [{ id: 'e1' as never, parent: nodeId('project-x'), child: nodeId('m'), kind: 'contains' }] });
    expect(labelsOf(s, scheme, 'm')).toEqual(['star']);
  });

  it('changing a label removes the edge it leaves and keeps the others: the delta is the difference', () => {
    let s = apply(space0(), labelItemDelta(space0(), scheme, 'm', ['archive/done', 'star']));
    const delta = labelItemDelta(s, scheme, 'm', ['archive/later', 'star']);
    expect(delta.removed).toHaveLength(1);
    expect(delta.added).toHaveLength(1);
    s = apply(s, delta);
    expect(labelsOf(s, scheme, 'm').sort()).toEqual(['archive/later', 'star']);
    expect(labelItemDelta(s, scheme, 'm', ['archive/later', 'star'])).toEqual({});
  });

  it('the slot is enforced by the model: two families of one slot cannot both hold the item', () => {
    const s = apply(space0(), labelItemDelta(space0(), scheme, 'm', ['archive/done']));
    const both = labelItemDelta(s, scheme, 'm', ['archive/done', 'save/read']);
    const r = applyDelta(s, both);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.violations[0]?.code).toBe('maxPerFamily');
  });

  it('allLabels lists every labelled item and no label node', () => {
    let s = apply(space0(), labelItemDelta(space0(), scheme, 'a', ['star']));
    s = apply(s, labelItemDelta(s, scheme, 'b', ['archive/done', 'copied']));
    expect(allLabels(s, scheme)).toEqual({ a: ['star'], b: expect.arrayContaining(['archive/done', 'copied']) });
    expect(Object.keys(allLabels(s, scheme)).sort()).toEqual(['a', 'b']);
  });
});

describe('a label controller over a store', () => {
  const make = async (store = createMemoryGroupStore({ profile: 'labels' })) => {
    const binding = createLabelBinding({ scheme, store });
    const controller = createLabelController({ scheme, labels: await binding.labels(), save: (id, labels) => binding.save(id, labels) });
    return { store, binding, controller };
  };

  it('what the controller applies is in the store, and undo takes it back out', async () => {
    const { binding, controller } = await make();
    controller.apply('m1', 'archive/done');
    await vi.waitFor(async () => expect(await binding.labelsOf('m1')).toEqual(['archive/done']));
    // The slot: saving another family replaces the first, as the controller's own logic does.
    const swap = controller.apply('m1', 'save/read')!;
    await vi.waitFor(async () => expect(await binding.labelsOf('m1')).toEqual(['save/read']));
    expect(swap.undo()).toBe(true);
    await vi.waitFor(async () => expect(await binding.labelsOf('m1')).toEqual(['archive/done']));
  });

  it('a bulk change over many items is one write, and none of its saves fails', async () => {
    const { store, binding } = await make();
    const saves: Promise<unknown>[] = [];
    const base = createLabelBinding({ scheme, store });
    const spy = { ...base, save: (id: string, labels: readonly string[]) => { const p = base.save(id, labels); saves.push(p); return p; } };
    const c = createLabelController({ scheme, save: (id, labels) => spy.save(id, labels) });
    const before = (await store.loadVersioned!()).space.revision;
    const ids = Array.from({ length: 25 }, (_, i) => `item-${i}`);
    c.apply(ids, 'star');
    await Promise.all(saves);
    expect(Object.keys(await binding.labels())).toHaveLength(25);
    expect((await store.loadVersioned!()).space.revision).toBe(before + 1);
  });

  it('a batch the store refuses is retried item by item: the bad one rejects, the rest land', async () => {
    const { binding } = await make();
    const results = await Promise.allSettled([
      binding.save('ok-1', ['archive/done']),
      binding.save('bad', ['archive/done', 'save/read']), // two families of one slot: the store refuses
      binding.save('ok-2', ['star']),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    const bad = (results[1] as PromiseRejectedResult).reason;
    expect(bad.violations[0]?.code).toBe('maxPerFamily');
    expect(Object.keys(await binding.labels()).sort()).toEqual(['ok-1', 'ok-2']);
  });

  it('a bulk change where one item is refused rejects that save and keeps the others', async () => {
    const { binding } = await make();
    const results = await Promise.allSettled([
      binding.save('ok-1', ['star']),
      binding.save('star', ['archive/done']), // an id that is a label
      binding.save('ok-2', ['star']),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(Object.keys(await binding.labels()).sort()).toEqual(['ok-1', 'ok-2']);
  });

  it('a controller started from the store sees what an earlier one saved', async () => {
    const store = createMemoryGroupStore({ profile: 'labels' });
    const first = await make(store);
    first.controller.apply('m1', 'star');
    await vi.waitFor(async () => expect(await first.binding.labelsOf('m1')).toEqual(['star']));
    const second = await make(store);
    expect(second.controller.labelsOf('m1')).toEqual(['star']);
  });

  it('works with the scheme shipped in @zodal/ui/logic', async () => {
    const store = createMemoryGroupStore({ profile: 'labels' });
    const binding = createLabelBinding({ scheme: TRIAGE_LABEL_SCHEME, store });
    const controller = createLabelController({ labels: await binding.labels(), save: (id, labels) => binding.save(id, labels) });
    const first = TRIAGE_LABEL_SCHEME.families[0]!.id;
    controller.apply('m1', first);
    await vi.waitFor(async () => expect(await binding.labelsOf('m1')).toEqual([first]));
  });
});

describe('ids that look alike', () => {
  it('an item filed under a family is no label, whatever its id looks like', () => {
    let s = apply(space0(), labelItemDelta(space0(), scheme, 'archive/123', ['star']));
    s = apply(s, { added: [{ id: 'e-x' as never, parent: nodeId('archive'), child: nodeId('archive/123'), kind: 'contains' }] });
    // Filed directly under `archive`, it holds the family label; it is read as an item, not as a typed label.
    expect(labelsOf(s, scheme, 'archive/123').sort()).toEqual(['archive', 'star']);
    expect(allLabels(s, scheme)['archive/123']?.sort()).toEqual(['archive', 'star']);
  });

  it('an item id that is a label, a slot root or the free root is refused', () => {
    const s = apply(space0(), labelSchemeDelta(space0(), scheme));
    for (const id of ['star', 'archive/done', 'slot:triage', 'labels:free', 'copied']) {
      expect(() => labelItemDelta(s, scheme, id, ['star'])).toThrow(LabelSaveError);
    }
  });

  it('a label that is the id of a node that is not a label is refused', () => {
    let s = apply(space0(), { addedNodes: [{ id: nodeId('project-x') }] });
    s = apply(s, labelSchemeDelta(s, scheme));
    expect(() => labelItemDelta(s, scheme, 'm', ['project-x'])).toThrow(/not a label/);
  });

  it('ids that contain the edge separator cannot collide', () => {
    let s = apply(space0(), labelItemDelta(space0(), scheme, 'a', ['b>c']));
    s = apply(s, labelItemDelta(s, scheme, 'a>b', ['c']));
    expect(labelsOf(s, scheme, 'a')).toEqual(['b>c']);
    expect(labelsOf(s, scheme, 'a>b')).toEqual(['c']);
  });

  it('a family dropped from the scheme keeps its labels readable', () => {
    const s = apply(space0(), labelItemDelta(space0(), scheme, 'm', ['archive/done', 'archive/q3']));
    const smaller: LabelScheme = defineLabelScheme({ families: [{ id: 'star', name: 'Star' }] });
    expect(labelsOf(s, smaller, 'm').sort()).toEqual(['archive/done', 'archive/q3']);
  });
});

describe('changing the scheme', () => {
  const v2: LabelScheme = defineLabelScheme({
    families: [
      { id: 'archive', name: 'Archive', slot: 'other', labels: [{ id: 'archive/done', name: 'Done' }] },
      { id: 'save', name: 'Save', slot: 'triage', labels: [{ id: 'save/read', name: 'Read' }] },
      { id: 'star', name: 'Star' },
    ],
  });

  it('a family moved to another slot loses its old slot edge, and saves keep working', async () => {
    const store = createMemoryGroupStore({ profile: 'labels' });
    await createLabelBinding({ scheme, store }).save('a', ['archive/done']);
    const binding = createLabelBinding({ scheme: v2, store });
    await binding.save('b', ['star']);
    const space = await store.load();
    expect(space.edges.has(`label:${JSON.stringify(['slot:triage', 'archive'])}` as never)).toBe(false);
    expect(space.edges.has(`label:${JSON.stringify(['slot:other', 'archive'])}` as never)).toBe(true);
    expect(await binding.labelsOf('a')).toEqual(['archive/done']);
  });

  describe('made stricter than the data (#88)', () => {
    /** `archive` and `save` do not exclude each other yet. */
    const loose = defineLabelScheme({ ...scheme, families: scheme.families.map(({ slot: _slot, ...family }) => family) });
    const slotEdges = (space: GroupSpace) =>
      scheme.families.filter((f) => space.edges.has(`label:${JSON.stringify(['slot:triage', f.id])}` as never)).map((f) => f.id);
    const start = async () => {
      const store = createMemoryGroupStore({ profile: 'labels' });
      const before = createLabelBinding({ scheme: loose, store });
      await before.save('both', ['archive/done', 'save/read']);
      await before.save('one', ['archive/done']);
      return { store, binding: createLabelBinding({ scheme, store }) };
    };

    it('saves of other items work, one at a time and in bulk, and so do those of the item that breaks it', async () => {
      const { store, binding } = await start();
      const revision = (await store.load()).revision;
      await Promise.all([binding.save('one', ['save/read']), binding.save('new', ['star', 'typed'])]);
      expect((await store.load()).revision).toBe(revision + 1); // the batch was not refused
      await binding.save('both', ['archive/done', 'save/read', 'star']);
      expect(await binding.labels()).toEqual({ both: ['archive/done', 'save/read', 'star'], one: ['save/read'], new: ['star', 'typed'] });
    });

    it('installScheme says which items hold labels that exclude each other, and stores the rest', async () => {
      const { store, binding } = await start();
      const conflicts = await binding.installScheme();
      expect(conflicts.map((v) => [v.code, v.node])).toEqual([['maxPerFamily', 'both']]);
      expect(slotEdges(await store.load())).toEqual(['archive']);
      const { revision } = await store.load();
      expect(await binding.installScheme()).toEqual(conflicts);
      expect((await store.load()).revision).toBe(revision); // nothing more to store
    });

    it('the save that settles the last such item stores the whole slot, which is enforced from then on', async () => {
      const { store, binding } = await start();
      await binding.save('one', ['star']);
      expect(slotEdges(await store.load())).toEqual(['archive']);
      await binding.save('both', ['save/read']);
      expect(slotEdges(await store.load())).toEqual(['archive', 'save']);
      expect(await binding.installScheme()).toEqual([]);
      await expect(binding.save('one', ['archive/done', 'save/read'])).rejects.toBeInstanceOf(LabelSaveError);
    });

    it('labelItemDelta alone gives a delta the space accepts; labelSchemeDelta is still the whole scheme', async () => {
      const space = await (await start()).store.load();
      expect(labelsOf(apply(space, labelItemDelta(space, scheme, 'one', ['star'])), scheme, 'one')).toEqual(['star']);
      const { delta, conflicts } = labelSchemePlan(space, scheme);
      expect(conflicts).toHaveLength(1);
      expect(applyDelta(space, delta).ok).toBe(true);
      expect(applyDelta(space, labelSchemeDelta(space, scheme)).ok).toBe(false);
    });

    it('names every item in the way at once, each once, however many families share the slot', async () => {
      const families = ['a', 'b', 'c'].map((id) => ({ id, name: id, labels: [{ id: `${id}/x`, name: 'x' }] }));
      const store = createMemoryGroupStore({ profile: 'labels' });
      const before = createLabelBinding({ scheme: defineLabelScheme({ families }), store });
      await before.save('ab', ['a/x', 'b/x']);
      await before.save('bc', ['b/x', 'c/x']);
      await before.save('abc', ['a/x', 'b/x', 'c/x']);
      const binding = createLabelBinding({ scheme: defineLabelScheme({ families: families.map((f) => ({ ...f, slot: 's' })) }), store });
      const items = async () => (await binding.installScheme()).map((v) => v.node).sort();
      expect(await items()).toEqual(['ab', 'abc', 'bc']);
      await binding.save('abc', ['a/x']);
      expect(await items()).toEqual(['ab', 'bc']);
      await binding.save('ab', ['a/x']);
      expect(await items()).toEqual(['bc']);
      await binding.save('bc', ['c/x']);
      expect(await items()).toEqual([]);
      await expect(binding.save('ab', ['a/x', 'c/x'])).rejects.toBeInstanceOf(LabelSaveError);
    });

    it('labelItemDelta completes the slot when its own change settles the last item', async () => {
      const space = await (await start()).store.load();
      expect(slotEdges(apply(space, labelItemDelta(space, scheme, 'both', ['save/read'])))).toEqual(['archive', 'save']);
    });

    it('a scheme with a node the space refuses is refused whole, and nothing is written', async () => {
      const { store, binding } = await start();
      const { revision } = await store.load();
      const broken = createLabelBinding({ scheme: { families: [{ id: 'new', name: 'New' }, { id: 'A', name: null as never }] }, store });
      await expect(broken.save('n', ['new'])).rejects.toThrow(/expected a string, got null/);
      await expect(broken.installScheme()).rejects.toBeInstanceOf(LabelSchemeError);
      expect((await store.load()).revision).toBe(revision);
      await binding.save('n', ['star']);
      expect(await binding.labelsOf('n')).toEqual(['star']);
    });

    it('a family under its slot by an edge with another id is in place; one moved elsewhere is reported', async () => {
      const store = createMemoryGroupStore({ profile: 'labels' });
      const binding = createLabelBinding({ scheme, store });
      await binding.installScheme();
      const move = async (parent: string, id: string) => {
        const space = await store.load();
        const [edge] = [...space.edges.values()].filter((e) => e.child === 'archive');
        const delta = { ...(space.nodes.has(nodeId('mine')) ? {} : { addedNodes: [{ id: nodeId('mine') }] }), removed: [edge!.id], added: [{ ...edge!, id: id as never, parent: nodeId(parent) }] };
        expect((await store.apply(delta)).ok).toBe(true);
      };
      await move('mine', 'm1');
      expect((await binding.installScheme()).map((v) => v.code)).toEqual(['maxParentsPerGroup']);
      await binding.save('m', ['star']);
      await move('slot:triage', 'm2');
      expect(await binding.installScheme()).toEqual([]);
      await expect(binding.save('m', ['archive/done', 'save/read'])).rejects.toBeInstanceOf(LabelSaveError);
    });

    it('installScheme waits its turn after the saves, and one that fails does not hold up the next', async () => {
      const { store, binding } = await start();
      const order: string[] = [];
      const save = binding.save('both', ['star']).then(() => order.push('save'));
      const install = binding.installScheme().then((left) => order.push(`install ${left.length}`));
      await Promise.all([save, install]);
      expect(order).toEqual(['save', 'install 0']);
      const refusing = createLabelBinding({ scheme, store: { ...createMemoryGroupStore({ profile: 'labels' }), apply: vi.fn(async () => ({ ok: false as const, violations: [{ code: 'malformed' as const, message: 'no.' }] })) } });
      await expect(refusing.installScheme()).rejects.toThrow(LabelSchemeError);
      await expect(refusing.save('m', ['star'])).rejects.toThrow(LabelSaveError);
      expect((await store.load()).nodes.size).toBeGreaterThan(0);
    });
  });

  it('the scheme is installed once per write, not once per item', async () => {
    const store = createMemoryGroupStore({ profile: 'labels' });
    const binding = createLabelBinding({ scheme, store });
    const before = (await store.load()).revision;
    await Promise.all(['a', 'b', 'c', 'd'].map((id) => binding.save(id, ['star'])));
    expect((await store.load()).revision).toBe(before + 1);
  });

  it('a node the scheme names that is already somebody\'s group is refused, not adopted', () => {
    const s = apply(space0(), { addedNodes: [{ id: nodeId('star') }] });
    expect(() => labelSchemeDelta(s, scheme)).toThrow(LabelSchemeError);
    expect(() => labelItemDelta(s, scheme, 'm', ['star'])).toThrow(LabelSchemeError);
  });

  it('a slot root or the free root is not a label an item can hold', async () => {
    const binding = createLabelBinding({ scheme, store: createMemoryGroupStore({ profile: 'labels' }) });
    await binding.save('m', ['star']);
    await expect(binding.save('m', ['slot:triage'])).rejects.toBeInstanceOf(LabelSaveError);
    await expect(binding.save('m', ['labels:free'])).rejects.toBeInstanceOf(LabelSaveError);
  });
});

describe('reads and writes agree on ids', () => {
  it('an unmarked node the scheme names is not a label on read either', () => {
    const s = apply(space0(), { addedNodes: [{ id: nodeId('star') }, { id: nodeId('m') }], added: [{ id: 'e1' as never, parent: nodeId('star'), child: nodeId('m'), kind: 'contains' }] });
    expect(labelsOf(s, scheme, 'm')).toEqual([]);
  });

  it('labelsOf of a label, a slot root or the free root is empty', async () => {
    const binding = createLabelBinding({ scheme, store: createMemoryGroupStore({ profile: 'labels' }) });
    await binding.save('m', ['star', 'archive/done']);
    expect(await binding.labelsOf('archive/done')).toEqual([]);
    expect(await binding.labelsOf('slot:triage')).toEqual([]);
  });

  it('a typed label may not take a slot-root or free-root id', async () => {
    const binding = createLabelBinding({ scheme, store: createMemoryGroupStore({ profile: 'labels' }) });
    await expect(binding.save('m', ['slot:foo'])).rejects.toBeInstanceOf(LabelSaveError);
    await expect(binding.save('m', ['labels:free'])).rejects.toBeInstanceOf(LabelSaveError);
  });
});

describe('the store\'s profile', () => {
  it('a profile that cannot hold the model is refused when the binding is made', () => {
    for (const profile of ['filesystem', 'flatTags'] as const) {
      expect(() => createLabelBinding({ scheme, store: createMemoryGroupStore({ profile }) })).toThrow(/cannot hold labels/);
    }
    expect(() => createLabelBinding({ scheme, store: createMemoryGroupStore({ profile: 'polyhierarchy' }) })).not.toThrow();
    // maxDepth counts nested groups: slot > family > label is two levels.
    const shallow = createMemoryGroupStore({ profile: 'polyhierarchy', overrides: { maxDepth: 2 } });
    expect(() => createLabelBinding({ scheme, store: shallow })).not.toThrow();
    const tooShallow = createMemoryGroupStore({ profile: 'polyhierarchy', overrides: { maxDepth: 1 } });
    expect(() => createLabelBinding({ scheme, store: tooShallow })).toThrow(/maxDepth 1/);
  });
});

describe('a second writer', () => {
  it('a save that loses the race re-reads and goes through; one that keeps losing is refused', async () => {
    const store = createMemoryGroupStore({ profile: 'labels' });
    let sabotage = 1;
    const raced = {
      ...store,
      async apply(delta: Parameters<typeof store.apply>[0], options?: Parameters<typeof store.apply>[1]) {
        if (sabotage-- > 0) await store.apply(labelItemDelta(await store.load(), scheme, 'other', ['star']));
        return store.apply(delta, options);
      },
    } as typeof store;
    const binding = createLabelBinding({ scheme, store: raced });
    await binding.save('m', ['archive/done']);
    expect(await binding.labelsOf('m')).toEqual(['archive/done']);
    expect(await binding.labelsOf('other')).toEqual(['star']);

    sabotage = Infinity;
    const stubborn = createLabelBinding({ scheme, store: raced, conflictRetries: 1 });
    const lost = await stubborn.save('n', ['star']).catch((e) => e);
    expect(lost).toBeInstanceOf(LabelSaveError);
    expect(lost.violations.map((v: { code: string }) => v.code)).toContain('conflict');
  });

  it('a refused write rejects the save, so the controller takes its change back', async () => {
    const store = createMemoryGroupStore({ profile: 'labels' });
    const binding = createLabelBinding({ scheme, store });
    await binding.save('m', ['archive/done']);
    const refused = await binding.save('m', ['archive/done', 'save/read']).catch((e) => e);
    expect(refused).toBeInstanceOf(LabelSaveError);
    expect(refused.violations[0]?.code).toBe('maxPerFamily');
    expect(await binding.labelsOf('m')).toEqual(['archive/done']);
  });

  it('refuses a conflictRetries that is not a whole number >= 0', () => {
    expect(() => createLabelBinding({ scheme, store: createMemoryGroupStore(), conflictRetries: -1 })).toThrow(/conflictRetries/);
  });
});

describe('a scheme that changes over data (#88)', () => {
  const work = defineLabelScheme({ families: [{ id: 'work', slot: 'area', labels: [{ id: 'work/x' }] }, { id: 'home', slot: 'area' }] });
  const homeOnly = defineLabelScheme({ families: [{ id: 'home', slot: 'area' }] });
  const bound = (s: LabelScheme, profile: 'labels' | 'thesaurus' = 'labels', store = createMemoryGroupStore({ profile })) => ({ store, binding: createLabelBinding({ scheme: s, store }) });
  const edges = (space: GroupSpace) => [...space.edges.values()].map((e) => `${e.parent}>${e.child}`).sort();

  it('a label typed before its family existed moves under it, whether the scheme lists it or not', async () => {
    const { store, binding } = bound(homeOnly);
    await binding.save('m', ['work/x', 'work/typed', 'work']);
    const later = bound(work, 'labels', store).binding;
    expect(await later.installScheme()).toEqual([]);
    expect(edges(await store.load())).toEqual(['slot:area>home', 'slot:area>work', 'work/typed>m', 'work/x>m', 'work>m', 'work>work/typed', 'work>work/x']);
    await later.save('m', ['work/x']);
    expect(await later.labelsOf('m')).toEqual(['work/x']);
    await expect(later.save('m', ['work/x', 'home'])).rejects.toBeInstanceOf(LabelSaveError);
    expect(labelSchemeDelta(await store.load(), work)).toEqual({});
  });

  it('an item that then holds two families of the slot is named, and the label stays where it is until it is changed', async () => {
    const { store, binding } = bound(homeOnly);
    await binding.save('m', ['work/x', 'home']);
    const later = bound(work, 'labels', store).binding;
    expect(await later.installScheme()).toMatchObject([{ code: 'maxPerFamily', node: 'm' }]);
    await later.save('other', ['work/x']);
    await later.save('m', ['work/x']);
    expect(await later.installScheme()).toEqual([]);
    await expect(later.save('other', ['work/x', 'home'])).rejects.toBeInstanceOf(LabelSaveError);
  });

  it('a label whose new place is refused keeps the one it has', async () => {
    // Both families are in the slot already, so moving the label is what the item is in the way of.
    const { store, binding } = bound(defineLabelScheme({ families: [{ id: 'work', slot: 'area' }, { id: 'home', slot: 'area' }], marks: [{ id: 'x' }] }));
    await binding.save('m', ['x', 'home']);
    const moved = { families: [{ id: 'work', slot: 'area', labels: [{ id: 'x' }] }, { id: 'home', slot: 'area' }] };
    const later = createLabelBinding({ scheme: moved, store });
    expect(await later.installScheme()).toMatchObject([{ code: 'maxPerFamily', node: 'm' }]);
    expect(edges(await store.load())).toContain('labels:free>x');
    await later.save('m', ['x']);
    expect(edges(await store.load())).toEqual(['slot:area>home', 'slot:area>work', 'work>x', 'x>m']);
  });

  it('a family dropped from the scheme leaves its slot; a label moved to another family leaves the first', async () => {
    const { store, binding } = bound(work);
    await binding.save('m', ['work/x']);
    const dropped = bound(homeOnly, 'labels', store).binding;
    await dropped.save('m', ['work/x', 'home']);
    expect((await dropped.labelsOf('m')).sort()).toEqual(['home', 'work/x']);
    const other = createLabelBinding({ scheme: { families: [{ id: 'job', labels: [{ id: 'work/x' }] }] }, store });
    await other.installScheme();
    expect(edges(await store.load())).toEqual(['home>m', 'job>work/x', 'work/x>m']);
  });

  it('another slot prefix leaves no slot edge behind', async () => {
    const { store, binding } = bound(work);
    await binding.save('m', ['work/x']);
    const later = createLabelBinding({ scheme: work, store, layout: { slotPrefix: 'one-of:' } });
    expect(await later.installScheme()).toEqual([]);
    expect(edges(await store.load()).filter((e) => e.endsWith('>work'))).toEqual(['one-of:area>work']);
    await expect(later.save('m', ['work/x', 'home'])).rejects.toBeInstanceOf(LabelSaveError);
  });

  it('a label whose payload was replaced is still a label', async () => {
    const { store, binding } = bound(work);
    await binding.save('m', ['work/x', 'typed']);
    await store.apply({ upsertNodes: ['work', 'work/x', 'typed', 'slot:area', 'labels:free'].map((id) => ({ id: nodeId(id), payload: { colour: 'red' } })) });
    expect((await binding.labelsOf('m')).sort()).toEqual(['typed', 'work/x']);
    await binding.save('m', ['work', 'typed', 'new']);
    expect((await binding.labelsOf('m')).sort()).toEqual(['new', 'typed', 'work']);
  });

  it('the mark is put back with the next save, so a label outlives the edges that told it', async () => {
    const { store, binding } = bound(defineLabelScheme({ families: [{ id: 'archive', slot: 't' }, { id: 'home', slot: 't' }], marks: [{ id: 'seen' }] }));
    await binding.save('m', ['archive', 'seen']);
    await store.apply({ upsertNodes: ['archive', 'seen'].map((id) => ({ id: nodeId(id), payload: { colour: 'red' } })) });
    const later = createLabelBinding({ scheme: { families: [{ id: 'home', slot: 't' }, { id: 'seen' }] }, store });
    await later.save('other', ['home']);
    expect((await later.labelsOf('m')).sort()).toEqual(['archive', 'seen']);
    expect((await store.load()).nodes.get(nodeId('archive'))?.payload).toMatchObject({ colour: 'red', zodalLabel: true });
    await binding.save('m', ['home']);
    expect(await binding.labelsOf('m')).toEqual(['home']);
  });

  it('a label moves to the family its name gives from wherever this module put it, not from where somebody else did', async () => {
    const { store, binding } = bound(homeOnly);
    await binding.save('m', ['work/x', 'work/mine']);
    const mine = [...(await store.load()).edges.values()].find((e) => e.child === 'work/mine' && e.parent === 'labels:free')!;
    await store.apply({ removed: [mine.id], added: [{ ...mine, id: 'theirs' as never, parent: nodeId('elsewhere') }] });
    const later = createLabelBinding({ scheme: work, store, layout: { freeRoot: 'free-2' } });
    expect(await later.installScheme()).toEqual([]);
    expect(edges(await store.load())).toEqual(expect.arrayContaining(['work>work/x', 'elsewhere>work/mine']));
    await expect(later.save('m', ['work/x', 'home'])).rejects.toBeInstanceOf(LabelSaveError);
    const job = createMemoryGroupStore({ profile: 'labels' });
    await createLabelBinding({ scheme: { families: [{ id: 'job', labels: [{ id: 'work/x' }] }] }, store: job }).save('m', ['work/x']);
    await expect(createLabelBinding({ scheme: work, store: job }).save('m', ['work/x', 'home'])).rejects.toBeInstanceOf(LabelSaveError);
  });

  it('a slot prefix the free root starts with does not take the free root for a slot', async () => {
    const store = createMemoryGroupStore({ profile: 'labels' });
    const binding = createLabelBinding({ scheme: homeOnly, store, layout: { slotPrefix: 'labels:' } });
    await binding.save('m', ['typed']);
    await binding.save('n', ['home']);
    expect(edges(await store.load())).toContain('labels:free>typed');
  });

  it('two labels that move together are no conflict of the item that holds both', async () => {
    const scheme = (first: string[], second: string[]) => ({
      families: [['a', first], ['b', second], ['c', []]].map(([id, labels]) => ({ id: id as string, slot: 't', labels: (labels as string[]).map((x) => ({ id: x })) })),
    });
    const store = createMemoryGroupStore({ profile: 'labels' });
    const before = createLabelBinding({ scheme: scheme(['x', 'z', 'y'], []), store });
    await Promise.all([before.save('m', ['x', 'z']), before.save('n', ['y'])]);
    // `y` cannot move: `n` holds a label of `c` too, by an edge from before the slot.
    const loose = createLabelBinding({ scheme: { families: scheme(['x', 'z', 'y'], []).families.map((f) => ({ ...f, slot: undefined })) }, store });
    await loose.save('n', ['y', 'c']);
    const conflicts = await createLabelBinding({ scheme: scheme([], ['x', 'z', 'y']), store }).installScheme();
    expect([...new Set(conflicts.map((v) => v.node))]).toEqual(['n']);
  });

  it('labels that can move together do, when another of that family was filed elsewhere', async () => {
    const scheme = (first: string[], second: string[]) => ({
      families: [{ id: 'a', slot: 't', labels: first.map((id) => ({ id })) }, { id: 'b', slot: 't', labels: second.map((id) => ({ id })) }],
    });
    const { store, binding } = bound(scheme(['x', 'z', 'y'], []));
    await Promise.all([binding.save('m', ['x', 'z']), binding.save('n', ['y'])]);
    const own = [...(await store.load()).edges.values()].find((e) => e.child === 'y')!;
    await store.apply({ removed: [own.id], added: [{ ...own, id: 'theirs' as never, parent: nodeId('elsewhere') }] });
    const later = createLabelBinding({ scheme: scheme([], ['x', 'z', 'y']), store });
    expect((await later.installScheme()).map((v) => v.code)).toEqual(['maxParentsPerGroup']);
    expect(edges(await store.load())).toEqual(expect.arrayContaining(['b>x', 'b>z', 'elsewhere>y']));
    expect(await later.labelsOf('m')).toEqual(['x', 'z']);
  });

  it('a label the scheme does not list moves out of another family too, whatever it is related to', async () => {
    const { store, binding } = bound({ families: [{ id: 'job', labels: [{ id: 'work/t' }] }] }, 'thesaurus');
    await binding.save('m', ['work/t']);
    await store.apply({ added: [{ id: 'rel' as never, parent: nodeId('elsewhere'), child: nodeId('work/t'), kind: 'related' as never }] });
    const later = createLabelBinding({ scheme: work, store });
    expect(await later.installScheme()).toEqual([]);
    expect(edges(await store.load())).toEqual(expect.arrayContaining(['work>work/t', 'elsewhere>work/t']));
    await expect(later.save('m', ['work/t', 'home'])).rejects.toBeInstanceOf(LabelSaveError);
  });

  it('a label whose payload has no room for the mark is not lost when its last edge would go', async () => {
    const two = { families: [{ id: 'archive', slot: 't' }, { id: 'home', slot: 't' }] };
    for (const payload of ['red', ['red'], 3, null]) {
      const { store, binding } = bound(two);
      await binding.save('m', ['archive']);
      await store.apply({ upsertNodes: [{ id: nodeId('archive'), payload }] });
      const without = createLabelBinding({ scheme: { families: [{ id: 'home', slot: 't' }] }, store });
      for (let i = 0; i < 2; i++) await without.save(`other-${i}`, ['home']);
      expect(await without.labelsOf('m')).toEqual(['archive']);
      await without.save('m', ['archive', 'home']); // out of the slot
      const slotless = createLabelBinding({ scheme: { families: [{ id: 'archive' }, { id: 'home', slot: 't' }] }, store });
      for (let i = 0; i < 2; i++) expect(await slotless.installScheme()).toEqual([]);
      expect((await slotless.labelsOf('m')).sort()).toEqual(['archive', 'home']);
      await slotless.save('m', ['archive']);
      expect(await binding.installScheme()).toEqual([]);
      await expect(binding.save('m', ['archive', 'home'])).rejects.toBeInstanceOf(LabelSaveError);
      expect(await binding.labelsOf('m')).toEqual(['archive']);
    }
  });

  it('such a label is not lost when its new slot is refused and its own labels move away', async () => {
    const { store, binding } = bound({ families: [{ id: 'work', labels: [{ id: 'x' }] }, { id: 'home', slot: 's' }] });
    await binding.save('m', ['work', 'home']);
    await store.apply({ upsertNodes: [{ id: nodeId('work'), payload: 'red' }] });
    const later = createLabelBinding({ scheme: { families: [{ id: 'work', slot: 's' }, { id: 'home', slot: 's', labels: [{ id: 'x' }] }] }, store });
    for (let i = 0; i < 2; i++) {
      expect((await later.installScheme()).map((v) => [v.code, v.node])).toEqual([['maxPerFamily', 'm']]);
      expect((await later.labelsOf('m')).sort()).toEqual(['home', 'work']);
    }
    await later.save('m', ['work']);
    expect(await later.installScheme()).toEqual([]);
    expect(edges(await store.load())).toEqual(expect.arrayContaining(['slot:s>work', 'home>x']));
  });

  it('keeping one such label takes nothing else back', async () => {
    const { store, binding } = bound({ families: [{ id: 'old', slot: 's' }, { id: 'home', slot: 's' }], marks: [{ id: 'star' }] });
    await binding.save('m', ['star', 'old']);
    await store.apply({ upsertNodes: ['labels:free', 'star'].map((id) => ({ id: nodeId(id), payload: 'red' })) });
    const later = createLabelBinding({ scheme: { families: [{ id: 'star' }, { id: 'home', slot: 's' }] }, store });
    await later.save('m', ['star', 'old', 'home']); // `old` has left the slot
    expect((await later.labelsOf('m')).sort()).toEqual(['home', 'old', 'star']);
  });

  it('such a label that somebody else filed does not make the scheme impossible to store', async () => {
    const { store, binding } = bound({ families: [{ id: 'work', labels: [{ id: 'x' }] }, { id: 'home' }] });
    await binding.save('m', ['work']);
    await store.apply({ upsertNodes: [{ id: nodeId('work'), payload: 'red' }], added: [{ id: 'theirs' as never, parent: nodeId('elsewhere'), child: nodeId('work'), kind: 'contains' as never }] });
    const later = createLabelBinding({ scheme: { families: [{ id: 'home', labels: [{ id: 'x' }] }] }, store });
    expect(await later.installScheme()).toEqual([]);
    await later.save('n', ['x']);
    expect(await later.labelsOf('n')).toEqual(['x']);
  });

  it('such a label survives while the slot it moves to is refused', async () => {
    const at = (slot: string) => ({ families: [{ id: 'archive', slot }, { id: 'home', slot: 'u' }] });
    const { store, binding } = bound(at('t'));
    await binding.save('m', ['archive', 'home']);
    await store.apply({ upsertNodes: [{ id: nodeId('archive'), payload: 'red' }] });
    const later = createLabelBinding({ scheme: at('u'), store });
    expect((await later.installScheme()).map((v) => [v.code, v.node])).toEqual([['maxPerFamily', 'm']]);
    expect((await later.labelsOf('m')).sort()).toEqual(['archive', 'home']);
  });

  it('a label the scheme lists twice is no conflict; one out of place and one item in the way are both reported', async () => {
    const twice = { families: [{ id: 'work', slot: 'area', labels: [{ id: 'work/x' }, { id: 'work/x' }] }, { id: 'home', slot: 'area' }] };
    expect(await createLabelBinding({ scheme: twice, store: createMemoryGroupStore({ profile: 'labels' }) }).installScheme()).toEqual([]);
    const { store, binding } = bound(defineLabelScheme({ families: [{ id: 'work', labels: [{ id: 'work/x' }] }, { id: 'home' }] }));
    await binding.save('m', ['work/x', 'home']);
    const mark = [...(await store.load()).edges.values()].find((e) => e.child === 'work/x')!;
    await store.apply({ removed: [mark.id], added: [{ ...mark, id: 'mine' as never, parent: nodeId('elsewhere') }] });
    const codes = (await bound(work, 'labels', store).binding.installScheme()).map((v) => v.code);
    expect(codes).toContain('maxParentsPerGroup');
    await binding.save('m', ['work', 'home']);
    expect((await bound(work, 'labels', store).binding.installScheme()).map((v) => [v.code, v.node])).toContainEqual(['maxPerFamily', 'm']);
  });
});

describe('bulk saves (#88)', () => {
  /** A store that counts its writes. */
  const counted = (refuse: (size: number) => boolean = () => false) => {
    const inner = createMemoryGroupStore({ profile: 'labels' });
    const count = { writes: 0 };
    const store = { ...inner, load: () => inner.load(), loadVersioned: () => inner.loadVersioned!(), apply: async (...args: Parameters<typeof inner.apply>) => {
      count.writes++;
      if (refuse((args[0].added ?? []).filter((e) => e.id.startsWith('label-item:')).length)) throw new Error('too large');
      return inner.apply(...args);
    } };
    return { store, count };
  };

  it('items the model refuses are left out of the one write, wherever they are', async () => {
    const { store, count } = counted();
    const binding = createLabelBinding({ scheme, store });
    const bad = new Set([0, 7, 8, 39]);
    const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => binding.save(`i${i}`, bad.has(i) ? ['archive', 'save'] : ['star', `new-${i % 3}`])));
    results.forEach((r, i) => expect(r.status, `i${i}`).toBe(bad.has(i) ? 'rejected' : 'fulfilled'));
    expect((results[7] as PromiseRejectedResult).reason).toMatchObject({ item: 'i7', violations: [{ code: 'maxPerFamily', node: 'i7' }] });
    expect(count.writes).toBe(1);
    expect(Object.keys(await binding.labels())).toHaveLength(36);
  });

  it('a new label in one save is known to the next, and an item saved before is no label', async () => {
    const { store } = counted();
    const binding = createLabelBinding({ scheme, store });
    const results = await Promise.allSettled([binding.save('a', ['new']), binding.save('new', ['star']), binding.save('b', ['a']), binding.save('c', ['c']), binding.save('d', ['new'])]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'rejected', 'rejected', 'fulfilled']);
    expect(await binding.labels()).toEqual({ a: ['new'], d: ['new'] });
  });

  it('a save is not refused for what another refused save would have made', async () => {
    const { store } = counted();
    const binding = createLabelBinding({ scheme, store });
    const all = (...saves: [string, string[]][]) => Promise.allSettled(saves.map(([id, labels]) => binding.save(id, labels))).then((r) => r.map((x) => x.status));
    expect(await all(['a', ['archive', 'save', 'zed']], ['zed', ['archive']])).toEqual(['rejected', 'fulfilled']);
    expect(await all(['p', ['archive', 'save']], ['q', ['p']])).toEqual(['rejected', 'fulfilled']);
    expect(await binding.labels()).toEqual({ zed: ['archive'], q: ['p'] });
    const { apply } = store;
    store.apply = async (delta, ...rest) => { if (delta.addedNodes?.some((n) => n.id === 'odd')) throw new Error('no'); return apply(delta, ...rest); };
    expect(await all(['r', ['odd']], ['odd', ['star']])).toEqual(['rejected', 'fulfilled']);
  });

  it('two saves of one item in one tick: the last wins; if it is refused, the one before it is stored', async () => {
    const { store } = counted();
    const binding = createLabelBinding({ scheme, store });
    const all = (...lists: string[][]) => Promise.allSettled(lists.map((labels) => binding.save('a', labels))).then((r) => r.map((x) => x.status));
    expect(await all(['archive'], ['save'])).toEqual(['fulfilled', 'fulfilled']);
    expect(await binding.labelsOf('a')).toEqual(['save']);
    expect(await all(['star'], ['archive'], ['archive', 'save'])).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    expect(await binding.labelsOf('a')).toEqual(['archive']);
  });

  it('one store error does not fail a save, whether it came before the write or after it', async () => {
    for (const at of ['before', 'after', 'read']) {
      const { store } = counted();
      const { apply, loadVersioned } = store;
      let isDown = true;
      const fail = () => { if (isDown) { isDown = false; throw new Error('blip'); } };
      store.apply = async (...args) => {
        if (at === 'before') fail();
        const result = await apply(...args);
        if (at === 'after') fail();
        return result;
      };
      store.loadVersioned = async () => { if (at === 'read') fail(); return loadVersioned(); };
      const binding = createLabelBinding({ scheme, store });
      for (const items of [['a'], ['b', 'c', 'd']]) {
        isDown = true;
        await Promise.all(items.map((id) => binding.save(id, ['star'])));
        expect(isDown).toBe(false);
        for (const id of items) expect(await binding.labelsOf(id)).toEqual(['star']);
      }
    }
  });

  it('a malformed save fails alone, and the last save of an item takes its turn then', async () => {
    const { store } = counted();
    const binding = createLabelBinding({ scheme, store });
    const settled = await Promise.allSettled([binding.save('a', ['star']), binding.save('b', [undefined as never]), binding.save('c', ['star'])]);
    expect(settled.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    const turns = await Promise.allSettled([binding.save('i3', ['x']), binding.save('i1', ['star']), binding.save('i3', ['x', 'i1'])]);
    expect(turns.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    expect(await binding.labels()).toMatchObject({ i1: ['star'], i3: ['x'] });
  });

  it('a store that does not take the batch gets its halves; one that cannot be read is read twice, not once per save', async () => {
    const { store, count } = counted((size) => size > 2);
    const binding = createLabelBinding({ scheme, store });
    await Promise.all(['a', 'b', 'c', 'd'].map((id) => binding.save(id, ['star'])));
    expect(count.writes).toBe(3);
    let reads = 0;
    const down = createLabelBinding({ scheme, store: { ...store, loadVersioned: async () => { reads++; throw new Error('offline'); } } });
    const results = await Promise.allSettled(['a', 'b', 'c'].map((id) => down.save(id, [])));
    expect(results.map((r) => (r as PromiseRejectedResult).reason?.message)).toEqual(['offline', 'offline', 'offline']);
    expect(reads).toBe(2);
  });
});
