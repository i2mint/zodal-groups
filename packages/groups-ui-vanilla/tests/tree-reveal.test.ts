/**
 * `renderTree` view state from outside (issue #75): `reveal`, `select`, and expansion that survives a remount.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { defineGroups, nodeId } from '@zodal/groups-core';
import { renderTree } from '../src/index.js';

const build = () => {
  const g = defineGroups({ profile: 'polyhierarchy' });
  g.add('paper.pdf', 'reading');
  g.add('reading', 'research');
  g.add('reading', 'leisure');
  g.add('note', 'leisure');
  return g;
};
const id = nodeId;

let container: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '';
  container = document.createElement('div');
  document.body.appendChild(container);
});

const rows = () => [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')];
const selectedRows = () => rows().filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.dataset.key);

describe('renderTree view state from outside', () => {
  it('reveal expands the ancestors, selects the node and makes it the tab stop, without callbacks', () => {
    const calls: string[] = [];
    const t = renderTree(container, build(), { onSelect: () => calls.push('select'), onToggle: () => calls.push('toggle') });
    expect(rows().map((r) => r.dataset.nodeId)).toEqual(['research', 'leisure']);
    t.reveal([id('research'), id('reading'), id('paper.pdf')]);
    expect(rows().map((r) => r.dataset.nodeId)).toEqual(['research', 'reading', 'paper.pdf', 'leisure']);
    const row = rows().find((r) => r.dataset.nodeId === 'paper.pdf')!;
    expect(row.getAttribute('aria-selected')).toBe('true');
    expect(row.tabIndex).toBe(0);
    expect(rows().filter((r) => r.tabIndex === 0)).toHaveLength(1);
    expect(t.selected()).toBe('paper.pdf');
    expect(calls).toEqual([]);
    // only the revealed appearance opens: the twin's parent, leisure, stays closed
    expect(rows().find((r) => r.dataset.nodeId === 'leisure')!.getAttribute('aria-expanded')).toBe('false');
  });

  it('reveal scrolls the row into view when the browser can', () => {
    const t = renderTree(container, build());
    const scrolled: string[] = [];
    (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.dataset.nodeId!);
    };
    try {
      t.reveal([id('leisure'), id('note')]);
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
    expect(scrolled).toEqual(['note']);
  });

  it('reveal keeps focus where it was unless the tree had it', () => {
    const t = renderTree(container, build());
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    t.reveal([id('leisure'), id('note')]);
    expect(document.activeElement).toBe(outside);
    rows()[0]!.focus();
    t.reveal([id('research'), id('reading')]);
    expect(container.contains(document.activeElement)).toBe(true);
    expect((document.activeElement as HTMLElement).dataset.nodeId).toBe('reading');
  });

  it('select highlights the node in every appearance and clears with undefined; expansion is untouched', () => {
    const t = renderTree(container, build());
    t.reveal([id('research'), id('reading')]);
    t.reveal([id('leisure'), id('reading')]);
    t.select(id('reading'));
    expect(rows().filter((r) => r.dataset.nodeId === 'reading').every((r) => r.getAttribute('aria-selected') === 'true')).toBe(true);
    expect(t.selected()).toBe('reading');
    const before = t.expanded().sort();
    t.select(undefined);
    expect(selectedRows()).toEqual([]);
    expect(t.selected()).toBeUndefined();
    expect(t.expanded().sort()).toEqual(before);
  });

  it('expansion survives a remount through expanded() and initialExpanded', () => {
    const first = renderTree(container, build());
    first.reveal([id('research'), id('reading'), id('paper.pdf')]);
    const kept = first.expanded();
    first.destroy();
    const second = renderTree(container, build(), { initialExpanded: kept });
    expect(rows().map((r) => r.dataset.nodeId)).toEqual(['research', 'reading', 'paper.pdf', 'leisure']);
    second.select(id('paper.pdf'));
    expect(selectedRows()).toHaveLength(1);
  });

  it('a path that leads nowhere changes nothing and returns false', () => {
    const t = renderTree(container, build(), { initialExpanded: ['gone\u0000away'] });
    t.select(id('note'));
    const before = { e: t.expanded(), s: t.selected(), html: container.innerHTML };
    expect(t.reveal([id('nope'), id('nothing')])).toBe(false);
    expect(t.reveal([id('research'), id('note')])).toBe(false); // right root, no such edge
    expect(t.reveal([])).toBe(false);
    expect({ e: t.expanded(), s: t.selected(), html: container.innerHTML }).toEqual(before);
    expect(rows().filter((r) => r.tabIndex === 0)).toHaveLength(1);
  });

  it('reveal returns true, and a root path just selects', () => {
    const t = renderTree(container, build());
    expect(t.reveal([id('leisure')])).toBe(true);
    expect(t.selected()).toBe('leisure');
    expect(t.expanded()).toEqual([]);
  });

  it('ArrowDown continues from the revealed row', () => {
    const t = renderTree(container, build());
    t.reveal([id('leisure'), id('note')]);
    const note = rows().find((r) => r.dataset.nodeId === 'note')!;
    note.focus();
    note.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    expect((document.activeElement as HTMLElement).dataset.nodeId).toBe('reading');
  });

  it('select moves the tab stop to the selected row; initialSelected restores it on a remount', () => {
    const t = renderTree(container, build());
    t.select(id('leisure'));
    expect(rows().find((r) => r.tabIndex === 0)!.dataset.nodeId).toBe('leisure');
    const kept = t.selected()!;
    t.destroy();
    const next = renderTree(container, build(), { initialSelected: kept });
    expect(next.selected()).toBe('leisure');
    expect(container.querySelectorAll('.is-selected')).toHaveLength(1);
  });
});
