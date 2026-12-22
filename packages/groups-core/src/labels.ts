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
 * **Which nodes are labels.** Every node this module creates carries `payload: { zodalLabel: true }`,
 * and the edges it puts between label nodes have ids of their own (`label:[parent,child]`): a node
 * with either is a label. A node is never taken for a label by the look of its id (an item
 * `archive/123` filed under `archive` is an item), and an item whose id is a label's, a slot root or
 * the free root is refused. A family dropped from the scheme keeps its nodes, so the labels filed
 * under it stay readable, and leaves its slot.
 *
 * **When the scheme changes**, the edges this module made follow it: a label moves to the family that
 * now names it, also one typed before that family existed, and a family leaves a slot it no longer
 * shares. A label the scheme only stops listing stays in its family, unless its name gives another, and an edge somebody else made
 * between label nodes is left alone. So a store takes ONE scheme at a time: a family the scheme does
 * not name counts as dropped, and leaves its slot. Bindings with different schemes need a store each.
 *
 * The scheme is read STRUCTURALLY (`LabelSchemeLike`): a `LabelScheme` from `@zodal/ui/logic` fits,
 * and this package stays free of `@zodal/ui`. Pure functions first (`labelsOf`, `labelItemDelta`),
 * then `createLabelBinding`, which hands a label controller its `save` over any `GroupStore`.
 *
 * **A scheme that gets stricter.** When two families come to share a slot and an item already holds
 * both, the slot cannot take them both. `labelSchemePlan` gives the part of the scheme the space
 * accepts, and what keeps the rest out (for a slot, each item in the way). A binding writes that part
 * and tries the rest again at each save, so other items' saves go on; `binding.installScheme()` tells
 * which items to change.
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
import type { GroupProfile } from './profile.js';
import { applyDelta, canApply, edgesInto, edgesOf, isMembershipKind } from './space.js';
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

/**
 * The payload key that marks a node as a label. A label whose `payload` was replaced wholesale (to
 * add a colour, say) is still known by the edges this module made to or from it, and gets the mark
 * back with the next save. A payload that is a text, a number or a list has no room for it: such a
 * label is known by its edges alone, and one the scheme drops goes under the free root (not
 * one with members that somebody filed under a group of their own: keep the payload an object there).
 * Only a family with no slot and no labels has no such edge: merge into its payload instead.
 */
export const LABEL_MARK = 'zodalLabel';

const DEFAULT_FREE_ROOT = 'labels:free';
const DEFAULT_SLOT_PREFIX = 'slot:';
const DEFAULT_SEPARATOR = '/';
/** Deepest nesting of groups this module builds: slot root > family > specific label (items do not count). */
const MIN_DEPTH = 2;
const DEFAULT_CONFLICT_RETRIES = 2;

interface Layout {
  free: NodeId;
  slotPrefix: string;
  slotId: (slot: string) => NodeId;
  headOf: (label: string) => string;
  /** The label without its family's head and separator. */
  tailOf: (label: string) => string;
}

function layoutOf(layout: LabelLayout = {}): Layout {
  const separator = layout.separator ?? DEFAULT_SEPARATOR;
  const slotPrefix = layout.slotPrefix ?? DEFAULT_SLOT_PREFIX;
  const headOf = (label: string) => {
    const at = label.indexOf(separator);
    return at < 0 ? label : label.slice(0, at);
  };
  return {
    free: nodeId(layout.freeRoot ?? DEFAULT_FREE_ROOT),
    slotPrefix,
    slotId: (slot) => nodeId(slotPrefix + slot),
    headOf,
    tailOf: (label) => label.slice(headOf(label).length + separator.length),
  };
}

/** Fixed ids make installing the scheme twice add nothing twice; the pair is encoded, so ids that contain `>` cannot collide. */
const labelEdgeId = (parent: string, child: string) => edgeId(`label:${JSON.stringify([parent, child])}`);
const itemEdgeId = (item: string, label: string) => edgeId(`label-item:${JSON.stringify([item, label])}`);

const labelEdge = (parent: NodeId, child: NodeId): Edge => ({ id: labelEdgeId(parent, child), parent, child, kind: CONTAINS });

const markedPayload = () => ({ [LABEL_MARK]: true });
const isPlainObject = (x: unknown): boolean => typeof x === 'object' && x !== null && !Array.isArray(x);
const isMarked = (node: Node | undefined): boolean =>
  typeof node?.payload === 'object' && node.payload !== null && (node.payload as Record<string, unknown>)[LABEL_MARK] === true;

