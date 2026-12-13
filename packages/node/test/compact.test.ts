import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BLOCK_HEADER_BYTES, BLOCK_ID_FLAG, CONS_SIG_BYTES, DecodeError, MAX_OTHER_BYTES, PROPOSAL_BYTES,
  VOTE_BYTES, VOTE_TYPE, Writer, concat, decodeBlock, decodeHeader, decodeTx, decodeVote, encodeBlock,
  encodeVote, hex, registryForProfile, taggedHash, verifyCommit, wtxIdOf,
} from '@qubitcent/core';
import type { Block, Bytes, Commit, CommitSig, Vote } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { buildLightChain } from '../../core/test/light-chain.ts';
import {
  MAX_COMPACT_REFS, compactBlock, compactTxId, compactVoteId, expandBlock, rememberCommit, rememberVote,
} from '../src/p2p/compact.ts';
import type { Remember } from '../src/p2p/compact.ts';
import { P2P_FRAME_BYTES } from '../src/p2p/messages.ts';
import { getAppFixture } from './app-fixture.ts';

const bytes = (size: number, value = 0) => new Uint8Array(size).fill(value);
const block = (txs: Bytes[], lastCommit: Commit | null): Block => ({
  header: decodeHeader(bytes(BLOCK_HEADER_BYTES)), txs, evidence: [], lastCommit,
});
const absent = (): CommitSig => ({
  flag: BLOCK_ID_FLAG.ABSENT, validatorAddress: bytes(20), timestampMs: 0n, signature: null,
});
const signed = (n: number): CommitSig => ({
  flag: BLOCK_ID_FLAG.COMMIT, validatorAddress: bytes(20, n), timestampMs: BigInt(n), signature: bytes(CONS_SIG_BYTES, n),
});
const certificate = (...signatures: CommitSig[]): Commit => ({
  height: 18n, round: 3, blockId: bytes(32, 1), signatures,
});
function cache() {
  const map = new Map<string, Bytes>();
  const put: Remember = (id, data) => map.set(hex(id), data);
  const get = (id: Bytes) => map.get(hex(id));
  return { put, get, map };
}

test('four 19,792-byte transfers and 64 precommits preserve the entire proposal with a warm cache', () => {
  // Wire sizing only. The cryptographic checks below use the real signature fixtures.
  const txs = [1, 2, 3, 4].map(i => bytes(19792, i));
  const commit = certificate(...Array.from({ length: 64 }, (_, i) => signed(i + 1)));
  const full = encodeBlock(block(txs, commit));
  const source = Buffer.from(full);
  const { get, put, map } = cache();
  const body = compactBlock(source, put);
  source.fill(0);
  assert.equal(full.length + PROPOSAL_BYTES + 1, 1_351_155);
  assert.equal(body.length + PROPOSAL_BYTES + 1, 23_339);
  assert.equal(map.size, 68);
  assert.deepEqual(expandBlock(body, get), full);
  const independent = cache();
  for (const tx of txs) independent.put(wtxIdOf(tx), tx, 'tx');
  rememberCommit(commit, independent.put);
  assert.deepEqual(expandBlock(body, independent.get), full);
  const scratch = Buffer.alloc(19792);
  assert.deepEqual(expandBlock(body, (id, kind) => {
    const value = independent.get(id)!;
    if (kind === 'vote') return value;
    scratch.set(value);
    return scratch;
  }), full);
});

test('a different valid witness for the same signed message cannot satisfy a compact reference', async () => {
  const { tx } = await getAppFixture();
  const reg = registryForProfile('devnet');
  const first = decodeTx(tx.aliceSeq0, reg);
  const other = decodeTx(tx.aliceSeq0Resigned, reg);
  assert.deepEqual(first.txId, other.txId);
  assert.notDeepEqual(first.wtxId, other.wtxId);
  assert.deepEqual(compactTxId(tx.aliceSeq0), first.wtxId);
  const full = encodeBlock(block([tx.aliceSeq0], null));
  const body = compactBlock(full);
  const missing: Bytes[] = [];
  assert.equal(expandBlock(body, () => tx.aliceSeq0Resigned, missing), undefined);
  assert.deepEqual(missing, [first.wtxId]);
  assert.equal(expandBlock(body, () => tx.aliceSeq0.subarray(1)), undefined);
  assert.deepEqual(expandBlock(body, () => tx.aliceSeq0), full);
});

test('cache hits are only a transport optimization, including for the second precommit signature', async () => {
  const { blocks, chainId } = await buildLightChain();
  const { commit, validators } = blocks[0]!;
  const backend = createOpensslBackend();
  const verify = async () => {
    const full = encodeBlock({ header: blocks[1]!.header, txs: [], evidence: [], lastCommit: commit });
    const { get, put } = cache();
    const rebuilt = expandBlock(compactBlock(full, put), get);
    assert.deepEqual(rebuilt, full);
    return verifyCommit(backend, chainId, validators, commit.blockId, commit.height, decodeBlock(rebuilt!).lastCommit!);
  };
  assert.equal((await verify()).ok, true);
  const i = commit.signatures.findIndex(s => s.signature !== null);
  const entry = commit.signatures[i]!;
  entry.signature = Uint8Array.from(entry.signature!);
  entry.signature[CONS_SIG_BYTES - 1] ^= 1;
  assert.equal((await verify()).reason, 'signature at index ' + i);
  commit.signatures[i] = absent();
  assert.equal((await verify()).reason, 'insufficient power');
});

