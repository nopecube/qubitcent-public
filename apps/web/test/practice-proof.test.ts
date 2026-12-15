import assert from 'node:assert/strict';
import test from 'node:test';
import { initialBalance, practiceBytes, practiceFee } from '../src/lib/practice.ts';
import { provePracticeTransfer } from '../src/lib/practice-proof.ts';
import type { ProofEvent } from '../src/lib/practice-proof.ts';

const sample = { amount: 200_000_000n, before: initialBalance, fee: practiceFee };

test('the worker signs and executes the quoted transfer, returning only public proof metrics', async () => {
  const events: ProofEvent[] = [];
  await provePracticeTransfer(sample, event => events.push(event));
  const [encoded, signed, verified] = events;
  assert.equal(events.length, 3);
  assert.equal(encoded.type, 'encoded');
  assert.equal(verified.type, 'verified');
  assert.match(encoded.txId, /^[0-9a-f]{96}$/);
  assert.match(verified.root, /^[0-9a-f]{64}$/);
  assert.deepEqual(encoded, { type: 'encoded', txId: verified.txId, messageBytes: 256 });
  assert.deepEqual(signed, { type: 'signed', sigABytes: 3309, sigBBytes: 16224, wireBytes: 19792 });
  assert.equal(practiceBytes, 19792);
  assert.deepEqual(verified, {
    type: 'verified', txId: encoded.txId, root: verified.root, after: 799_492_080n, credit: sample.amount, fee: 507_920n,
  });
  assert.equal(verified.after + verified.credit + verified.fee, initialBalance);
});

test('a caller cannot supply transaction details or override the ledger fee', async () => {
  const events: ProofEvent[] = [];
  for (const input of [
    { ...sample, chainId: new Uint8Array(48) },
    { ...sample, amount: 0n },
    { ...sample, before: initialBalance + 1n },
    { ...sample, amount: initialBalance - practiceFee + 1n },
    { ...sample, fee: practiceFee + 1n },
  ]) {
    await assert.rejects(provePracticeTransfer(input, event => events.push(event)), RangeError);
  }
  assert.deepEqual(events, []);
});