/** Can the mark go into its payload without losing what is there? Not into a text, a number or a list. */
const canBeMarked = (node: Node): boolean => node.payload === undefined || node.payload === null || isPlainObject(node.payload);

/** Did this module put this edge between two label nodes? */
const isOwnEdge = (edge: Edge): boolean => edge.id.startsWith('label:') && edge.id === labelEdgeId(edge.parent, edge.child);

/** Every node in the space that is a label, a slot root or the free root. */
function labelNodesOf(space: GroupSpace): Set<string> {
  const found = new Set<string>();
  for (const [id, node] of space.nodes) if (isMarked(node)) found.add(id);
  for (const edge of space.edges.values()) if (isOwnEdge(edge)) found.add(edge.parent).add(edge.child);
  return found;
}

/** A save the store refused, or an item id that cannot be labelled. */
export class LabelSaveError extends Error {
  override name = 'LabelSaveError';
  constructor(
    readonly item: string,
    /** The store's violations, or a sentence when the refusal is this module's. */
    readonly problems: readonly Violation[] | string,
  ) {
    super(
      `Could not save the labels of ${JSON.stringify(item)}: ` +
        (typeof problems === 'string' ? problems : problems.map((v) => v.message).join(' ')),
    );
  }
  /** The store's violations (empty when the refusal is this module's own). */
  get violations(): readonly Violation[] {
    return typeof this.problems === 'string' ? [] : this.problems;
  }
}

/** What a space and a scheme say about ids, built once per operation. */
interface Index {
  families: Map<string, LabelFamilyLike>;
  /** Every label node: what the scheme names, and every marked node in the space. */
  labels: Set<string>;
  /** Ids no item may take: labels, slot roots, the free root. */
  reserved: Set<string>;
  /** Made by the write this index is for, and not in the space yet: label nodes, and items (an item's first edge makes its node). */
  created: Set<string>;
  items: Set<string>;
}

function indexOf(space: GroupSpace, scheme: LabelSchemeLike, L: Layout): Index {
  const families = new Map<string, LabelFamilyLike>();
  const labels = new Set<string>();
  const reserved = new Set<string>([L.free]);
  for (const family of scheme.families) {
    families.set(family.id, family);
    labels.add(family.id);
    for (const label of family.labels ?? []) labels.add(label.id);
    if (family.slot !== undefined) reserved.add(L.slotId(family.slot));
  }
  for (const mark of scheme.marks ?? []) labels.add(mark.id);
  const known = labelNodesOf(space);
  // A node the scheme names that somebody else made is theirs, not a label: reads agree with
  // labelSchemeDelta, which refuses it.
  for (const id of [...labels]) if (space.nodes.has(nodeId(id)) && !known.has(id)) labels.delete(id);
  for (const id of known) labels.add(id);
  // The roots are marked too, but they are not labels an item can hold.
  for (const id of [...labels]) if (id === L.free || id.startsWith(L.slotPrefix)) labels.delete(id);
  for (const id of labels) reserved.add(id);
  return { families, labels, reserved, created: new Set(), items: new Set() };
}

/** The scheme cannot be installed: a node it needs is somebody else's, or the store refused it. */
export class LabelSchemeError extends Error {
  override name = 'LabelSchemeError';
}

/**
 * The nodes and edges the scheme itself needs that `space` does not hold yet, and the edges of this
 * module's own that it no longer wants: a slot a family has left (or that has another prefix now),
 * the free root or the family a label was under before. Idempotent.
 *
 * @throws LabelSchemeError when a node the scheme names already exists and is not a label (a
 *   group of the caller's own, say): its members would read as labelled.
 */
