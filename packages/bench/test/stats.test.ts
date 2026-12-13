import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarize } from '../src/index.ts';

test('benchmark summaries use nearest-rank quantiles and preserve raw sample order', () => {
  const samples = [4, 2, 3, 1, 5];
  assert.deepEqual(summarize(samples), { n: 5, mean: 3, p50: 3, p95: 5, p99: 5, min: 1, max: 5 });
  assert.deepEqual(samples, [4, 2, 3, 1, 5]);
  assert.throws(() => summarize([]), RangeError);
});
