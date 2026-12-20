# @rnbox/client

This Node.js 26 workspace provides [application types](src/app.ts), [Embedded schemas](src/embedded.ts) and the [local channel](src/channel.ts). For a configured app, start with [connect from rnbox](../../docs/APPLICATION.md). Release the connection with `app.close()`.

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