export function labelSchemeDelta(space: GroupSpace, scheme: LabelSchemeLike, layout?: LabelLayout): EdgeDelta {
  const L = layoutOf(layout);
  const known = labelNodesOf(space);
  const addedNodes = new Map<string, Node>();
  /** The parents the scheme gives each label node; a node that is not in it is not the scheme's. */
  const wanted = new Map<string, Set<NodeId>>();
  const needNode = (node: Node) => {
    if (space.nodes.has(node.id)) {
      if (!known.has(node.id)) {
        throw new LabelSchemeError(`${JSON.stringify(node.id)} is already a node that is not a label: rename it, or the label.`);
      }
    } else if (!addedNodes.has(node.id)) addedNodes.set(node.id, node);
  };
  const place = (child: string, parent?: NodeId) => {
    const parents = wanted.get(child) ?? new Set();
    wanted.set(child, parent === undefined ? parents : parents.add(parent));
  };
  const named = (def: LabelDefLike): Node => ({
    id: nodeId(def.id),
    ...(def.name !== undefined ? { label: def.name } : {}),
    payload: markedPayload(),
  });

  const families = new Set(scheme.families.map((f) => f.id));
  for (const family of scheme.families) {
    needNode(named(family));
    if (family.slot !== undefined) {
      const slot = L.slotId(family.slot);
      needNode({ id: slot, label: family.slot, family: { maxPerItem: 1 }, payload: markedPayload() });
      place(family.id, slot);
    } else place(family.id);
    for (const label of family.labels ?? []) {
      needNode(named(label));
      place(label.id, nodeId(family.id));
    }
  }
  if ((scheme.marks ?? []).length) needNode({ id: L.free, label: 'Labels', payload: markedPayload() });
  for (const mark of scheme.marks ?? []) {
    needNode(named(mark));
    place(mark.id, L.free);
  }
  const isSlot = (id: string) => id.startsWith(L.slotPrefix) && id !== L.free;
  const upsertNodes: Node[] = [];
  for (const id of known) {
    const node = space.nodes.get(nodeId(id));
    // One whose payload was replaced gets its mark back, before the edges that tell it may go.
    if (node && !isMarked(node) && canBeMarked(node)) {
      upsertNodes.push({ id: node.id, payload: { ...(node.payload as object | null | undefined), ...markedPayload() } });
    }
    // Labels people typed go to the family their name gives, once there is one, unless somebody filed them elsewhere.
    const head = L.headOf(id);
    if (wanted.has(id) || id === L.free || isSlot(id) || head === id || !families.has(head)) continue;
    if (edgesInto(space, nodeId(id)).every((e) => isOwnEdge(e) || !isMembershipKind(space.profile, e.kind))) place(id, nodeId(head));
  }

  const added: Edge[] = [];
  const removed: Edge['id'][] = [];
  for (const [child, parents] of wanted) {
    const into = edgesInto(space, nodeId(child));
    // Whatever the edge's id: moving a node away and back gives its edge a new one.
    for (const parent of parents) if (!into.some((e) => e.parent === parent && e.kind === CONTAINS)) added.push(labelEdge(parent, nodeId(child)));
    for (const edge of into) if (isOwnEdge(edge) && !parents.has(edge.parent)) removed.push(edge.id);
  }
  // A family dropped from the scheme leaves its slot, or it would go on excluding the others.
  for (const slot of [...known].filter(isSlot)) {
    for (const edge of edgesOf(space, nodeId(slot))) if (isOwnEdge(edge) && !wanted.has(edge.child)) removed.push(edge.id);
  }
  return keepKnown(space, known, L, {
    ...(addedNodes.size ? { addedNodes: [...addedNodes.values()] } : {}),
    ...(upsertNodes.length ? { upsertNodes } : {}),
    ...(added.length ? { added } : {}),
    ...(removed.length ? { removed } : {}),
  });
}

/**
 * The delta, without losing a label that cannot carry the mark: its edges alone tell it is one, so if
 * the delta would take the last of them away, it goes under the free root (or stays there).
 */
function keepKnown(space: GroupSpace, known: ReadonlySet<string>, L: Layout, delta: EdgeDelta): EdgeDelta {
  const gone = new Set(delta.removed);
  if (!gone.size) return delta;
  const orphans: NodeId[] = [];
  for (const id of known) {
    const node = space.nodes.get(nodeId(id));
    if (!node || isMarked(node) || canBeMarked(node)) continue;
    const into = edgesInto(space, node.id);
    const own = [...into, ...edgesOf(space, node.id)].filter(isOwnEdge);
    if (own.some((e) => !gone.has(e.id)) || delta.added?.some((e) => e.parent === node.id || e.child === node.id)) continue;
    const underFree = own.find((e) => e.parent === L.free);
    if (underFree) gone.delete(underFree.id);
    // Where a group has one parent, one that somebody else filed cannot have the free root as well:
    // it can only while it has no members (it is no group then).
    else if (
      space.profile.maxParentsPerGroup !== 1 ||
      into.every((e) => isOwnEdge(e) || !isMembershipKind(space.profile, e.kind)) ||
      edgesOf(space, node.id).every((e) => gone.has(e.id) || !isMembershipKind(space.profile, e.kind))
    ) {
      orphans.push(node.id);
    }
  }
  const { removed: _, addedNodes = [], added = [], ...rest } = delta;
  const needsRoot = orphans.length > 0 && !space.nodes.has(L.free) && !addedNodes.some((n) => n.id === L.free);
  const nodes = needsRoot ? [...addedNodes, { id: L.free, label: 'Labels', payload: markedPayload() }] : addedNodes;
  const edges = [...added, ...orphans.map((id) => labelEdge(L.free, id))];
  return {
    ...rest,
    ...(nodes.length ? { addedNodes: nodes } : {}),
    ...(edges.length ? { added: edges } : {}),
    ...(gone.size ? { removed: [...gone] } : {}),
  };
}

