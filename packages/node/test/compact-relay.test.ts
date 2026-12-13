import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import {
  BLOCK_HEADER_BYTES, BLOCK_ID_FLAG, CONS_SIG_BYTES, DecodeError, VOTE_TYPE, VOTE_BYTES,
  decodeHeader, encodeBlock, headerHash,
} from '@qubitcent/core';
import type { Bytes, Vote } from '@qubitcent/core';
import { CompactRelay, COMPACT_HELLO } from '../src/p2p/compact-relay.ts';
import type { RelayPeer } from '../src/p2p/compact-relay.ts';
import { encodeP2P } from '../src/p2p/messages.ts';
import { TcpTransport } from '../src/p2p/tcp.ts';
import { nodeConfigFrom } from '../src/config.ts';

const chainId = new Uint8Array(48);
const bytes = (size: number, n: number) => new Uint8Array(size).fill(n);

// Exact encoded lengths with synthetic witnesses. Real signatures are exercised by the
// four-node devnet receipt test and compact.test.ts. These are not signature verification timings.
function sample() {
  const txs = [1, 2, 3, 4].map(i => bytes(19_792, i));
  const header = { ...decodeHeader(new Uint8Array(BLOCK_HEADER_BYTES)), height: 2n };
  const blockId = bytes(32, 9);
  const votes: Vote[] = Array.from({ length: 64 }, (_, i) => ({
    type: VOTE_TYPE.PRECOMMIT, height: 1n, round: 0, blockId, validatorIndex: i, timestampMs: 1n,
    validatorAddress: bytes(20, i + 1), signature: bytes(CONS_SIG_BYTES, i + 1),
  }));
  const signatures = votes.map(({ validatorAddress, timestampMs, signature }) =>
    ({ flag: BLOCK_ID_FLAG.COMMIT, validatorAddress, timestampMs, signature }));
  const block = encodeBlock({ header, txs, evidence: [], lastCommit: { height: 1n, round: 0, blockId, signatures } });
  const proposal = { height: 2n, round: 0, polRound: -1, timestampMs: 10n, blockId: headerHash(header), signature: bytes(CONS_SIG_BYTES, 9) };
  return { txs, votes, message: { t: 'PROPOSAL' as const, block, proposal } };
}

async function until(ready: () => boolean): Promise<void> {
  const end = Date.now() + 15_000;
  while (!ready() && Date.now() < end) await wait(10);
  assert.ok(ready(), 'timed out waiting for local TCP frames');
}

async function link(t: TestContext, on = true) {
  const a = await TcpTransport.listen({ id: 'a', port: 0, peers: [], chainId, compactProposals: true });
  t.after(() => a.close());
  const b = await TcpTransport.listen({ id: 'b', port: 0, peers: ['127.0.0.1:' + a.port()], chainId, compactProposals: on });
  t.after(() => b.close());
  const proposals: { payload: Bytes; size: number }[] = [];
  b.onMessage((_peer, m, size) => { if (m.t === 'PROPOSAL') proposals.push({ payload: encodeP2P(m), size }); });
  await until(() => b.stats().byType.COMPACT_HELLO?.in === 1 && (!on || a.stats().byType.COMPACT_HELLO?.in === 1));
  return { a, b, proposals };
}

for (const mode of ['warm', 'partial', 'cold', 'legacy'] as const) {
  test('real TCP proposal delivery with ' + mode + ' peer', async t => {
    const { a, b, proposals } = await link(t, mode !== 'legacy');
    const { txs, votes, message } = sample();
    const all = encodeP2P(message);
    assert.equal(all.length, 1_351_155);
    const warm = mode === 'warm' || mode === 'partial';
    const missing = mode === 'partial' ? 1 : 0;
    if (warm) {
      for (const tx of txs.slice(missing)) a.broadcast({ t: 'TX', tx });
      for (const vote of votes.slice(missing)) a.broadcast({ t: 'VOTE', vote });
      await until(() => b.stats().byType.VOTE?.in === 64 - missing);
    }
    const before = a.stats().bytesOut + b.stats().bytesOut;
    a.broadcast(message);
    await until(() => proposals.length === 1);
    const after = a.stats().bytesOut + b.stats().bytesOut;
    assert.deepEqual(proposals[0], { payload: all, size: all.length });
    const counters = a.stats().byType;
    const compact = mode === 'legacy' ? 0 : 23_339 + 4;
    const repair = mode === 'partial' ? 4 + 49 + 2 + txs[0]!.length + 2 + VOTE_BYTES : 0;
    const request = mode === 'partial' ? 4 + 51 + 4 : mode === 'cold' ? 4 + 51 : 0;
    assert.equal(counters.COMPACT_PROPOSAL?.bytesOut ?? 0, compact);
    assert.equal(counters.COMPACT_PARTS?.bytesOut ?? 0, repair);
    assert.equal(counters.COMPACT_WANT?.bytesIn ?? 0, request);
    assert.equal(after - before, compact + repair + request + (warm ? 0 : all.length + 4));
    t.diagnostic(mode + ' both directions including length prefixes, excluding preloads and handshake: ' + (after - before));
    a.send('b', message); // retries are self-contained even if the receiver lost its cache
    await until(() => proposals.length === 2);
    assert.equal(a.stats().bytesOut + b.stats().bytesOut - after, all.length + 4);
    assert.deepEqual(proposals[1], proposals[0]);
  });
}

