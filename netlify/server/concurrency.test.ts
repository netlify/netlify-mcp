import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createConcurrencyTracker } from './concurrency.ts';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

test('concurrency: reports the time-weighted mean of requests in progress', async () => {
  let clock = 0;
  const tracker = createConcurrencyTracker(() => clock);

  const first = deferred();
  const second = deferred();
  const a = tracker.track(() => first.promise);
  clock = 500;
  const b = tracker.track(() => second.promise);
  clock = 1000;

  // One request for the first half, two for the second.
  assert.equal(tracker.read(), 1.5);

  first.resolve();
  await a;
  clock = 2000;
  assert.equal(tracker.read(), 1);

  second.resolve();
  await b;
  clock = 3000;
  assert.equal(tracker.read(), 0);
});

test('concurrency: a request that throws stops counting', async () => {
  let clock = 0;
  const tracker = createConcurrencyTracker(() => clock);

  await assert.rejects(tracker.track(() => Promise.reject(new Error('boom'))));
  tracker.read();
  clock = 1000;
  assert.equal(tracker.read(), 0);
});
