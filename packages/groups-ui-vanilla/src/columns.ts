/**
 * A vanilla Miller-columns renderer — the view that handles polyhierarchy best.
 *
 * Worth stating plainly, because it is counter-intuitive: this is a *better* default than the tree
 * for a polyhierarchical space, and not for aesthetic reasons. **A column stack is a path.** When
 * the user has clicked `Archive → Research → Reading`, the question "which of `Reading`'s three
 * parents am I looking at it under?" is answered by the screen itself — the answer is the column to
 * the left. The tree view has to *invent* an answer to that question, then key its expansion state
 * correctly so the node doesn't spontaneously open in two places, then explain the situation to a
 * screen reader. The column browser never asks the question.
 *
 * That is why the whole view state here is **one array** — the selection trail — where a tree needs
 * a `Set<pathKey>` of expansions plus a separate selection.
 *
 * Keyboard (WAI-ARIA listbox, matching `renderTree`): one tab stop per column (the selected row,
 * else the first); ↑/↓/Home/End move within a column; → opens a group and moves into its column;
 * ← goes back to the parent row; Enter/Space select.
 */

import type { EdgeKind, Groups, NodeId, PathNode } from '@zodal/groups-core';
import { FINE_POINTER, mediaMatches } from './media.js';

export interface ColumnsRendererOptions {
  readonly onSelect?: (nodeId: NodeId, trail: readonly NodeId[]) => void;
  readonly onChange?: () => void;
  /** Enable drag-and-drop. Default `true`: where the pointer is fine (`(pointer: fine)`), never on touch. */
  readonly draggable?: boolean;
}

export interface ColumnsRenderer<P = unknown> {
  render(): void;
  /**
   * Show another model (the host rebuilt its `Groups`) in the same columns: the trail is kept as far
   * as it still leads somewhere (a first node that gained a parent is reached through it), and so are
   * the horizontal scroll and focus (a focused row that is gone hands focus to the tab stop of its
   * column, or of the last column left). Calls no callback: read `trail()` if you follow the selection.
   */
  setGroups(groups: Groups<P>): void;
  /** The selection trail, root first: the whole view state. */
  trail(): readonly NodeId[];
  /** Navigate to a node by its path — e.g. from a search result or a breadcrumb. */
  reveal(path: readonly NodeId[]): void;
  destroy(): void;
  readonly element: HTMLElement;
}

