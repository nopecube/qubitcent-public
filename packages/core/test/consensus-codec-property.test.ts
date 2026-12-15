// Property tests for the consensus wire codec. Two properties hold for every message type:
//  1. Round trip: any valid value encodes and decodes back to an equal value.
//  2. Canonical bytes: any byte string either throws DecodeError or re-encodes to itself.
// Property 2 matters because block IDs, commit hashes and evidence roots hash these bytes:
// two encodings of one value would give two IDs for the same block.
//
//   QC_CODEC_SEED=7 QC_CODEC_CASES=50000 node --test packages/core/test/consensus-codec-property.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ADDRESS_BYTES, BLOCK_HEADER_BYTES, BLOCK_ID_FLAG, CONS_SIG_BYTES, DecodeError,
  EVIDENCE_BYTES, HASH_BYTES, PROPOSAL_BYTES, VOTE_BYTES,
  decodeBlock, decodeCommit, decodeEvidence, decodeHeader, decodeProposal, decodeVote,
  encodeBlock, encodeCommit, encodeEvidence, encodeHeader, encodeProposal, encodeVote,
} from '../src/index.ts';
import type { Bytes, CommitSig } from '../src/index.ts';
import { Gen, concat, mutate } from './codec-gen.ts';

const seed = Number(process.env.QC_CODEC_SEED ?? 20261214) >>> 0;
const cases = Number(process.env.QC_CODEC_CASES ?? 3000);

type Codec<T> = { name: string; make: (g: Gen) => T; encode: (v: T) => Bytes; decode: (b: Bytes) => T; size?: number };
const CODECS: readonly Codec<unknown>[] = [
  { name: 'header', make: (g) => g.header(), encode: encodeHeader, decode: decodeHeader, size: BLOCK_HEADER_BYTES },
  { name: 'vote', make: (g) => g.vote(), encode: encodeVote, decode: decodeVote, size: VOTE_BYTES },
  { name: 'proposal', make: (g) => g.proposal(), encode: encodeProposal, decode: decodeProposal, size: PROPOSAL_BYTES },
  { name: 'commit', make: (g) => g.commit(), encode: encodeCommit, decode: decodeCommit },
  { name: 'evidence', make: (g) => g.evidence(), encode: encodeEvidence, decode: decodeEvidence, size: EVIDENCE_BYTES },
  { name: 'block', make: (g) => g.block(), encode: encodeBlock, decode: decodeBlock },
] as Codec<unknown>[];

test(`consensus codec: valid values round-trip and fixed sizes hold (seed ${seed})`, () => {
  const g = new Gen(seed);
  const per = Math.max(20, Math.floor(cases / 20));
  for (const c of CODECS) {
    for (let i = 0; i < per; i++) {
      const value = c.make(g);
      const bytes = c.encode(value);
      if (c.size !== undefined) assert.equal(bytes.length, c.size, `${c.name} has a fixed encoded size`);
      const back = c.decode(bytes);
      assert.deepEqual(back, value, `${c.name} round trip, case ${i}`);
      assert.deepEqual(c.encode(back), bytes, `${c.name} re-encodes identically, case ${i}`);
    }
  }
});

test(`consensus codec: mutated bytes are rejected with DecodeError or re-encode exactly (seed ${seed})`, () => {
  const g = new Gen(seed ^ 0x5a5a5a5a);
  const outcome = new Map<string, { accepted: number; rejected: number }>();
  for (let i = 0; i < cases; i++) {
    const c = g.pick(CODECS);
    let bytes = c.encode(c.make(g));
    const rounds = 1 + g.int(3);
    for (let k = 0; k < rounds; k++) bytes = mutate(g, bytes);
    const tally = outcome.get(c.name) ?? { accepted: 0, rejected: 0 };
    outcome.set(c.name, tally);
    let value: unknown;
    try {
      value = c.decode(bytes);
    } catch (e) {
      assert.ok(e instanceof DecodeError, `${c.name} case ${i} (QC_CODEC_SEED=${seed}) threw ${String(e)} instead of DecodeError`);
      tally.rejected++;
      continue;
    }
    tally.accepted++;
    assert.deepEqual(c.encode(value), bytes, `${c.name} case ${i} (QC_CODEC_SEED=${seed}) decoded non-canonical bytes`);
  }
  // Both outcomes must occur for every type, or the mutations are not reaching the decoder.
  for (const [name, t] of outcome) assert.ok(t.accepted > 0 && t.rejected > 0, `${name}: ${JSON.stringify(t)}`);
  if (process.env.QC_CODEC_REPORT) console.log(JSON.stringify({ seed, cases, outcome: Object.fromEntries(outcome) }));
});

test('consensus codec: hostile counts and lengths fail on the short read without allocating', () => {
  const g = new Gen(seed);
  const block = encodeBlock({ ...g.block(), txs: [], evidence: [], lastCommit: null });
  const txCountAt = BLOCK_HEADER_BYTES;
  for (const count of [0xffffffff, 0x7fffffff, 1]) {
    const c = block.slice();
    new DataView(c.buffer).setUint32(txCountAt, count, false);
    assert.throws(() => decodeBlock(c), DecodeError, `tx count ${count}`);
  }
  // One transaction that claims 4 GiB.
  const huge = concat(block.subarray(0, txCountAt), Uint8Array.of(0, 0, 0, 1, 0xff, 0xff, 0xff, 0xff), block.subarray(txCountAt + 4));
  assert.throws(() => decodeBlock(huge), DecodeError);
  const commit = encodeCommit({ ...g.commit(), signatures: [] });
  const sigCount = commit.slice();
  new DataView(sigCount.buffer).setUint32(8 + 4 + HASH_BYTES, 0xffffffff, false);
  assert.throws(() => decodeCommit(sigCount), DecodeError);
});

test('consensus codec: encoders refuse values that have no canonical encoding', () => {
  const g = new Gen(seed);
  const absent = { flag: BLOCK_ID_FLAG.ABSENT, validatorAddress: new Uint8Array(ADDRESS_BYTES), timestampMs: 0n, signature: null } as CommitSig;
  assert.throws(() => encodeCommit({ ...g.commit(), signatures: [{ ...absent, timestampMs: 1n }] }), RangeError);
  assert.throws(() => encodeCommit({ ...g.commit(), signatures: [{ ...absent, validatorAddress: new Uint8Array(ADDRESS_BYTES).fill(1) }] }), RangeError);
  assert.throws(() => encodeCommit({ ...g.commit(), signatures: [{ ...absent, flag: BLOCK_ID_FLAG.COMMIT }] }), RangeError);
  assert.throws(() => encodeVote({ ...g.vote(), type: 3 as never }), RangeError);
  for (const polRound of [-2, 0.5, 2 ** 31]) assert.throws(() => encodeProposal({ ...g.proposal(), polRound }), RangeError, String(polRound));
  assert.throws(() => encodeVote({ ...g.vote(), signature: new Uint8Array(CONS_SIG_BYTES - 1) }), RangeError);
  assert.throws(() => encodeHeader({ ...g.header(), height: 2n ** 64n }), RangeError);
});
