import assert from 'node:assert/strict';
import test from 'node:test';
import { profileResult } from '@rnbox/client';
import { results } from '@rnbox/client/devtools';
import { reply, response } from '@rnbox/client/embedded';
import { exampleResults, profileWindow } from './embedded-fixture.js';

test('profile attributes repeated instances without timing and preserves all loss counters', () => {
  const full = profileWindow();
  assert.deepEqual(reply.profile.parse(full), full);
  assert(!results.profile.safeParse(full).success);
  const { samples, firstSeq, lastSeq, ...legacy } = exampleResults().profile;
  for (const previous of [legacy, exampleResults().profile]) {
    assert.deepEqual(profileResult.parse(previous), previous);
    assert(!('dispatches' in profileResult.parse(previous)));
  }
  assert.deepEqual(results.profile.parse(legacy), legacy);
  assert.deepEqual(results.react.parse(exampleResults().react), exampleResults().react);
  const dispatch = full.dispatches[0]!;
  const empty = {
    ...legacy,
    commits: 0,
    samples: [],
    dispatches: [{ ...dispatch, afterCommitSeq: 0 }],
    dispatchDropped: 0,
  };
  assert.deepEqual(profileResult.parse(empty), empty);
  const later = { ...dispatch, afterCommitSeq: 1 };
  const observed = {
    ...legacy,
    firstSeq: 1,
    lastSeq: 1,
    samples: [{ seq: 1, ms: 100, components: [{ id: 1, name: 'Example' }] }],
    dispatches: [{ ...later, afterCommitSeq: 0 }, later],
  };
  assert.deepEqual(profileResult.parse(observed), observed);
});

test('profile rejects inconsistent, unbounded or private component and dispatch payloads', () => {
  const { dispatches, samples } = profileWindow();
  const d = dispatches[0]!,
    sample = samples[0]!,
    c = sample.components[0]!;
  const base = { ...exampleResults().profile, firstSeq: 15, lastSeq: 15, samples: [sample], dispatches: [d] };
  function invalid(change: object) {
    assert(!profileResult.safeParse({ ...base, ...change }).success);
  }
  for (const components of [
    [...sample.components, { ...c, id: 41 }],
    [c, c],
    [{ ...c, id: 0 }],
    [{ ...c, name: '' }],
    [{ ...c, name: '/absolute/path.tsx' }],
    [{ ...c, name: 'x'.repeat(257) }],
    [{ ...c, props: [] }],
    [{ ...c, value: 'raw' }],
    [{ ...c, durationMs: 1 }],
    [{ ...c, source: { ...c.source, file: '/etc/private' } }],
  ])
    invalid({ samples: [{ ...sample, components }] });
  for (const dispatch of [
    { ...d, args: [] },
    { ...d, value: 2 },
    { ...d, state: 'content' },
    { ...d, source: undefined },
    { ...d, source: { ...d.source, file: '../outside.tsx' } },
    { ...d, source: { ...d.source, file: 'C:\\private.tsx' } },
    { ...d, source: { ...d.source, line: 0 } },
    { ...d, afterCommitSeq: -1 },
    { ...d, afterCommitSeq: 16 },
    { ...d, ms: -1 },
  ])
    invalid({ dispatches: [dispatch] });
  for (const n of [-1, 1.5, Infinity]) {
    invalid({ dispatchDropped: n });
    invalid({ topOmitted: n });
  }
  invalid({ dispatches: Array(201).fill(d) });
  invalid({ dispatches: [d, { ...d, ms: d.ms - 1 }] });
  invalid({ dispatches: [d, { ...d, afterCommitSeq: 14 }] });
  invalid({
    firstSeq: 15,
    lastSeq: 115,
    commits: 101,
    samples: Array.from({ length: 101 }, (_, i) => ({ seq: 15 + i, ms: 100 + i })),
  });
  invalid({ commits: 2, samples: [sample, sample] });
  invalid({ firstSeq: 16 });
  invalid({ lastSeq: 16 });
  invalid({ samples: [{ ...sample, args: [] }] });
  assert(
    !response.safeParse({
      id: '00000000-0000-4000-8000-000000000000',
      ok: false,
      code: 'STALE_CURSOR',
      outcome: 'rejected',
      value: 'raw',
    }).success,
  );
});