/** What of a scheme can be installed in a space now. */
export interface LabelSchemePlan {
  /** The part of {@link labelSchemeDelta} the space accepts. */
  readonly delta: EdgeDelta;
  /**
   * What keeps the rest out, empty when all of it is accepted. For a slot, one `maxPerFamily` for
   * each item that holds labels of two or more of its families: `node` is the item (under a
   * profile with nested items, it may hold one of them through the item it is in). Anything else
   * is about the label nodes themselves (a family someone moved under another group, say): no save
   * settles it, the node has to be moved back.
   */
  readonly conflicts: readonly Violation[];
}

/**
 * {@link labelSchemeDelta} without the edges the space refuses. A slot whose families some item
 * holds two of keeps the families already in it, then takes the others in the scheme's order while
 * the data allows, until that item is changed.
 *
 * @throws LabelSchemeError as {@link labelSchemeDelta} does, and when the space refuses the scheme's
 *   nodes (a name that is no text): no part of it can be stored then.
 */
export function labelSchemePlan(space: GroupSpace, scheme: LabelSchemeLike, layout?: LabelLayout): LabelSchemePlan {
  const whole = labelSchemeDelta(space, scheme, layout);
  if (!canApply(space, whole).length) return { delta: whole, conflicts: [] };
  const { added = [], removed = [], ...nodes } = whole;
  const L = layoutOf(layout);
  const { slotPrefix, free } = L;
  const known = labelNodesOf(space);
  const isSlotEdge = (e: Edge) => e.parent.startsWith(slotPrefix) && e.parent !== free;
  const moved = new Set(added.filter((e) => !isSlotEdge(e)).map((e) => e.child));
  /** The part with these edges: a label whose new place is refused keeps the one it has. */
  const partWith = (edges: readonly Edge[]): EdgeDelta => {
    const placed = new Set(edges.map((e) => e.child));
    const gone = removed.filter((id) => {
      const { child } = space.edges.get(id)!;
      return !moved.has(child) || placed.has(child);
    });
    return keepKnown(space, known, L, { ...nodes, ...(edges.length ? { added: edges } : {}), ...(gone.length ? { removed: gone } : {}) });
  };
  const refusals = (edges: readonly Edge[]) => canApply(space, partWith(edges));
  const broken = refusals([]);
  if (broken.length) throw new LabelSchemeError(`The label scheme cannot be stored: ${messagesOf(broken)}`);

  const conflicts: Violation[] = [];
  /**
   * `base` and as many of `more` as go with it, in order: those of one parent together if they can be
   * (an item may hold two labels that move from one family to another), else one by one.
   */
  const accept = (base: readonly Edge[], more: readonly Edge[], isRefusal: (v: Violation) => boolean = () => true): Edge[] => {
    if (!refusals([...base, ...more]).some(isRefusal)) return [...base, ...more];
    const byParent = new Map<string, Edge[]>();
    for (const edge of more) byParent.set(edge.parent, [...(byParent.get(edge.parent) ?? []), edge]);
    const accepted = [...base];
    for (const siblings of byParent.values()) {
      let together: readonly Edge[] = siblings;
      if (together.length > 1 && refusals([...accepted, ...together]).some(isRefusal)) {
        // First those that cannot go whatever the items hold (filed elsewhere, say): the others may do together.
        together = together.filter((edge) => {
          const refused = refusals([...accepted, edge]).filter((v) => isRefusal(v) && v.code !== 'maxPerFamily');
          conflicts.push(...refused);
          return !refused.length;
        });
      }
      if (together.length > 1 && !refusals([...accepted, ...together]).some(isRefusal)) {
        accepted.push(...together);
        continue;
      }
      for (const edge of together) {
        const refused = refusals([...accepted, edge]).filter(isRefusal);
        if (refused.length) conflicts.push(...refused);
        else accepted.push(edge);
      }
    }
    return accepted;
  };
  const labels = accept([], added.filter((e) => !isSlotEdge(e)));
  const inPlace = accept(labels, added.filter(isSlotEdge), (v) => v.code !== 'maxPerFamily');
  // Which items are in the way is asked of the whole slot: a part of it would hide some of them.
  const items = new Map(refusals(inPlace).map((v) => [JSON.stringify([v.code, v.family, v.node]), v]));
  if (!items.size) return { delta: partWith(inPlace), conflicts };
  const structural = [...conflicts];
  const accepted = accept(labels, inPlace.slice(labels.length));
  return { delta: partWith(accepted), conflicts: [...structural, ...items.values()] };
}

