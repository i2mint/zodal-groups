/**
 * `setGroups` on `renderTree` and `renderColumns` (issue #79): a new model, the same view.
 */

import { describe, expect, it, vi } from 'vitest';
import { defineGroups, nodeId as id } from '@zodal/groups-core';
import { renderColumns, renderTree } from '../src/index.js';

/** music → rock → stones; music → jazz */
function model({ without = [] as string[], extra = [] as [string, string][] } = {}) {
  const pairs: [string, string][] = [['music', 'rock'], ['rock', 'stones'], ['music', 'jazz'], ...extra];
  const groups = defineGroups({ profile: 'polyhierarchy' });
  for (const [parent, child] of pairs) if (!without.includes(parent) && !without.includes(child)) groups.add(child, parent);
  return groups;
}

const mount = () => {
  const el = document.createElement('div');
  document.body.replaceChildren(el);
  return el;
};
const focused = () => (document.activeElement as HTMLElement).dataset.nodeId;
const rowIds = (el: HTMLElement) => Array.from(el.querySelectorAll<HTMLElement>('[data-node-id]'), (r) => r.dataset.nodeId);
const row = (el: HTMLElement, node: string) => el.querySelector<HTMLElement>(`[data-node-id="${node}"]`)!;

describe('renderTree setGroups', () => {
  it('keeps the element, expansion, selection and focus', () => {
    const el = mount();
    const onSelect = vi.fn();
    const tree = renderTree(el, model(), { onSelect });
    tree.reveal([id('music'), id('rock'), id('stones')]);
    row(el, 'stones').focus();
    const root = tree.element;

    tree.setGroups(model({ extra: [['music', 'folk']] }));

    expect(tree.element).toBe(root);
    expect(rowIds(el)).toEqual(expect.arrayContaining(['folk', 'stones']));
    expect(tree.selected()).toBe('stones');
    expect(focused()).toBe('stones');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps focus in the tree when the focused row is gone, and listens against the new model', () => {
    const el = mount();
    const tree = renderTree(el, model());
    tree.reveal([id('music'), id('jazz')]);
    row(el, 'jazz').focus();

    tree.setGroups(model({ without: ['jazz'], extra: [['music', 'folk'], ['folk', 'dylan']] }));

    expect(tree.element.contains(document.activeElement)).toBe(true);
    expect(el.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
    row(el, 'folk').click(); // a group that only the new model has expands
    expect(rowIds(el)).toContain('dylan');
  });

  it('does not take focus it did not have', () => {
    const el = mount();
    const tree = renderTree(el, model());
    tree.setGroups(model());
    expect(document.activeElement).toBe(document.body);
  });
});

describe('renderColumns setGroups', () => {
  it('keeps the trail and the focused row, including one that is not selected', () => {
    const el = mount();
    const columns = renderColumns(el, model());
    columns.reveal([id('music'), id('rock')]);
    row(el, 'jazz').focus();

    columns.setGroups(model({ extra: [['music', 'folk']] }));

    expect(el.querySelectorAll('.zg-column')).toHaveLength(3);
    expect(rowIds(el)).toEqual(expect.arrayContaining(['folk', 'stones']));
    expect(focused()).toBe('jazz');
    expect(row(el, 'jazz').tabIndex).toBe(0);
  });

  it('cuts the trail where it no longer leads, and keeps focus inside', () => {
    const el = mount();
    const columns = renderColumns(el, model());
    columns.reveal([id('music'), id('rock'), id('stones')]);
    row(el, 'stones').focus();

    columns.setGroups(model({ without: ['rock', 'stones'] }));

    expect(el.querySelectorAll('.zg-column')).toHaveLength(2);
    expect(row(el, 'music').getAttribute('aria-selected')).toBe('true');
    expect(columns.element.contains(document.activeElement)).toBe(true);
  });
});

describe('setGroups: what the model no longer has', () => {
  const empty = () => defineGroups({ profile: 'polyhierarchy' });

  it.each([
    ['tree', renderTree],
    ['columns', renderColumns],
  ] as const)('%s keeps focus through an empty model and back', (_name, mountView) => {
    const el = mount();
    const view = mountView(el, model());
    el.querySelector<HTMLElement>('[tabindex="0"][data-node-id]')!.focus();

    view.setGroups(empty());
    expect(document.activeElement).toBe(view.element);
    view.setGroups(model());
    expect(focused()).toBe('music');
  });

  it('a removed selection does not come back', () => {
    const tree = renderTree(mount(), model(), { initialSelected: id('jazz') });
    tree.setGroups(model({ without: ['jazz'] }));
    expect(tree.selected()).toBeUndefined();
    tree.setGroups(model());
    expect(tree.selected()).toBeUndefined();
  });

  it('columns reach a former root through its new parent, focus following', () => {
    const el = mount();
    const columns = renderColumns(el, model());
    columns.reveal([id('music'), id('rock')]);
    row(el, 'rock').focus();

    columns.setGroups(model({ extra: [['library', 'music']] }));

    expect(columns.trail()).toEqual(['library', 'music', 'rock']);
    expect(focused()).toBe('rock');
  });

  it('columns keep focus on a root outside the trail when the trail moves right', () => {
    const el = mount();
    const columns = renderColumns(el, model({ extra: [['art', 'paint']] }));
    columns.reveal([id('music'), id('rock')]);
    row(el, 'art').focus();
    columns.setGroups(model({ extra: [['art', 'paint'], ['library', 'music']] }));
    expect(focused()).toBe('art');
  });

  it('the tree stays open, selected and focused when a root gains a parent', () => {
    const el = mount();
    const tree = renderTree(el, model());
    tree.reveal([id('music'), id('rock'), id('stones')]);
    row(el, 'stones').focus();

    tree.setGroups(model({ extra: [['library', 'music']] }));

    expect(rowIds(el)).toEqual(expect.arrayContaining(['library', 'music', 'rock', 'stones']));
    expect(tree.selected()).toBe('stones');
    expect(focused()).toBe('stones');
  });

  it('the tree does not open a new parent over a collapsed, unused former root', () => {
    const el = mount();
    const tree = renderTree(el, model());
    tree.setGroups(model({ extra: [['library', 'music']] }));
    expect(tree.expanded()).toEqual([]);
  });

  it('columns say where the trail was cut', () => {
    const columns = renderColumns(mount(), model());
    columns.reveal([id('music'), id('rock'), id('stones')]);
    columns.setGroups(model({ without: ['rock'] }));
    expect(columns.trail()).toEqual(['music']);
  });
});
