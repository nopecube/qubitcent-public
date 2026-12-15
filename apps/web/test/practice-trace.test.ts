import assert from 'node:assert/strict';
import test from 'node:test';
import { countVotes, nextVoter, recordProof, required, type Trace } from '../src/lib/practice-trace.ts';
import { initialBalance, practiceQuote } from '../src/lib/practice.ts';

const quote = practiceQuote(initialBalance, { raw: '2', decimal: '.' })!;
const encoded = { type: 'encoded', txId: 'a'.repeat(96), messageBytes: 256 } as const;
const signed = { type: 'signed', sigABytes: 3309, sigBBytes: 16224, wireBytes: 19792 } as const;
const verified = { type: 'verified', txId: encoded.txId, root: 'b'.repeat(64), fee: 507920n, credit: quote.amount, after: quote.after } as const;
const start = recordProof({}, encoded, quote);
const pair = recordProof(start, signed, quote);
const trace = recordProof(pair, verified, quote);

test('the visualization cannot vote before an ordered, matching proof completes', () => {
  for (const pending of [{}, start, pair]) assert.equal(nextVoter(pending, 15, 0), undefined);
  assert.equal(recordProof({}, signed, quote).error, true);
  assert.equal(recordProof(start, verified, quote).error, true);
  assert.equal(recordProof(start, { ...signed, sigBBytes: 0 }, quote).error, true);
  for (const event of [
    { ...verified, root: '' }, { ...verified, after: 1n }, { ...verified, credit: 42n },
    { ...verified, fee: 0n }, { ...verified, txId: '1'.repeat(96) }, { type: 'error' } as const,
  ]) {
    const failed = recordProof(pair, event, quote);
    assert.equal(failed.error, true);
    assert.equal(nextVoter(failed, 15, 0), undefined);
    assert.equal(recordProof(failed, verified, quote), failed);
  }
  assert.equal(recordProof(trace, verified, quote), trace);
});

test('four equal model validators wait at two votes and resume with one distinct vote on the same proof', () => {
  assert.equal(required, 3);
  assert.equal(trace.verified?.txId, encoded.txId);
  let votes = 0;
  function cast(log: Trace, online: number) { votes |= nextVoter(log, online, votes) ?? 0; }
  cast(trace, 3); cast(trace, 3); cast(trace, 3);
  assert.equal(countVotes(votes), 2);
  assert.equal(nextVoter(trace, 3, votes), undefined);
  assert.equal(nextVoter(trace, 1, votes), undefined);
  cast(trace, 11);
  assert.equal(countVotes(votes), 3);
  assert.equal(nextVoter(trace, 15, votes), undefined);
  assert.equal(trace.verified?.txId, encoded.txId);
});
