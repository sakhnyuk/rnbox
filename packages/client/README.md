# @rnbox/client

RNBox uses this package for shared types, Embedded schemas and local Metro communication. Installing `rnbox` as an app development dependency also installs its matching client. Use [connect from rnbox](https://rnbox.dev/docs/typescript/) in a Node 26 script outside the mobile bundle.

## Read masked startup requests

With local Metro running and your Debug app in the foreground, inspect an existing request without reproducing the action.

```ts
import { connect } from 'rnbox';

const app = await connect();
try {
  const status = await app.status();
  if (status.mode !== 'embedded' || !status.networkInspector) throw Error('Check inspector support');
  const net = app.networkInspector;
  const page = await net.list({ limit: 10 });
  const row = page.rows.find(item => item.status === 422);
  if (row) {
    const { sections } = await net.get(row.ref);
    const fields = sections.response?.shape?.map(field => field.kind);
    console.log(row.method, row.status, fields, sections.initiator?.frames?.length);
  }
} finally {
  await app.close();
}
```

Check the live fields, source coverage and loss counters. Keep output private. For direct press attribution or measured native timing, see `rnbox skills network`.
