/**
 * Miller columns: keyboard support per the WAI-ARIA listbox pattern (issue #74).
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { defineGroups } from '@zodal/groups-core';
import { renderColumns } from '../src/index.js';

let container: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '';
  container = document.createElement('div');
  document.body.appendChild(container);
});

const row = (id: string) => container.querySelector<HTMLElement>(`.zg-column-row[data-node-id="${id}"]`)!;
const key = (el: Element, k: string) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const stops = () => Array.from(container.querySelectorAll<HTMLElement>('.zg-column')).map((c) =>
  Array.from(c.querySelectorAll<HTMLElement>('[tabindex="0"]')).map((r) => r.dataset.nodeId));

function build() {
  const g = defineGroups({ profile: 'thesaurus' });
  g.add('a', 'root');
  g.add('b', 'root');
  g.add('a1', 'a');
  g.add('a2', 'a');
  return g;
}

describe('renderColumns keyboard', () => {
  it('has one tab stop per column at mount: the first row when nothing is selected', () => {
    renderColumns(container, build());
    expect(stops()).toEqual([['root']]);
  });

  it('Enter selects, opens the child column and keeps focus on the row', () => {
    const selected: string[] = [];
    renderColumns(container, build(), { onSelect: (id) => selected.push(id) });
    row('root').focus();
    key(row('root'), 'Enter');
    expect(selected).toEqual(['root']);
    expect(row('root').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(row('root'));
    expect(stops()).toEqual([['root'], ['a']]);
  });

  it('Space selects too', () => {
    renderColumns(container, build());
    row('root').focus();
    key(row('root'), ' ');
    expect(row('root').getAttribute('aria-selected')).toBe('true');
  });

  it('Up and Down move within a column, stopping at the ends, and move the tab stop', () => {
    const g = build();
    renderColumns(container, g);
    row('root').focus();
    key(row('root'), 'ArrowRight');
    expect(document.activeElement).toBe(row('a'));
    key(row('a'), 'ArrowDown');
    expect(document.activeElement).toBe(row('b'));
    expect(stops()[1]).toEqual(['b']);
    key(row('b'), 'ArrowDown');
    expect(document.activeElement).toBe(row('b'));
    key(row('b'), 'Home');
    expect(document.activeElement).toBe(row('a'));
    key(row('a'), 'End');
    expect(document.activeElement).toBe(row('b'));
    key(row('b'), 'ArrowUp');
    expect(document.activeElement).toBe(row('a'));
  });

  it('Right opens a group and moves into its column; on a leaf it does nothing', () => {
    renderColumns(container, build());
    row('root').focus();
    key(row('root'), 'ArrowRight');
    key(row('a'), 'ArrowRight');
    expect(document.activeElement).toBe(row('a1'));
    key(row('a1'), 'ArrowRight');
    expect(document.activeElement).toBe(row('a1'));
    expect(container.querySelectorAll('.zg-column')).toHaveLength(3);
  });

  it('Left returns to the parent row, un-selecting the child; at the first column it does nothing', () => {
    renderColumns(container, build());
    row('root').focus();
    key(row('root'), 'ArrowRight');
    key(row('a'), 'ArrowRight');
    key(row('a1'), 'ArrowLeft');
    expect(document.activeElement).toBe(row('a'));
    expect(row('a1').getAttribute('aria-selected')).toBe('false');
    key(row('a'), 'ArrowLeft');
    expect(document.activeElement).toBe(row('root'));
    expect(container.querySelectorAll('.zg-column')).toHaveLength(2);
    key(row('root'), 'ArrowLeft');
    expect(document.activeElement).toBe(row('root'));
  });

  it('ignores keys aimed at a control inside a row, and other keys', () => {
    renderColumns(container, build());
    const inner = document.createElement('button');
    row('root').appendChild(inner);
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    inner.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    const other = new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true });
    row('root').dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
  });
});
