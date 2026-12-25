# @zodal/groups-collection

**One CRUD object over a zodal item collection and its memberships** — create an item in groups, tag and untag in bulk, rename, merge, delete a group or an item — with the records and the group spaces kept consistent, and every operation returning the inverse that undoes it.

```bash
npm install @zodal/groups-collection @zodal/groups-core @zodal/store @zodal/core zod
```

```ts
import { defineTaggedCollection } from '@zodal/groups-collection';
import { createInMemoryProvider } from '@zodal/store';

const tc = defineTaggedCollection({
  provider: createInMemoryProvider([{ id: 'a', title: 'Alpha', tags: [] }, { id: 'b', title: 'Beta', tags: ['work'] }]),
  spaces: { tags: { profile: 'flatTags', edges: { embedded: 'tags' } } },
});

const r = await tc.tag(['a', 'b'], 'urgent');   // → { ok, succeeded: ['a', 'b'], failed: [], inverse }
await tc.revert(r.inverse);                      // undo: your app's history calls this
tc.space('tags');                                // a GroupSpace — hand it to any groups-core projection
```

## Spaces: where the edges live

A collection has one or more named **spaces** over the same items (Zotero's collections *and* tags, over one library). Each space keeps its edges in one of two places:

| `edges` | stored | good for |
|---|---|---|
| `{ embedded: 'tags' }` | a `string[]` of group ids on each record; the space is derived from the records on load. `order: 'sorted'` keeps the field sorted (binary order); the default keeps insertion order | flat tags and labels over any `DataProvider`; `tc.scope(group)` gives a filter the provider runs (`arrayContainsAny`) |
| a `GroupStore` (`createMemoryGroupStore`, `@zodal/groups-store-fs`, …) | the store | group-to-group nesting, edge kinds, labels and order on edges, group nodes with labels and family rules |

```ts
import { createFsGroupStore } from '@zodal/groups-store-fs';

const tc = defineTaggedCollection({
  provider,
  spaces: {
    tags:        { profile: 'flatTags', edges: { embedded: 'tags' } },
    collections: { edges: createFsGroupStore({ path: './library/.collections.json', profile: 'polyhierarchy' }) },
  },
});
await tc.tag(ids, 'reading', { space: 'collections' });       // `space` defaults to the first one declared
await tc.create({ id: 'paper-7', title: '…' }, { groups: { tags: ['to-read'], collections: ['reading'] } });
```

Without `spaces`, you get one embedded space on a `groups` field — what `scopeFilter` already assumes. An embedded space may declare a `vocabulary` (group nodes with labels and `family` rules, group-to-group edges) in code; it is held in memory, never persisted, because a record can only carry its own memberships — so deleting, merging away or renaming a vocabulary group is refused (`unsupported`): change it in code.

## Operations

| operation | does |
|---|---|
| `create(item, { groups })` | the record and its memberships, together |
| `tag(ids, group)` / `untag(ids, group)` | bulk add / remove one group |
| `bulkTag(ids, { add, remove, labels? })` | several groups on several items, one operation (the tri-state selection editor); `labels` names groups it creates (store spaces) |
| `removeFromGroup(id, group)` | **membership only** — the record, the group and the item's other groups stay |
| `deleteItem(id)` | the record and its memberships in every space |
| `deleteGroup(group)` | the group node and every edge touching it (tombstoned); the members stay |
| `renameGroup(group, name, { by })` | `by: 'label'` sets the node's label (store spaces; the default there); `by: 'id'` re-ids it (embedded: the default — the field stores ids) |
| `mergeItems(from, into, { spaces? })` | the survivor `into` gets the union of both records' memberships (every space, or the named ones), `from` is deleted; one inverse, and either both writes happen or neither |
| `mergeGroups(from, into)` | re-point `from`'s memberships to `into` (no duplicates), delete `from` |
| `tag(ids, group, { position: { before \| after } })`, `moveInGroup(id, group, { before \| after })` | ordered spaces (a `GroupStore` whose profile is `ordered`): place or move members by fractional rank (`orderBetween`); a plain `tag` appends |
| `revert(inverse)` | apply an inverse; returns the inverse of that (a redo) |

Operations on one instance run one at a time. Programming errors (an unknown space, an edge kind an embedded field cannot store) reject; everything that depends on the data is reported in the result.

## Failure semantics

- **Rules first.** Profile caps, family cardinality (`EXCLUSIVE` families) and acyclicity are checked with a dry run of the delta *before any record is written*. A violation that belongs to one item fails that item; one about a group (a rule no single item breaks) refuses the operation.
- **Per item, all or nothing.** An item's record write and its edges succeed together or are compensated. Records are written first, so a failed record write needs no compensation; a store write that fails after the records were written undoes them (deletes a created record, re-creates a deleted one, restores a field).
- **Bulk keeps what succeeded.** `{ ok, succeeded, failed: [{ id, code, reason, violations? }], inverse }` — the inverse undoes exactly the applied part. A delete or merge whose member could not be updated keeps the group, holding that member; running it again completes it. A rename by id that moved only some members already created the new group (with the old one's fields), so re-running it reports `groupExists` and says how to finish: `mergeGroups(from, to)`.
- **Concurrent writers.** Every `GroupStore` write carries `expectedRevision` (and `expectedEpoch` once known). On `conflict` the space is reloaded (after an exponential, jittered backoff from `retryDelayMs`), the delta rebuilt from the operation's intent, re-validated, and retried — `maxRetries` times (default 3). An item the fresh state refuses fails alone. When the space cannot be read again after a `conflict`, the items fail as `storeWrite` and what was written for them is undone. A store that could not be read is read again by the next operation that uses its space, which rejects if that fails too; operations on the other spaces go on, once everything has been loaded a first time. `deleteItem`, `mergeItems` and undoing a create use every space; `create` uses the embedded ones and those it names. Until it is read again, `space()` and `scope()` give the last view of it. An operation that finds nothing to do in a store space (the item is in the group already, a deleted record is in none), or that would be refused, reads the space again before it says so: another writer may have changed it since the last read. That is one read, and when the store cannot be read then, the operation rejects. After a record was deleted for which nothing was to be written, the space is read once more: a membership given to it until that read goes too (or along, in a merge), also when another writer has made the record again; and when that read fails the record is put back. A membership given to it later stays. In a store space, something they deleted meanwhile is `notFound`, a rename by id to a group they made is `groupExists`, and a name they made an alias stands for its group, as with a fresh view.
- **Deleting a record beside another writer.** The record is read again right before it is deleted: an undo gives back what was there then, and a record that is gone already is `notFound`. `mergeItems` looks for the survivor again after the delete, and once more after it was given memberships in a store: when another writer has deleted it without taking along what it was given, or has taken a tag it was given out of its field, the deleted record is put back and the merge fails as `conflict` (`inconsistent` where a field of the survivor had been written: that write went with it, or into what it was merged into; and where they renamed a tag it was given, took out only some of those, or had taken along only some of its memberships). So of two merges that cross (`a` into `b`, `b` into `a`) at most one goes through. A provider has no transaction: a change made between two of its requests can still be missed.
- **A store that throws is re-read before anyone is compensated.** A store may commit and then throw (the fs store releases its lock after the rename). The facade re-reads it and reports the write as landed only on evidence that the change is its own: an edge under a fresh (unique) id, or an edge or node whose content changed to exactly what it wrote (a move's new rank, a new label). A remove-only write, or one whose effects are not visible, after another writer has committed cannot be told apart from that writer's work: the item is failed and flagged `inconsistent`. The judgment is by content, so an *identical* concurrent write by another instance (the same move, the same label) is counted as ours — and undoing ours would then revert theirs too.
- **A failed read is not a missing record.** Before anything is written each record is read. An item whose record cannot be read (offline, forbidden) fails with `recordRead` and nothing is written for it, a `create` included; the others go on. `NotFound` from `getOne` (`@zodal/store` 0.3) is believed; any other rejection is confirmed with `getList`, by id where the provider filters and over all records otherwise. With an adapter whose "missing" error is untyped, each `create` lists the collection to know that the id is free: use one that rejects with `NotFound`, or that declares `serverFilter`, where a full list is expensive. Such an adapter can create nothing when its `total` is absent, or is not the number of records it gives (an estimate, a count taken before permissions): each `create` then fails with `recordRead`.
- **A provider that throws is read back too.** A record write (create, delete, field update) that throws may still have landed; the record is read back (the same way) and the write counts as done if its change is there — the operation goes on to write the edges — as failed if the record is as before, and as an unknown outcome (failed, `inconsistent`) if the read fails or the record holds something else.
- **Embedded spaces assume one writer per record.** Each record is re-read before it is rewritten and read back after; if a concurrent write replaced the field, the item is failed (`conflict`, `inconsistent`) and the next operation sees the record as it is. What it cannot catch: a third writer landing between that read and the `update` is overwritten by it — a `DataProvider` has no revision to write against. Give each record one writer, or use a `GroupStore` space.
- **Never overwrite a newer change on undo.** A revert re-validates against the current state, and refuses an item (`conflict`) when: a tombstone no longer matches the live node; a group it would re-add a member to was deleted since (unless the inverse itself restores it); a node it would restore was changed since (a later rename); or an embedded field no longer holds what the operation left, for a group the revert touches. A store revert whose target state already holds is a no-op success. An embedded field is restored verbatim (order and all) when it still names the same groups. One that was absent is made absent again where the provider can do that; a provider that sends JSON leaves such a field out of the request, and then it is emptied (`[]`).

`failed[i].inconsistent: true` marks what is left: a write succeeded, a later one failed, and the compensation failed too, or it cannot be known whether a store write landed, or the compensation left something as another writer had made it meanwhile: it does not bring back a group they deleted, nor restore a node they changed, nor take a new item out of a group they put it in. The reason names what is left over.

## Undo lives in your history

No history is kept here (zgroups_05 §1.8: do not build a separate undo subsystem). Every result has an `inverse` — plain data, split per item — and `revert(inverse)` applies it with the same per-item semantics. Store inverses in whatever history the app has.

## Operations and commands

`operations` is the declarative `OperationDefinition[]` (from `@zodal/core`) a renderer lists; `tc.commands` are the same operations in [acture](https://github.com/thorwhalen/acture)'s `CommandRecord` shape — `{ id, title, params: Zod, execute → Result }`, ids like `groups.mergeGroups` (`commandNamespace` sets the prefix). No acture dependency. A command's result carries the operation result as `value` and the inverse as an effect, `{ type: INVERSE_EFFECT, inverse, collection }`, which acture-undo routes back on undo. `collection` is the command namespace: **when an app has several collections, give each its own `commandNamespace`** and route by it:

```ts
const notes = defineTaggedCollection({ provider: notesProvider, commandNamespace: 'notes' });
const files = defineTaggedCollection({ provider: filesProvider, commandNamespace: 'files' });
const byNamespace = { notes, files };
for (const cmd of [...notes.commands, ...files.commands]) registry.register(defineCommand(cmd));   // acture

const redo = new WeakMap();
createUndoHistory(adapter, registry, {
  onEffect: async (effect, { isUndo, isRedo }) => {
    if (effect.type !== INVERSE_EFFECT) return;
    const tc = byNamespace[effect.collection];
    if (isUndo) redo.set(effect, (await tc.revert(effect.inverse)).inverse);
    if (isRedo) await tc.revert(redo.get(effect));
  },
});
```

A command whose every item failed returns `{ ok: false, error: { code, message, details: { failed } } }`; a partial success is `ok: true` with `value.failed` non-empty (partial stays applied). `deleteItem` and `deleteGroup` are `confirm: true` in `operations`, but acture has no confirmation step: gate them with `when` if a palette or an AI caller must not run them unprompted.

## Change notifications

`tc.subscribe(listener)` is called once per operation that changed something, with `{ operation, result }`. A throwing listener is isolated (`onListenerError`, default `console.error`).

## Limits

- **Embedded spaces assume one writer per record**: each record an operation rewrites is re-read before and after the write (a lost write is reported, never believed), but a write landing between that read and the update is overwritten, and other changes to the space are seen on `tc.load()`.
- **A group that is also a record** (an item others are tagged with), or that comes from the code-declared vocabulary, cannot be deleted, merged away or re-id'd as a group in an embedded space. Untag its members, `deleteItem` the record, or change the vocabulary in code.
- **Ranks.** A merge into an ordered group ranks the moved members after the target's last member, in their old order. Members that have no rank (seeded data, a profile made ordered later) are given ranks, in their current place, the first time something is appended or moved among them. Ranks that tie in foreign data make a move or position next to the tie fail as a `violation` (never a throw).
- **Ranks need a store**: an embedded field orders its ids per *item*; a rank within a *group* lives on the edge, so `position` and `moveInGroup` need an ordered `GroupStore` space.
- **Store spaces keep no field on the records**, so `scope()` is embedded-only; use `closureIds(tc.space(name), group)` and filter by id.

Part of [zodal-groups](https://github.com/i2mint/zodal-groups), the grouping specialization of [zodal](https://github.com/i2mint/zodal). MIT.