const messagesOf = (violations: readonly Violation[]): string => violations.map((v) => v.message).join(' ');

/** The label ids on `held`, most specific only: a family is dropped when one of its labels is held. */
function mostSpecific(held: Iterable<string>, L: Layout, families: ReadonlyMap<string, unknown>): string[] {
  const all = [...new Set(held)];
  const withSpecific = new Set(all.filter((l) => L.headOf(l) !== l).map((l) => L.headOf(l)));
  return all.filter((l) => !(families.has(l) && withSpecific.has(l)));
}

/**
 * The labels an item holds, as the flat list a label controller stores: the item's direct
 * memberships in label nodes, most specific only. Groups that are not labels are not in it.
 */
export function labelsOf(space: GroupSpace, scheme: LabelSchemeLike, item: string, layout?: LabelLayout): string[] {
  const L = layoutOf(layout);
  const index = indexOf(space, scheme, L);
  if (index.reserved.has(item)) return []; // a label, a slot root or the free root is not an item
  const held = edgesInto(space, nodeId(item))
    .filter((e) => isMembershipKind(space.profile, e.kind) && index.labels.has(e.parent))
    .map((e) => e.parent as string);
  return mostSpecific(held, L, index.families);
}

/** Every item that holds a label, with its labels: what to seed a label controller with. */
export function allLabels(space: GroupSpace, scheme: LabelSchemeLike, layout?: LabelLayout): Record<string, string[]> {
  const L = layoutOf(layout);
  const index = indexOf(space, scheme, L);
  const held = new Map<string, string[]>();
  for (const label of index.labels) {
    for (const edge of edgesOf(space, nodeId(label))) {
      if (!isMembershipKind(space.profile, edge.kind) || index.reserved.has(edge.child)) continue;
      const list = held.get(edge.child);
      if (list) list.push(label);
      else held.set(edge.child, [label]);
    }
  }
  const out: Record<string, string[]> = {};
  for (const [item, labels] of held) out[item] = mostSpecific(labels, L, index.families);
  return out;
}

/**
 * The delta that makes `item` hold exactly `labels` (and, first, whatever of the scheme `space`
 * lacks and accepts, see {@link labelSchemePlan}): the edges of labels it no longer holds are
 * removed, the ones it gains are added. A label
 * outside the scheme becomes a marked node on the way in: under its family when its head names one
 * (`archive/q3`), else a free label. Empty when nothing changes.
 *
 * @throws LabelSaveError when `item` is a label, a slot root or the free root, or when a label
 *   asked for is the id of a node that is not a label.
 */
export function labelItemDelta(
  space: GroupSpace,
  scheme: LabelSchemeLike,
  item: string,
  labels: readonly string[],
  layout?: LabelLayout,
  options: { /** Add what the scheme lacks in `space` to the delta. Default true. */ installScheme?: boolean } = {},
): EdgeDelta {
  const L = layoutOf(layout);
  const one = (base: GroupSpace) => itemDelta(base, indexOf(base, scheme, L), L, item, labels);
  if (options.installScheme === false) return one(space);
  const { base, plan } = withScheme(space, scheme, layout);
  const own = one(base);
  // One the space refuses is given all the same: the store will say why.
  const after = applyDelta(base, own);
  return concatDeltas([plan.delta, own, ...(after.ok ? [restOfScheme(plan, after.value, scheme, layout)] : [])]);
}

/**
 * One item's part, against the space the scheme is in. What it creates goes into `index`, so the
 * next item of the same write finds it: nothing has to be applied or indexed between two items.
 */
