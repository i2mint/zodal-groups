/**
 * `@zodal/groups-core/labels` — a label scheme stored as membership edges.
 *
 * `@zodal/ui/logic` has a small label model for triage lists: a label is a path (`archive/done`),
 * an item holds a flat array of its most specific labels, and families may exclude each other
 * (`slot`). It deliberately knows nothing of this package. This module is the seam between them,
 * so the two stay one model: the labels ARE membership edges, and the flat list is the reading.
 *
 * | Label scheme                          | Groups                                                        |
 * |---------------------------------------|---------------------------------------------------------------|
 * | family `archive`, label `archive/done`| node `archive`, its child node `archive/done` (one closure level) |
 * | `slot` shared by several families     | a root `slot:<name>` with `FamilyRule.maxPerItem: 1`, the families as its values |
 * | free label, mark                      | a child of the one root `labels:free`                         |
 * | an item's `labels: string[]`          | the item's direct edges into label nodes (specific only)      |
 * | `save(id, labels)`                    | one `EdgeDelta`: the difference, applied to a `GroupStore`    |
 *
 * The scheme is read STRUCTURALLY (`LabelSchemeLike`): a `LabelScheme` from `@zodal/ui/logic` fits,
 * and this package stays free of `@zodal/ui`. Pure functions first (`labelsOf`, `labelItemDelta`),
 * then `createLabelBinding`, which hands a label controller its `save` over any `GroupStore`.
 *
 * What is not stored: `hides` (a view's default filter, read from the scheme), and the item itself
 * (an item is whatever the caller's ids name; it needs no node).
 *
 * @module
 */

import {
  CONTAINS,
  edgeId,
  nodeId,
  type Edge,
  type EdgeDelta,
  type GroupSpace,
  type Node,
  type NodeId,
  type Violation,
} from './model.js';
import { edgesInto, edgesOf, isMembershipKind } from './space.js';
import type { GroupStore } from './store.js';

/** One label, as far as this module reads it. */
export interface LabelDefLike {
  readonly id: string;
  readonly name?: string;
}

/** A family of labels: its own id, its specific labels, and the slot it shares. */
export interface LabelFamilyLike extends LabelDefLike {
  /** Families with the same slot exclude each other: an item holds a label of at most one. */
  readonly slot?: string;
  readonly labels?: readonly LabelDefLike[];
}

/** The part of a `LabelScheme` (`@zodal/ui/logic`) this module reads. */
export interface LabelSchemeLike {
  readonly families: readonly LabelFamilyLike[];
  readonly marks?: readonly LabelDefLike[];
}

/** Where the scheme's own nodes live; the defaults rarely need changing. */
export interface LabelLayout {
  /** The root of the free labels and marks. Default `labels:free`. */
  readonly freeRoot?: string;
  /** The root of a slot's families: `slotPrefix + slot`. Default `slot:`. */
  readonly slotPrefix?: string;
  /** The separator between a family and its specific label. Default `/` (what `@zodal/ui/logic` uses). */
  readonly separator?: string;
}

const DEFAULT_FREE_ROOT = 'labels:free';
const DEFAULT_SLOT_PREFIX = 'slot:';
const DEFAULT_SEPARATOR = '/';

interface Layout {
  free: NodeId;
  slotId: (slot: string) => NodeId;
  headOf: (label: string) => string;
}

function layoutOf(layout: LabelLayout = {}): Layout {
  const separator = layout.separator ?? DEFAULT_SEPARATOR;
  const slotPrefix = layout.slotPrefix ?? DEFAULT_SLOT_PREFIX;
  return {
    free: nodeId(layout.freeRoot ?? DEFAULT_FREE_ROOT),
    slotId: (slot) => nodeId(slotPrefix + slot),
    headOf: (label) => {
      const at = label.indexOf(separator);
      return at < 0 ? label : label.slice(0, at);
    },
  };
}

/** The label edge `parent > child` has a fixed id, so installing the scheme twice adds nothing twice. */
const labelEdgeId = (parent: NodeId, child: NodeId) => edgeId(`label:${parent}>${child}`);

const labelEdge = (parent: NodeId, child: NodeId): Edge => ({
  id: labelEdgeId(parent, child),
  parent,
  child,
  kind: CONTAINS,
});

/** What the scheme says each node is, by id. */
interface SchemeIndex {
  /** Family ids. */
  families: Map<string, LabelFamilyLike>;
  /** Every id the scheme names: families, their specific labels, marks. */
  declared: Set<string>;
  marks: Set<string>;
}

function indexScheme(scheme: LabelSchemeLike): SchemeIndex {
  const families = new Map<string, LabelFamilyLike>();
  const declared = new Set<string>();
  const marks = new Set<string>();
  for (const family of scheme.families) {
    families.set(family.id, family);
    declared.add(family.id);
    for (const label of family.labels ?? []) declared.add(label.id);
  }
  for (const mark of scheme.marks ?? []) {
    declared.add(mark.id);
    marks.add(mark.id);
  }
  return { families, declared, marks };
}

