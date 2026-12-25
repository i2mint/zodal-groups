# @zodal/groups-ui

What a user interface over [`@zodal/groups-core`](https://www.npmjs.com/package/@zodal/groups-core) needs, as plain objects: tree rows, breadcrumbs, chips, facets, the tagging menu, and what a drag means. It draws nothing and writes nothing; a renderer does ([`@zodal/groups-ui-vanilla`](https://www.npmjs.com/package/@zodal/groups-ui-vanilla), or yours).

```bash
npm i @zodal/groups-ui @zodal/groups-core zod
```

```ts
import { defineGroups } from '@zodal/groups-core';
import { toTreeRows } from '@zodal/groups-ui';

const g = defineGroups({ profile: 'labels' });
g.add('msg-1', 'work');
g.add('msg-1', 'urgent');

for (const row of toTreeRows(g, { expandAll: true, includeItems: true })) {
  console.log('  '.repeat(row.depth) + row.label, row.otherParentCount);
}
// work 0
//   msg-1 1    (it is in one more group)
// urgent 0
//   msg-1 1
```

An item that is in two groups has two rows: use `pathKey` as the key of a row, and `nodeId` for the selection.

Part of the [zodal-groups](https://github.com/i2mint/zodal-groups) ecosystem.