function itemDelta(space: GroupSpace, index: Index, L: Layout, item: string, labels: readonly string[]): EdgeDelta {
  if (index.reserved.has(item)) throw new LabelSaveError(item, 'that id is a label, a slot or the free-label root, not an item.');
  const itemId = nodeId(item);
  const want = new Set(labels);
  const held = edgesInto(space, itemId).filter((e) => isMembershipKind(space.profile, e.kind) && index.labels.has(e.parent));
  const heldIds = new Set(held.map((e) => e.parent as string));
  const gained = [...want].filter((label) => !heldIds.has(label));
  // All of it is checked before anything goes into the index: a refused item leaves nothing there.
  for (const label of gained) {
    if (label === L.free || label.startsWith(L.slotPrefix)) {
      throw new LabelSaveError(item, `${JSON.stringify(label)} is reserved for the slot and free-label roots.`);
    }
    if (!index.labels.has(label) && (label === item || space.nodes.has(nodeId(label)) || index.items.has(label))) {
      throw new LabelSaveError(item, `${JSON.stringify(label)} is the id of a node that is not a label.`);
    }
  }

  const addedNodes: Node[] = [];
  const added = new Map<string, Edge>();
  const add = (edge: Edge) => {
    if (!space.edges.has(edge.id)) added.set(edge.id, edge);
  };
  const create = (node: Node, isLabel = true) => {
    addedNodes.push(node);
    index.created.add(node.id);
    index.reserved.add(node.id);
    if (isLabel) index.labels.add(node.id);
  };
  for (const label of gained) {
    const node = nodeId(label);
    if (!index.labels.has(label)) {
      const head = L.headOf(label);
      if (head !== label && index.families.has(head)) {
        create({ id: node, label: L.tailOf(label), payload: markedPayload() });
        add(labelEdge(nodeId(head), node));
      } else {
        if (!space.nodes.has(L.free) && !index.created.has(L.free)) create({ id: L.free, label: 'Labels', payload: markedPayload() }, false);
        create({ id: node, payload: markedPayload() });
        add(labelEdge(L.free, node));
      }
    }
    add({ id: itemEdgeId(item, label), parent: node, child: itemId, kind: CONTAINS });
  }
  if (added.size) index.items.add(item);
  const removed = held.filter((e) => !want.has(e.parent)).map((e) => e.id);
  return {
    ...(addedNodes.length ? { addedNodes } : {}),
    ...(added.size ? { added: [...added.values()] } : {}),
    ...(removed.length ? { removed } : {}),
  };
}

/** True when a delta changes nothing. */
const isEmptyDelta = (d: EdgeDelta): boolean =>
  !d.added?.length && !d.removed?.length && !d.addedNodes?.length && !d.upsertNodes?.length && !d.removedNodes?.length;

/** The deltas one after the other as one: each was computed against the space the earlier ones leave. */
function concatDeltas(deltas: readonly EdgeDelta[]): EdgeDelta {
  const out: Record<string, unknown[]> = {};
  for (const key of ['addedNodes', 'added', 'removed', 'upsertNodes', 'removedNodes'] as const) {
    const all = deltas.flatMap((d) => (d[key] as readonly unknown[] | undefined) ?? []);
    if (all.length) out[key] = all;
  }
  return out as EdgeDelta;
}

/**
 * The space with the part of the scheme it accepts. The scheme goes in once per write, ahead of the
 * items: whole, every save would be refused for what another item holds.
 */
function withScheme(space: GroupSpace, scheme: LabelSchemeLike, layout?: LabelLayout): { base: GroupSpace; plan: LabelSchemePlan } {
  const plan = labelSchemePlan(space, scheme, layout);
  return { base: applied(space, plan.delta), plan };
}

/** What more of the scheme goes in after the items: they may be the ones that were in the way. */
const restOfScheme = (plan: LabelSchemePlan, after: GroupSpace, scheme: LabelSchemeLike, layout?: LabelLayout): EdgeDelta =>
  plan.conflicts.length ? labelSchemePlan(after, scheme, layout).delta : {};

/** `space` with a delta it is known to accept. */
function applied(space: GroupSpace, delta: EdgeDelta): GroupSpace {
  if (isEmptyDelta(delta)) return space;
  const next = applyDelta(space, delta);
  if (!next.ok) throw new Error(`labels: ${messagesOf(next.violations)}`);
  return next.value;
}

/**
 * The scheme and the wanted items' labels as one delta, without the items the space refuses, and
 * why for each of those. The space is indexed and copied once when all go in, and a few times more
 * for each that does not: the items are halved to find it.
 */