/** The nodes and edges the scheme itself needs that `space` does not hold yet. Idempotent. */
export function labelSchemeDelta(space: GroupSpace, scheme: LabelSchemeLike, layout?: LabelLayout): EdgeDelta {
  const L = layoutOf(layout);
  const addedNodes: Node[] = [];
  const added: Edge[] = [];
  const needNode = (node: Node) => {
    if (!space.nodes.has(node.id) && !addedNodes.some((n) => n.id === node.id)) addedNodes.push(node);
  };
  const needEdge = (parent: NodeId, child: NodeId) => {
    if (!space.edges.has(labelEdgeId(parent, child))) added.push(labelEdge(parent, child));
  };
  const named = (def: LabelDefLike, extra: Partial<Node> = {}): Node => ({
    id: nodeId(def.id),
    ...(def.name !== undefined ? { label: def.name } : {}),
    ...extra,
  });

  for (const family of scheme.families) {
    needNode(named(family));
    if (family.slot !== undefined) {
      const slot = L.slotId(family.slot);
      needNode({ id: slot, label: family.slot, family: { maxPerItem: 1 } });
      needEdge(slot, nodeId(family.id));
    }
    for (const label of family.labels ?? []) {
      needNode(named(label));
      needEdge(nodeId(family.id), nodeId(label.id));
    }
  }
  if ((scheme.marks ?? []).length) {
    needNode({ id: L.free, label: 'Labels' });
    for (const mark of scheme.marks ?? []) {
      needNode(named(mark));
      needEdge(L.free, nodeId(mark.id));
    }
  }
  return { ...(addedNodes.length ? { addedNodes } : {}), ...(added.length ? { added } : {}) };
}

/** The ids of every label node in `space`: the scheme's, and the ones people typed under a family or as free labels. */
function labelNodes(space: GroupSpace, scheme: LabelSchemeLike, layout?: LabelLayout): Set<string> {
  const L = layoutOf(layout);
  const { families, declared } = indexScheme(scheme);
  const out = new Set<string>(declared);
  // A typed label under a family carries its family's id as its head (`archive/q3`); an item filed
  // directly under a family (`star` has no labels of its own) does not, and is no label.
  const takeChildren = (parent: NodeId, isOurs: (child: string) => boolean) => {
    for (const edge of edgesOf(space, parent)) {
      if (isMembershipKind(space.profile, edge.kind) && isOurs(edge.child)) out.add(edge.child);
    }
  };
  for (const id of families.keys()) takeChildren(nodeId(id), (child) => L.headOf(child) === id && child !== id);
  takeChildren(L.free, () => true);
  return out;
}

/** The label ids on the nodes `labels` names, most specific only: a family is dropped when one of its labels is held. */
function mostSpecific(labels: Iterable<string>, L: Layout, families: ReadonlyMap<string, unknown>): string[] {
  const all = [...new Set(labels)];
  const specificFamilies = new Set(all.filter((l) => L.headOf(l) !== l).map((l) => L.headOf(l)));
  return all.filter((l) => !(families.has(l) && specificFamilies.has(l)));
}

/**
 * The labels an item holds, as the flat list a label controller stores: the item's direct
 * memberships in label nodes, most specific only. Groups that are not labels are not in it.
 */
export function labelsOf(space: GroupSpace, scheme: LabelSchemeLike, item: string, layout?: LabelLayout): string[] {
  const L = layoutOf(layout);
  const isLabel = labelNodes(space, scheme, layout);
  const held = edgesInto(space, nodeId(item))
    .filter((e) => isMembershipKind(space.profile, e.kind) && isLabel.has(e.parent))
    .map((e) => e.parent as string);
  return mostSpecific(held, L, indexScheme(scheme).families);
}

/** Every item that holds a label, with its labels: what to seed a label controller with. */
export function allLabels(space: GroupSpace, scheme: LabelSchemeLike, layout?: LabelLayout): Record<string, string[]> {
  const isLabel = labelNodes(space, scheme, layout);
  const items = new Set<string>();
  for (const label of isLabel) {
    for (const edge of edgesOf(space, nodeId(label))) {
      if (isMembershipKind(space.profile, edge.kind) && !isLabel.has(edge.child)) items.add(edge.child);
    }
  }
  const out: Record<string, string[]> = {};
  for (const item of items) out[item] = labelsOf(space, scheme, item, layout);
  return out;
}

/**
 * The delta that makes `item` hold exactly `labels` (and, first, whatever of the scheme `space`
 * lacks): the edges of labels it no longer holds are removed, the ones it gains are added. A label
 * outside the scheme becomes a node on the way in: under its family when its head names one
 * (`archive/q3`), else a free label. Empty when nothing changes.
 */
