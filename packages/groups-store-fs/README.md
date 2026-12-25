# @zodal/groups-store-fs

Keeps the groups of [`@zodal/groups-core`](https://www.npmjs.com/package/@zodal/groups-core) in one JSON file, from Node. Your own files and folders stay as they are: the file says what is in which group.

```bash
npm i @zodal/groups-store-fs @zodal/groups-core zod
```

```ts
import { makeEdge, nodeId } from '@zodal/groups-core';
import { createFsGroupStore } from '@zodal/groups-store-fs';

const store = createFsGroupStore({ path: 'photos/.groups.json', profile: 'labels' });

const written = await store.apply({ added: [makeEdge(nodeId('holiday'), nodeId('img-001.jpg'))] });
if (!written.ok) console.log(written.violations); // refused: nothing was written

const space = await store.load(); // the groups as they are in the file, for any projection of groups-core
```

A write replaces the file whole (a crash leaves the old one or the new one), and waits for another process that is writing it, for up to 35 seconds by default; then it rejects with a `ManifestLockError`. A file that is not a valid manifest is an error (`ManifestError`), never an empty set of groups, and is not written over.

Part of the [zodal-groups](https://github.com/i2mint/zodal-groups) ecosystem.
