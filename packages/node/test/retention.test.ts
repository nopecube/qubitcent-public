// The pruning window of a node that is not an archive (retention.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retainFrom } from '../src/retention.ts';

/** Heights 1..top, one block per second from t = 1000 s. */
const times = (top: bigint) => (h: bigint): bigint | undefined => (h >= 1n && h <= top ? 1_000_000n + 1000n * h : undefined);

test('retention: nothing is deleted before two checkpoints exist', () => {
  assert.equal(retainFrom({ base: 1n, checkpoints: [], retentionMs: 0n, timeAt: times(100n) }), null);
  assert.equal(retainFrom({ base: 1n, checkpoints: [100n], retentionMs: 0n, timeAt: times(100n) }), null);
});

test('retention: the window is measured from the second-newest checkpoint, the oldest a restart replays from', () => {
  // Checkpoints at 100 and 90, 30 s retention. Measured from the newest block (100) the window would start
  // at 70; a restart replays from 91, whose evidence may reach back to 60.
  const retain = retainFrom({ base: 1n, checkpoints: [100n, 90n], retentionMs: 30_000n, timeAt: times(100n) });
  assert.equal(retain, 60n);
  // Every block a restart replays (91..100) finds each height its evidence may name (time >= own time - 30 s).
  for (let h = 91n; h <= 100n; h++) assert.ok(1_000_000n + 1000n * h - 30_000n >= 1_000_000n + 1000n * retain!, `block ${h}`);
});

test('retention: heights from the second-newest checkpoint up always stay', () => {
  assert.equal(retainFrom({ base: 1n, checkpoints: [100n, 90n], retentionMs: 0n, timeAt: times(100n) }), 90n);
});

test('retention: a height with an unknown time stops the window, and nothing below the base moves', () => {
  const known = times(100n);
  const gap = (h: bigint) => (h === 40n ? undefined : known(h));
  assert.equal(retainFrom({ base: 1n, checkpoints: [100n, 90n], retentionMs: 30_000n, timeAt: gap }), 40n);
  assert.equal(retainFrom({ base: 60n, checkpoints: [100n, 90n], retentionMs: 30_000n, timeAt: known }), null);
  assert.equal(retainFrom({ base: 1n, checkpoints: [100n, 90n], retentionMs: 30_000n, timeAt: (h) => (h === 90n ? undefined : known(h)) }), null);
});