test('missing callbacks are ordered and cover only transactions and non-absent votes, including NIL', () => {
  const txs = [bytes(80, 5), bytes(81, 4)];
  const commit = certificate(signed(1), absent(), { ...signed(3), flag: BLOCK_ID_FLAG.NIL });
  const vote: Vote = {
    height: commit.height, round: commit.round, type: VOTE_TYPE.PRECOMMIT, blockId: null, validatorIndex: 2,
    validatorAddress: bytes(20, 3), timestampMs: 3n, signature: bytes(CONS_SIG_BYTES, 3),
  };
  const nil = encodeVote(vote);
  assert.deepEqual(compactVoteId(nil), taggedHash('qubitcent/compact/precommit/1', nil));
  const b = block(txs, commit);
  b.evidence.push({ voteA: vote, voteB: { ...vote, blockId: bytes(32, 6) },
    validatorPower: 1n, totalVotingPower: 4n, timestampMs: 10n });
  const full = encodeBlock(b);
  const sender = cache();
  const body = compactBlock(full, sender.put);
  const receiver = cache();
  rememberVote({ ...vote, type: VOTE_TYPE.PREVOTE }, receiver.put);
  assert.equal(receiver.map.size, 0);
  rememberVote(vote, receiver.put);
  receiver.put(compactTxId(txs[1]!), txs[1]!, 'tx');
  const order: string[] = [];
  const missing: Bytes[] = [];
  assert.equal(expandBlock(body, (id, kind, length) => {
    order.push(hex(id));
    assert.equal(kind, order.length <= 2 ? 'tx' : 'vote');
    assert.equal(length, order.length <= 2 ? txs[order.length - 1]!.length : VOTE_BYTES);
    return receiver.get(id);
  }, missing), undefined);
  assert.deepEqual(order, [...sender.map.keys()]);
  assert.equal(order[3], hex(compactVoteId(nil)));
  assert.deepEqual(missing.map(hex), [order[0], order[2]]);
  for (const id of missing) receiver.map.set(hex(id), sender.get(id)!);
  assert.deepEqual(expandBlock(body, receiver.get), full);
});

test('precommit references bind the original vote and must match their exact certificate slot', () => {
  const commit = certificate(absent(), signed(2));
  const { get, put, map } = cache();
  const body = compactBlock(encodeBlock(block([], commit)), put);
  const encoded = [...map.values()][0]!;
  const vote = decodeVote(encoded);
  const corrupt = encoded.slice();
  corrupt[corrupt.length - 1] ^= 1;
  assert.equal(expandBlock(body, () => corrupt), undefined);
  for (const change of [
    { type: VOTE_TYPE.PREVOTE }, { validatorIndex: 0 }, { height: 17n }, { round: 0 },
    { blockId: null }, { blockId: bytes(32, 123) },
  ]) {
    const bytes = encodeVote({ ...vote, ...change });
    const modified = body.slice();
    modified.set(compactVoteId(bytes), modified.length - 48);
    assert.throws(() => expandBlock(modified, () => bytes), /does not match slot/);
  }
  const flipFlag = body.slice();
  flipFlag[flipFlag.length - 49] = BLOCK_ID_FLAG.NIL;
  assert.throws(() => expandBlock(flipFlag, get), /does not match slot/);
});

test('noncanonical ABSENT fields, invalid flags, truncation and trailing bytes cannot be normalized', () => {
  const full = encodeBlock(block([], certificate(absent())));
  const body = compactBlock(full);
  assert.deepEqual(expandBlock(body, () => undefined), full);
  for (const offset of [1, 20, 21, 28]) {
    const bad = full.slice();
    bad[full.length - 29 + offset] = 1;
    assert.throws(() => compactBlock(bad), /non-canonical ABSENT/);
  }
  const empty = encodeBlock(block([], null));
  assert.deepEqual(expandBlock(compactBlock(empty), () => undefined), empty);
  for (const malformed of [empty.slice(0, -1), concat(empty, bytes(1)), concat(empty.slice(0, -1), bytes(1, 2))]) {
    assert.throws(() => compactBlock(malformed), DecodeError);
    assert.throws(() => expandBlock(malformed, () => undefined), DecodeError);
  }
  for (const malformed of [body.slice(0, -1), concat(body, bytes(1)), concat(body.slice(0, -1), bytes(1, 4))]) {
    assert.throws(() => expandBlock(malformed, () => undefined), DecodeError);
  }
});

test('counts, duplicates, lengths and expanded frame size are bounded before any cache lookup', () => {
  const head = () => new Writer().bytes(bytes(BLOCK_HEADER_BYTES));
  const huge = head().u32(0xffffffff).finish();
  assert.throws(() => compactBlock(huge), DecodeError);
  const repeated = bytes(48);
  const slots = encodeBlock(block([], certificate(...Array.from({ length: MAX_COMPACT_REFS }, absent))));
  assert.deepEqual(expandBlock(compactBlock(slots), () => undefined), slots);
  const tooMany = slots.slice();
  new DataView(tooMany.buffer).setUint32(BLOCK_HEADER_BYTES + 4 + 4 + 1 + 44, MAX_COMPACT_REFS + 1);
  assert.throws(() => compactBlock(tooMany), DecodeError);
  const over = head().u32(172);
  for (let i = 0; i < 172; i++) over.u16(MAX_OTHER_BYTES).bytes(bytes(48, i));
  let callbacks = 0;
  for (const bad of [
    huge, tooMany, bytes(P2P_FRAME_BYTES), over.u32(0).u8(0).finish(), head().u32(0).u32(0xffffffff).finish(),
    head().u32(1).u16(MAX_OTHER_BYTES + 1).bytes(repeated).u32(0).u8(0).finish(),
    head().u32(2).u16(1).bytes(repeated).u16(1).bytes(repeated).u32(0).u8(0).finish(),
  ]) {
    assert.throws(() => expandBlock(bad, () => { callbacks++; return undefined; }), DecodeError);
  }
  assert.equal(callbacks, 0);
});