export function labelItemDelta(
  space: GroupSpace,
  scheme: LabelSchemeLike,
  item: string,
  labels: readonly string[],
  layout?: LabelLayout,
): EdgeDelta {
  const L = layoutOf(layout);
  const { families } = indexScheme(scheme);
  const base = labelSchemeDelta(space, scheme, layout);
  const addedNodes: Node[] = [...(base.addedNodes ?? [])];
  const added: Edge[] = [...(base.added ?? [])];
  const removed: Edge['id'][] = [];
  const itemId = nodeId(item);
  const isLabel = labelNodes(space, scheme, layout);
  const want = new Set(labels);

  const held = edgesInto(space, itemId).filter((e) => isMembershipKind(space.profile, e.kind) && isLabel.has(e.parent));
  const heldIds = new Set(held.map((e) => e.parent as string));
  for (const edge of held) if (!want.has(edge.parent)) removed.push(edge.id);

  const known = (id: string) => space.nodes.has(nodeId(id)) || addedNodes.some((n) => n.id === id);
  const needFree = () => {
    if (!known(L.free)) addedNodes.push({ id: L.free, label: 'Labels' });
  };
  for (const label of want) {
    if (heldIds.has(label)) continue;
    const node = nodeId(label);
    if (!known(label)) {
      const head = L.headOf(label);
      const family = head !== label ? families.get(head) : undefined;
      if (family) {
        addedNodes.push({ id: node, label: label.slice(head.length + 1) });
        added.push(labelEdge(nodeId(head), node));
      } else {
        needFree();
        addedNodes.push({ id: node });
        added.push(labelEdge(L.free, node));
      }
    }
    added.push({ id: edgeId(`label-item:${item}>${label}`), parent: node, child: itemId, kind: CONTAINS });
  }
  const unique = [...new Map(added.map((e) => [e.id, e])).values()].filter((e) => !space.edges.has(e.id));
  return {
    ...(addedNodes.length ? { addedNodes } : {}),
    ...(unique.length ? { added: unique } : {}),
    ...(removed.length ? { removed } : {}),
  };
}

/** True when a delta changes nothing. */
const isEmptyDelta = (d: EdgeDelta): boolean =>
  !d.added?.length && !d.removed?.length && !d.addedNodes?.length && !d.upsertNodes?.length && !d.removedNodes?.length;

/** A save the store refused (a violation that is not a retryable conflict), or that kept conflicting. */
export class LabelSaveError extends Error {
  override name = 'LabelSaveError';
  constructor(
    readonly item: string,
    readonly violations: readonly Violation[],
  ) {
    super(`Could not save the labels of ${JSON.stringify(item)}: ${violations.map((v) => v.message).join(' ')}`);
  }
}

export interface LabelBindingOptions {
  readonly scheme: LabelSchemeLike;
  /** Where the memberships live. Any `GroupStore`: memory, fs, http, or one under `groups-collection`. */
  readonly store: GroupStore;
  readonly layout?: LabelLayout;
  /**
   * How many times a save re-reads the store and recomputes its delta after another writer got in
   * first (a `conflict`). The delta is per item, so a concurrent change to another item is no
   * reason to give up. Default 2.
   */
  readonly conflictRetries?: number;
}

/** The `labels` and `save` a label controller takes, over a store. */
export interface LabelBinding {
  /** Every item's labels now: the controller's `labels` option. */
  labels(): Promise<Record<string, string[]>>;
  /** One item's labels now. */
  labelsOf(item: string): Promise<string[]>;
  /** The controller's `save`: store `labels` as `item`'s memberships. A rejection takes the change back. */
  save(item: string, labels: readonly string[]): Promise<void>;
}

const DEFAULT_CONFLICT_RETRIES = 2;

/**
 * Bind a label scheme to a store. `createLabelController({ scheme, labels: await binding.labels(),
 * save: (id, labels) => binding.save(id, labels) })` then keeps the controller and the edges one
 * model: the controller's undo, toasts and slots work as before, and every save is one atomic delta.
 */
export function createLabelBinding(options: LabelBindingOptions): LabelBinding {
  const { scheme, store, layout } = options;
  const retries = options.conflictRetries ?? DEFAULT_CONFLICT_RETRIES;
  if (!Number.isInteger(retries) || retries < 0) {
    throw new Error(`createLabelBinding: conflictRetries must be a whole number >= 0, got ${String(retries)}`);
  }
  const read = async () => {
    if (store.loadVersioned) return store.loadVersioned();
    return { space: await store.load(), epoch: undefined as string | undefined };
  };
  return {
    async labels() {
      return allLabels(await store.load(), scheme, layout);
    },
    async labelsOf(item) {
      return labelsOf(await store.load(), scheme, item, layout);
    },
    async save(item, labels) {
      for (let attempt = 0; ; attempt++) {
        const { space, epoch } = await read();
        const delta = labelItemDelta(space, scheme, item, labels, layout);
        if (isEmptyDelta(delta)) return;
        const result = await store.apply(delta, {
          expectedRevision: space.revision,
          ...(epoch !== undefined ? { expectedEpoch: epoch } : {}),
        });
        if (result.ok) return;
        const conflict = result.violations.some((v) => v.code === 'conflict');
        if (!conflict || attempt >= retries) throw new LabelSaveError(item, result.violations);
      }
    },
  };
}
