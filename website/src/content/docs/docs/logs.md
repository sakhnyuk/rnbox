---
title: Logs and errors
description: Read runtime events and continue from a journal cursor.
---

Check `logs` and `errors` independently. Capture an initial page, perform the action, then continue the same journal.

## Ask your agent

> Check which new JavaScript errors appeared after opening the editor and whether any events were lost.

## CLI

```sh
rnbox logs --json
rnbox errors --json
# Set CURSOR and HISTORY from the errors result.
rnbox errors --since "$CURSOR" --history-id "$HISTORY" --json
```

## TypeScript

Run this inside the [connected client example](/docs/typescript/).

```ts
const first = await app.errors();
const next = await app.errors({
  since: first.nextCursor,
  historyId: first.historyId,
});
console.log(next.events, next.lost);
console.log((await app.logs()).events);
```

## Read the result

Use `result.nextCursor` and `result.historyId` from the same stream. Follow `hasMore` to drain earlier pages before reproducing a defect. Inspect event code, level, source, location and recovery information when present.

Treat a nonzero `lost` count or a changed history as a gap. Start a fresh baseline after a runtime change. The common API exposes structured events. It does not guarantee raw console messages.
