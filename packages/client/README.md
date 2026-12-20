# @rnbox/client

This Node.js 26 workspace provides [application types](src/app.ts), [Embedded schemas](src/embedded.ts) and the [local channel](src/channel.ts). For a configured app, start with [connect from rnbox](../../docs/APPLICATION.md). Release the connection with `app.close()`.

## Read a traced request from Embedded Debug v4

With a bound target, open the Relay editor and prepare a change. The installed `relay` policy must allow both extensions on the PATCH route. Check the live sources before pressing Save. This example performs one real action and clears its recording.

```ts
import { connect, type NetworkExtension } from 'rnbox';

const app = await connect();
try {
  const status = await app.status();
  const live = status.networkInspector?.extensions;
  if (status.bridgeVersion !== 4 || status.networkInspector?.policy !== 'relay' ||
      !live?.correlation?.ready || !live.correlation.measures.includes('press') ||
      !live.transport?.ready) throw Error('Check the selected target and live sources');

  const net = app.networkInspector;
  const extensions: NetworkExtension[] = ['correlation', 'transport'];
  const { id, cursor } = await net.start({ capture: 'details', policy: 'relay', extensions });
  try {
    const { actionId } = await app.press({ testID: 'save' });
    if (!actionId) throw Error('Check the UI and the recording before another action');
    const row = await net.wait({ since: cursor, actionId, method: 'PATCH', url: '/tasks/101' });
    const { sections } = await net.get(row.ref, { include: extensions, timeoutMs: 3000 });
    console.log(row.status, sections.correlation?.state, sections.transport?.state);
  } finally {
    try { await net.stop(id); }
    finally { await net.clear({ details: true }); }
  }
} finally {
  await app.close();
}
```

The wait selects the first completed match. For a count, inspect all pages and loss counters before clearing. A missing action ID or a timeout leaves the effect uncertain. Check the UI and server before considering another write. A later React commit alone cannot establish the cause of a UI change. See the [inspection guide](../../docs/INSPECTION.md) and [network instructions](skills/network.md).

## Direct listener for legacy v1 builds

Use this only with an existing v1 Debug build and matching private connection.json. Build the workspace with `npm ci && npm run build`. An ordinary APK without the bridge cannot connect.

```ts
import { readFile } from 'node:fs/promises';
import { listenEmbedded, select } from '@rnbox/client';

const config = JSON.parse(await readFile('./connection.json', 'utf8'));
const app = await listenEmbedded(config);
try {
  const {platform, capabilities} = await app.ready();
  console.log(platform, capabilities);
  const tree = await app.waitFor(t => t.nodes.some(v => v.testID === 'create'));
  await app.press(select(tree, 'create'));
  const editor = await app.waitFor(t => t.nodes.some(v => v.testID === 'title'));
  const title = select(editor, 'title');
  console.log(await app.owners(title));
  await app.fill(title, 'Draft');
  await app.waitFor(t => t.nodes.some(v => v.testID === 'discard'));
} finally {
  await app.close();
}
```

The listener accepts one loopback WebSocket connection initiated by the app. Protect the configuration file, APK and tree snapshots. Check `ready()` for capabilities and runtime. After reload call `ready({after: previous.runtime})` and inspect again. Fast Refresh can replace views within one runtime.

`select` requires one match. A reference binds runtime, view instance, tag and testID. Refresh the tree on STALE_REF. A reference cannot guarantee physical touchability. `waitFor` repeats inspection on one connection with a synchronous predicate. Concurrent requests can return BUSY. Check the effect after TIMEOUT or DISCONNECTED before repeating an action.

`close()` stops the listener. The app can continue trying to connect until you restore its regular build. Import types from @rnbox/client and message schemas from @rnbox/client/protocol.
