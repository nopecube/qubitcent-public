// Every peer message enters through decodeP2P. For any byte string it must either throw
// DecodeError or return a message that encodes back to exactly those bytes, so a node never
// acts on a message it would itself have sent differently.
//
//   QC_CODEC_SEED=7 QC_CODEC_CASES=100000 node --test packages/node/test/p2p-codec-property.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DecodeError, encodeBlock, encodeCommit, encodeEvidence, headerHash } from '@qubitcent/core';
import { Gen, mutate } from '../../core/test/codec-gen.ts';
import { P2P_TYPE, decodeP2P, encodeP2P } from '../src/p2p/messages.ts';
import type { P2PMessage } from '../src/p2p/messages.ts';

const seed = Number(process.env.QC_CODEC_SEED ?? 20261214) >>> 0;
const cases = Number(process.env.QC_CODEC_CASES ?? 3000);

function message(g: Gen): P2PMessage {
  switch (g.int(9)) {
    case 0: return { t: 'TX', tx: g.bytes(g.pick([0, 1, 300])) };
    case 1: return { t: 'PROPOSAL', proposal: g.proposal(), block: encodeBlock({ ...g.block(), evidence: [] }) };
    case 2: return { t: 'VOTE', vote: g.vote() };
    case 3: return { t: 'STATUS', height: g.u64(), round: g.u32(), step: g.int(256) };
    case 4: return { t: 'BLOCK_REQUEST', height: g.u64() };
    case 5: return { t: 'BLOCK_RESPONSE', block: encodeBlock({ ...g.block(), evidence: [] }), commit: encodeCommit(g.commit()) };
    case 6: return { t: 'EVIDENCE', evidence: encodeEvidence(g.evidence()) };
    case 7: {
      // Two distinct headers at one height, each with a commit for its own block.
      const height = 1n + BigInt(g.int(1000));
      const a = { ...g.header(), height };
      const b = { ...g.header(), height, chainId: a.chainId };
      return {
        t: 'COMMIT_CONFLICT', proof: {
          height,
          local: { header: a, commit: { ...g.commit(), height, blockId: headerHash(a) } },
          competing: { header: b, commit: { ...g.commit(), height, blockId: headerHash(b) } },
        },
      };
    }
    default: return {
      t: 'ROUND_REQUEST', height: g.u64(), round: g.u32(), firstValidator: g.u32(),
      missingPrevotes: g.int(65536), missingPrecommits: g.int(65536), needProposal: g.int(2) === 1,
    };
  }
}

test(`p2p codec: every message type round-trips (seed ${seed})`, () => {
  const g = new Gen(seed);
  const seen = new Set<string>();
  for (let i = 0; i < Math.max(90, Math.floor(cases / 10)); i++) {
    const m = message(g);
    seen.add(m.t);
    const bytes = encodeP2P(m);
    assert.equal(bytes[0], P2P_TYPE[m.t]);
    const back = decodeP2P(bytes);
    assert.deepEqual(back, m, `${m.t} round trip, case ${i}`);
    assert.deepEqual(encodeP2P(back), bytes);
  }
  assert.equal(seen.size, Object.keys(P2P_TYPE).length, 'every message type was generated');
});

test(`p2p codec: mutated frames are rejected with DecodeError or re-encode exactly (seed ${seed})`, () => {
  const g = new Gen(seed ^ 0x2b2b2b2b);
  const outcome = new Map<string, { accepted: number; rejected: number }>();
  for (let i = 0; i < cases; i++) {
    const original = message(g);
    let bytes = encodeP2P(original);
    const rounds = 1 + g.int(3);
    for (let k = 0; k < rounds; k++) bytes = mutate(g, bytes);
    const tally = outcome.get(original.t) ?? { accepted: 0, rejected: 0 };
    outcome.set(original.t, tally);
    let m: P2PMessage;
    try {
      m = decodeP2P(bytes);
    } catch (e) {
      assert.ok(e instanceof DecodeError, `${original.t} case ${i} (QC_CODEC_SEED=${seed}) threw ${String(e)} instead of DecodeError`);
      tally.rejected++;
      continue;
    }
    tally.accepted++;
    assert.deepEqual(encodeP2P(m), bytes, `${original.t} case ${i} (QC_CODEC_SEED=${seed}) decoded non-canonical bytes`);
  }
  for (const [name, t] of outcome) assert.ok(t.rejected > 0, `${name}: ${JSON.stringify(t)}`);
  if (process.env.QC_CODEC_REPORT) console.log(JSON.stringify({ seed, cases, outcome: Object.fromEntries(outcome) }));
});

test('p2p codec: an empty frame and every unknown type tag are refused', () => {
  assert.throws(() => decodeP2P(new Uint8Array()), DecodeError);
  const known = new Set<number>(Object.values(P2P_TYPE));
  for (let tag = 0; tag < 256; tag++) {
    if (!known.has(tag)) assert.throws(() => decodeP2P(Uint8Array.of(tag, 0, 0, 0, 0)), DecodeError, `tag ${tag}`);
  }
});
