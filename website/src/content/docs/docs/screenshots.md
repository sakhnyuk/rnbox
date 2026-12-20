---
title: Screenshots and diffs
description: Compare PNG captures in a Hosted session.
---

This workflow requires a [Hosted session](/docs/sessions/) and an existing `baseline.png`. Use synthetic screens because captured pixels may contain text.

## Ask your agent

> Capture the editor after it settles and compare it to the approved baseline.

## CLI

```sh
rnbox screenshot A --wait stable --out current.png --json
rnbox diff baseline.png current.png --out changes.png --json
```

## TypeScript

Use the Hosted client with a running session named A.

```ts
import { Client } from 'rnbox';

const client = new Client();
const shot = await client.screenshot('A', { out: 'current.png' });
if (shot.ok) {
  const diff = await client.diff({
    before: 'baseline.png', after: shot.path, out: 'changes.png',
  });
  console.log(diff.match, diff.differentPixels);
}
```

## Read the result

Review the changed pixels in `changes.png`. Match display size, appearance, fonts and data before interpreting a difference.

The common Embedded client does not expose these Hosted operations. For OS overlays, the keyboard and physical gestures, capture or test the device separately.