export function renderColumns<P>(
  container: HTMLElement,
  groups: Groups<P>,
  options: ColumnsRendererOptions = {},
): ColumnsRenderer<P> {
  const { draggable = true } = options;

  /** The entire view state of a column browser. One array. */
  let trail: NodeId[] = [];
  let dragging: { nodeId: NodeId; parent?: NodeId; kind?: EdgeKind } | null = null;

  const root = document.createElement('div');
  root.className = 'zg-columns';
  root.tabIndex = -1; // not a tab stop: where focus waits when a new model has no row to give it
  container.appendChild(root);

  /** The columns as last drawn, for the keyboard (which column and row a focused element is). */
  let shown: ReturnType<Groups<P>['columns']> = [];
  /** Where focus goes after the next draw; set by a key, so a click does not steal focus. */
  let pendingFocus: { column: number; nodeId: NodeId } | null = null;

  const render = (): void => {
    const columns = groups.columns({ trail });
    shown = columns;
    root.replaceChildren(
      ...columns.map((column, columnIndex) => {
        const ul = document.createElement('ul');
        ul.className = 'zg-column';
        ul.setAttribute('role', 'listbox');
        if (column.parentLabel) ul.setAttribute('aria-label', column.parentLabel);

        for (const row of column.rows) {
          const li = document.createElement('li');
          li.className = 'zg-column-row';
          li.setAttribute('role', 'option');
          li.dataset.nodeId = row.nodeId;

          const isSelected = trail[columnIndex] === row.nodeId;
          li.setAttribute('aria-selected', String(isSelected));
          if (isSelected) li.classList.add('is-selected');
          // Roving tabindex: one tab stop per column, the selected row or else the first.
          const stop = column.rows.some((r) => trail[columnIndex] === r.nodeId)
            ? isSelected
            : row === column.rows[0];
          li.tabIndex = stop ? 0 : -1;

          const label = document.createElement('span');
          label.className = 'zg-label';
          label.textContent = row.label;
          li.appendChild(label);

          if (row.otherParentCount > 0) {
            const badge = document.createElement('span');
            badge.className = 'zg-badge';
            badge.textContent = `+${row.otherParentCount}`;
            badge.title = `Also in ${row.otherParentCount} other group${row.otherParentCount === 1 ? '' : 's'}`;
            li.appendChild(badge);
          }

          if (row.hasChildren) {
            const chevron = document.createElement('span');
            chevron.className = 'zg-chevron';
            chevron.textContent = '›';
            chevron.setAttribute('aria-hidden', 'true');
            li.appendChild(chevron);
          }

          li.addEventListener('click', () => {
            // Truncate the trail to this column, then append. The trail IS the path.
            trail = [...trail.slice(0, columnIndex), row.nodeId];
            options.onSelect?.(row.nodeId, trail);
            render();
          });

          if (draggable && mediaMatches(FINE_POINTER)) attachDrag(li, row, column.parent);
          ul.appendChild(li);
        }

        return ul;
      }),
    );

    // Keep the newest column in view — the standard column-browser behaviour.
    root.scrollLeft = root.scrollWidth;

    if (pendingFocus) {
      const { column, nodeId } = pendingFocus;
      pendingFocus = null;
      rowElementAt(column, nodeId)?.focus({ preventScroll: true });
    }
  };

  const rowElementAt = (columnIndex: number, nodeId: NodeId): HTMLElement | null => {
    const ul = root.children[columnIndex];
    if (!ul) return null;
    for (const li of Array.from(ul.children) as HTMLElement[]) if (li.dataset.nodeId === nodeId) return li;
    return null;
  };

  const focusRow = (columnIndex: number, nodeId: NodeId | undefined): void => {
    if (!nodeId) return;
    const el = rowElementAt(columnIndex, nodeId);
    if (!el) return;
    // Roving: this row becomes its column's tab stop.
    for (const sib of Array.from(el.parentElement!.children) as HTMLElement[]) sib.tabIndex = sib === el ? 0 : -1;
    el.focus();
  };

  // WAI-ARIA listbox keys (one listener; the row comes from the focused element), matching renderTree:
  // ↑/↓ within a column, Home/End, → opens a group and moves into its column, ← goes back to the
  // parent row, Enter/Space select. Only keys aimed at the row itself.
  root.addEventListener('keydown', (e) => {
    const el = e.target as HTMLElement;
    if (!el.classList?.contains('zg-column-row')) return;
    const columnIndex = Array.from(root.children).indexOf(el.parentElement as Element);
    const rows = shown[columnIndex]?.rows;
    const index = rows?.findIndex((r) => r.nodeId === el.dataset.nodeId) ?? -1;
    const row = rows?.[index];
    if (!rows || !row) return;
    const select = (): void => {
      trail = [...trail.slice(0, columnIndex), row.nodeId];
      options.onSelect?.(row.nodeId, trail);
    };
    switch (e.key) {
      case 'ArrowDown':
        focusRow(columnIndex, rows[index + 1]?.nodeId);
        break;
      case 'ArrowUp':
        focusRow(columnIndex, rows[index - 1]?.nodeId);
        break;
      case 'Home':
        focusRow(columnIndex, rows[0]?.nodeId);
        break;
      case 'End':
        focusRow(columnIndex, rows[rows.length - 1]?.nodeId);
        break;
      case 'ArrowRight': {
        if (!row.hasChildren) break;
        select();
        const next = groups.columns({ trail })[columnIndex + 1]?.rows[0];
        pendingFocus = next ? { column: columnIndex + 1, nodeId: next.nodeId } : { column: columnIndex, nodeId: row.nodeId };
        render();
        break;
      }
      case 'ArrowLeft': {
        if (columnIndex === 0) break;
        const parent = trail[columnIndex - 1];
        if (!parent) break;
        trail = trail.slice(0, columnIndex); // un-select this column; the parent stays selected
        pendingFocus = { column: columnIndex - 1, nodeId: parent };
        render();
        break;
      }
      case 'Enter':
      case ' ':
        select();
        pendingFocus = { column: columnIndex, nodeId: row.nodeId };
        render();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  });

  const attachDrag = (li: HTMLLIElement, row: PathNode, parent?: NodeId): void => {
    li.draggable = true;

    li.addEventListener('dragstart', () => {
      // The edge on screen, so a move keeps its kind.
      const kind = parent && row.edge?.parent === parent ? row.edge.kind : undefined;
      dragging = { nodeId: row.nodeId, ...(parent ? { parent } : {}), ...(kind ? { kind } : {}) };
    });

    li.addEventListener('dragover', (e) => {
      if (!dragging || !row.hasChildren) return;
      const violations = groups.canAdd(dragging.nodeId, row.nodeId);
      const valid = violations.length === 0;
      const destructive = e.altKey && Boolean(dragging.parent);

      li.classList.toggle('is-drop-valid', valid && !destructive);
      li.classList.toggle('is-drop-move', valid && destructive);
      li.classList.toggle('is-drop-invalid', !valid);
      li.title = valid
        ? destructive
          ? 'Move here'
          : 'Add to this group'
        : explainViolation(groups, violations[0]!);

      if (valid) e.preventDefault();
    });

    li.addEventListener('dragleave', () => {
      li.classList.remove('is-drop-valid', 'is-drop-move', 'is-drop-invalid');
    });

    li.addEventListener('drop', (e) => {
      e.preventDefault();
      if (!dragging) return;
      const ok =
        e.altKey && dragging.parent
          ? groups.move(dragging.nodeId, dragging.parent, row.nodeId, dragging.kind ? { fromKind: dragging.kind } : undefined).ok
          : groups.add(dragging.nodeId, row.nodeId).ok;
      if (ok) {
        options.onChange?.();
        render();
      }
      li.classList.remove('is-drop-valid', 'is-drop-move', 'is-drop-invalid');
      dragging = null;
    });
  };

  render();

  /** How much of the trail the model still has: each step a row of the column it was picked in. */
  const livingTrail = (): NodeId[] => {
    const [first, ...rest] = trail;
    if (first === undefined) return [];
    // A first node that gained a parent is no longer a root: lead to it from one.
    const atRoot = groups.columns({ trail: [] })[0]?.rows.some((r) => r.nodeId === first);
    const route = atRoot ? [first] : (groups.space.nodes.has(first) && groups.path(first)?.path) || [];
    let kept: NodeId[] = [];
    for (const nodeId of [...route, ...rest]) {
      if (!groups.columns({ trail: kept })[kept.length]?.rows.some((r) => r.nodeId === nodeId)) break;
      kept = [...kept, nodeId];
    }
    return kept;
  };

  return {
    render,
    setGroups(next) {
      const active = root.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
      const row = active?.closest<HTMLElement>('.zg-column-row');
      const column = row ? Array.from(root.children).indexOf(row.parentElement as Element) : -1;
      const nodeId = row?.dataset.nodeId as NodeId | undefined;
      const { scrollLeft } = root;
      // Where the trail grew at its front, the focused row moved right by as many columns.
      const head = trail[0];
      groups = next;
      dragging = null; // a drag started on the old model must not be applied to the new one
      trail = livingTrail();
      render();
      root.scrollLeft = scrollLeft;
      if (!active) return;
      const shift = head === undefined ? 0 : Math.max(0, trail.indexOf(head));
      const at = column < 0 ? 0 : column + shift;
      // A row outside the trail did not move with it: look where it was too.
      for (const c of column < 0 ? [] : [at, column]) {
        if (nodeId !== undefined && rowElementAt(c, nodeId)) return focusRow(c, nodeId);
      }
      const stop = root.children[Math.min(at, root.children.length - 1)]?.querySelector<HTMLElement>('[tabindex="0"]');
      (stop ?? root).focus();
    },
    trail: () => [...trail],
    element: root,
    reveal(path) {
      trail = [...path];
      render();
    },
    destroy: () => root.remove(),
  };
}

function explainViolation<P>(groups: Groups<P>, v: { code: string; message: string; path?: readonly NodeId[] }): string {
  if (v.code === 'cycle' && v.path?.length) {
    const labels = v.path.map((id) => groups.space.nodes.get(id)?.label ?? id);
    return `That would create a loop: ${labels.join(' → ')}.`;
  }
  return v.message;
}
