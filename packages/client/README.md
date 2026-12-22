# @rnbox/client

The RNBox CLI and SDKs share this package for application types, Embedded schemas and the local channel. Installing `rnbox@0.1.0` brings in the matching client automatically. Use Node 26 and [connect from rnbox](https://rnbox.dev/docs/typescript/) in a separate tools directory.

## Read a traced request from Embedded Debug

With a bound target, open the Relay editor and prepare a change. The installed `relay` policy must allow both extensions on the PATCH route. Check the live sources before pressing Save. This example performs one real action and clears its recording.

```ts
import { connect, type NetworkExtension } from 'rnbox';

const app = await connect();
try {
  const status = await app.status();
  const live = status.networkInspector?.extensions;
  if (status.mode !== 'embedded' || status.networkInspector?.policy !== 'relay' ||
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

The wait selects the first completed match. For a count, inspect all pages and loss counters before clearing. A missing action ID or a timeout leaves the effect uncertain. Check the UI and server before considering another write. A later React commit alone cannot establish the cause of a UI change. See the [inspection guide](https://rnbox.dev/docs/network/) or run `rnbox skills network`.

## Embedded contract

All Embedded installations use the same protocol. The listener validates the protocol version before accepting an authenticated peer. On `VERSION_MISMATCH`, rebuild the Debug bridge with matching tools and restart the listener. The client never automatically downgrades or retries a write.

Capabilities and the optional network policy are independent of the protocol version. A metadata-only installation can report XHR summaries without an inspector. A details policy grants no extensions by default. Check live readiness for each requested source before starting a capture. Protect connection files and Debug builds, and discard stale references after a reconnect.
