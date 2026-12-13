import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADDRESS_BYTES, CONS_SIG_BYTES, HASH_BYTES, VOTE_TYPE } from '@qubitcent/core';
import type { Vote } from '@qubitcent/core';
import { PendingVotes, snapshotVote } from '../src/consensus/pending-votes.ts';

const vote = (): Vote => ({
  type: VOTE_TYPE.PRECOMMIT,
  height: 9n,
  round: 2,
  blockId: new Uint8Array(HASH_BYTES).fill(0x31),
  timestampMs: 1_700_000_000_123n,
  validatorAddress: new Uint8Array(ADDRESS_BYTES).fill(0x42),
  validatorIndex: 5,
  signature: new Uint8Array(CONS_SIG_BYTES).fill(0x53),
});

test('pending votes coalesce only exact detached inputs and release after failed processing', async () => {
  const pending = new PendingVotes();
  const accepted = snapshotVote(vote());
  assert.equal(pending.add(accepted), 'tracked');
  assert.equal(pending.has(snapshotVote(accepted)), true);
  assert.equal(pending.add(snapshotVote(accepted)), 'duplicate');

  // Every vote field participates; a changed candidate remains eligible for normal verification.
  const changes: Array<(v: Vote) => void> = [
    (v) => { v.timestampMs++; },
    (v) => { v.blockId![0] ^= 1; },
    (v) => { v.signature[CONS_SIG_BYTES - 1] ^= 1; },
    (v) => { v.validatorAddress[0] ^= 1; },
    (v) => { v.validatorIndex++; },
    (v) => { v.height++; },
    (v) => { v.round++; },
    (v) => { v.type = VOTE_TYPE.PREVOTE; },
    (v) => { v.blockId = null; },
  ];
  for (const change of changes) {
    const conflicting = snapshotVote(accepted);
    change(conflicting);
    assert.equal(pending.has(conflicting), false);
    assert.equal(pending.add(conflicting), 'tracked');
    pending.delete(conflicting);
  }

  // The source Buffer may be a view into mutable transport storage; the index owns detached bytes.
  const backing = Buffer.alloc(CONS_SIG_BYTES + 4, 0x7a);
  const view = backing.subarray(2, 2 + CONS_SIG_BYTES);
  const fromBuffer = snapshotVote({ ...vote(), signature: view });
  const isolated = new PendingVotes();
  assert.equal(isolated.add(fromBuffer), 'tracked');
  view[0] ^= 1;
  assert.equal(isolated.has(fromBuffer), true);

  // Work rejection still removes the in-flight marker, so a legitimate retry is accepted.
  await assert.rejects(isolated.process(fromBuffer, async () => { throw new Error('verification failed'); }), /verification failed/);
  assert.equal(isolated.has(fromBuffer), false);
  assert.equal(isolated.add(snapshotVote(fromBuffer)), 'tracked');
});

test('pending vote index bounds conflicting candidates per slot without suppressing overflow', () => {
  const pending = new PendingVotes();
  const first = vote();
  assert.equal(pending.add(snapshotVote(first)), 'tracked');
  for (let i = 1; i < 4; i++) {
    const conflict = vote();
    conflict.signature[0] ^= i;
    assert.equal(pending.add(snapshotVote(conflict)), 'tracked');
  }
  const fifth = vote();
  fifth.signature[0] ^= 5;
  assert.equal(pending.add(snapshotVote(fifth)), 'untracked');
  assert.equal(pending.has(snapshotVote(fifth)), false);
});
