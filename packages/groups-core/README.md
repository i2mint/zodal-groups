# @zodal/groups-core

Folders, tags, labels and taxonomies as one model, in which an item can be in several groups. What is stored is a flat set of memberships; trees, breadcrumbs, counts and facets are computed from it.

```bash
npm i @zodal/groups-core zod
```

```ts
import { defineGroups } from '@zodal/groups-core';

const g = defineGroups({ profile: 'labels' }); // as in Gmail: a message can have several labels

g.add('msg-1', 'work');
g.add('msg-1', 'urgent'); // the same message, in two groups: not a copy

g.otherLocations('msg-1'); // the groups it is in: work and urgent
g.tree({ expandAll: true }); // the groups and their items as rows of a tree, for any renderer
g.undo(); // msg-1 is in work only
```

The profile says what is allowed: `filesystem` (an item is in one place), `flatTags`, `labels`, `keyedTags`, `polyhierarchy`, `thesaurus`, or your own limits. To load data you already have, pass it as `edges` in one go rather than call `add` in a loop. The [repository's README](https://github.com/i2mint/zodal-groups#readme) has both, and the ideas behind the model.

To draw groups, add [`@zodal/groups-ui`](https://www.npmjs.com/package/@zodal/groups-ui) and a renderer; to group a zodal collection, `@zodal/groups-collection`; to keep the memberships, a `@zodal/groups-store-*` package.

Part of the [zodal-groups](https://github.com/i2mint/zodal-groups) ecosystem.