test('one peer cannot retrieve another peer’s parts, corrupt a repair, or repeatedly pull a full frame', () => {
  const { txs, message } = sample();
  const sender = new CompactRelay();
  const receiver = new CompactRelay();
  const full = encodeP2P(message);
  const offer = sender.prepare(full)!;
  const a: RelayPeer = { enabled: true };
  const b: RelayPeer = { enabled: true };
  const fail = () => assert.fail('unexpected reply');
  const replies: Bytes[] = [];
  const push = (_tag: string, data: Bytes) => { replies.push(data); };
  assert.equal(sender.advertise(a, offer), true);
  assert.equal(sender.advertise(a, offer), false);
  receiver.remember({ t: 'TX', tx: txs[0]! });
  assert.equal(receiver.receive(b, 'COMPACT_PROPOSAL', offer.manifest, push), undefined);
  const want = replies.shift()!;
  sender.receive({ enabled: true }, 'COMPACT_WANT', want, fail);
  assert.throws(() => sender.receive({ enabled: false }, 'COMPACT_WANT', want, fail), DecodeError);
  const repeated = want.slice();
  repeated.set(want.subarray(51, 53), 53);
  assert.throws(() => sender.receive({ ...a }, 'COMPACT_WANT', repeated, fail), DecodeError);
  sender.receive(a, 'COMPACT_WANT', want, push);
  sender.receive(a, 'COMPACT_WANT', want, fail);
  const parts = replies.shift()!;
  const stale = parts.slice();
  stale[1] ^= 1;
  assert.equal(receiver.receive(b, 'COMPACT_PARTS', stale, fail), undefined);
  parts[parts.length - 1] ^= 1;
  assert.equal(receiver.receive(b, 'COMPACT_PARTS', parts, push), undefined);
  const fallback = replies.shift()!;
  assert.equal(fallback.length, 51);
  sender.receive(a, 'COMPACT_WANT', fallback, push);
  assert.deepEqual(replies.shift(), full);
  sender.receive(a, 'COMPACT_WANT', fallback, fail);
  assert.equal(receiver.receive(b, 'COMPACT_PARTS', parts, fail), undefined);
});

test('negotiation resets for a new connection with the same id and cannot leak unsupported frames', async t => {
  const { a, b } = await link(t);
  await b.close();
  await until(() => !a.peers().length);
  const legacy = await TcpTransport.listen({ id: 'b', port: 0, peers: ['127.0.0.1:' + a.port()], chainId });
  t.after(() => legacy.close());
  await until(() => legacy.stats().byType.COMPACT_HELLO?.in === 1);
  a.send('b', sample().message);
  await until(() => legacy.stats().byType.PROPOSAL?.in === 1);
  assert.equal(legacy.stats().byType.COMPACT_PROPOSAL, undefined);
  assert.equal(COMPACT_HELLO.length, 14);
  assert.equal(nodeConfigFrom('.', {}).compactProposals, undefined);
  assert.throws(() => nodeConfigFrom('.', { compactProposals: 'true' }), /compactProposals/);
});

for (const mode of ['cold', 'partial'] as const) {
  test('crossed ' + mode + ' requests recover both rounds independently and retries use full proposals', () => {
    const sender = new CompactRelay();
    const receiver = new CompactRelay();
    const a: RelayPeer = { enabled: true };
    const b: RelayPeer = { enabled: true };
    const { txs, message } = sample();
    if (mode === 'partial') receiver.remember({ t: 'TX', tx: txs[0]! });
    const frames = [0, 1].map(round => encodeP2P({ ...message, proposal: { ...message.proposal, round } }));
    const offers = frames.map(frame => sender.prepare(frame)!);
    const wants: Bytes[] = [];
    for (const offer of offers) {
      assert.ok(sender.advertise(a, offer));
      receiver.receive(b, 'COMPACT_PROPOSAL', offer.manifest, (type, data) => {
        assert.equal(type, 'COMPACT_WANT');
        wants.push(data);
      });
    }
    assert.equal(wants.length, 2);
    const fail = () => assert.fail('unexpected repair');
    for (const index of [1, 0]) {
      let recovered: Bytes | undefined;
      sender.receive(a, 'COMPACT_WANT', wants[index]!, (type, data) => {
        if (mode === 'partial') {
          assert.equal(type, 'COMPACT_PARTS');
          recovered = encodeP2P(receiver.receive(b, 'COMPACT_PARTS', data, fail)!);
        } else {
          assert.equal(type, 'PROPOSAL');
          recovered = data;
        }
      });
      assert.deepEqual(recovered, frames[index]);
      sender.receive(a, 'COMPACT_WANT', wants[index]!, fail);
    }
    for (const offer of offers) assert.equal(sender.advertise(a, offer), false);
  });
}