function labelItemsDelta(
  space: GroupSpace,
  scheme: LabelSchemeLike,
  wanted: ReadonlyMap<string, readonly string[]>,
  layout?: LabelLayout,
): { delta: EdgeDelta; refused: Map<string, unknown> } {
  const L = layoutOf(layout);
  const { base, plan } = withScheme(space, scheme, layout);
  const deltas = [plan.delta];
  const refused = new Map<string, unknown>();
  let current = base;
  const take = (items: readonly string[]) => {
    const index = indexOf(current, scheme, L);
    /** Refused beside what the others make here (a label with this id, say): so only if that goes in. */
    const beside = new Map<string, unknown>();
    const parts: EdgeDelta[] = [];
    for (const item of items) {
      try {
        parts.push(itemDelta(current, index, L, item, wanted.get(item)!));
      } catch (error) {
        beside.set(item, error); // whatever it is, it is this item's
      }
    }
    const delta = concatDeltas(parts);
    const next = isEmptyDelta(delta) ? undefined : applyDelta(current, delta);
    if (!next || next.ok) {
      if (next?.ok) {
        current = next.value;
        deltas.push(delta);
      }
      for (const [item, error] of beside) refused.set(item, error);
    } else if (items.length === 1) refused.set(items[0]!, new LabelSaveError(items[0]!, next.violations));
    else {
      const half = items.length >> 1;
      take(items.slice(0, half));
      take(items.slice(half));
    }
  };
  take([...wanted.keys()]);
  deltas.push(restOfScheme(plan, current, scheme, layout));
  return { delta: concatDeltas(deltas), refused };
}

export interface LabelBindingOptions {
  readonly scheme: LabelSchemeLike;
  /** Where the memberships live. Any `GroupStore`: memory, fs, http, or one under `groups-collection`. */
  readonly store: GroupStore;
  readonly layout?: LabelLayout;
  /**
   * How many times a batch of saves re-reads the store and recomputes its delta after another
   * writer got in first (a `conflict`). The delta is per item, so a concurrent change to another
   * item is no reason to give up. Default 2.
   */
  readonly conflictRetries?: number;
}

/** The `labels` and `save` a label controller takes, over a store. */
export interface LabelBinding {
  /** Every item's labels now: the controller's `labels` option. */
  labels(): Promise<Record<string, string[]>>;
  /** One item's labels now. */
  labelsOf(item: string): Promise<string[]>;
  /**
   * The controller's `save`: store `labels` as `item`'s memberships. Saves made in the same tick (a
   * bulk change calls it once per item) are written as one delta; a rejection takes the change back.
   */
  save(item: string, labels: readonly string[]): Promise<void>;
  /**
   * Store the scheme's nodes and slots now rather than with the first save, as far as the data
   * allows. Resolves to what keeps the rest out (see {@link LabelSchemePlan.conflicts}): empty when
   * all of it is stored. Call it when the scheme may have become stricter, to know which items hold
   * labels that now exclude each other. Until those are changed, all saves work, and a slot with a
   * family still out does not exclude that family's labels; the rest of the slot is stored with the
   * first save that leaves no such item.
   */
  installScheme(): Promise<readonly Violation[]>;
}

/** Why a profile cannot hold the model, or undefined when it can. */
function profileProblem(profile: GroupProfile): string | undefined {
  if (profile.maxParentsPerItem === 1) return 'items may have only one parent, but an item holds several labels';
  if (profile.maxGroupsPerItem !== null && profile.maxGroupsPerItem < 2) return 'an item may be in one group only, but it holds several labels';
  if (profile.maxDepth === 0 || !profile.groupsMayContainGroups) return 'groups may not contain groups, but a family holds its labels';
  if (!profile.groupsMayContainItems) return 'groups may not contain items, but an item is filed under its labels';
  if (profile.maxDepth !== null && profile.maxDepth < MIN_DEPTH) {
    return `maxDepth ${profile.maxDepth} is below the ${MIN_DEPTH} levels a slot, a family and a label need`;
  }
  if (!profile.edgeKinds[CONTAINS]) return `it has no '${CONTAINS}' edge kind`;
  return undefined;
}

interface Waiting {
  item: string;
  labels: readonly string[];
  resolve(): void;
  reject(error: unknown): void;
}

/**
 * Bind a label scheme to a store. `createLabelController({ scheme, labels: await binding.labels(),
 * save: (id, labels) => binding.save(id, labels) })` then keeps the controller and the edges one
 * model: the controller's undo, toasts and slots work as before. Saves made in the same tick (a bulk
 * change) are written as one delta, without those the model refuses.
 */
