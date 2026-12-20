import { test } from "node:test";
import assert from "node:assert/strict";
import {
  characterMs,
  events,
  screenAt,
  inspect,
  network,
  performanceDemo,
  verify,
} from "../src/session.js";

for (const { name, events, duration } of [
  inspect,
  verify,
  network,
  performanceDemo,
])
  test(
    name + " commands finish before their results, including after seeking",
    () => {
      for (const [i, [at, type, text]] of events.entries()) {
        const next = events[i + 1]?.[0] ?? duration;
        assert.ok(next > at);
        if (type === "cmd")
          assert.ok(at + text.length * characterMs < next, text);
      }
    },
  );

test("the same draft fails before the edit and passes after it", () => {
  const before = screenAt(events.find(([, type]) => type === "error")[0]);
  assert.equal(before.entered, true);
  assert.equal(before.reset, false);
  assert.equal(before.focus, "missing");
  const fills = events.filter(
    ([, type, text]) => type === "cmd" && text.startsWith("fill "),
  );
  assert.equal(fills.length, 2);
  assert.equal(fills[0][2], fills[1][2]);
  assert.equal(screenAt(fills[1][0]).entered, false);
  for (const time of [verify.duration, events.at(-1)[0]]) {
    assert.equal(screenAt(time).entered, true);
    assert.equal(screenAt(time).reset, true);
  }
});

test("Inspect exposes the native view, React owner and the original field on return", () => {
  const { screenAt, linkAt, duration, events } = inspect;
  assert.deepEqual(
    [0, 3400, 8000, duration].map((time) => screenAt(time).layer),
    ["phone", "native", "react", "phone"],
  );
  const jsx = events.find(([, kind]) => kind === "jsx")[0];
  assert.equal(linkAt(jsx), "react");
  assert.equal(linkAt(duration), "phone");
  for (let time = duration; time >= 0; time -= 100) {
    if (linkAt(time)) {
      assert.ok(time >= jsx);
      assert.equal(linkAt(time), screenAt(time).layer);
      assert.equal(screenAt(time).focus, "title");
    }
  }
});

test("Network links the right response to each save, including reverse seeks", () => {
  const { events, screenAt, linkAt, duration } = network;
  assert.deepEqual(
    events.filter(([, type]) => type === "cmd").map(([, , cmd]) => cmd),
    [
      "press --test-id save",
      "network --json",
      "press --test-id save",
      "network --json",
    ],
  );
  for (const [time, status, retry, link] of [
    [duration, "saved", true, "savedRequest"],
    [12400, "saved", true, null],
    [9300, "pending", true, null],
    [5800, "failed", false, "failedRequest"],
    [2000, "pending", false, null],
    [0, "ready", false, null],
  ]) {
    const request = screenAt(time).request;
    assert.equal(request.status, status);
    assert.equal(request.retry, retry);
    assert.equal(linkAt(time), link);
    if (link)
      assert.ok(events.some(([at, type]) => at <= time && type === link));
  }
});

test("Network reveals the XHR layer for each response and returns to the app for Retry", () => {
  const times = [0, 2200, 5800, 8100, 9500, network.duration];
  assert.deepEqual(
    times.map((time) => network.screenAt(time).layer),
    ["phone", "xhr", "xhr", "phone", "xhr", "xhr"],
  );
  for (let time = 0; time <= network.duration; time += 100) {
    if (network.linkAt(time)) assert.equal(network.screenAt(time).layer, "xhr");
  }
});

test("Performance repeats the same action and compares equal windows", () => {
  const { events, screenAt, duration, linkAt } = performanceDemo;
  const commands = events
    .filter(([, type]) => type === "cmd")
    .map(([, , cmd]) => cmd);
  assert.deepEqual(commands.slice(0, 3), commands.slice(3));
  const runs = events.filter(([, , cmd]) => cmd === "profile stop --json");
  assert.equal(runs.length, 2);
  for (let t = 0; t <= 3000; t += 100) {
    const first = screenAt(runs[0][0] - 3000 + t);
    const second = screenAt(runs[1][0] - 3000 + t);
    assert.equal(first.profile.before.progress, second.profile.after.progress);
    assert.equal(first.layer, "profile");
    assert.equal(second.layer, "profile");
    assert.ok(first.entered && second.entered);
  }
  const { before, after } = screenAt(duration).profile;
  assert.ok(before.marks.length > after.marks.length);
  assert.equal(linkAt(duration), "retest");
  assert.equal(screenAt(12000).profile.after.marks.length, 0);
  assert.deepEqual(screenAt(12000).profile.before.marks, before.marks);
  for (const [type, track] of [
    ["baseline", before],
    ["retest", after],
  ]) {
    const [at, , text] = events.find(([, kind]) => kind === type);
    assert.equal(linkAt(at), type);
    assert.ok(text.includes(track.marks.length + " commits"));
  }
});
