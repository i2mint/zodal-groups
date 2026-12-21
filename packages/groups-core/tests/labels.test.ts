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
  LabelSaveError,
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
    expect(s.edges.has('label:archive>archive/q3' as never)).toBe(true);
    expect(s.edges.has('label:labels:free>urgent' as never)).toBe(true);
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

  it('several items in one change are saved item by item', async () => {
    const { binding, controller } = await make();
    controller.apply(['a', 'b', 'c'], 'star');
    await vi.waitFor(async () => expect(Object.keys(await binding.labels()).sort()).toEqual(['a', 'b', 'c']));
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
    await expect(stubborn.save('n', ['star'])).rejects.toBeInstanceOf(LabelSaveError);
  });

  it('a refused write rejects the save, so the controller takes its change back', async () => {
    const store = createMemoryGroupStore({ profile: 'labels' });
    const binding = createLabelBinding({ scheme, store });
    await binding.save('m', ['archive/done']);
    await expect(binding.save('m', ['archive/done', 'save/read'])).rejects.toThrow(/family|exclusive|maxPerFamily|falls under/i);
    expect(await binding.labelsOf('m')).toEqual(['archive/done']);
  });

  it('refuses a conflictRetries that is not a whole number >= 0', () => {
    expect(() => createLabelBinding({ scheme, store: createMemoryGroupStore(), conflictRetries: -1 })).toThrow(/conflictRetries/);
  });
});