export function createLabelBinding(options: LabelBindingOptions): LabelBinding {
  const { scheme, store, layout } = options;
  const retries = options.conflictRetries ?? DEFAULT_CONFLICT_RETRIES;
  if (!Number.isInteger(retries) || retries < 0) {
    throw new Error(`createLabelBinding: conflictRetries must be a whole number >= 0, got ${String(retries)}`);
  }
  const problem = profileProblem(store.profile);
  if (problem) {
    throw new Error(`createLabelBinding: the store's profile '${store.profile.name}' cannot hold labels: ${problem}. Use the 'labels' profile, or one with several parents per item and nested groups.`);
  }

  const read = async () => {
    if (store.loadVersioned) return store.loadVersioned();
    return { space: await store.load(), epoch: undefined as string | undefined };
  };

  /** Write the delta `make` gives, re-reading on a conflict. Resolves to the violations when the store refuses. */
  const write = async (make: (space: GroupSpace) => EdgeDelta): Promise<readonly Violation[] | undefined> => {
    for (let attempt = 0; ; attempt++) {
      const { space, epoch } = await read().catch(read); // once more: a store may fail for a moment
      const delta = make(space);
      if (isEmptyDelta(delta)) return undefined;
      const result = await store.apply(delta, {
        expectedRevision: space.revision,
        ...(epoch !== undefined ? { expectedEpoch: epoch } : {}),
      });
      if (result.ok) return undefined;
      if (!result.violations.some((v) => v.code === 'conflict') || attempt >= retries) return result.violations;
    }
  };

  /**
   * A batch as one write, without the items the model refuses. If the store does not take that one
   * (it keeps losing the race, or has rules of its own), its halves, so each save gets its own answer.
   * One that cannot be read, or cannot hold the scheme, fails for all of them at once. A single save
   * whose write throws is tried once more, as the halves are: it may have been stored all the same,
   * which the second reading tells.
   */
  const flush = async (batch: readonly Waiting[], isRetry = false): Promise<void> => {
    const last = new Map<string, Waiting>(); // the last save of an item wins, and takes its turn then
    for (const w of batch) {
      last.delete(w.item);
      last.set(w.item, w);
    }
    const wanted = new Map([...last].map(([item, w]) => [item, w.labels] as const));
    let refused = new Map<string, unknown>();
    let isPlanned = false;
    let failure: { error: unknown } | undefined;
    try {
      const violations = await write((space) => {
        isPlanned = false;
        const plan = labelItemsDelta(space, scheme, wanted, layout);
        refused = plan.refused;
        isPlanned = true;
        return plan.delta;
      });
      if (violations) failure = { error: violations };
    } catch (error) {
      failure = { error };
    }
    if (failure && !isPlanned) {
      for (const w of batch) w.reject(failure.error);
      return;
    }
    if (failure && last.size > 1) {
      const first = new Set([...last.keys()].slice(0, last.size >> 1));
      await flush(batch.filter((w) => first.has(w.item)), true);
      await flush(batch.filter((w) => !first.has(w.item)), true);
      return;
    }
    if (failure && !isRetry && !Array.isArray(failure.error)) return flush(batch, true);
    if (failure) for (const item of last.keys()) refused.set(item, Array.isArray(failure.error) ? new LabelSaveError(item, failure.error as Violation[]) : failure.error);
    for (const w of batch) {
      if (!refused.has(w.item)) w.resolve();
      else if (last.get(w.item) === w) w.reject(refused.get(w.item));
    }
    // The last one is refused: the ones before it stand as if it had not been asked for.
    const before = batch.filter((w) => refused.has(w.item) && last.get(w.item) !== w);
    if (before.length) await flush(before);
  };

  let waiting: Waiting[] = [];
  let tail: Promise<void> = Promise.resolve();
  const flushWaiting = () => {
    if (!waiting.length) return;
    const batch = waiting;
    waiting = [];
    tail = tail.then(() => flush(batch));
  };
  return {
    async labels() {
      return allLabels(await store.load(), scheme, layout);
    },
    async labelsOf(item) {
      return labelsOf(await store.load(), scheme, item, layout);
    },
    installScheme() {
      flushWaiting(); // the saves asked for before it go first
      const installed = tail.then(async () => {
        let conflicts: readonly Violation[] = [];
        const refused = await write((space) => {
          const plan = labelSchemePlan(space, scheme, layout);
          conflicts = plan.conflicts;
          return plan.delta;
        });
        if (refused) throw new LabelSchemeError(`The store refused the label scheme: ${messagesOf(refused)}`);
        return conflicts;
      });
      tail = installed.then(() => undefined, () => undefined); // in turn with the saves
      return installed;
    },
    save(item, labels) {
      return new Promise<void>((resolve, reject) => {
        waiting.push({ item, labels, resolve, reject });
        if (waiting.length > 1) return; // this tick's flush is already queued
        queueMicrotask(flushWaiting);
      });
    },
  };
}
