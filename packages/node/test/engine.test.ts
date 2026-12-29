import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  ALGOS,
  BLOCK_ID_FLAG,
  CONS_SIG_BYTES,
  CTX,
  CryptoBackendError,
  DecodeError,
  QC_SUITE_1,
  TX_TYPE,
  VOTE_TYPE,
  ValidatorSet,
  accountIdOf,
  commitHash,
  consKeyOf,
  consKeyPopMessage,
  consSign,
  consVerify,
  encodeBlock,
  encodeBody,
  encodeCommit,
  encodeM,
  encodeProposal,
  encodeTx,
  encodeVote,
  equal,
  evidenceHash,
  headerHash,
  hex,
  policyHash,
  proposalSignBytes,
  registryForProfile,
  resultsHash,
  suiteSign,
  txRoot,
  validatorAddress,
  verifyCommit,
  voteSignBytes,
} from '@qubitcent/core';
import type { Block, Bytes, Commit, CryptoBackend, DuplicateVoteEvidence, Proposal, SuiteKeys, ValidatorUpdate, Vote, VoteType } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import {
  BlockStore,
  BlockSync,
  ConflictingCommitError,
  ConsensusEngine,
  DEFAULT_MEMPOOL_CONFIG,
  EvidencePool,
  FilePrivVal,
  InMemoryNetwork,
  ManualClock,
  Mempool,
  Metrics,
  QubitcentApp,
  StoreError,
  STEP_CODE,
  VoteSet,
  decodeP2P,
  encodeP2P,
} from '../src/index.ts';
import type { Clock, EngineConfig, EngineHalt, EngineStep, NetworkFilter, P2PMessage, StoredBlock, Transport } from '../src/index.ts';
import { VOTE_PAGE_SIZE } from '../src/p2p/messages.ts';
import { systemClock } from '../src/consensus/clock.ts';
import { PrecommitVerifier } from '../src/consensus/precommit-verifier.ts';
import { initialVotePageStart, rotatingProbePeers } from '../src/consensus/round-exchange.ts';
import { policyOf } from '../../core/test/fixtures.ts';
import { GENESIS_TIME_MS, getAppFixture } from './app-fixture.ts';
import type { AppFixture } from './app-fixture.ts';

// ---------------------------------------------------------------- shared helpers

const dirs: string[] = [];
const tmp = async (prefix: string): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** Resolves after pending immediates (in-memory deliveries) have run. */
const settle = (): Promise<void> => new Promise((r) => setImmediate(() => setImmediate(r)));

const filled = (n: number, b: number): Bytes => new Uint8Array(n).fill(b);

const sampleVote = (o: Partial<Vote> = {}): Vote => ({
  type: VOTE_TYPE.PREVOTE,
  height: 7n,
  round: 2,
  blockId: filled(32, 0xb1),
  timestampMs: 1_700_000_000_123n,
  validatorAddress: filled(20, 0xa1),
  validatorIndex: 3,
  signature: filled(CONS_SIG_BYTES, 0x5a),
  ...o,
});

const sampleProposal = (): Proposal => ({
  height: 7n,
  round: 1,
  polRound: -1,
  blockId: filled(32, 0xb2),
  timestampMs: 1_700_000_000_456n,
  signature: filled(CONS_SIG_BYTES, 0x6b),
});

const sampleBlock = (height = 7n): Block => ({
  header: {
    chainId: filled(48, 1),
    height,
    timeMs: 1_700_000_000_000n,
    lastBlockId: filled(32, 2),
    lastCommitHash: filled(32, 3),
    dataHash: filled(32, 4),
    validatorsHash: filled(32, 5),
    nextValidatorsHash: filled(32, 6),
    appHash: filled(48, 7),
    lastResultsHash: filled(32, 8),
    evidenceHash: filled(32, 9),
    proposerAddress: filled(20, 10),
  },
  txs: [filled(5, 0xee)],
  evidence: [],
  lastCommit: null,
});

// ---------------------------------------------------------------- P2P codec

test('p2p codec round-trips every message type', () => {
  const vote = sampleVote();
  const evidence = new Uint8Array([...encodeVote(vote), ...encodeVote(sampleVote({ blockId: null })), ...new Uint8Array(24).fill(0)]);
  const msgs: P2PMessage[] = [
    { t: 'TX', tx: filled(9, 0x11) },
    { t: 'PROPOSAL', proposal: sampleProposal(), block: encodeBlock(sampleBlock()) },
    { t: 'VOTE', vote },
    { t: 'STATUS', height: 12n, round: 3, step: 2 },
    { t: 'BLOCK_REQUEST', height: 5n },
    { t: 'BLOCK_RESPONSE', block: encodeBlock(sampleBlock()), commit: filled(17, 0x22) },
    { t: 'EVIDENCE', evidence },
  ];
  for (const m of msgs) {
    const b = encodeP2P(m);
    assert.deepEqual(decodeP2P(b), m, m.t);
  }
  // Layout: u8 type || payload.
  assert.equal(encodeP2P(msgs[2]!).length, 1 + 19611);
  assert.equal(encodeP2P(msgs[1]!).length, 1 + 19589 + encodeBlock(sampleBlock()).length);
  assert.equal(encodeP2P(msgs[3]!).length, 1 + 8 + 4 + 1);
  assert.equal(encodeP2P(msgs[6]!).length, 1 + 39246);
});

test('p2p decode is strict about type and length', () => {
  const vote = encodeP2P({ t: 'VOTE', vote: sampleVote() });
  const bad: Bytes[] = [
    new Uint8Array(0),
    Uint8Array.of(0),
    Uint8Array.of(8, 1, 2),
    vote.slice(0, vote.length - 1),
    Uint8Array.of(...vote, 0),
    Uint8Array.of(4, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0), // STATUS one byte short
    Uint8Array.of(5, 0, 0, 0, 0, 0, 0, 0, 1, 9), // BLOCK_REQUEST with a trailing byte
    Uint8Array.of(6, 0, 0, 0, 9, 1, 2), // BLOCK_RESPONSE block length beyond the message
    Uint8Array.of(2, ...encodeProposal(sampleProposal()).slice(0, 100)), // PROPOSAL cut inside the proposal
    Uint8Array.of(7, 1, 2, 3), // EVIDENCE of the wrong length
  ];
  for (const b of bad) assert.throws(() => decodeP2P(b), DecodeError, hex(b.slice(0, 16)));
});

// ---------------------------------------------------------------- clock

test('ManualClock fires due timers in time order, including ones scheduled inside the window', () => {
  const clock = new ManualClock(1000);
  const seen: string[] = [];
  clock.setTimeout(() => seen.push(`b@${clock.now()}`), 20);
  clock.setTimeout(() => {
    seen.push(`a@${clock.now()}`);
    clock.setTimeout(() => seen.push(`c@${clock.now()}`), 5);
    clock.setTimeout(() => seen.push(`late@${clock.now()}`), 500);
  }, 10);
  const cancelled = clock.setTimeout(() => seen.push('cancelled'), 15);
  clock.clearTimeout(cancelled);
  clock.advance(30);
  assert.deepEqual(seen, ['a@1010', 'c@1015', 'b@1020']);
  assert.equal(clock.now(), 1030);
  clock.advance(480);
  assert.deepEqual(seen.slice(3), ['late@1510']);
  assert.equal(clock.now(), 1510);
});

// ---------------------------------------------------------------- in-memory network

test('InMemoryNetwork delivers asynchronously to every subscriber in order, with the encoded size', async () => {
  const net = new InMemoryNetwork();
  const a = net.join('a');
  const b = net.join('b');
  const c = net.join('c');
  const got: string[] = [];
  b.onMessage((peer, m, size) => got.push(`b1:${peer}:${m.t}:${size}`));
  b.onMessage((peer, m) => got.push(`b2:${peer}:${m.t}`));
  c.onMessage((peer, m) => got.push(`c:${peer}:${m.t}`));
  assert.deepEqual(a.peers(), ['b', 'c']);
  const m: P2PMessage = { t: 'STATUS', height: 1n, round: 0, step: 1 };
  a.broadcast(m);
  a.send('b', { t: 'BLOCK_REQUEST', height: 3n });
  assert.deepEqual(got, [], 'nothing is delivered inside broadcast or send');
  await settle();
  assert.deepEqual(got, ['b1:a:STATUS:14', 'b2:a:STATUS', 'c:a:STATUS', 'b1:a:BLOCK_REQUEST:9', 'b2:a:BLOCK_REQUEST']);
  net.close();
});

test('InMemoryNetwork filter drops and delays through the clock; down and disconnected peers get nothing', async () => {
  const clock = new ManualClock(0);
  const net = new InMemoryNetwork({ clock });
  const a = net.join('a');
  const b = net.join('b');
  const c = net.join('c');
  const got: string[] = [];
  b.onMessage((peer, m) => got.push(`b<${peer}:${m.t === 'BLOCK_REQUEST' ? m.height : m.t}`));
  c.onMessage((peer, m) => got.push(`c<${peer}:${m.t === 'BLOCK_REQUEST' ? m.height : m.t}`));
  net.setFilter((from, to, m) => (m.t === 'BLOCK_REQUEST' && m.height === 1n ? 'drop' : to === 'c' ? { delayMs: 50 } : 'deliver'));
  a.broadcast({ t: 'BLOCK_REQUEST', height: 1n });
  a.broadcast({ t: 'BLOCK_REQUEST', height: 2n });
  await settle();
  assert.deepEqual(got, ['b<a:2']);
  clock.advance(49);
  await settle();
  assert.deepEqual(got, ['b<a:2']);
  clock.advance(1);
  await settle();
  assert.deepEqual(got, ['b<a:2', 'c<a:2']);

  net.setFilter(null);
  net.setDown('b', true);
  assert.deepEqual(a.peers(), ['c']);
  a.broadcast({ t: 'BLOCK_REQUEST', height: 3n });
  b.send('c', { t: 'BLOCK_REQUEST', height: 4n });
  await settle();
  assert.deepEqual(got.slice(2), ['c<a:3']);
  net.setDown('b', false);

  c.disconnect('a', 'test');
  assert.deepEqual(a.peers(), ['b']);
  assert.deepEqual(c.peers(), ['b']);
  a.send('c', { t: 'BLOCK_REQUEST', height: 5n });
  a.send('b', { t: 'BLOCK_REQUEST', height: 6n });
  await settle();
  assert.deepEqual(got.slice(3), ['b<a:6']);

  // A delayed message in flight to a node that goes down is dropped.
  net.setFilter(() => ({ delayMs: 10 }));
  a.send('b', { t: 'BLOCK_REQUEST', height: 7n });
  net.setDown('b', true);
  clock.advance(10);
  await settle();
  assert.deepEqual(got.slice(4), []);
  net.close();
});

// ---------------------------------------------------------------- metrics

test('Metrics: nearest-rank percentiles over raw samples, counters and block records', () => {
  const m = new Metrics();
  for (let i = 1; i <= 100; i++) m.observe('sign_ms', i);
  m.observe('verify_ms', 7);
  m.count('votes');
  m.count('votes', 4);
  const s = m.summary();
  assert.deepEqual(s.sign_ms, { n: 100, p50: 50, p95: 95, p99: 99, max: 100 });
  assert.deepEqual(s.verify_ms, { n: 1, p50: 7, p95: 7, p99: 7, max: 7 });
  assert.equal(s.block_interval_ms, undefined);
  assert.deepEqual(m.counts(), { votes: 5 });
  m.recordBlock({ height: 1n, txs: 0, bytes: 500, commitSigBytes: 0, intervalMs: 0 });
  m.recordBlock({ height: 2n, txs: 2, bytes: 900, commitSigBytes: 3 * 19533, intervalMs: 1200 });
  assert.deepEqual(
    m.blocks().map((b) => b.height),
    [1n, 2n],
  );
});

// ---------------------------------------------------------------- block store

const sampleStored = async (h: bigint): Promise<StoredBlock> => {
  const f = await getAppFixture();
  const set = (n: number): ValidatorSet =>
    new ValidatorSet(
      f.core.cons.slice(0, n).map((k, i) => {
        const consKey = consKeyOf(k);
        return { address: validatorAddress(consKey), consKey, power: BigInt(10 + i), priority: BigInt(i) - 1n };
      }),
    );
  const validators = set(4);
  const commit: Commit = {
    height: h,
    round: 1,
    blockId: filled(32, 0xc0),
    signatures: validators.validators.map((v, i) =>
      i === 3
        ? { flag: BLOCK_ID_FLAG.ABSENT, validatorAddress: new Uint8Array(20), timestampMs: 0n, signature: null }
        : { flag: i === 2 ? BLOCK_ID_FLAG.NIL : BLOCK_ID_FLAG.COMMIT, validatorAddress: v.address, timestampMs: 1_700_000_001_000n + BigInt(i), signature: filled(CONS_SIG_BYTES, i) },
    ),
  };
  return {
    block: sampleBlock(h),
    commit,
    validators,
    nextValidators: set(3),
    results: [
      { txId: filled(48, 0x48), code: 'OK', fee: 12_345n, weight: 777n },
      { txId: new Uint8Array(0), code: 'E_DECODE', fee: 0n, weight: 0n },
    ],
    validatorUpdates: [{ consKey: consKeyOf(f.core.cons[3]!), power: 0n }],
    events: [{ kind: 'TRANSFER', data: { from: 'aa', amount: '5' } }],
  };
};

/** Comparable form of a stored block (validator sets through toJSON). */
const plain = (s: StoredBlock): unknown => ({
  block: hex(encodeBlock(s.block)),
  commit: hex(encodeCommit(s.commit)),
  validators: s.validators.toJSON(),
  nextValidators: s.nextValidators.toJSON(),
  results: s.results,
  validatorUpdates: s.validatorUpdates,
  events: s.events,
});

test('BlockStore in memory: first save at any height, then only the next one', async () => {
  const store = new BlockStore(null);
  assert.equal(store.height(), 0n);
  assert.equal(store.base(), 0n);
  assert.equal(await store.load(1n), null);
  const s5 = await sampleStored(5n);
  await store.save(s5);
  assert.equal(store.height(), 5n);
  assert.equal(store.base(), 5n);
  assert.equal(store.snapshotReplayBytes(5n), null);
  await assert.rejects(store.save(await sampleStored(7n)), (e: unknown) => e instanceof StoreError && e.code === 'GAP');
  await assert.rejects(store.save(await sampleStored(5n)), (e: unknown) => e instanceof StoreError && e.code === 'GAP');
  await store.save(await sampleStored(6n));
  assert.equal(store.height(), 6n);
  assert.deepEqual(plain((await store.load(5n))!), plain(s5));
  assert.equal(await store.load(4n), null);
  assert.equal(await store.prune(6n), 1);
  assert.equal(store.base(), 6n);
  assert.equal(await store.load(5n), null);
});

/** A format 2 file as releases before format 3 wrote it. */
const legacyV2 = (s: StoredBlock): string => JSON.stringify({
  version: 2,
  blockBase64: Buffer.from(encodeBlock(s.block)).toString('base64'),
  commitBase64: Buffer.from(encodeCommit(s.commit)).toString('base64'),
  validators: s.validators.toJSON(),
  nextValidators: s.nextValidators.toJSON(),
  results: s.results.map((r) => ({ txId: hex(r.txId), code: r.code, fee: r.fee.toString(10), weight: r.weight.toString(10) })),
  validatorUpdates: s.validatorUpdates.map((u) => ({ consKey: hex(u.consKey), power: u.power.toString(10) })),
  events: s.events,
});

test('BlockStore on disk: atomic block files, lazy loads after a restart, strict parsing, pruning', async () => {
  const dir = join(await tmp('qc-blocks-'), 'blocks');
  const store = new BlockStore(dir);
  const stored = await Promise.all([1n, 2n, 3n].map(sampleStored));
  for (const s of stored) await store.save(s);
  assert.deepEqual((await readdir(dir)).sort(), ['block-1.qcb', 'block-2.qcb', 'block-3.qcb', 'sets']);

  const again = new BlockStore(dir);
  assert.equal(again.height(), 3n);
  assert.equal(again.base(), 1n);
  for (const s of stored) assert.deepEqual(plain((await again.load(s.block.header.height))!), plain(s));

  // A malformed file is CORRUPT when loaded, never a partial block.
  const path2 = join(dir, 'block-2.qcb');
  const good2 = await readFile(path2);
  const corrupt = (e: unknown) => e instanceof StoreError && e.code === 'CORRUPT';
  await writeFile(path2, good2.subarray(0, good2.length - 1));
  await assert.rejects(again.load(2n), corrupt);
  const flipped = Buffer.from(good2);
  flipped[flipped.length - 100]! ^= 1;
  await writeFile(path2, flipped);
  await assert.rejects(again.load(2n), corrupt);
  await writeFile(path2, '{"block":"00"');
  await assert.rejects(again.load(2n), corrupt);
  await writeFile(path2, await readFile(join(dir, 'block-1.qcb')));
  await assert.rejects(again.load(2n), corrupt, 'a record of another height');
  await writeFile(path2, good2);

  assert.equal(await again.prune(3n), 2);
  assert.equal(again.base(), 3n);
  assert.deepEqual((await readdir(dir)).sort(), ['block-3.qcb', 'sets']);
  assert.deepEqual(plain((await again.load(3n))!), plain(stored[2]!));
  // Pruning never removes the latest block.
  assert.equal(await again.prune(10n), 0);
  assert.equal(again.height(), 3n);

  // A hole in the heights on disk is CORRUPT at open, and so is a height stored in both formats.
  const holed = join(await tmp('qc-blocks-'), 'b');
  const h = new BlockStore(holed);
  for (const s of stored) await h.save(s);
  await writeFile(join(holed, 'block-2.json'), legacyV2(stored[1]!));
  assert.throws(() => new BlockStore(holed), (e: unknown) => e instanceof StoreError && e.code === 'CORRUPT' && /twice/.test(e.message));
  await rm(join(holed, 'block-2.json'));
  await rm(join(holed, 'block-2.qcb'));
  assert.throws(() => new BlockStore(holed), (e: unknown) => e instanceof StoreError && e.code === 'CORRUPT' && /missing/.test(e.message));
});

test('BlockStore appends format 3 records to a legacy directory without rewriting earlier heights', async () => {
  const dir = await tmp('qc-blocks-legacy-');
  const first = { ...(await sampleStored(1n)), results: [], validatorUpdates: [] };
  const legacy = JSON.stringify({ ...first, block: hex(encodeBlock(first.block)), commit: hex(encodeCommit(first.commit)) });
  const oldPath = join(dir, 'block-1.json');
  await writeFile(oldPath, legacy);
  const store = new BlockStore(dir);
  assert.equal(store.snapshotReplayBytes(1n), null);
  assert.deepEqual(plain((await store.load(1n))!), plain(first));
  const blockBody = (s: StoredBlock) => Buffer.byteLength(JSON.stringify({
    height: s.block.header.height.toString(), blockBase64: Buffer.from(encodeBlock(s.block)).toString('base64'),
  }));
  const commitBody = (s: StoredBlock) => Buffer.byteLength(JSON.stringify({
    height: s.commit.height.toString(), commitBase64: Buffer.from(encodeCommit(s.commit)).toString('base64'),
  }));
  assert.equal(store.snapshotReplayBytes(1n), blockBody(first) + commitBody(first));
  assert.equal(store.snapshotReplayBytes(0n), null);
  assert.equal(store.snapshotReplayBytes(2n), null);

  // Height 2 carries height 1's commit, which the record refers to instead of copying.
  const second = await sampleStored(2n);
  second.block.lastCommit = first.commit;
  await store.save(second);
  const expected = blockBody(first) + blockBody(second) + commitBody(second);
  assert.equal(store.snapshotReplayBytes(2n), expected);
  const record = await readFile(join(dir, 'block-2.qcb'));
  assert.equal(record.subarray(0, 4).toString('ascii'), 'QCB3');
  assert.ok(record.length < Buffer.byteLength(legacyV2(second)) / 2, 'binary, without the previous commit or validator keys');
  assert.equal(await readFile(oldPath, 'utf8'), legacy);
  const reopened = new BlockStore(dir);
  assert.deepEqual(plain((await reopened.load(2n))!), plain(second));
  assert.equal(reopened.snapshotReplayBytes(2n), null);
  assert.deepEqual(plain((await reopened.load(1n))!), plain(first));
  assert.equal(reopened.snapshotReplayBytes(2n), expected);
  // Pruning height 1 first writes height 2 with its previous commit in full.
  assert.equal(await reopened.prune(2n), 1);
  assert.equal(reopened.snapshotReplayBytes(2n), null);
  assert.ok((await readFile(join(dir, 'block-2.qcb'))).length > record.length);
  assert.deepEqual(plain((await new BlockStore(dir).load(2n))!), plain(second));
});

test('BlockStore rejects ambiguous versions, noncanonical encodings and mismatched heights in legacy files', async () => {
  const dir = await tmp('qc-blocks-corrupt-');
  const s = await sampleStored(1n);
  const path = join(dir, 'block-1.json');
  await writeFile(path, legacyV2(s));
  const store = new BlockStore(dir);
  assert.deepEqual(plain((await store.load(1n))!), plain(s));
  const record = JSON.parse(await readFile(path, 'utf8'));
  const { version, blockBase64, commitBase64, ...metadata } = record;
  assert.equal(version, 2);
  const block = hex(encodeBlock(s.block));
  const commit = hex(encodeCommit(s.commit));
  for (const malformed of [
    { ...record, version: 3 },
    { ...record, version: '2' },
    { ...metadata, blockBase64, commitBase64 },
    { ...record, block, commit },
    { ...metadata, version, block, commit },
    { ...record, blockBase64: blockBase64 + ' ' },
    { ...record, commitBase64: commitBase64 + '=' },
    { ...record, blockBase64: Buffer.from(encodeBlock(sampleBlock(2n))).toString('base64') },
    { ...record, commitBase64: Buffer.from(encodeCommit({ ...s.commit, height: 2n })).toString('base64') },
    { ...metadata, block: block.toUpperCase(), commit },
    { ...metadata, block, commit: commit + '0' },
  ]) {
    await writeFile(path, JSON.stringify(malformed));
    await assert.rejects(store.load(1n), (e: unknown) => e instanceof StoreError && e.code === 'CORRUPT');
  }
});

// ---------------------------------------------------------------- vote set

/** Four validators of powers 13, 12, 11, 10 (canonical order), total 46. */
const powerSet = async (): Promise<ValidatorSet> => {
  const f = await getAppFixture();
  return new ValidatorSet(
    f.core.cons.map((k, i) => {
      const consKey = consKeyOf(k);
      return { address: validatorAddress(consKey), consKey, power: BigInt(10 + i), priority: 0n };
    }),
  );
};

const voteOf = (vals: ValidatorSet, i: number, blockId: Bytes | null, o: Partial<Vote> = {}): Vote =>
  sampleVote({ type: VOTE_TYPE.PRECOMMIT, height: 9n, round: 1, blockId, validatorIndex: i, validatorAddress: vals.validators[i]!.address, signature: filled(CONS_SIG_BYTES, 0x40 + i), ...o });

test('vote replay filtering compares every wire field before dropping a duplicate', async () => {
  const vals = await powerSet();
  const set = new VoteSet(9n, 1, VOTE_TYPE.PRECOMMIT, vals);
  const vote = voteOf(vals, 0, filled(32, 1));
  assert.equal(set.containsExact(vote), false);
  set.add(vote);
  assert.ok(set.containsExact(structuredClone(vote)));
  const otherSignature = vote.signature.slice();
  otherSignature[otherSignature.length - 1] = 0;
  for (const change of [
    { height: 10n }, { round: 2 }, { type: VOTE_TYPE.PREVOTE }, { blockId: null }, { blockId: filled(32, 2) },
    { timestampMs: vote.timestampMs + 1n }, { validatorAddress: vals.validators[1]!.address },
    { validatorIndex: 1 }, { signature: otherSignature },
  ]) assert.equal(set.containsExact({ ...vote, ...change }), false);
});

test('VoteSet counts power strictly above the thresholds and reports conflicts', async () => {
  const vals = await powerSet();
  const B = filled(32, 0xbb);
  const set = new VoteSet(9n, 1, VOTE_TYPE.PRECOMMIT, vals);
  assert.equal(set.twoThirdsMajority(), undefined);
  assert.equal(set.hasOneThirdAny(), false);
  assert.equal(set.add(voteOf(vals, 3, B)), 'ADDED'); // 10
  assert.equal(set.add(voteOf(vals, 3, B)), 'DUPLICATE');
  assert.equal(set.add(voteOf(vals, 3, B, { timestampMs: 5n })), 'DUPLICATE');
  const conflict = set.add(voteOf(vals, 3, null));
  assert.ok(typeof conflict === 'object' && conflict.conflict.blockId !== null && hex(conflict.conflict.blockId) === hex(B));
  assert.equal(hex(set.get(3)!.blockId!), hex(B), 'the first vote stays');
  assert.equal(set.add(voteOf(vals, 2, B)), 'ADDED'); // 10 + 11 = 21 > 46/3
  assert.equal(set.hasOneThirdAny(), true);
  assert.equal(set.add(voteOf(vals, 1, null)), 'ADDED'); // any = 33 > 30.67
  assert.equal(set.hasTwoThirdsAny(), true);
  assert.equal(set.twoThirdsMajority(), undefined);
  assert.equal(set.add(voteOf(vals, 0, B)), 'ADDED'); // B = 34 > 30.67
  assert.equal(hex(set.twoThirdsMajority() as Bytes), hex(B));
  // RangeError for programming errors: wrong height, round, type, index or address.
  for (const bad of [
    voteOf(vals, 0, B, { height: 8n }),
    voteOf(vals, 0, B, { round: 0 }),
    voteOf(vals, 0, B, { type: VOTE_TYPE.PREVOTE }),
    voteOf(vals, 0, B, { validatorIndex: 4 }),
    voteOf(vals, 0, B, { validatorAddress: vals.validators[1]!.address }),
  ]) {
    assert.throws(() => set.add(bad), RangeError);
  }
});

test('VoteSet thresholds are strict: exactly one third or two thirds is not enough', async () => {
  const f = await getAppFixture();
  // Powers 1, 1, 1: one vote is exactly 1/3, two votes exactly... 2/3 needs all three.
  const vals = new ValidatorSet(
    f.core.cons.slice(0, 3).map((k) => {
      const consKey = consKeyOf(k);
      return { address: validatorAddress(consKey), consKey, power: 1n, priority: 0n };
    }),
  );
  const set = new VoteSet(9n, 1, VOTE_TYPE.PRECOMMIT, vals);
  set.add(voteOf(vals, 0, null));
  assert.equal(set.hasOneThirdAny(), false);
  set.add(voteOf(vals, 1, null));
  assert.equal(set.hasOneThirdAny(), true);
  assert.equal(set.hasTwoThirdsAny(), false);
  assert.equal(set.twoThirdsMajority(), undefined);
  set.add(voteOf(vals, 2, null));
  assert.equal(set.twoThirdsMajority(), null);
  assert.throws(() => set.toCommit(), RangeError, 'a nil majority has no commit');
});

test('VoteSet.toCommit: COMMIT for the block, NIL for nil, ABSENT for none or another block', async () => {
  const vals = await powerSet();
  const B = filled(32, 0xbb);
  const set = new VoteSet(9n, 1, VOTE_TYPE.PRECOMMIT, vals);
  set.add(voteOf(vals, 0, B, { timestampMs: 100n }));
  set.add(voteOf(vals, 1, B, { timestampMs: 101n }));
  set.add(voteOf(vals, 2, null, { timestampMs: 102n }));
  assert.throws(() => set.toCommit(), RangeError, 'no majority yet');
  const other = new VoteSet(9n, 1, VOTE_TYPE.PRECOMMIT, vals);
  other.add(voteOf(vals, 0, B));
  other.add(voteOf(vals, 1, B));
  other.add(voteOf(vals, 2, B));
  other.add(voteOf(vals, 3, filled(32, 0xcc)));
  const c = other.toCommit();
  assert.deepEqual(
    c.signatures.map((s) => s.flag),
    [BLOCK_ID_FLAG.COMMIT, BLOCK_ID_FLAG.COMMIT, BLOCK_ID_FLAG.COMMIT, BLOCK_ID_FLAG.ABSENT],
  );
  set.add(voteOf(vals, 3, B, { timestampMs: 103n }));
  const commit = set.toCommit();
  assert.equal(commit.height, 9n);
  assert.equal(commit.round, 1);
  assert.equal(hex(commit.blockId), hex(B));
  assert.deepEqual(
    commit.signatures.map((s) => [s.flag, s.timestampMs, hex(s.validatorAddress)]),
    [
      [BLOCK_ID_FLAG.COMMIT, 100n, hex(vals.validators[0]!.address)],
      [BLOCK_ID_FLAG.COMMIT, 101n, hex(vals.validators[1]!.address)],
      [BLOCK_ID_FLAG.NIL, 102n, hex(vals.validators[2]!.address)],
      [BLOCK_ID_FLAG.COMMIT, 103n, hex(vals.validators[3]!.address)],
    ],
  );
  encodeCommit(commit); // canonical
  assert.throws(() => new VoteSet(9n, 1, VOTE_TYPE.PREVOTE, vals).toCommit(), RangeError);
});

// ---------------------------------------------------------------- evidence pool

test('EvidencePool: one conflict per validator and height, materialized after the commit, in key order', async () => {
  const vals = await powerSet();
  const pool = new EvidencePool();
  const B = filled(32, 0xbb);
  const a3 = voteOf(vals, 3, B, { height: 4n });
  const b3 = voteOf(vals, 3, null, { height: 4n });
  const a1 = voteOf(vals, 1, filled(32, 0x02), { height: 4n });
  const b1 = voteOf(vals, 1, filled(32, 0x01), { height: 4n });
  assert.equal(pool.addConflict(a3, b3), true);
  assert.equal(pool.addConflict(b3, voteOf(vals, 3, filled(32, 0xcc), { height: 4n })), false, 'one per (address, height)');
  assert.equal(pool.addConflict(a1, b1), true);
  assert.deepEqual(pool.pending(), [], 'nothing before the height commits');
  assert.deepEqual(pool.materialize(3n, vals, 5_000n), []);
  const evs = pool.materialize(4n, vals, 7_000n);
  assert.equal(evs.length, 2);
  const want = [vals.validators[1]!.address, vals.validators[3]!.address].map(hex).sort();
  assert.deepEqual(pool.pending().map((e) => hex(e.voteA.validatorAddress)), want);
  for (const e of evs) {
    assert.equal(e.timestampMs, 7_000n);
    assert.equal(e.totalVotingPower, 46n);
    assert.equal(e.validatorPower, vals.validators[e.voteA.validatorIndex]!.power);
  }
  // Canonical vote order: nil first, then by block id bytes.
  const ev3 = evs.find((e) => e.voteA.validatorIndex === 3)!;
  assert.equal(ev3.voteA.blockId, null);
  const ev1 = evs.find((e) => e.voteA.validatorIndex === 1)!;
  assert.equal(hex(ev1.voteA.blockId!), hex(filled(32, 0x01)));

  assert.equal(pool.add(ev3), false, 'already pending');
  assert.equal(pool.knows(ev3), true);
  pool.markCommitted([ev3]);
  assert.equal(pool.pending().length, 1);
  assert.equal(pool.add(ev3), false, 'committed evidence never comes back');
  const other = new EvidencePool();
  assert.equal(other.add(ev1), true);
  assert.equal(other.pending().length, 1);
  other.prune(7_000n + 100n, 99n);
  assert.equal(other.pending().length, 0, 'expired evidence is dropped');
});

// ================================================================ consensus engine
// Four nodes on the in-memory network, real QC-SUITE-1 signatures throughout. Node vI holds core.cons[I];
// a node that is not running is either down (setDown) or driven by the test (a byzantine or silent validator).

interface EngineFx {
  f: AppFixture;
  backend: CryptoBackend;
  genesisValidators: ValidatorUpdate[];
  genesisAppHash: Bytes;
  vals1: ValidatorSet;
  signMs: number;
  config: EngineConfig;
}

const newApp = (f: AppFixture, backend: CryptoBackend): QubitcentApp =>
  new QubitcentApp({ genesis: f.genesis, registry: registryForProfile('devnet'), backend, strict: true });

let engineFx: Promise<EngineFx> | undefined;
/** Measures consSign once and derives the engine timeouts from it: each at least twice the signing time (F17). */
const getEngineFx = (): Promise<EngineFx> =>
  (engineFx ??= (async () => {
    const f = await getAppFixture();
    const backend = createOpensslBackend();
    const init = await newApp(f, backend).initChain();
    const msg = filled(64, 7);
    await consSign(backend, f.core.cons[0]!, msg, CTX.cons); // warm-up
    const samples: number[] = [];
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      await consSign(backend, f.core.cons[0]!, msg, CTX.cons);
      samples.push(performance.now() - t0);
    }
    const signMs = Math.max(...samples);
    const s = Math.max(250, Math.ceil(signMs));
    const half = Math.ceil(s / 2);
    const config: EngineConfig = {
      proposeMs: 4 * s,
      proposeDeltaMs: half,
      prevoteMs: 2 * s,
      prevoteDeltaMs: half,
      precommitMs: 2 * s,
      precommitDeltaMs: half,
      commitMs: 2 * s,
      createEmptyBlocks: true,
      emptyBlockIntervalMs: 60_000,
    };
    console.log(
      `engine tests: consSign ${samples.map((x) => x.toFixed(0)).join('/')} ms (S = ${s}); timeouts propose ${config.proposeMs}+${half}r, ` +
        `prevote ${config.prevoteMs}+${half}r, precommit ${config.precommitMs}+${half}r, commit ${config.commitMs} ms`,
    );
    const vals1 = new ValidatorSet(init.validators.map((u) => ({ address: validatorAddress(u.consKey), consKey: u.consKey, power: u.power, priority: 0n })));
    return { f, backend, genesisValidators: init.validators, genesisAppHash: init.appHash, vals1, signMs: s, config };
  })());

/** Fixture index of the proposer of `round` for the set `vals` of a height. */
const proposerIndex = (fx: EngineFx, vals: ValidatorSet, round: number): number => {
  const address = vals.advance(round).proposer().address;
  return fx.f.core.cons.findIndex((k) => equal(validatorAddress(consKeyOf(k)), address));
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const waitFor = async (what: string, pred: () => boolean, ms: number): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(20);
  }
};

/** The first vote and proposal each node authored, excluding peer-to-peer relays. */
class MessageLog {
  readonly #votes = new Map<string, Vote>();
  readonly #proposals = new Map<string, Proposal>();
  see(from: string, m: P2PMessage): void {
    if (m.t === 'VOTE') {
      const k = `${from}/${m.vote.type}/${m.vote.height}/${m.vote.round}`;
      if (!this.#votes.has(k)) this.#votes.set(k, m.vote);
    } else if (m.t === 'PROPOSAL') {
      const k = `${from}/${m.proposal.height}/${m.proposal.round}`;
      if (!this.#proposals.has(k)) this.#proposals.set(k, m.proposal);
    }
  }
  vote(from: string, type: VoteType, height: bigint, round: number): Vote | undefined {
    return this.#votes.get(`${from}/${type}/${height}/${round}`);
  }
  proposal(from: string, height: bigint, round: number): Proposal | undefined {
    return this.#proposals.get(`${from}/${height}/${round}`);
  }
  votesOf(from: string): Vote[] {
    return [...this.#votes.entries()].filter(([k]) => k.startsWith(`${from}/`)).map(([, v]) => v);
  }
}

interface Running {
  engine: ConsensusEngine;
  app: QubitcentApp;
  mempool: Mempool;
  privval: FilePrivVal;
  store: BlockStore;
  metrics: Metrics;
  blocks: StoredBlock[];
  halts: EngineHalt[];
  evidence: DuplicateVoteEvidence[];
  steps: { height: bigint; round: number; step: EngineStep }[];
}

interface TestNode {
  i: number;
  id: string;
  keys: SuiteKeys;
  address: Bytes;
  transport: Transport;
  run: Running | null;
}

type RunningNode = TestNode & { run: Running };

interface Cluster {
  fx: EngineFx;
  net: InMemoryNetwork;
  nodes: TestNode[];
  log: MessageLog;
  running(): RunningNode[];
  stop(): Promise<void>;
}

interface ClusterOptions {
  run: number[];
  down?: number[];
  config?: Partial<EngineConfig>;
  clock?: Clock;
  /** More key files for a node's privval, added before it opens. */
  extraKeys?: Map<number, SuiteKeys[]>;
  /** Recover the signer from a prior process's persisted vote. */
  previousVotes?: ReadonlyMap<number, Omit<Vote, 'signature'>>;
  /** Existing provisioned homes to reopen with their durable consensus journals. */
  journalHomes?: ReadonlyMap<number, string>;
  /** Applied after a locally authored message enters the message log. */
  filter?: NetworkFilter;
  beforeStart?: (c: Cluster) => Promise<void>;
}

const startCluster = async (o: ClusterOptions): Promise<Cluster> => {
  const defaults = await getEngineFx();
  // Keep the test deadline and the running engines on the same proposal clock.
  // A sparse relay fixture can override the calibrated full-mesh interval.
  const fx = { ...defaults, config: { ...defaults.config, ...o.config } };
  const net = new InMemoryNetwork();
  const log = new MessageLog();
  net.setFilter(o.filter ?? null);
  const nodes: TestNode[] = fx.f.core.cons.map((keys, i) => {
    const id = `v${i}`;
    const base = net.join(id);
    const transport: Transport = {
      ...base,
      broadcast(m) {
        log.see(id, m);
        base.broadcast(m);
      },
    };
    return { id, i, keys, address: validatorAddress(consKeyOf(keys)), transport, run: null };
  });
  for (const i of o.down ?? []) net.setDown(`v${i}`, true);
  const running = (): RunningNode[] => nodes.filter((n): n is RunningNode => n.run !== null);
  const c: Cluster = {
    fx,
    net,
    nodes,
    log,
    running,
    async stop() {
      for (const n of running()) await n.run.engine.stop();
      for (const n of running()) await n.run.privval.close();
      net.close();
    },
  };
  try {
    for (const i of o.run) {
      const node = nodes[i]!;
      const app = newApp(fx.f, fx.backend);
      await app.initChain();
      const mempool = new Mempool({ app, config: DEFAULT_MEMPOOL_CONFIG });
      const journalHome = o.journalHomes?.get(i);
      const dir = journalHome ?? await tmp('qc-engine-pv-');
      if (journalHome === undefined) {
        for (const k of [node.keys, ...(o.extraKeys?.get(i) ?? [])]) await FilePrivVal.addKeyFile(dir, k);
      }
      let privval = await FilePrivVal.open(dir, fx.backend);
      const previousVote = o.previousVotes?.get(i);
      if (previousVote !== undefined) {
        try {
          await privval.signVote(fx.f.chainId, previousVote, consKeyOf(node.keys));
        } finally {
          await privval.close();
        }
        privval = await FilePrivVal.open(dir, fx.backend);
      }
      const store = new BlockStore(null);
      const metrics = new Metrics();
      const engine = new ConsensusEngine({
        chainId: fx.f.chainId,
        genesis: fx.f.genesis,
        app,
        mempool,
        privval,
        consensusJournalPath: journalHome === undefined ? undefined : join(journalHome, 'consensus-journal.json'),
        transport: node.transport,
        store,
        backend: fx.backend,
        config: { ...fx.config },
        metrics,
        clock: o.clock,
        genesisValidators: fx.genesisValidators,
      });
      const r: Running = { engine, app, mempool, privval, store, metrics, blocks: [], halts: [], evidence: [], steps: [] };
      engine.on('block', (s) => r.blocks.push(s));
      engine.on('halt', (h) => r.halts.push(h));
      engine.on('evidence', (ev) => r.evidence.push(ev));
      engine.on('step', (s) => r.steps.push(s));
      node.run = r;
    }
    await o.beforeStart?.(c);
    for (const i of o.run) await nodes[i]!.run!.engine.start();
  } catch (e) {
    await c.stop();
    throw e;
  }
  return c;
};

/** Runs `body` on a fresh cluster, then checks that no engine halted, and always stops the cluster. */
const withCluster = async (o: ClusterOptions, body: (c: Cluster) => Promise<void>): Promise<void> => {
  const c = await startCluster(o);
  try {
    await body(c);
    for (const n of c.running()) assert.deepEqual(n.run.halts, [], `${n.id} must not halt`);
  } finally {
    await c.stop();
  }
};

/** Generous wait for one height: several full rounds. */
const heightBudget = (fx: EngineFx): number => 12 * fx.config.proposeMs;
const ENGINE_TEST = { timeout: 300_000 };

const signedProposal = async (fx: EngineFx, keys: SuiteKeys, block: Block, round: number, polRound = -1): Promise<P2PMessage> => {
  const unsigned = { height: block.header.height, round, polRound, blockId: headerHash(block.header), timestampMs: block.header.timeMs + 1n };
  const signature = await consSign(fx.backend, keys, proposalSignBytes(fx.f.chainId, unsigned), CTX.cons);
  return { t: 'PROPOSAL', proposal: { ...unsigned, signature }, block: encodeBlock(block) };
};

const signedVote = async (fx: EngineFx, keys: SuiteKeys, v: Omit<Vote, 'signature'>): Promise<Vote> => ({
  ...v,
  signature: await consSign(fx.backend, keys, voteSignBytes(fx.f.chainId, v), CTX.cons),
});

/** A height-1 block as an honest proposer would build it, with optional changes. */
const heightOneBlock = (fx: EngineFx, o: { proposer: Bytes; txs?: Bytes[]; appHash?: Bytes }): Block => {
  const txs = o.txs ?? [];
  return {
    header: {
      chainId: fx.f.chainId,
      height: 1n,
      timeMs: BigInt(GENESIS_TIME_MS),
      lastBlockId: new Uint8Array(32),
      lastCommitHash: commitHash(null),
      dataHash: txRoot(txs),
      validatorsHash: fx.vals1.hash(),
      nextValidatorsHash: fx.vals1.advance(1).hash(),
      appHash: o.appHash ?? fx.genesisAppHash,
      lastResultsHash: resultsHash([]),
      evidenceHash: evidenceHash([]),
      proposerAddress: o.proposer,
    },
    txs,
    evidence: [],
    lastCommit: null,
  };
};

/** An empty height-2 block extending the height-1 fixture with its commit. */
const heightTwoBlock = (fx: EngineFx, prior: Block, priorCommit: Commit, proposer: Bytes): Block => ({
  header: {
    chainId: fx.f.chainId,
    height: 2n,
    timeMs: prior.header.timeMs + 1n,
    lastBlockId: headerHash(prior.header),
    lastCommitHash: commitHash(priorCommit),
    dataHash: txRoot([]),
    validatorsHash: fx.vals1.advance(1).hash(),
    nextValidatorsHash: fx.vals1.advance(2).hash(),
    appHash: fx.genesisAppHash,
    lastResultsHash: resultsHash([]),
    evidenceHash: evidenceHash([]),
    proposerAddress: proposer,
  },
  txs: [],
  evidence: [],
  lastCommit: priorCommit,
});

const idOf = (b: Block | StoredBlock): string => hex(headerHash('commit' in b ? b.block.header : b.header));
const countChar = (s: string, ch: string): number => s.split('').filter((x) => x === ch).length;
const allBut = (...skip: number[]): number[] => [0, 1, 2, 3].filter((i) => !skip.includes(i));

/** Every running node has committed at least `n` blocks, and the first `n` are the same everywhere. */
const sameChain = (c: Cluster, n: number): void => {
  const nodes = c.running();
  for (const node of nodes) {
    for (let k = 0; k < n; k++) {
      assert.equal(node.run.blocks[k]!.block.header.height, BigInt(k + 1));
      assert.equal(idOf(node.run.blocks[k]!), idOf(nodes[0]!.run.blocks[k]!), `${node.id} has the same block ${k + 1}`);
    }
  }
};

const counted = (r: Running, name: string): number => r.metrics.counts()[name] ?? 0;

const commitSigs = (cm: Commit): Bytes[] => cm.signatures.filter((s) => s.flag === BLOCK_ID_FLAG.COMMIT).map((s) => s.signature!);

type Delivery = (from: string, to: string, message: P2PMessage) => void;

const onLine = (order: string[], observe: Delivery): NetworkFilter => (from, to, message) => {
  if (Math.abs(order.indexOf(from) - order.indexOf(to)) !== 1) return 'drop';
  observe(from, to, message);
  return 'deliver';
};

const assertRoundZeroCommit = async (c: Cluster): Promise<void> => {
  await waitFor('every validator to store block 1', () => c.running().every((n) => n.run.blocks.length > 0), heightBudget(c.fx));
  sameChain(c, 1);
  for (const n of c.running()) {
    const { block, commit, validators } = n.run.blocks[0]!;
    assert.equal(commit.round, 0, `${n.id} finalized the original round`);
    const verified = await verifyCommit(c.fx.backend, c.fx.f.chainId, validators, headerHash(block.header), 1n, commit);
    assert.ok(verified.ok, verified.reason);
  }
};

for (const phase of [
  { step: 'PREVOTE', votes: 'prevote', type: VOTE_TYPE.PREVOTE },
  { step: 'PRECOMMIT', votes: 'precommit', type: VOTE_TYPE.PRECOMMIT },
] as const) {
  test(`same-phase ${phase.votes}s recover existing votes over a sparse line`, ENGINE_TEST, async () => {
    const firstPair = (id: string): boolean => id === 'v0' || id === 'v1';
    const isPhaseVote = (m: P2PMessage): m is Extract<P2PMessage, { t: 'VOTE' }> =>
      m.t === 'VOTE' && m.vote.height === 1n && m.vote.round === 0 && m.vote.type === phase.type;
    const filter: NetworkFilter = (from, to, m) => isPhaseVote(m) && firstPair(from) !== firstPair(to) ? 'drop' : 'deliver';
    await withCluster({ run: allBut(), filter }, async (c) => {
      const nodes = c.running();
      const order = nodes.map((n) => n.id);
      await waitFor(`two disjoint pairs waiting at ${phase.step}`, () => nodes.every((n) => {
        const state = n.run.engine.state();
        if (state.height !== 1n || state.round !== 0 || state.step !== phase.step) return false;
        return nodes.every((peer) => {
          const index = c.fx.vals1.indexOf(peer.address);
          return state.votes[phase.votes][index] === (firstPair(peer.id) === firstPair(n.id) ? 'x' : '_');
        });
      }), heightBudget(c.fx));

      const original = new Map(nodes.map((n) => [hex(n.address), c.log.vote(n.id, phase.type, 1n, 0)!]));
      const deliveries: { to: string; vote: Vote }[] = [];
      const line = onLine(order, (_from, to, m) => {
        if (isPhaseVote(m)) deliveries.push({ to, vote: m.vote });
      });
      c.net.setFilter((from, to, m) => {
        // Reconnect the last precommitter after its only neighbor has already advanced a height.
        if (phase.type === VOTE_TYPE.PRECOMMIT && (from === 'v3' || to === 'v3') && nodes[2]!.run.blocks.length === 0) return 'drop';
        return line(from, to, m);
      });

      await assertRoundZeroCommit(c);
      let reachedNonNeighbor = false;
      for (const { to, vote } of deliveries) {
        const signer = nodes.find((n) => equal(n.address, vote.validatorAddress))!;
        assert.deepEqual(encodeVote(vote), encodeVote(original.get(hex(signer.address))!));
        if (Math.abs(order.indexOf(to) - order.indexOf(signer.id)) > 1) reachedNonNeighbor = true;
      }
      assert.ok(reachedNonNeighbor, 'an original signed vote reached a non-neighbor');
    });
  });
}

test('round exchange requests only one signed vote and ignores equal legacy status and wrong height', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const clock = new ManualClock(GENESIS_TIME_MS);
  const dropPrecommits: NetworkFilter = (_from, _to, m) => m.t === 'VOTE' && m.vote.type === VOTE_TYPE.PRECOMMIT ? 'drop' : 'deliver';

  await withCluster({ run: [0, 1, 2, 3], clock, filter: dropPrecommits }, async (c) => {
    await waitFor('all four signed their own precommit', () => c.running().every((n) =>
      c.log.vote(n.id, VOTE_TYPE.PRECOMMIT, 1n, 0) !== undefined), heightBudget(fx));

    const observer = c.net.join('observer');
    const replies: { peer: string; message: P2PMessage }[] = [];
    observer.onMessage((peer, message) => replies.push({ peer, message }));
    const target = c.nodes[0]!;
    const state = target.run!.engine.state();
    observer.send(target.id, { t: 'STATUS', height: state.height, round: state.round, step: STEP_CODE[state.step] });
    await settle();
    assert.deepEqual(replies, [], 'an equal legacy STATUS does not trigger an upgrade-only response');

    const firstValidator = fx.vals1.indexOf(target.address);
    const expected = c.log.vote(target.id, VOTE_TYPE.PREVOTE, 1n, 0)!;
    const request: P2PMessage = {
      t: 'ROUND_REQUEST', height: 1n, round: 0, firstValidator,
      missingPrevotes: 1, missingPrecommits: 0, needProposal: false,
    };
    observer.send(target.id, { ...request, height: 2n });
    observer.send(target.id, request);
    observer.send(target.id, request);
    await waitFor('a reply to the valid request', () => replies.length > 0, 2_000);
    await settle();
    assert.deepEqual(replies, [{ peer: target.id, message: { t: 'VOTE', vote: expected } }]);
    assert.equal(counted(target.run!, 'round_request_prevotes_sent'), 1,
      'metrics count only signed prevotes returned for a page request');
  });
});

test('periodic round probes rotate over a bounded peer batch while ordinary status reaches everyone', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const proposer = proposerIndex(fx, fx.vals1, 0);
  const targetIndex = proposer === 0 ? 1 : 0;
  const clock = new ManualClock(GENESIS_TIME_MS);

  await withCluster({ run: [targetIndex], clock }, async (c) => {
    const observers = Array.from({ length: 6 }, (_, i) => c.net.join(`probe-observer-${i}`));
    const endpoints = [
      ...c.nodes.filter((node) => node.i !== targetIndex).map((node) => node.transport),
      ...observers,
    ];
    const probeBatches: string[][] = [[], [], []];
    const ordinaryBatches: Set<string>[] = [new Set(), new Set(), new Set()];
    let tick = -1;
    for (const endpoint of endpoints) {
      endpoint.onMessage((from, message) => {
        if (from !== `v${targetIndex}` || message.t !== 'STATUS' || tick < 0) return;
        if (message.step === 0xff) probeBatches[tick]!.push(endpoint.id);
        else ordinaryBatches[tick]!.add(endpoint.id);
      });
    }

    for (let i = 0; i < 3; i++) {
      tick = i;
      clock.advance(2_000);
      await settle();
    }

    for (const batch of probeBatches) {
      assert.equal(batch.length, 4, 'each tick probes at most four peers');
      assert.equal(new Set(batch).size, 4, 'a tick does not duplicate a probe destination');
    }
    for (const batch of ordinaryBatches) assert.equal(batch.size, endpoints.length, 'ordinary STATUS remains a full broadcast');
    assert.equal(new Set(probeBatches.flat()).size, endpoints.length, 'the rotating windows visit every connected peer');
  });
});

test('round recovery starts distribute all pages for 63 peers and 64 validators', () => {
  const peers = Array.from({ length: 63 }, (_, rank) => `peer-${String(rank).padStart(2, '0')}`);
  const windows = Array.from({ length: 16 }, (_, tick) => rotatingProbePeers(peers, 'peer-self', tick));
  assert.ok(windows.every((window) => window.length === 4));
  assert.equal(new Set(windows.flat()).size, 63, 'non-multiple peer counts rotate through every neighbor');

  const starts = Array.from({ length: 63 }, (_, rank) => initialVotePageStart(rank, 64));
  assert.deepEqual(
    [0, 16, 32, 48].map((page) => starts.filter((start) => start === page).length),
    [16, 16, 16, 15],
  );
  for (const start of starts) {
    const visited = [start];
    for (let i = 1; i < 4; i++) visited.push((visited[i - 1]! + 16) % 64);
    assert.deepEqual([...new Set(visited)].sort((a, b) => a - b), [0, 16, 32, 48]);
  }
});

test('proposal body pulls serialize, rotate to a fallback, and resume after reconnect', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const proposer = proposerIndex(fx, fx.vals1, 0);
  const targetIndex = proposer === 0 ? 1 : 0;
  const clock = new ManualClock(GENESIS_TIME_MS);

  await withCluster({
    run: [targetIndex], clock,
    config: { proposeMs: 60_000 },
  }, async (c) => {
    const source = c.net.join('proposal-source');
    const alternate = c.net.join('proposal-alternate');
    const periodic = c.net.join('periodic-source');
    for (let i = 0; i < 5; i++) c.net.join(`proposal-observer-${i}`);
    const requests: { to: string; atMs: number; message: Extract<P2PMessage, { t: 'ROUND_REQUEST' }> }[] = [];
    for (const endpoint of [source, alternate, periodic]) {
      endpoint.onMessage((peer, message) => {
        if (peer === `v${targetIndex}` && message.t === 'ROUND_REQUEST') {
          requests.push({ to: endpoint.id, atMs: clock.now(), message });
        }
      });
    }
    const proposalRequests = (to?: string) => requests.filter((request) =>
      request.message.needProposal && (to === undefined || request.to === to));
    const votePageRequests = (to?: string) => requests.filter((request) =>
      !request.message.needProposal
      && (request.message.missingPrevotes !== 0 || request.message.missingPrecommits !== 0)
      && (to === undefined || request.to === to));

    const announcement: P2PMessage = { t: 'STATUS', height: 1n, round: 0, step: 0xfe };
    source.send(`v${targetIndex}`, announcement);
    source.send(`v${targetIndex}`, announcement);
    alternate.send(`v${targetIndex}`, announcement);
    await waitFor('initial proposal pull from the first advertiser', () => proposalRequests(source.id).length === 1, 2_000);
    await settle();
    assert.equal(proposalRequests().length, 1, 'repeated announcements do not fan out proposal-only pulls');
    assert.deepEqual(proposalRequests()[0]!.message, {
      t: 'ROUND_REQUEST', height: 1n, round: 0, firstValidator: 0,
      missingPrevotes: 0, missingPrecommits: 0, needProposal: true,
    });

    periodic.send(`v${targetIndex}`, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
    await waitFor('periodic vote-page repair', () => votePageRequests(periodic.id).length === 1, 2_000);
    const firstVotePage = votePageRequests(periodic.id)[0]!.message;
    assert.equal(proposalRequests().length, 1, 'a simultaneous periodic probe does not fan out the same body pull');
    assert.notEqual(firstVotePage.missingPrevotes | firstVotePage.missingPrecommits, 0, 'vote indexes remain requested');
    alternate.send(`v${targetIndex}`, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
    // Drain the in-memory STATUS delivery before advancing ManualClock; this status has no reply when coalesced.
    await settle();
    assert.equal(votePageRequests().filter(({ message }) =>
      message.firstValidator === firstVotePage.firstValidator
      && message.missingPrevotes === firstVotePage.missingPrevotes
      && message.missingPrecommits === firstVotePage.missingPrecommits).length, 1,
    'another peer cannot duplicate the in-flight page repair');

    clock.advance(2_001);
    periodic.send(`v${targetIndex}`, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
    await waitFor('bounded proposal fallback to the periodic peer', () => proposalRequests(periodic.id).length === 1, 2_000);
    assert.equal(proposalRequests(periodic.id)[0]!.message.missingPrevotes | proposalRequests(periodic.id)[0]!.message.missingPrecommits, 0,
      'the body retry is separate from a coalesced vote-page repair');

    c.net.setDown(source.id, true);
    c.net.setDown(source.id, false);
    clock.advance(2_001);
    source.send(`v${targetIndex}`, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
    await waitFor('proposal pull retry to the reconnected source', () => proposalRequests(source.id).length === 2, 2_000);

    clock.advance(2_001);
    source.send(`v${targetIndex}`, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
    const hardRetryAtMs = clock.now() + 2_001;
    clock.advance(2_001);
    source.send(`v${targetIndex}`, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
    await waitFor('hard-bound retry to the sole probing peer', () =>
      proposalRequests(source.id).length === 3 && proposalRequests(source.id)[2]!.atMs >= hardRetryAtMs, 2_000);
    assert.equal(proposalRequests(source.id)[2]!.atMs, hardRetryAtMs,
      'one connected peer cannot monopolize proposal retries before the hard bound');
  });
});

test('a peer that advertised an accepted proposal gets vote resends without the full body', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const proposer = proposerIndex(fx, fx.vals1, 0);
  const target = (proposer + 1) % fx.f.core.cons.length;
  const proposerId = `v${proposer}`;
  const targetId = `v${target}`;
  const clock = new ManualClock(GENESIS_TIME_MS);

  await withCluster({ run: [proposer, target], clock }, async (c) => {
    const received: P2PMessage[] = [];
    let proposalAvailable = false;
    c.nodes[target]!.transport.onMessage((peer, message) => {
      if (peer === proposerId) received.push(message);
    });
    c.nodes[proposer]!.transport.onMessage((peer, message) => {
      if (peer === targetId && message.t === 'STATUS' && message.step === 0xfe) proposalAvailable = true;
    });
    await waitFor('proposal acceptance announcement and local prevote', () => proposalAvailable &&
      c.log.vote(proposerId, VOTE_TYPE.PREVOTE, 1n, 0) !== undefined &&
      received.some((message) => message.t === 'PROPOSAL'), heightBudget(fx));
    clock.advance(2_001);
    await settle();
    const proposalCount = received.filter((message) => message.t === 'PROPOSAL').length;
    const voteCount = received.filter((message) => message.t === 'VOTE').length;

    c.nodes[target]!.transport.send(proposerId, { t: 'STATUS', height: 1n, round: 0, step: 0 });
    await waitFor('the lagging-phase resend includes the signed vote', () =>
      received.filter((message) => message.t === 'VOTE').length > voteCount, 2_000);
    assert.ok(counted(c.nodes[proposer]!.run!, 'legacy_vote_resends') > 0,
      'metrics identify signed votes sent by the legacy STATUS replay path');
    assert.equal(received.filter((message) => message.t === 'PROPOSAL').length, proposalCount,
      'the accepted proposal is not retransmitted as a full block body');

    const legacy = c.net.join('legacy-behind-peer');
    const legacyReceived: P2PMessage[] = [];
    legacy.onMessage((peer, message) => { if (peer === proposerId) legacyReceived.push(message); });
    legacy.send(proposerId, { t: 'STATUS', height: 1n, round: 0, step: 0 });
    await waitFor('a peer without an availability acknowledgement gets the full proposal', () =>
      legacyReceived.some((message) => message.t === 'PROPOSAL'), 2_000);
  });
});

test('dense legacy vote replay invites proven round-data peers and falls back once after silence', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const proposer = proposerIndex(fx, fx.vals1, 0);
  const clock = new ManualClock(GENESIS_TIME_MS);
  const timers = {
    proposeMs: 60_000, proposeDeltaMs: 0,
    prevoteMs: 60_000, prevoteDeltaMs: 0,
    precommitMs: 60_000, precommitDeltaMs: 0,
    commitMs: 60_000,
  };

  await withCluster({ run: [proposer], clock, config: timers }, async (c) => {
    const upgraded = c.net.join('dense-upgraded-peer');
    const probeOnly = c.net.join('dense-probe-only-peer');
    const legacy = c.net.join('dense-legacy-peer');
    for (let i = 0; i < 5; i++) c.net.join(`dense-replay-observer-${i}`);
    const targetId = `v${proposer}`;
    const received = new Map<string, P2PMessage[]>();
    for (const endpoint of [upgraded, probeOnly, legacy]) {
      received.set(endpoint.id, []);
      endpoint.onMessage((peer, message) => {
        if (peer === targetId) received.get(endpoint.id)!.push(message);
      });
    }
    const messages = (peer: string) => received.get(peer)!;

    await waitFor('the proposer to broadcast its initial proposal and prevote', () =>
      messages(upgraded.id).some((m) => m.t === 'PROPOSAL') &&
      messages(upgraded.id).some((m) => m.t === 'VOTE' && m.vote.type === VOTE_TYPE.PREVOTE), heightBudget(fx));
    const initialVoteCount = messages(upgraded.id).filter((m) => m.t === 'VOTE').length;

    // A real incoming round-data request proves compatibility without requiring a missing vote.
    upgraded.send(targetId, {
      t: 'ROUND_REQUEST', height: 1n, round: 0, firstValidator: 0,
      missingPrevotes: 0, missingPrecommits: 0, needProposal: false,
    });
    await settle();
    const beforeLagCount = messages(upgraded.id).length;
    upgraded.send(targetId, { t: 'STATUS', height: 1n, round: 0, step: 0 });
    await waitFor('a targeted round-data invitation to the upgraded lagging peer', () =>
      messages(upgraded.id).slice(beforeLagCount).some((m) => m.t === 'STATUS' && m.step === 0xff), 2_000);
    assert.equal(messages(upgraded.id).slice(beforeLagCount).some((m) => m.t === 'VOTE' || m.t === 'PROPOSAL'), false,
      'the invitation does not eagerly replay signed votes or proposal bodies');
    upgraded.send(targetId, { t: 'STATUS', height: 1n, round: 0, step: 2 });
    await settle();
    const afterCaughtUp = messages(upgraded.id).length;
    upgraded.send(targetId, { t: 'STATUS', height: 1n, round: 0, step: 0 });
    await waitFor('a fresh invitation after a real caught-up phase report cancels the old one', () =>
      messages(upgraded.id).slice(afterCaughtUp).some((m) => m.t === 'STATUS' && m.step === 0xff), 2_000);
    upgraded.send(targetId, { t: 'STATUS', height: 2n, round: 0, step: 0 });
    await settle();
    const afterNextHeight = messages(upgraded.id).length;
    upgraded.send(targetId, { t: 'STATUS', height: 1n, round: 0, step: 0 });
    await waitFor('a fresh invitation after a higher-height phase report cancels the old one', () =>
      messages(upgraded.id).slice(afterNextHeight).some((m) => m.t === 'STATUS' && m.step === 0xff), 2_000);

    // The reserved probe itself establishes compatibility, but carries no lag phase and must not
    // be interpreted as one. Repeated probes also cannot refresh the outstanding invitation.
    const probeBefore = messages(probeOnly.id).length;
    probeOnly.send(targetId, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
    await settle();
    assert.equal(messages(probeOnly.id).slice(probeBefore).some((m) => m.t === 'VOTE' || m.t === 'PROPOSAL'), false);
    const fallbackBefore = messages(probeOnly.id).length;
    probeOnly.send(targetId, { t: 'STATUS', height: 1n, round: 0, step: 0 });
    await waitFor('a targeted invitation to a probe-capable lagging peer', () =>
      messages(probeOnly.id).slice(fallbackBefore).some((m) => m.t === 'STATUS' && m.step === 0xff), 2_000);
    for (let i = 0; i < 3; i++) {
      probeOnly.send(targetId, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
      await settle();
    }
    assert.equal(messages(probeOnly.id).slice(fallbackBefore).filter((m) => m.t === 'VOTE').length, 0,
      'round-data probes alone do not trigger legacy replay');

    // Unknown peers in a dense topology retain the ruling-25 legacy path.
    const legacyBefore = messages(legacy.id).length;
    legacy.send(targetId, { t: 'STATUS', height: 1n, round: 0, step: 0 });
    await waitFor('immediate legacy replay for a peer without proven round-data support', () =>
      messages(legacy.id).slice(legacyBefore).some((m) => m.t === 'VOTE'), 2_000);

    clock.advance(4_001);
    await waitFor('one bounded full replay after the upgraded peer ignores its invitation', () =>
      messages(probeOnly.id).slice(fallbackBefore).some((m) => m.t === 'VOTE'), 2_000);
    const afterFallbackCount = messages(probeOnly.id).filter((m) => m.t === 'VOTE' || m.t === 'PROPOSAL').length;
    clock.advance(4_001);
    await settle();
    assert.equal(messages(probeOnly.id).filter((m) => m.t === 'VOTE' || m.t === 'PROPOSAL').length, afterFallbackCount,
      'the timed-out invitation is cleared; silence alone cannot cause repeated full-history replays');
    assert.ok(initialVoteCount > 0, 'the initial broadcast still delivered the authored vote');
  });
});

test('dense current-round vote pulls suppress redundant recovery while votes arrive and resume after a peer reconnects', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const proposer = proposerIndex(fx, fx.vals1, 0);
  const targetIndex = (proposer + 1) % fx.f.core.cons.length;
  const missingPrevoteIndex = fx.f.core.cons.findIndex((_, index) => index !== targetIndex && index !== proposer);
  const targetId = `v${targetIndex}`;
  const block = heightOneBlock(fx, { proposer: fx.vals1.proposer().address });
  const proposal = await signedProposal(fx, fx.f.core.cons[proposer]!, block, 0);
  const prevotes = new Map<number, Vote>();
  const recoveryPrecommits = new Map<number, Vote>();
  for (let i = 0; i < fx.f.core.cons.length; i++) {
    if (i === targetIndex) continue;
    const validatorAddressBytes = validatorAddress(consKeyOf(fx.f.core.cons[i]!));
    const fields = {
      height: 1n,
      round: 0,
      validatorAddress: validatorAddressBytes,
      validatorIndex: fx.vals1.indexOf(validatorAddressBytes),
      blockId: headerHash(block.header),
      timestampMs: block.header.timeMs + 1n,
    };
    prevotes.set(i, await signedVote(fx, fx.f.core.cons[i]!, { ...fields, type: VOTE_TYPE.PREVOTE }));
    recoveryPrecommits.set(i, await signedVote(fx, fx.f.core.cons[i]!, { ...fields, type: VOTE_TYPE.PRECOMMIT }));
  }
  const clock = new ManualClock(GENESIS_TIME_MS);
  const longTimers = {
    proposeMs: 60_000, proposeDeltaMs: 0,
    prevoteMs: 60_000, prevoteDeltaMs: 0,
    precommitMs: 60_000, precommitDeltaMs: 0,
    commitMs: 60_000,
  };

  await withCluster({ run: [targetIndex], clock, config: longTimers }, async (c) => {
    const observers = Array.from({ length: 6 }, (_, i) => c.net.join(`pull-observer-${i}`));
    assert.equal(c.nodes[targetIndex]!.transport.peers().length, 3 + observers.length);
    const requestsBySource = new Map<string, number>();
    const requestMessagesBySource = new Map<string, Extract<P2PMessage, { t: 'ROUND_REQUEST' }>[]>();
    const recoveryVotesBySource = new Map<string, number>();
    for (const node of c.nodes) {
      if (node.i === targetIndex) continue;
      const vote = recoveryPrecommits.get(node.i)!;
      node.transport.onMessage((peer, message) => {
        if (peer !== targetId || message.t !== 'ROUND_REQUEST') return;
        requestsBySource.set(node.id, (requestsBySource.get(node.id) ?? 0) + 1);
        const sourceRequests = requestMessagesBySource.get(node.id) ?? [];
        sourceRequests.push(message);
        requestMessagesBySource.set(node.id, sourceRequests);
        const bit = 1 << (vote.validatorIndex - message.firstValidator);
        if (vote.validatorIndex >= message.firstValidator && vote.validatorIndex < message.firstValidator + VOTE_PAGE_SIZE
          && (message.missingPrecommits & bit) !== 0) {
          recoveryVotesBySource.set(node.id, (recoveryVotesBySource.get(node.id) ?? 0) + 1);
          node.transport.send(targetId, { t: 'VOTE', vote });
        }
      });
    }

    const source = c.nodes[proposer]!;
    source.transport.send(targetId, proposal);
    await waitFor('the target to prevote the received proposal', () => c.log.vote(targetId, VOTE_TYPE.PREVOTE, 1n, 0) !== undefined, heightBudget(fx));
    source.transport.send(targetId, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
    await waitFor('the first recovery response', () => (recoveryVotesBySource.get(source.id) ?? 0) === 1, 2_000);

    for (const [i, vote] of prevotes) {
      if (i !== missingPrevoteIndex) c.nodes[i]!.transport.send(targetId, { t: 'VOTE', vote });
    }
    await waitFor('three verified current-round votes', () => c.nodes[targetIndex]!.run!.engine.state().step === 'PRECOMMIT', heightBudget(fx));
    await waitFor('the target to finish signing its precommit', () => c.log.vote(targetId, VOTE_TYPE.PRECOMMIT, 1n, 0) !== undefined, heightBudget(fx));
    assert.equal(c.nodes[targetIndex]!.run!.engine.state().lockedRound, 0,
      'three block prevotes, including the target’s own, establish the round-zero lock');
    assert.equal(clock.now(), GENESIS_TIME_MS, 'waiting for signature completion does not age current-round vote progress');

    const alternate = c.nodes[missingPrevoteIndex]!;
    alternate.transport.send(targetId, { t: 'STATUS', height: 2n, round: 1, step: 0xff });
    await settle();
    assert.equal(requestsBySource.get(alternate.id) ?? 0, 0,
      'a dense next-height, round-mismatched probe cannot duplicate this node’s current-round page pull');
    assert.deepEqual([...recoveryVotesBySource.values()], [1], 'only the initial request produced a recovery vote');

    c.net.setDown(alternate.id, true);
    clock.advance(2_001);
    await settle();
    c.net.setDown(alternate.id, false);
    alternate.transport.send(targetId, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
    await waitFor('the reconnecting peer to supply a fallback recovery vote', () => (recoveryVotesBySource.get(alternate.id) ?? 0) === 1, 2_000);
    assert.equal(requestsBySource.get(alternate.id), 1);
    const fallback = requestMessagesBySource.get(alternate.id)![0]!;
    assert.equal(fallback.height, 1n);
    assert.equal(fallback.round, 0);
    assert.equal(fallback.missingPrevotes, 0,
      'a verified block POL makes further same-round prevotes unnecessary even when the peer advertises another height/round');
    assert.notEqual(fallback.missingPrecommits, 0, 'precommit recovery continues after the lock');
    assert.equal(recoveryVotesBySource.get(source.id), 1);
  });
});

test('a validator pulls an early round-zero proposal only after reaching its height', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const target = allBut(proposerIndex(fx, fx.vals1, 0), proposerIndex(fx, fx.vals1.advance(1), 0))[0]!;
  const block = heightOneBlock(fx, { proposer: fx.vals1.proposer().address });
  const set = new VoteSet(1n, 0, VOTE_TYPE.PRECOMMIT, fx.vals1);
  for (const keys of fx.f.core.cons) {
    const validatorAddressBytes = validatorAddress(consKeyOf(keys));
    set.add(await signedVote(fx, keys, { type: VOTE_TYPE.PRECOMMIT, height: 1n, round: 0,
      validatorAddress: validatorAddressBytes, validatorIndex: fx.vals1.indexOf(validatorAddressBytes),
      blockId: headerHash(block.header), timestampMs: block.header.timeMs + 1n }));
  }
  await withCluster({ run: [target], clock: new ManualClock(GENESIS_TIME_MS) }, async (c) => {
    const node = c.nodes[target]!;
    const source = c.net.join('early-source');
    const other = c.net.join('current-source');
    const pulls: string[] = [];
    for (const peer of [source, other]) peer.onMessage((from, m) => {
      if (from === node.id && m.t === 'ROUND_REQUEST' && m.needProposal) pulls.push(`${peer.id}/${m.height}`);
    });
    source.send(node.id, { t: 'STATUS', height: 2n, round: 0, step: 0xfe });
    other.send(node.id, { t: 'STATUS', height: 2n, round: 0, step: 0xfe });
    source.send(node.id, { t: 'STATUS', height: 1n, round: 0, step: 0xff });
    await waitFor('the current-height probe passed the earlier announcements', () => pulls.length > 0, heightBudget(fx));
    assert.deepEqual(pulls, ['early-source/1']);
    assert.equal(await node.run!.engine.applySyncedBlock(block, set.toCommit()), 'APPLIED');
    await waitFor('one round-zero pull after height entry', () => pulls.length >= 2, heightBudget(fx));
    assert.deepEqual(pulls, ['early-source/1', 'early-source/2']);
    other.send(node.id, { t: 'STATUS', height: 2n, round: 0, step: 0xfe });
    await waitFor('a current-height source can replace a silent early source', () => pulls.length >= 3, heightBudget(fx));
    assert.deepEqual(pulls, ['early-source/1', 'early-source/2', 'current-source/2']);
  });
});

test('a validator reuses a bounded early round-zero proposal body after reaching its height', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const priorProposer = proposerIndex(fx, fx.vals1, 0);
  const nextVals = fx.vals1.advance(1);
  const nextProposer = proposerIndex(fx, nextVals, 0);
  const target = allBut(priorProposer, nextProposer)[0]!;
  const prior = heightOneBlock(fx, { proposer: fx.vals1.proposer().address });
  const priorVotes = new VoteSet(1n, 0, VOTE_TYPE.PRECOMMIT, fx.vals1);
  for (const keys of fx.f.core.cons) {
    const validatorAddressBytes = validatorAddress(consKeyOf(keys));
    priorVotes.add(await signedVote(fx, keys, { type: VOTE_TYPE.PRECOMMIT, height: 1n, round: 0,
      validatorAddress: validatorAddressBytes, validatorIndex: fx.vals1.indexOf(validatorAddressBytes),
      blockId: headerHash(prior.header), timestampMs: prior.header.timeMs + 1n }));
  }
  const priorCommit = priorVotes.toCommit();
  const earlyProposal = await signedProposal(fx, fx.f.core.cons[nextProposer]!,
    heightTwoBlock(fx, prior, priorCommit, nextVals.proposer().address), 0);

  await withCluster({ run: [target], clock: new ManualClock(GENESIS_TIME_MS) }, async (c) => {
    const node = c.nodes[target]!;
    const early = c.net.join('early-body-source');
    const requests: string[] = [];
    let acceptedAnnouncement = false;
    early.onMessage((from, message) => {
      if (from === node.id && message.t === 'ROUND_REQUEST' && message.needProposal) requests.push(message.height.toString());
      if (from === node.id && message.t === 'STATUS' && message.height === 2n && message.step === 0xfe) acceptedAnnouncement = true;
    });
    early.send(node.id, { t: 'STATUS', height: 2n, round: 0, step: 0xfe });
    early.send(node.id, earlyProposal);
    await settle();
    assert.equal(requests.length, 0, 'the next-height announcement does not trigger a premature body pull');
    assert.equal(await node.run!.engine.applySyncedBlock(prior, priorCommit), 'APPLIED');
    await waitFor('the retained proposal to pass ordinary height-2 validation', () => acceptedAnnouncement, heightBudget(fx));
    assert.deepEqual(requests, [], 'an accepted early body is not downloaded again after the transition');
  });
});

test('an invalid early round-zero proposal falls back to a distinct current-height source', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const priorProposer = proposerIndex(fx, fx.vals1, 0);
  const nextVals = fx.vals1.advance(1);
  const nextProposer = proposerIndex(fx, nextVals, 0);
  const target = allBut(priorProposer, nextProposer)[0]!;
  const prior = heightOneBlock(fx, { proposer: fx.vals1.proposer().address });
  const priorVotes = new VoteSet(1n, 0, VOTE_TYPE.PRECOMMIT, fx.vals1);
  for (const keys of fx.f.core.cons) {
    const validatorAddressBytes = validatorAddress(consKeyOf(keys));
    priorVotes.add(await signedVote(fx, keys, { type: VOTE_TYPE.PRECOMMIT, height: 1n, round: 0,
      validatorAddress: validatorAddressBytes, validatorIndex: fx.vals1.indexOf(validatorAddressBytes),
      blockId: headerHash(prior.header), timestampMs: prior.header.timeMs + 1n }));
  }
  const priorCommit = priorVotes.toCommit();
  const validProposal = await signedProposal(fx, fx.f.core.cons[nextProposer]!,
    heightTwoBlock(fx, prior, priorCommit, nextVals.proposer().address), 0);
  assert.equal(validProposal.t, 'PROPOSAL');
  const invalidProposal: P2PMessage = {
    ...validProposal,
    proposal: { ...validProposal.proposal, signature: validProposal.proposal.signature.slice() },
  };
  if (invalidProposal.t === 'PROPOSAL') invalidProposal.proposal.signature[0]! ^= 1;

  await withCluster({ run: [target], clock: new ManualClock(GENESIS_TIME_MS) }, async (c) => {
    const node = c.nodes[target]!;
    const early = c.net.join('invalid-early-source');
    const current = c.net.join('valid-current-source');
    const requests: string[] = [];
    let acceptedAnnouncement = false;
    early.onMessage((from, message) => {
      if (from === node.id && message.t === 'ROUND_REQUEST' && message.needProposal) requests.push(`early/${message.height}`);
    });
    current.onMessage((from, message) => {
      if (from !== node.id) return;
      if (message.t === 'ROUND_REQUEST' && message.needProposal) {
        requests.push(`current/${message.height}`);
        current.send(node.id, validProposal);
      }
      if (message.t === 'STATUS' && message.height === 2n && message.step === 0xfe) acceptedAnnouncement = true;
    });
    early.send(node.id, { t: 'STATUS', height: 2n, round: 0, step: 0xfe });
    early.send(node.id, invalidProposal);
    current.send(node.id, { t: 'STATUS', height: 2n, round: 0, step: 0xfe });
    await settle();
    assert.equal(await node.run!.engine.applySyncedBlock(prior, priorCommit), 'APPLIED');
    await waitFor('fallback source proposal to pass ordinary validation', () => acceptedAnnouncement, heightBudget(fx));
    assert.deepEqual(requests, ['current/2'], 'the invalid candidate does not consume the alternate source route');
  });
});

test('a proposer reaches non-neighbor validators by proposal relay over a line', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const proposer = proposerIndex(fx, fx.vals1, 0);
  const order = [proposer, ...allBut(proposer)].map((i) => `v${i}`);
  let forwarded: Proposal | undefined;
  const filter = onLine(order, (from, to, m) => {
    if (from === order[1] && to === order[2] && m.t === 'PROPOSAL' && m.proposal.height === 1n && m.proposal.round === 0) {
      forwarded = m.proposal;
    }
  });
  // This fixture tests H1 relay without BlockSync. Its genesis is historical, so use real
  // elapsed time from genesis to keep H2 idle while a late neighbor finishes round zero.
  const start = performance.now();
  const clock = { ...systemClock, now: () => GENESIS_TIME_MS + Math.floor(performance.now() - start) };
  const config = {
    proposeMs: Math.max(10_000, 2 * fx.config.proposeMs),
    createEmptyBlocks: false,
    emptyBlockIntervalMs: ENGINE_TEST.timeout,
  };
  await withCluster({ run: allBut(), clock, config, filter }, async (c) => {
    await assertRoundZeroCommit(c);
    for (const n of c.running()) {
      assert.equal(n.run.blocks.length, 1, `${n.id} stored only the relayed block`);
      assert.equal(n.run.engine.state().step, 'NEW_HEIGHT', `${n.id} is idle after the relay`);
    }
    assert.ok(forwarded);
    assert.deepEqual(forwarded, c.log.proposal(order[0]!, 1n, 0));
  });
});

test('4 validators commit 3 heights with dual-signed votes', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  await withCluster({ run: [0, 1, 2, 3] }, async (c) => {
    await waitFor('3 blocks on every node', () => c.running().every((n) => n.run.blocks.length >= 3), 3 * heightBudget(fx));
    sameChain(c, 3);
    assert.equal(CONS_SIG_BYTES, 19533);
    for (const n of c.running()) {
      const chain = n.run.blocks;
      for (let k = 0; k < 3; k++) {
        const s = chain[k]!;
        // The node's own commit of the height, and the commit the next block carries (made by its proposer).
        const commits: [Commit, ValidatorSet, Bytes][] = [[s.commit, s.validators, headerHash(s.block.header)]];
        if (k > 0) commits.push([s.block.lastCommit!, chain[k - 1]!.validators, headerHash(chain[k - 1]!.block.header)]);
        for (const [cm, vals, blockId] of commits) {
          const sigs = commitSigs(cm);
          assert.ok(sigs.length >= 3, `${n.id}: ${sigs.length} commit signatures at height ${cm.height}`);
          for (const sig of sigs) assert.equal(sig.length, 19533);
          assert.equal((await verifyCommit(fx.backend, fx.f.chainId, vals, blockId, cm.height, cm)).ok, true);
        }
      }
      assert.ok((n.run.metrics.summary().sign_ms?.n ?? 0) >= 6, 'signing is measured');
      assert.ok(n.run.metrics.blocks().length >= 3);
    }
  });
});

/** Three signers can decide, but the absent fourth signature keeps the commit timer open. */
const commitWithThree = async (c: Cluster, clock: ManualClock, height: bigint, deadline: number): Promise<void> => {
  await waitFor(`all nodes decide height ${height}`, () => c.running().every((n) => {
    const state = n.run.engine.state();
    return state.height === height && state.step === 'COMMIT';
  }), deadline - Date.now());
  clock.advance(c.fx.config.commitMs);
  await waitFor(`all nodes store height ${height}`, () =>
    c.running().every((n) => n.run.blocks.length >= Number(height)), deadline - Date.now());
  sameChain(c, Number(height));
  for (const n of c.running()) assert.equal(commitSigs(n.run.blocks[Number(height) - 1]!.commit).length, 3);
};

test('a restarted validator abstains at its unresolved signed height and resumes after a quorum commit', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const index = proposerIndex(fx, fx.vals1, 0);
  const address = fx.vals1.proposer().address;
  const priorBlock = heightOneBlock(fx, { proposer: address });
  const vote: Omit<Vote, 'signature'> = {
    type: VOTE_TYPE.PRECOMMIT,
    height: 1n,
    round: 0,
    blockId: headerHash(priorBlock.header),
    timestampMs: priorBlock.header.timeMs + 1n,
    validatorAddress: address,
    validatorIndex: fx.vals1.indexOf(address),
  };

  const clock = new ManualClock(GENESIS_TIME_MS);
  await withCluster({ run: allBut(), clock, previousVotes: new Map([[index, vote]]) }, async (c) => {
    const node = c.nodes[index]!;
    const r = node.run!;
    assert.equal(r.engine.state().signingPausedUntil, 1n);

    // Only expire the absent proposer's round. Signing speed must not expire the next one.
    const deadline = Date.now() + heightBudget(fx);
    const remaining = () => deadline - Date.now();
    await waitFor('round zero on all four nodes', () => c.running().every((n) => {
      const state = n.run.engine.state();
      return state.round === 0 && state.step === 'PROPOSE';
    }), remaining());
    clock.advance(fx.config.proposeMs);
    await waitFor('three nil precommits on every node', () =>
      c.running().every((n) => countChar(n.run.engine.state().votes.precommit, 'n') === 3), remaining());
    assert.equal(c.log.proposal(node.id, 1n, 0), undefined);
    assert.equal(r.engine.state().signingPausedUntil, 1n);
    clock.advance(fx.config.precommitMs);
    await commitWithThree(c, clock, 1n, deadline);
    assert.equal(r.blocks[0]!.commit.round, 1);
    assert.equal(r.blocks[0]!.commit.signatures[vote.validatorIndex]!.flag, BLOCK_ID_FLAG.ABSENT);
    assert.ok(!c.log.votesOf(node.id).some((v) => v.height === 1n));
    assert.equal(r.engine.state().signingPausedUntil, null);

    await waitFor('the restarted validator participates at height 2', () => c.log.votesOf(node.id).some((v) => v.height === 2n), heightBudget(fx));
  });
});

test('a quorum of restarted validators restores its round-0 locks and commits at the next round', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const journalHomes = new Map<number, string>();
  for (const i of allBut()) {
    const dir = await tmp('qc-engine-restart-');
    await FilePrivVal.addKeyFile(dir, fx.f.core.cons[i]!);
    journalHomes.set(i, dir);
  }
  const dropPrecommits: NetworkFilter = (_from, _to, m) =>
    m.t === 'VOTE' && m.vote.type === VOTE_TYPE.PRECOMMIT ? 'drop' : 'deliver';
  const lockedId = headerHash(heightOneBlock(fx, { proposer: fx.vals1.proposer().address }).header);
  await withCluster({ run: allBut(), journalHomes, filter: dropPrecommits, clock: new ManualClock(GENESIS_TIME_MS) }, async (c) => {
    await waitFor('every validator publishes its round-0 precommit', () =>
      c.running().every((n) => c.log.vote(n.id, VOTE_TYPE.PRECOMMIT, 1n, 0)?.blockId instanceof Uint8Array), heightBudget(fx));
    for (const n of c.running()) {
      assert.equal(n.run.engine.state().lockedRound, 0);
      assert.equal(n.run.store.height(), 0n);
      assert.deepEqual(c.log.vote(n.id, VOTE_TYPE.PRECOMMIT, 1n, 0)!.blockId, lockedId);
    }
  });
  const proposer = proposerIndex(fx, fx.vals1, 1);
  const clock = new ManualClock(GENESIS_TIME_MS);
  await withCluster({ run: [...allBut(proposer), proposer], journalHomes, clock }, async (c) => {
    for (const n of c.running()) {
      const state = n.run.engine.state();
      assert.equal(state.signingPausedUntil, null);
      assert.equal(state.round, 1);
      assert.equal(state.lockedRound, 0);
    }
    await waitFor('the recovered quorum decides the locked block', () =>
      c.running().every((n) => n.run.blocks.length > 0 || n.run.engine.state().step === 'COMMIT'), heightBudget(fx));
    clock.advance(fx.config.commitMs);
    await waitFor('the recovered quorum persists the locked block', () =>
      c.running().every((n) => n.run.blocks.length > 0), heightBudget(fx));
    sameChain(c, 1);
    for (const n of c.running()) {
      const stored = n.run.blocks[0]!;
      assert.equal(stored.commit.round, 1);
      assert.deepEqual(stored.commit.blockId, lockedId);
      assert.equal(c.log.votesOf(n.id).some((v) => v.height === 1n && v.round === 0 && v.type === VOTE_TYPE.PRECOMMIT), false);
    }
  });
});

test('a locked restart relays its exact later-round nil precommit to peers missing it', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const roles = lockRoles(fx);
  const signer = roles.l;
  const target = roles.p0;
  const additionalMissing = roles.p1;
  const signerId = `v${signer}`;
  const targetId = `v${target}`;
  const returnId = `${signerId}-return`;
  const clock = new ManualClock(GENESIS_TIME_MS);
  const journalHomes = new Map<number, string>();
  for (const i of allBut()) {
    const dir = await tmp('qc-engine-restart-locked-nil-');
    await FilePrivVal.addKeyFile(dir, fx.f.core.cons[i]!);
    journalHomes.set(i, dir);
  }
  let reconnected = false;
  const replayRoutes: { to: string; vote: Vote }[] = [];
  const filter: NetworkFilter = (from, to, message) => {
    if (message.t === 'PROPOSAL' && message.proposal.height === 1n) {
      if (message.proposal.round === 0 && to === `v${roles.v3}`) return 'drop';
      if (message.proposal.round >= 1) return 'drop';
    }
    if (message.t !== 'VOTE' || message.vote.height !== 1n) return 'deliver';
    const vote = message.vote;
    if (vote.type === VOTE_TYPE.PREVOTE && vote.round === 0 && vote.validatorIndex === roles.lValidatorIndex &&
        (to === `v${roles.p0}` || to === `v${roles.p1}`)) return 'drop';
    if (vote.type === VOTE_TYPE.PRECOMMIT && vote.round === 0 && vote.blockId !== null &&
        vote.validatorIndex === roles.lValidatorIndex) return 'drop';
    if (vote.type === VOTE_TYPE.PRECOMMIT && vote.round === 1 && vote.blockId === null) {
      if (reconnected && from === returnId && to === targetId) {
        replayRoutes.push({ to, vote });
        return 'deliver';
      }
      if (from === signerId) return 'drop';
      if (to === targetId && from === `v${additionalMissing}`) return 'drop';
    }
    return 'deliver';
  };

  await withCluster({ run: allBut(), journalHomes, filter, clock }, async (c) => {
      // Broadcast is logged before delivery. Advance the manual clock only after each
      // recipient has processed enough voting power to arm its timeout (L34, L47).
      const waitForQuorum = async (phase: 'prevote' | 'precommit'): Promise<void> => {
        await waitFor(`all validators observe a round-0 ${phase} quorum`, () => c.running().every((n) => {
          const state = n.run.engine.state();
          if (state.height !== 1n || state.round !== 0) return false;
          if (phase === 'prevote' && state.step !== 'PREVOTE' && state.step !== 'PRECOMMIT') return false;
          const flags = state.votes[phase];
          let power = 0n;
          for (let i = 0; i < flags.length; i++) {
            if (flags[i] !== '_') power += fx.vals1.validators[i]!.power;
          }
          return power * 3n > fx.vals1.totalPower() * 2n;
        }), heightBudget(fx));
        await settle();
      };

      await waitFor('the signer locks and precommits the round-0 block', () =>
        c.log.vote(signerId, VOTE_TYPE.PRECOMMIT, 1n, 0)?.blockId instanceof Uint8Array &&
        c.nodes[signer]!.run!.engine.state().lockedRound === 0, heightBudget(fx));

      clock.advance(fx.config.proposeMs);
      await waitFor('the validator without a proposal prevotes nil in round 0', () =>
        c.log.vote(`v${roles.v3}`, VOTE_TYPE.PREVOTE, 1n, 0)?.blockId === null, heightBudget(fx));
      await waitForQuorum('prevote');
      clock.advance(fx.config.prevoteMs);
      await waitFor('all validators precommit in round 0', () =>
        c.running().every((n) => c.log.vote(n.id, VOTE_TYPE.PRECOMMIT, 1n, 0) !== undefined), heightBudget(fx));
      assert.equal(c.nodes[signer]!.run!.engine.state().lockedRound, 0, 'the restarting signer must retain its round-0 lock');

      await waitForQuorum('precommit');

      clock.advance(fx.config.precommitMs + fx.config.precommitDeltaMs);
      await waitFor('all validators enter round 1', () =>
        c.running().every((n) => n.run.engine.state().round === 1), heightBudget(fx));
      clock.advance(fx.config.proposeMs + fx.config.proposeDeltaMs);
      await waitFor('the locked signer persists its round-1 nil precommit', () =>
        c.log.vote(signerId, VOTE_TYPE.PRECOMMIT, 1n, 1)?.blockId === null, heightBudget(fx));
      const persistedNil = c.log.vote(signerId, VOTE_TYPE.PRECOMMIT, 1n, 1)!;
      assert.equal(c.nodes[signer]!.run!.engine.state().height, 1n, 'the signer has not committed before recovery');
      await waitFor('the target peer is one vote short of the nil quorum', () =>
        countChar(c.nodes[target]!.run!.engine.state().votes.precommit, 'n') === 2, heightBudget(fx));
      assert.equal(c.nodes[target]!.run!.engine.state().round, 1);

      const oldNode = c.nodes[signer]!;
      c.net.setDown(signerId, true);
      await oldNode.run!.engine.stop();
      await oldNode.run!.privval.close();

      const base = c.net.join(returnId);
      const transport: Transport = {
        ...base,
        broadcast(message) {
          c.log.see(signerId, message);
          base.broadcast(message);
        },
      };
      const app = newApp(fx.f, fx.backend);
      await app.initChain();
      const mempool = new Mempool({ app, config: DEFAULT_MEMPOOL_CONFIG });
      const privval = await FilePrivVal.open(journalHomes.get(signer)!, fx.backend);
      const store = new BlockStore(null);
      const metrics = new Metrics();
      const engine = new ConsensusEngine({
        chainId: fx.f.chainId, genesis: fx.f.genesis, app, mempool, privval,
        consensusJournalPath: join(journalHomes.get(signer)!, 'consensus-journal.json'),
        transport, store, backend: fx.backend, config: fx.config, clock, metrics,
        genesisValidators: fx.genesisValidators,
      });
      const restarted: Running = { engine, app, mempool, privval, store, metrics, blocks: [], halts: [], evidence: [], steps: [] };
      engine.on('block', (entry) => restarted.blocks.push(entry));
      engine.on('halt', (halt) => restarted.halts.push(halt));
      engine.on('evidence', (evidence) => restarted.evidence.push(evidence));
      engine.on('step', (step) => restarted.steps.push(step));
      oldNode.transport = transport;
      oldNode.run = restarted;
      reconnected = true;
      await engine.start();

      await waitFor('the exact persisted nil precommit reaches and is counted by the old peer', () =>
        replayRoutes.some((route) => route.to === targetId && equal(encodeVote(route.vote), encodeVote(persistedNil))) &&
        countChar(c.nodes[target]!.run!.engine.state().votes.precommit, 'n') === 3, heightBudget(fx));
      assert.equal(countChar(c.nodes[target]!.run!.engine.state().votes.precommit, 'n'), 3);
      assert.equal(engine.state().lockedRound, 0, 'recovery preserves the signed lock');
      assert.equal(engine.state().signingPausedUntil, null);
      assert.ok(!c.log.votesOf(signerId).some((vote) => vote.height === 1n && vote.round === 1 &&
        vote.type === VOTE_TYPE.PRECOMMIT && vote.blockId !== null), 'recovery does not replace the nil vote with a block vote');

      clock.advance(fx.config.precommitMs + fx.config.precommitDeltaMs);
      await waitFor('the old peer advances after receiving the missing signed vote', () =>
        c.nodes[target]!.run!.engine.state().round >= 2, heightBudget(fx));
      assert.equal(c.nodes[target]!.run!.blocks.length, 0, 'nil precommits advance rounds without deciding a block');
      assert.equal(restarted.blocks.length, 0);
  });
});

test('lockless restarts relay their persisted old-round votes and commit together in the next round', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const journalHomes = new Map<number, string>();
  for (const i of allBut()) {
    const dir = await tmp('qc-engine-restart-lockless-');
    await FilePrivVal.addKeyFile(dir, fx.f.core.cons[i]!);
    journalHomes.set(i, dir);
  }
  const clock = new ManualClock(GENESIS_TIME_MS);
  const group = (id: string): number => Number(id.slice(1)) < 2 ? 0 : 1;
  const partition: NetworkFilter = (from, to, m) =>
    m.t === 'VOTE' && group(from) !== group(to) ? 'drop' : 'deliver';
  const priorVotes = new Map<number, Vote>();
  await withCluster({ run: allBut(), journalHomes, filter: partition, clock }, async (c) => {
    await waitFor('both partition halves sign round-0 prevotes', () => c.running().every((n) =>
      c.log.vote(n.id, VOTE_TYPE.PREVOTE, 1n, 0) !== undefined), heightBudget(fx));
    for (const n of c.running()) {
      const vote = c.log.vote(n.id, VOTE_TYPE.PREVOTE, 1n, 0)!;
      priorVotes.set(n.i, vote);
      assert.equal(n.run.engine.state().lockedRound, -1, `${n.id} has no prevote quorum while partitioned`);
    }
  });

  await withCluster({ run: allBut(), journalHomes, clock }, async (c) => {
    await waitFor('every restart re-broadcasts its exact persisted round-0 prevote', () => c.running().every((n) => {
      const replay = c.log.vote(n.id, VOTE_TYPE.PREVOTE, 1n, 0);
      return replay !== undefined && equal(encodeVote(replay), encodeVote(priorVotes.get(n.i)!));
    }), heightBudget(fx));
    for (const n of c.running()) {
      const state = n.run.engine.state();
      assert.equal(state.round, 1);
      assert.equal(state.lockedRound, -1);
      assert.equal(state.signingPausedUntil, null);
    }
    await waitFor('the restarted validators decide a common block', () => c.running().every((n) =>
      n.run.blocks.length > 0 || n.run.engine.state().step === 'COMMIT'), heightBudget(fx));
    clock.advance(fx.config.commitMs);
    await waitFor('the common block is persisted by every restarted validator', () =>
      c.running().every((n) => n.run.blocks.length > 0), heightBudget(fx));
    sameChain(c, 1);
    assert.ok(c.running().every((n) => n.run.blocks[0]!.commit.round > 0));
  });
});

test('a restarted lockless minority supplies its missing prevote to live old-round peers', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const proposer = proposerIndex(fx, fx.vals1, 0);
  const late = allBut(proposer)[0]!;
  const live = allBut(late);
  const liveIds = live.map((i) => `v${i}`);
  const lateId = `v${late}`;
  const returnId = `${lateId}-return`;
  const clock = new ManualClock(GENESIS_TIME_MS);
  const journalHomes = new Map<number, string>();
  for (const i of allBut()) {
    const dir = await tmp('qc-engine-restart-mixed-');
    await FilePrivVal.addKeyFile(dir, fx.f.core.cons[i]!);
    journalHomes.set(i, dir);
  }

  let reconnected = false;
  const replayRoutes: { to: string; vote: Vote }[] = [];
  const filter: NetworkFilter = (from, to, m) => {
    if (m.t !== 'VOTE' || m.vote.height !== 1n || m.vote.round !== 0 || m.vote.type !== VOTE_TYPE.PREVOTE) return 'deliver';
    if (reconnected && from === returnId && liveIds.includes(to)) {
      replayRoutes.push({ to, vote: m.vote });
      return 'deliver';
    }
    if (from === lateId || to === lateId) return 'drop';
    if (liveIds.includes(from) && liveIds.includes(to)) {
      const receiver = liveIds.indexOf(to);
      const expectedSender = liveIds[(receiver + 1) % liveIds.length]!;
      return from === expectedSender ? 'deliver' : 'drop';
    }
    return 'deliver';
  };

  const rejoined = { sync: null as BlockSync | null, serving: [] as BlockSync[] };
  try {
    await withCluster({ run: allBut(), journalHomes, filter, clock }, async (c) => {
      const lateNode = c.nodes[late]!;
      await waitFor('the returning validator signs its round-0 prevote', () =>
        c.log.vote(lateId, VOTE_TYPE.PREVOTE, 1n, 0) !== undefined, heightBudget(fx));
      await waitFor('three live validators wait with only two round-0 prevotes', () =>
        c.running().filter((n) => live.includes(n.i)).every((n) => {
          const state = n.run.engine.state();
          return state.round === 0 && state.step === 'PREVOTE' && state.lockedRound === -1 &&
            state.votes.prevote.split('').filter((flag) => flag === 'x').length === 2;
        }), heightBudget(fx));
      const priorVote = c.log.vote(lateId, VOTE_TYPE.PREVOTE, 1n, 0);
      assert.ok(priorVote, 'the offline validator durably signed its round-0 prevote before shutdown');
      assert.ok(priorVote.blockId instanceof Uint8Array, 'its saved prevote names the common proposal');
      assert.equal(lateNode.run!.engine.state().lockedRound, -1);
      for (const n of c.running().filter((peer) => live.includes(peer.i))) {
        const sync = new BlockSync({ engine: n.run.engine, transport: n.transport, store: n.run.store, log: () => undefined });
        sync.start();
        rejoined.serving.push(sync);
      }

      c.net.setDown(lateId, true);
      await lateNode.run!.engine.stop();
      await lateNode.run!.privval.close();

      const base = c.net.join(returnId);
      const transport: Transport = {
        ...base,
        broadcast(message) {
          c.log.see(lateId, message);
          base.broadcast(message);
        },
      };
      const app = newApp(fx.f, fx.backend);
      await app.initChain();
      const mempool = new Mempool({ app, config: DEFAULT_MEMPOOL_CONFIG });
      const privval = await FilePrivVal.open(journalHomes.get(late)!, fx.backend);
      const store = new BlockStore(null);
      const metrics = new Metrics();
      const engine = new ConsensusEngine({
        chainId: fx.f.chainId,
        genesis: fx.f.genesis,
        app,
        mempool,
        privval,
        consensusJournalPath: join(journalHomes.get(late)!, 'consensus-journal.json'),
        transport,
        store,
        backend: fx.backend,
        config: fx.config,
        clock,
        metrics,
        genesisValidators: fx.genesisValidators,
      });
      const restarted: Running = { engine, app, mempool, privval, store, metrics, blocks: [], halts: [], evidence: [], steps: [] };
      engine.on('block', (entry) => restarted.blocks.push(entry));
      engine.on('halt', (halt) => restarted.halts.push(halt));
      engine.on('evidence', (evidence) => restarted.evidence.push(evidence));
      engine.on('step', (step) => restarted.steps.push(step));
      lateNode.transport = transport;
      lateNode.run = restarted;
      reconnected = true;
      await engine.start();
      rejoined.sync = new BlockSync({ engine, transport, store, log: () => undefined });
      rejoined.sync.start();

      await waitFor('the restarted validator broadcasts its exact saved prevote to every live peer', () =>
        liveIds.every((id) => replayRoutes.some((route) => route.to === id && equal(encodeVote(route.vote), encodeVote(priorVote)))),
      heightBudget(fx));
      assert.equal(engine.state().round, 1, 'the restarted signer resumes above its old round');
      assert.equal(engine.state().lockedRound, -1);
      assert.equal(engine.state().signingPausedUntil, null);

      await waitFor('the live peers decide the same old-round proposal', () =>
        c.running().filter((n) => live.includes(n.i)).every((n) =>
          n.run.blocks.length >= 1 || n.run.engine.state().step === 'COMMIT'), 2 * heightBudget(fx));
      clock.advance(fx.config.commitMs);
      await waitFor('the live peers persist the same old-round proposal', () =>
        c.running().filter((n) => live.includes(n.i)).every((n) => n.run.blocks.length >= 1), heightBudget(fx));
      const expectedId = idOf(c.nodes[live[0]!]!.run!.blocks[0]!);
      for (const i of live) {
        assert.equal(idOf(c.nodes[i]!.run!.blocks[0]!), expectedId);
        assert.equal(c.nodes[i]!.run!.blocks[0]!.commit.round, 0);
      }

      await waitFor('the restarted validator syncs the same committed height', () =>
        restarted.blocks.length >= 1 && rejoined.sync!.applied() >= 1, 4 * heightBudget(fx));
      sameChain(c, 1);
      assert.equal(idOf(restarted.blocks[0]!), expectedId);
      assert.ok(rejoined.sync.applied() >= 1);
    });
  } finally {
    await rejoined.sync?.stop();
    await Promise.all(rejoined.serving.map((sync) => sync.stop()));
  }
});

test('an unlocked signing floor resumes at the next round only with its intact journal', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const i = proposerIndex(fx, fx.vals1, 0);
  const dir = await tmp('qc-engine-restart-unlocked-');
  await FilePrivVal.addKeyFile(dir, fx.f.core.cons[i]!);
  const journalHomes = new Map([[i, dir]]);
  const options = { run: [i], journalHomes, clock: new ManualClock(GENESIS_TIME_MS) };
  await withCluster(options, async (c) => {
    const n = c.nodes[i]!;
    await waitFor('the round-0 prevote', () => c.log.vote(n.id, VOTE_TYPE.PREVOTE, 1n, 0) !== undefined, heightBudget(fx));
    assert.equal(n.run!.engine.state().lockedRound, -1);
  });
  await withCluster({
    ...options,
    beforeStart: async (c) => {
      Object.defineProperty(c.nodes[i]!.run!.privval, 'lastSignedMessage', { value: () => null });
    },
  }, async (c) => {
    const run = c.nodes[i]!.run!;
    assert.equal(run.engine.state().signingPausedUntil, 1n, 'a vote floor with no recoverable signed vote stays fenced');
    assert.equal(counted(run, 'restart_journal_unusable'), 1);
    assert.deepEqual(c.log.votesOf(`v${i}`), [], 'the fenced signer emits no old-height votes');
  });
  await withCluster(options, async (c) => {
    const state = c.nodes[i]!.run!.engine.state();
    assert.equal(state.round, 1);
    assert.equal(state.lockedRound, -1);
    assert.equal(state.signingPausedUntil, null);
  });
  await writeFile(join(dir, 'consensus-journal.json'), '{');
  await withCluster(options, async (c) => {
    const run = c.nodes[i]!.run!;
    assert.equal(run.engine.state().signingPausedUntil, 1n);
    assert.equal(counted(run, 'restart_journal_unusable'), 1);
  });
});

test('observers halt and relay both certificates for a verified conflict', async () => {
  const fx = await getEngineFx();
  // Isolate the engine's certificate handling from the signature algorithms, which have separate tests.
  const checkedSignature = 1;
  const backend: CryptoBackend = { ...fx.backend, verify: async (_algo, _pk, _msg, _ctx, signature) => signature[0] === checkedSignature };
  const net = new InMemoryNetwork();
  const makeObserver = async (id: string) => {
    const app = newApp(fx.f, backend);
    const { validators } = await app.initChain();
    const store = new BlockStore(null);
    const engine = new ConsensusEngine({
      chainId: fx.f.chainId,
      genesis: fx.f.genesis,
      app,
      mempool: new Mempool({ app, config: DEFAULT_MEMPOOL_CONFIG }),
      privval: null,
      transport: net.join(id),
      store,
      backend,
      config: fx.config,
      clock: new ManualClock(GENESIS_TIME_MS),
      genesisValidators: validators,
    });
    const halts: EngineHalt[] = [];
    engine.on('halt', (halt) => halts.push(halt));
    return { engine, store, halts };
  };
  const { engine, store, halts } = await makeObserver('observer');
  const receiving = await makeObserver('receiving-observer');
  const proposer = fx.vals1.proposer().address;
  const canonical = heightOneBlock(fx, { proposer });
  const competing = heightOneBlock(fx, { proposer, txs: [fx.f.tx.aliceSeq0] });
  const commitFor = (block: Block, signatureByte: number): Commit => ({
    height: block.header.height,
    round: 0,
    blockId: headerHash(block.header),
    signatures: fx.vals1.validators.map((validator) => ({
      flag: BLOCK_ID_FLAG.COMMIT,
      validatorAddress: validator.address,
      timestampMs: block.header.timeMs + 1n,
      signature: filled(CONS_SIG_BYTES, signatureByte),
    })),
  });
  const committed = commitFor(canonical, checkedSignature);
  const contested = commitFor(competing, checkedSignature);
  try {
    await engine.start();
    await receiving.engine.start();
    assert.equal(await engine.applySyncedBlock(canonical, committed), 'APPLIED');
    assert.equal(await engine.applySyncedBlock(canonical, committed), 'IGNORED');
    assert.deepEqual(await engine.applySyncedBlock(competing, commitFor(competing, 0)), { rejected: 'commit: signature at index 0' });
    assert.equal(halts.at(0), undefined);
    assert.equal(await engine.applySyncedBlock(competing, contested), 'CONFLICT');
    assert.equal(store.height(), 1n);
    await waitFor('the receiving observer authenticates the relay', () => receiving.halts.length > 0, heightBudget(fx));
    assert.equal(receiving.store.height(), 0n);
    for (const reports of [halts, receiving.halts]) {
      assert.equal(reports.length, 1);
      assert.equal(reports[0]!.reason, 'CONFLICT');
      const error = reports[0]!.error;
      assert.ok(error instanceof ConflictingCommitError);
      assert.deepEqual(error.proof, {
        height: 1n,
        local: { header: canonical.header, commit: committed },
        competing: { header: competing.header, commit: contested },
      });
    }
  } finally {
    await engine.stop();
    await receiving.engine.stop();
    net.close();
  }
});

const makeLiveConflictFixture = async () => {
  const fx = await getEngineFx();
  const checkedSignature = 1;
  let failuresRemaining = 0;
  const backend: CryptoBackend = {
    ...fx.backend,
    verify: async (algo, _pk, _msg, _ctx, signature) => {
      if (failuresRemaining > 0) {
        failuresRemaining--;
        throw new CryptoBackendError('openssl', algo, new Error('temporary verifier outage'));
      }
      return signature[0] === checkedSignature;
    },
  };
  const net = new InMemoryNetwork();
  const clock = new ManualClock(GENESIS_TIME_MS);
  const app = newApp(fx.f, backend);
  const { validators } = await app.initChain();
  const store = new BlockStore(null);
  const engine = new ConsensusEngine({
    chainId: fx.f.chainId,
    genesis: fx.f.genesis,
    app,
    mempool: new Mempool({ app, config: DEFAULT_MEMPOOL_CONFIG }),
    privval: null,
    transport: net.join('observer'),
    store,
    backend,
    config: fx.config,
    clock,
    genesisValidators: validators,
  });
  const halts: EngineHalt[] = [];
  engine.on('halt', (halt) => halts.push(halt));
  const source = net.join('source');
  const roundZeroBlock = heightOneBlock(fx, { proposer: fx.vals1.advance(0).proposer().address });
  const roundOneBlock = heightOneBlock(fx, { proposer: fx.vals1.advance(1).proposer().address });
  const proposal = (round: number, block: Block, polRound = -1): P2PMessage => ({
    t: 'PROPOSAL',
    proposal: {
      height: 1n, round, polRound, blockId: headerHash(block.header),
      timestampMs: block.header.timeMs + 1n, signature: filled(CONS_SIG_BYTES, checkedSignature),
    },
    block: encodeBlock(block),
  });
  const sendVote = (type: VoteType, round: number, block: Block, validatorIndex: number): void => {
    const validator = fx.vals1.validators[validatorIndex]!;
    source.send('observer', {
      t: 'VOTE',
      vote: {
        type, height: 1n, round, blockId: headerHash(block.header),
        timestampMs: block.header.timeMs + 1n, validatorAddress: validator.address, validatorIndex,
        signature: filled(CONS_SIG_BYTES, checkedSignature),
      },
    });
  };
  const sendVotes = (type: VoteType, round: number, block: Block, count = 3): void => {
    for (let i = 0; i < count; i++) sendVote(type, round, block, i);
  };
  return {
    fx, backend, net, clock, store, engine, halts, source, roundZeroBlock, roundOneBlock,
    proposal, sendVote, sendVotes,
    failVerifications(count: number) { failuresRemaining = count; },
    async start() { await engine.start(); },
    async stop() { await engine.stop(); net.close(); },
  };
};

test('live consensus halts on competing verified certificates after timeout and delayed proposal body', async () => {
  const f = await makeLiveConflictFixture();
  try {
    await f.start();
    // Both quorum certificates exist before either proposal gives the engine a block body.
    f.sendVotes(VOTE_TYPE.PRECOMMIT, 0, f.roundZeroBlock);
    f.sendVotes(VOTE_TYPE.PRECOMMIT, 1, f.roundOneBlock);
    f.sendVotes(VOTE_TYPE.PREVOTE, 1, f.roundOneBlock);
    await settle();
    f.source.send('observer', f.proposal(0, f.roundZeroBlock));
    await waitFor('round 0 decision', () => f.engine.state().step === 'COMMIT' || f.halts.length > 0, heightBudget(f.fx));
    assert.equal(f.halts.length, 0);

    // Let the commit timeout expire while the competing certificate's body is still unavailable.
    f.clock.advance(f.fx.config.commitMs);
    await settle();
    assert.equal(f.store.height(), 0n, 'a strict competing quorum without its block body keeps the height pending');
    assert.equal(f.halts.length, 0);

    // The second valid proposal arrives after the timeout in round 2, reusing the round-1 block header.
    f.source.send('observer', f.proposal(2, f.roundOneBlock, 1));
    await settle();
    f.clock.advance(1000);
    await waitFor('live conflicting-certificate halt', () => f.halts.length > 0, heightBudget(f.fx));
    assert.equal(f.store.height(), 0n, 'a pending conflict is halted before either block is committed');
    assert.equal(f.halts.length, 1);
    assert.equal(f.halts[0]!.reason, 'CONFLICT');
    const error = f.halts[0]!.error;
    assert.ok(error instanceof ConflictingCommitError);
    assert.equal(error.proof.height, 1n);
    assert.deepEqual(error.proof.local.header, f.roundZeroBlock.header);
    assert.equal(error.proof.local.commit.round, 0);
    assert.deepEqual(error.proof.competing.header, f.roundOneBlock.header);
    assert.equal(error.proof.competing.commit.round, 1);
    assert.equal((await verifyCommit(f.backend, f.fx.f.chainId, f.fx.vals1, headerHash(f.roundZeroBlock.header), 1n, error.proof.local.commit)).ok, true);
    assert.equal((await verifyCommit(f.backend, f.fx.f.chainId, f.fx.vals1, headerHash(f.roundOneBlock.header), 1n, error.proof.competing.commit)).ok, true);
  } finally {
    await f.stop();
  }
});

test('live consensus does not halt when a later round certifies the decided block again', async () => {
  const f = await makeLiveConflictFixture();
  try {
    await f.start();
    f.source.send('observer', f.proposal(0, f.roundZeroBlock));
    f.sendVotes(VOTE_TYPE.PRECOMMIT, 0, f.roundZeroBlock);
    await waitFor('round 0 decision', () => f.engine.state().step === 'COMMIT', heightBudget(f.fx));
    f.sendVotes(VOTE_TYPE.PRECOMMIT, 1, f.roundZeroBlock);
    await settle();
    f.clock.advance(f.fx.config.commitMs);
    await waitFor('same-block later-round commit', () => f.store.height() === 1n || f.halts.length > 0, heightBudget(f.fx));
    assert.equal(f.halts.length, 0);
    assert.equal(f.store.height(), 1n);
  } finally {
    await f.stop();
  }
});

test('live conflict verification retries a transient verifier failure before commit', async () => {
  const f = await makeLiveConflictFixture();
  try {
    await f.start();
    f.sendVotes(VOTE_TYPE.PRECOMMIT, 0, f.roundZeroBlock);
    f.sendVotes(VOTE_TYPE.PRECOMMIT, 1, f.roundOneBlock);
    f.sendVotes(VOTE_TYPE.PREVOTE, 1, f.roundOneBlock);
    await settle();
    f.source.send('observer', f.proposal(0, f.roundZeroBlock));
    await waitFor('round 0 decision', () => f.engine.state().step === 'COMMIT', heightBudget(f.fx));
    f.source.send('observer', f.proposal(2, f.roundOneBlock, 1));
    await settle();

    f.failVerifications(1);
    f.clock.advance(f.fx.config.commitMs);
    await settle();
    assert.equal(f.store.height(), 0n, 'an inconclusive certificate check cannot commit the block');
    assert.equal(f.halts.length, 0, 'one transient verifier failure is retried instead of permanently halting');

    f.clock.advance(1000);
    await waitFor('retry verifies the competing pair and halts', () => f.halts.length > 0, heightBudget(f.fx));
    assert.equal(f.halts.length, 1);
    assert.equal(f.halts[0]!.reason, 'CONFLICT');
    assert.equal(f.store.height(), 0n);
  } finally {
    await f.stop();
  }
});

test('live consensus checks a known competing body before an all-signatures commit', async () => {
  const f = await makeLiveConflictFixture();
  try {
    await f.start();
    f.sendVotes(VOTE_TYPE.PRECOMMIT, 0, f.roundZeroBlock);
    f.sendVotes(VOTE_TYPE.PRECOMMIT, 1, f.roundOneBlock);
    f.sendVotes(VOTE_TYPE.PREVOTE, 1, f.roundOneBlock);
    await settle();
    f.source.send('observer', f.proposal(0, f.roundZeroBlock));
    await waitFor('round 0 decision', () => f.engine.state().step === 'COMMIT', heightBudget(f.fx));
    f.source.send('observer', f.proposal(2, f.roundOneBlock, 1));
    await settle();
    assert.equal(f.halts.length, 0);

    // The fourth local signature reaches the early commit boundary; no clock advance is needed.
    f.sendVote(VOTE_TYPE.PRECOMMIT, 0, f.roundZeroBlock, 3);
    await waitFor('all-signatures conflict check', () => f.halts.length > 0, heightBudget(f.fx));
    assert.equal(f.halts.length, 1);
    assert.equal(f.halts[0]!.reason, 'CONFLICT');
    assert.equal(f.store.height(), 0n);
  } finally {
    await f.stop();
  }
});

test('one validator down still commits', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  // Not the first proposer of height 1 or 2, so the test needs no round change.
  const p1 = proposerIndex(fx, fx.vals1, 0);
  const p2 = proposerIndex(fx, fx.vals1.advance(1), 0);
  const down = [0, 1, 2, 3].find((i) => i !== p1 && i !== p2)!;
  await withCluster({ run: allBut(down), down: [down] }, async (c) => {
    await waitFor('2 blocks on the three running nodes', () => c.running().every((n) => n.run.blocks.length >= 2), 2 * heightBudget(fx));
    sameChain(c, 2);
    const downAt = fx.vals1.indexOf(c.nodes[down]!.address);
    for (const n of c.running()) {
      for (const s of n.run.blocks.slice(0, 2)) {
        assert.equal(commitSigs(s.commit).length, 3);
        assert.equal(s.commit.signatures[downAt]!.flag, BLOCK_ID_FLAG.ABSENT, 'the down validator did not sign');
        assert.equal((await verifyCommit(fx.backend, fx.f.chainId, s.validators, headerHash(s.block.header), s.block.header.height, s.commit)).ok, true);
      }
    }
  });
});

test('two validators down makes no progress', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  // The proposer of round 0 runs, so a block is proposed and prevoted; half the power cannot go further.
  const p = proposerIndex(fx, fx.vals1, 0);
  const other = allBut(p)[0]!;
  const down = allBut(p, other);
  const clock = new ManualClock(GENESIS_TIME_MS);
  await withCluster({ run: [p, other], down, clock }, async (c) => {
    await waitFor('both prevote the proposal', () => c.running().every((n) => countChar(n.run.engine.state().votes.prevote, 'x') === 2), heightBudget(fx));
    // Let both signatures arrive before testing that time alone cannot create a quorum.
    clock.advance(fx.config.proposeMs + 2 * (fx.config.prevoteMs + fx.config.precommitMs));
    await settle();
    for (const n of c.running()) {
      assert.equal(c.log.vote(n.id, VOTE_TYPE.PRECOMMIT, 1n, 0), undefined);
      const st = n.run.engine.state();
      assert.equal(st.height, 1n);
      assert.equal(st.round, 0, 'no 2/3 of anything: no timeout starts, no round change');
      assert.equal(st.step, 'PREVOTE');
      assert.equal(st.votes.precommit, '____');
      assert.equal(n.run.blocks.length, 0);
      assert.equal(n.run.store.height(), 0n);
    }
  });
});

test('AT-6 no prevote for a block that was not received', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const p = proposerIndex(fx, fx.vals1, 0);
  const x = allBut(p)[0]!;
  const clock = new ManualClock(GENESIS_TIME_MS);
  // Let the missing-proposal timeout run before the missing node's precommit-wait timer.
  const config = { precommitMs: fx.config.proposeMs + 1 };
  const filter: NetworkFilter = (_from, to, m) => (m.t === 'PROPOSAL' && m.proposal.height === 1n && to === `v${x}` ? 'drop' : 'deliver');
  await withCluster({ run: [0, 1, 2, 3], clock, config, filter }, async (c) => {
    const missing = c.nodes[x]!.run!;
    await waitFor('the received block reaches a round-0 quorum before time advances', () =>
      c.running().every((n) => n.i === x || n.run.engine.state().step === 'COMMIT') &&
      countChar(missing.engine.state().votes.precommit, 'x') === 3, heightBudget(fx));
    assert.equal(missing.engine.state().step, 'PROPOSE');
    assert.equal(c.log.vote(`v${x}`, VOTE_TYPE.PREVOTE, 1n, 0), undefined);
    clock.advance(fx.config.proposeMs);
    await waitFor('the others commit height 1', () => c.running().every((n) => n.i === x || n.run.blocks.length >= 1), heightBudget(fx));
    await waitFor(`v${x} prevotes at height 1`, () => c.log.vote(`v${x}`, VOTE_TYPE.PREVOTE, 1n, 0) !== undefined, heightBudget(fx));
    const block1 = c.nodes[p]!.run!.blocks[0]!;
    for (const n of c.running()) {
      if (n.i === x) continue;
      assert.equal(hex(c.log.vote(n.id, VOTE_TYPE.PREVOTE, 1n, 0)!.blockId!), idOf(block1), `${n.id} prevoted the block it received`);
    }
    for (const v of c.log.votesOf(`v${x}`).filter((v) => v.height === 1n && v.type === VOTE_TYPE.PREVOTE)) {
      assert.equal(v.blockId, null, `v${x} never prevotes a block it does not hold (round ${v.round})`);
    }
    assert.equal(missing.blocks.length, 0, 'without the block it cannot commit it either');
  });
});

/**
 * Height 1 with a byzantine round-0 proposer that sends `block`; the three others are honest. `failsValidateBlock`
 * says which half of I9 rejects it: validateBlock (counted as blocks_invalid) or processProposal.
 */
const byzantineProposalRun = async (fx: EngineFx, block: (proposer: Bytes) => Block, failsValidateBlock: boolean): Promise<void> => {
  const p = proposerIndex(fx, fx.vals1, 0);
  const nextProposer = proposerIndex(fx, fx.vals1, 1);
  assert.notEqual(nextProposer, p, 'round 1 has an honest proposer available to recover from the invalid block');
  const pKeys = fx.f.core.cons[p]!;
  const bad = block(validatorAddress(consKeyOf(pKeys)));
  const msg = await signedProposal(fx, pKeys, bad, 0);
  const clock = new ManualClock(GENESIS_TIME_MS);
  await withCluster({ run: allBut(p), clock }, async (c) => {
    c.nodes[p]!.transport.broadcast(msg);
    await waitFor('the honest nodes nil-prevote the invalid round-0 proposal', () => c.running().every((n) =>
      c.log.vote(n.id, VOTE_TYPE.PREVOTE, 1n, 0)?.blockId === null), heightBudget(fx));
    if (failsValidateBlock) {
      await waitFor('validateBlock rejects the invalid app hash', () => c.running().every((n) =>
        counted(n.run, 'blocks_invalid') > 0), heightBudget(fx));
    }
    await waitFor('every node observes the nil precommit quorum', () => c.running().every((n) =>
      countChar(n.run.engine.state().votes.precommit, 'n') === c.running().length), heightBudget(fx));
    // Let each engine arm its round-0 precommit timer before advancing controlled time.
    await settle();
    clock.advance(fx.config.precommitMs);
    await waitFor('the honest nodes enter round 1', () => c.running().every((n) => n.run.engine.state().round === 1), heightBudget(fx));
    await waitFor('the honest nodes decide the later valid proposal', () => c.running().every((n) => n.run.engine.state().step === 'COMMIT'), heightBudget(fx));
    clock.advance(fx.config.commitMs);
    await waitFor('the honest nodes commit height 1', () => c.running().every((n) => n.run.blocks.length >= 1), heightBudget(fx));
    sameChain(c, 1);
    for (const n of c.running()) {
      const v = c.log.vote(n.id, VOTE_TYPE.PREVOTE, 1n, 0);
      assert.ok(v !== undefined, `${n.id} prevoted in round 0`);
      assert.equal(v.blockId, null, `${n.id} prevotes nil on the invalid block`);
      const s = n.run.blocks[0]!;
      assert.notEqual(idOf(s), idOf(bad));
      assert.ok(s.commit.round >= 1, 'committed in a later round');
      assert.equal(counted(n.run, 'blocks_invalid') > 0, failsValidateBlock, `${n.id}: rejected by ${failsValidateBlock ? 'validateBlock' : 'processProposal'}`);
    }
  });
};

test('AT-6 invalid block gets nil prevotes', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  // Structurally sound (the data hash matches) but the transaction does not decode: processProposal REJECTs (I9).
  await byzantineProposalRun(fx, (proposer) => heightOneBlock(fx, { proposer, txs: [filled(200, 0x5a)] }), false);
});

test('double vote produces evidence that slashes in a later block', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const p1 = proposerIndex(fx, fx.vals1, 0);
  const p2 = proposerIndex(fx, fx.vals1.advance(1), 0);
  // The offender must not be the proposer at the first height eligible to include the evidence.
  const p3 = proposerIndex(fx, fx.vals1.advance(2), 0);
  const byz = allBut(p1, p2, p3)[0]!;
  const clock = new ManualClock(GENESIS_TIME_MS);
  const keys = fx.f.core.cons[byz]!;
  const address = validatorAddress(consKeyOf(keys));
  const vals2 = fx.vals1.advance(1);
  // H2 is the first post-genesis voting time. H3 is the first block allowed to include the conflict.
  const base = { type: VOTE_TYPE.PREVOTE, height: 2n, round: 0, timestampMs: BigInt(clock.now() + fx.config.commitMs), validatorAddress: address, validatorIndex: vals2.indexOf(address) };
  const [nilVote, blockVote] = await Promise.all([
    signedVote(fx, keys, { ...base, blockId: null }),
    signedVote(fx, keys, { ...base, blockId: filled(32, 0xd5) }),
  ]);
  await withCluster({ run: allBut(byz), clock }, async (c) => {
    const deadline = Date.now() + heightBudget(fx);
    await commitWithThree(c, clock, 1n, deadline);
    await waitFor('every engine at height 2', () => c.running().every((n) => n.run.engine.state().height >= 2n), deadline - Date.now());
    for (const n of c.running()) assert.equal(n.run.engine.state().height, 2n);
    c.nodes[byz]!.transport.broadcast({ t: 'VOTE', vote: nilVote });
    c.nodes[byz]!.transport.broadcast({ t: 'VOTE', vote: blockVote });
    const evidenceDeadline = Date.now() + 4 * heightBudget(fx);
    await settle(); // Deliver both votes before allowing H2 to close.
    await commitWithThree(c, clock, 2n, evidenceDeadline);
    await commitWithThree(c, clock, 3n, evidenceDeadline);
    for (const n of c.running()) {
      assert.ok(n.run.evidence.length >= 1, `${n.id} emitted the evidence`);
      assert.equal(n.run.blocks[1]!.block.evidence.length, 0);
      const s = n.run.blocks[2]!;
      assert.equal(s.block.evidence.length, 1, 'the next block contains the evidence exactly once');
      const ev = s.block.evidence[0]!;
      assert.equal(hex(ev.voteA.validatorAddress), hex(address));
      assert.equal(ev.voteA.height, 2n);
      assert.equal(ev.voteA.blockId, null, 'canonical order: the nil vote first');
      assert.deepEqual(encodeVote(ev.voteA), encodeVote(nilVote));
      assert.deepEqual(encodeVote(ev.voteB), encodeVote(blockVote));
      assert.equal(ev.timestampMs, n.run.blocks[1]!.block.header.timeMs, 'the time of the block at the evidence height');
      const kinds = s.events.filter((e) => e.data.address === hex(address)).map((e) => e.kind);
      assert.ok(kinds.includes('SLASHED') && kinds.includes('TOMBSTONED'), `slashed in block ${s.block.header.height}: ${kinds.join(',')}`);
    }
  });
});

test('empty blocks are not produced without txs until the interval', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const interval = 12 * fx.signMs;
  const config = { createEmptyBlocks: false, emptyBlockIntervalMs: interval, commitMs: 1 };
  // Start after genesis so height 2 is immediately due; control real consensus commits with a manual clock.
  const clock = new ManualClock(GENESIS_TIME_MS + 2 * interval);
  await withCluster({ run: [0, 1, 2, 3], config, clock }, async (c) => {
    const commitHeight = async (height: bigint): Promise<void> => {
      await waitFor(`height ${height} reaches commit`, () => c.running().every(({ run }) => {
        const state = run.engine.state();
        return run.blocks.length >= Number(height) || (state.height === height && state.step === 'COMMIT');
      }), heightBudget(fx));
      clock.advance(config.commitMs);
      await waitFor(`height ${height} is persisted`, () => c.running().every((n) => n.run.blocks.length >= Number(height)), heightBudget(fx));
    };
    await commitHeight(1n);
    await commitHeight(2n);
    sameChain(c, 2);
    const t2 = Number(c.nodes[0]!.run!.blocks[1]!.block.header.timeMs);
    const quietUntil = t2 + interval;
    await waitFor('the engine is idle at height 3', () => c.running().every((n) =>
      n.run.engine.state().height === 3n && n.run.engine.state().step === 'NEW_HEIGHT'), heightBudget(fx));
    assert.ok(clock.now() < quietUntil, 'block 2 is before the empty-block interval');
    clock.advance(quietUntil - clock.now() - 1);
    await settle();
    for (const n of c.running()) {
      assert.equal(n.run.blocks.length, 2, `${n.id}: no block just before the interval`);
      assert.equal(n.run.engine.state().step, 'NEW_HEIGHT');
    }
    // The idle timer wakes one millisecond after the configured boundary.
    clock.advance(2);
    await commitHeight(3n);
    const proposed = [0, 1, 2, 3].map((i) => c.log.proposal(`v${i}`, 3n, 0)).find((p) => p !== undefined)!;
    assert.ok(Number(proposed.timestampMs) >= quietUntil, 'proposed only once the interval had passed');
    sameChain(c, 3);
    const s3 = c.nodes[0]!.run!.blocks[2]!;
    assert.equal(s3.block.txs.length, 0);
  });
});

test('a block that changes state is followed by a proof block without waiting for txs', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  await withCluster({ run: [0, 1, 2, 3], config: { createEmptyBlocks: false, emptyBlockIntervalMs: 600_000 } }, async (c) => {
    await waitFor('blocks 1 and 2', () => c.running().every((n) => n.run.blocks.length >= 2), 2 * heightBudget(fx));
    await waitFor('idle at height 3', () => c.running().every((n) => n.run.engine.state().height === 3n), heightBudget(fx));
    await sleep(fx.config.commitMs);
    for (const n of c.running()) assert.equal(n.run.blocks.length, 2, 'nothing to do without transactions');
    for (const n of c.running()) assert.equal((await n.run.mempool.add(fx.f.tx.aliceSeq0)).code, 'OK');
    await waitFor('the transaction block and its proof block', () => c.running().every((n) => n.run.blocks.length >= 4), 2 * heightBudget(fx));
    sameChain(c, 4);
    const [, , b3, b4] = c.nodes[0]!.run!.blocks;
    assert.equal(b3!.block.txs.length, 1);
    assert.equal(b4!.block.txs.length, 0, 'the proof block carries no transactions');
    assert.notEqual(hex(b4!.block.header.appHash), hex(b3!.block.header.appHash), 'block 4 shows the AppHash after block 3');
    await sleep(fx.config.proposeMs + fx.config.commitMs);
    for (const n of c.running()) assert.equal(n.run.blocks.length, 4, `${n.id}: the proof block changed nothing, so nothing follows`);
  });
});

test('block with wrong appHash gets nil prevotes from honest nodes', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  await byzantineProposalRun(fx, (proposer) => heightOneBlock(fx, { proposer, appHash: fx.genesisAppHash.map((b) => b ^ 0xff) }), true);
});

test('BlockSync accepts a valid response from a peer whose request timed out after rotation', async () => {
  const fx = await getEngineFx();
  const clock = new ManualClock(GENESIS_TIME_MS);
  const net = new InMemoryNetwork({ clock });
  const sourceA = net.join('a');
  const sourceB = net.join('b');
  const unsolicited = net.join('c');
  const transport = net.join('sync');
  const block = heightOneBlock(fx, { proposer: fx.vals1.proposer().address });
  const blockId = headerHash(block.header);
  const votes = new VoteSet(1n, 0, VOTE_TYPE.PRECOMMIT, fx.vals1);
  for (const keys of fx.f.core.cons) {
    const address = validatorAddress(consKeyOf(keys));
    votes.add(await signedVote(fx, keys, {
      type: VOTE_TYPE.PRECOMMIT,
      height: 1n,
      round: 0,
      validatorAddress: address,
      validatorIndex: fx.vals1.indexOf(address),
      blockId,
      timestampMs: block.header.timeMs + 1n,
    }));
  }
  const commit = votes.toCommit();
  assert.equal((await verifyCommit(fx.backend, fx.f.chainId, fx.vals1, blockId, 1n, commit)).ok, true,
    'the delayed response fixture has a real >2/3 certificate');
  const requested: string[] = [];
  let receivedResponse = 0;
  let applyCalls = 0;
  const state = { height: 1n };
  transport.onMessage((_peer, m) => { if (m.t === 'BLOCK_RESPONSE') receivedResponse++; });
  sourceA.onMessage((peer, m) => {
    if (peer === 'sync' && m.t === 'BLOCK_REQUEST' && m.height === 1n) requested.push('a');
  });
  sourceB.onMessage((peer, m) => {
    if (peer === 'sync' && m.t === 'BLOCK_REQUEST' && m.height === 1n) requested.push('b');
  });
  const sync = new BlockSync({
    engine: {
      state: () => ({ height: state.height } as ReturnType<ConsensusEngine['state']>),
      applySyncedBlock: async (receivedBlock, receivedCommit) => {
        applyCalls++;
        assert.equal(receivedBlock.header.height, 1n);
        const verified = await verifyCommit(fx.backend, fx.f.chainId, fx.vals1, headerHash(receivedBlock.header), 1n, receivedCommit);
        assert.equal(verified.ok, true, 'late response carries a valid >2/3 signed commit');
        state.height = 2n;
        return 'APPLIED';
      },
    },
    transport,
    store: new BlockStore(null),
    clock,
    log: () => undefined,
  });
  try {
    sync.start();
    sourceA.send('sync', { t: 'STATUS', height: 3n, round: 0, step: 0 });
    sourceB.send('sync', { t: 'STATUS', height: 3n, round: 0, step: 0 });
    await settle();
    assert.deepEqual(requested, ['a'], 'the first peer is asked for the current height');

    unsolicited.send('sync', { t: 'BLOCK_RESPONSE', block: encodeBlock(block), commit: encodeCommit(commit) });
    await settle();
    assert.equal(applyCalls, 0, 'a response from a peer that was never asked does not reach validation');
    assert.ok(transport.peers().includes('c'), 'an unsolicited but well-formed response does not disconnect its sender');

    clock.advance(5000);
    await settle();
    assert.deepEqual(requested, ['a', 'b'], 'timeout rotates the active request to the next peer');

    sourceA.send('sync', { t: 'BLOCK_RESPONSE', block: encodeBlock(block), commit: encodeCommit(commit) });
    await settle();
    assert.equal(receivedResponse, 2, 'both the unsolicited frame and delayed solicited frame reached the transport');
    assert.equal(applyCalls, 0, 'the late answer waits while the newer peer still has an active request');
    assert.deepEqual(requested, ['a', 'b'], 'retaining the late answer does not cancel peer b');
    clock.advance(5000);
    await settle();
    assert.deepEqual(requested, ['a', 'b'], 'the timed-out live request promotes the retained answer instead of starting another request');
    await waitFor('the late certified block to apply', () => sync.applied() === 1, 15_000);
    assert.equal(sync.applied(), 1, 'the still-current, previously solicited response is applied');
    assert.equal(state.height, 2n);
  } finally {
    await sync.stop();
    net.close();
  }
});

test('BlockSync keeps the live peer request when buffering a late invalid answer', async () => {
  const fx = await getEngineFx();
  const clock = new ManualClock(GENESIS_TIME_MS);
  const net = new InMemoryNetwork({ clock });
  const sourceA = net.join('a');
  const sourceB = net.join('b');
  const transport = net.join('sync');
  const block = heightOneBlock(fx, { proposer: fx.vals1.proposer().address });
  const blockId = headerHash(block.header);
  const votes = new VoteSet(1n, 0, VOTE_TYPE.PRECOMMIT, fx.vals1);
  for (const keys of fx.f.core.cons) {
    const address = validatorAddress(consKeyOf(keys));
    votes.add(await signedVote(fx, keys, {
      type: VOTE_TYPE.PRECOMMIT,
      height: 1n,
      round: 0,
      validatorAddress: address,
      validatorIndex: fx.vals1.indexOf(address),
      blockId,
      timestampMs: block.header.timeMs + 1n,
    }));
  }
  const commit = votes.toCommit();
  const invalidLateBlock: Block = { ...block, txs: [filled(1, 0x5a)] };
  const requested: string[] = [];
  const state = { height: 1n };
  let applyCalls = 0;
  sourceA.onMessage((peer, m) => {
    if (peer === 'sync' && m.t === 'BLOCK_REQUEST' && m.height === 1n) requested.push('a');
  });
  sourceB.onMessage((peer, m) => {
    if (peer === 'sync' && m.t === 'BLOCK_REQUEST' && m.height === 1n) requested.push('b');
  });
  const sync = new BlockSync({
    engine: {
      state: () => ({ height: state.height } as ReturnType<ConsensusEngine['state']>),
      applySyncedBlock: async (receivedBlock, receivedCommit) => {
        applyCalls++;
        if (!equal(receivedBlock.header.dataHash, txRoot(receivedBlock.txs))) return { rejected: 'body does not match header' };
        assert.equal((await verifyCommit(fx.backend, fx.f.chainId, fx.vals1, headerHash(receivedBlock.header), 1n, receivedCommit)).ok, true);
        state.height = 2n;
        return 'APPLIED';
      },
    },
    transport,
    store: new BlockStore(null),
    clock,
    log: () => undefined,
  });
  try {
    sync.start();
    sourceA.send('sync', { t: 'STATUS', height: 3n, round: 0, step: 0 });
    sourceB.send('sync', { t: 'STATUS', height: 3n, round: 0, step: 0 });
    await settle();
    assert.deepEqual(requested, ['a']);
    clock.advance(5000);
    await settle();
    assert.deepEqual(requested, ['a', 'b']);

    sourceA.send('sync', { t: 'BLOCK_RESPONSE', block: encodeBlock(invalidLateBlock), commit: encodeCommit(commit) });
    await settle();
    assert.equal(applyCalls, 0, 'the retained late answer is buffered while B still owns the live request');
    assert.deepEqual(requested, ['a', 'b'], 'buffering A does not cancel B or start another request');

    sourceB.send('sync', { t: 'BLOCK_RESPONSE', block: encodeBlock(block), commit: encodeCommit(commit) });
    await waitFor('the live peer B answer to apply', () => sync.applied() === 1, 15_000);
    assert.equal(state.height, 2n);
    assert.equal(applyCalls, 1, 'the stale invalid fallback is dropped after the live answer advances height');
  } finally {
    await sync.stop();
    net.close();
  }
});

test('BlockSync spreads initial catch-up and tip-comparison requests around a full mesh', async () => {
  const ids = ['node-a', 'node-b', 'node-c', 'node-d'];
  const exercise = async (o: { height: bigint; storedHeight: bigint; peerHeight: bigint; advanceMs: number }): Promise<Map<string, string>> => {
    const clock = new ManualClock(0);
    const requested = new Map<string, string>();
    const syncs: BlockSync[] = [];
    for (const id of ids) {
      let receive: ((peer: string, message: P2PMessage, size: number) => void) | undefined;
      const peers = ids.filter((peer) => peer !== id).sort();
      const transport: Transport = {
        id,
        peers: () => peers,
        broadcast: () => undefined,
        send: (peer, message) => {
          if (message.t === 'BLOCK_REQUEST') requested.set(id, peer);
        },
        onMessage: (cb) => { receive = cb; },
        disconnect: () => undefined,
      };
      const sync = new BlockSync({
        engine: { state: () => ({ height: o.height } as ReturnType<ConsensusEngine['state']>), applySyncedBlock: async () => 'APPLIED' },
        transport,
        store: { height: () => o.storedHeight } as BlockStore,
        clock,
        log: () => undefined,
      });
      sync.start();
      for (const peer of peers) receive!(peer, { t: 'STATUS', height: o.peerHeight, round: 0, step: 0 }, 0);
      syncs.push(sync);
    }
    clock.advance(o.advanceMs);
    for (const sync of syncs) await sync.stop();
    return requested;
  };
  const successor = (id: string): string => {
    const sortedPeers = ids.filter((peer) => peer !== id).sort();
    return sortedPeers.find((peer) => peer > id) ?? sortedPeers[0]!;
  };

  const catchup = await exercise({ height: 1n, storedHeight: 0n, peerHeight: 2n, advanceMs: 3500 });
  const comparison = await exercise({ height: 2n, storedHeight: 1n, peerHeight: 2n, advanceMs: 30_000 });
  for (const id of ids) {
    assert.equal(catchup.get(id), successor(id), `${id} initially asks its cyclic successor for catch-up`);
    assert.equal(comparison.get(id), successor(id), `${id} initially asks its cyclic successor for tip comparison`);
  }
});

test('BlockSync still validates the exact active tip-comparison response at an older committed height', async () => {
  const fx = await getEngineFx();
  const clock = new ManualClock(GENESIS_TIME_MS);
  const net = new InMemoryNetwork({ clock });
  const source = net.join('z-source');
  const transport = net.join('sync');
  const block = heightOneBlock(fx, { proposer: fx.vals1.proposer().address });
  const blockId = headerHash(block.header);
  const votes = new VoteSet(1n, 0, VOTE_TYPE.PRECOMMIT, fx.vals1);
  for (const keys of fx.f.core.cons) {
    const address = validatorAddress(consKeyOf(keys));
    votes.add(await signedVote(fx, keys, {
      type: VOTE_TYPE.PRECOMMIT,
      height: 1n,
      round: 0,
      validatorAddress: address,
      validatorIndex: fx.vals1.indexOf(address),
      blockId,
      timestampMs: block.header.timeMs + 1n,
    }));
  }
  const commit = votes.toCommit();
  let comparisonHeight: bigint | null = null;
  let requestedHeight: bigint | null = null;
  source.onMessage((peer, m) => {
    if (peer === 'sync' && m.t === 'BLOCK_REQUEST') requestedHeight = m.height;
  });
  const sync = new BlockSync({
    engine: {
      state: () => ({ height: 2n } as ReturnType<ConsensusEngine['state']>),
      applySyncedBlock: async (receivedBlock, receivedCommit) => {
        comparisonHeight = receivedBlock.header.height;
        assert.equal((await verifyCommit(fx.backend, fx.f.chainId, fx.vals1, blockId, 1n, receivedCommit)).ok, true);
        return 'CONFLICT';
      },
    },
    transport,
    store: { height: () => 1n } as BlockStore,
    clock,
    log: () => undefined,
  });
  try {
    sync.start();
    source.send('sync', { t: 'STATUS', height: 2n, round: 0, step: 0 });
    await settle();
    clock.advance(30_000);
    await settle();
    assert.equal(requestedHeight, 1n, 'the peer is asked to compare the stored tip below engine height');
    source.send('sync', { t: 'BLOCK_RESPONSE', block: encodeBlock(block), commit: encodeCommit(commit) });
    await waitFor('the prior-height comparison block to reach validation', () => comparisonHeight === 1n, 15_000);
    assert.equal(comparisonHeight, 1n, 'the exact active comparison request is not filtered by current engine height');
    assert.equal(sync.applied(), 0, 'a conflicting comparison is not counted as a synced application');
  } finally {
    await sync.stop();
    net.close();
  }
});

/** Two engines on a manual clock (no timeout fires); the other two validators are driven by the test. */
const manualPair = (fx: EngineFx): { p: number; n: number; run: number[]; clock: ManualClock } => {
  const p = proposerIndex(fx, fx.vals1, 0);
  const [n, ...run] = allBut(p);
  return { p, n: n!, run, clock: new ManualClock(GENESIS_TIME_MS) };
};

test('proposal signed by a non-proposer is ignored', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const { p, n, run, clock } = manualPair(fx);
  const P = fx.f.core.cons[p]!;
  const N = fx.f.core.cons[n]!;
  const pAddr = validatorAddress(consKeyOf(P));
  const nAddr = validatorAddress(consKeyOf(N));
  const [ownBlock, wrongKey, good] = await Promise.all([
    signedProposal(fx, N, heightOneBlock(fx, { proposer: nAddr }), 0), // a validator that is not the proposer of round 0
    signedProposal(fx, N, heightOneBlock(fx, { proposer: pAddr }), 0), // the proposer's block, the wrong key
    signedProposal(fx, P, heightOneBlock(fx, { proposer: pAddr }), 0),
  ]);
  await withCluster({ run, clock }, async (c) => {
    c.nodes[n]!.transport.broadcast(ownBlock);
    c.nodes[n]!.transport.broadcast(wrongKey);
    await waitFor('both proposals rejected', () => c.running().every((x) => counted(x.run, 'proposals_ignored') >= 2), heightBudget(fx));
    for (const x of c.running()) {
      const st = x.run.engine.state();
      assert.equal(st.step, 'PROPOSE');
      assert.equal(st.votes.prevote, '____', 'no prevote on an ignored proposal');
    }
    c.nodes[p]!.transport.broadcast(good); // control: the same block from its proposer counts
    await waitFor('prevotes for the proposer block', () => c.running().every((x) => countChar(x.run.engine.state().votes.prevote, 'x') === 2), heightBudget(fx));
  });
});

test('vote with a forged signature is not counted', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const { p, n, run, clock } = manualPair(fx);
  const P = fx.f.core.cons[p]!;
  const N = fx.f.core.cons[n]!;
  const nAddr = validatorAddress(consKeyOf(N));
  const at = fx.vals1.indexOf(nAddr);
  const v: Omit<Vote, 'signature'> = { type: VOTE_TYPE.PREVOTE, height: 1n, round: 0, blockId: null, timestampMs: BigInt(GENESIS_TIME_MS) + 1n, validatorAddress: nAddr, validatorIndex: at };
  const [byOtherKey, otherMessage, genuine] = await Promise.all([
    consSign(fx.backend, P, voteSignBytes(fx.f.chainId, v), CTX.cons), // a valid signature, of another validator
    consSign(fx.backend, N, voteSignBytes(fx.f.chainId, { ...v, round: 1 }), CTX.cons), // N's signature over other bytes
    consSign(fx.backend, N, voteSignBytes(fx.f.chainId, v), CTX.cons),
  ]);
  const forged = [byOtherKey, otherMessage, filled(CONS_SIG_BYTES, 0x42)];
  await withCluster({ run, clock }, async (c) => {
    for (const signature of forged) c.nodes[n]!.transport.broadcast({ t: 'VOTE', vote: { ...v, signature } });
    await waitFor('three forged votes rejected', () => c.running().every((x) => counted(x.run, 'votes_ignored') >= 3), heightBudget(fx));
    for (const x of c.running()) assert.equal(x.run.engine.state().votes.prevote[at], '_', 'a forged vote is not counted');
    c.nodes[n]!.transport.broadcast({ t: 'VOTE', vote: { ...v, signature: genuine } }); // control
    await waitFor('the genuine vote counted', () => c.running().every((x) => x.run.engine.state().votes.prevote[at] === 'n'), heightBudget(fx));
    for (const x of c.running()) assert.equal(counted(x.run, 'votes_ignored'), 3);
  });
});

test('votes from non-validators or for another height are ignored', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const { n, run, clock } = manualPair(fx);
  const N = fx.f.core.cons[n]!;
  const nAddr = validatorAddress(consKeyOf(N));
  const at = fx.vals1.indexOf(nAddr);
  const outsider = fx.f.core.lightVals[1]!;
  const oAddr = validatorAddress(consKeyOf(outsider));
  assert.equal(fx.vals1.indexOf(oAddr), -1);
  const base = { type: VOTE_TYPE.PREVOTE, height: 1n, round: 0, blockId: null, timestampMs: BigInt(GENESIS_TIME_MS) + 1n };
  const [atIndex, outOfRange, otherHeight, genuine] = await Promise.all([
    signedVote(fx, outsider, { ...base, validatorAddress: oAddr, validatorIndex: at }), // a seat of the set, another address
    signedVote(fx, outsider, { ...base, validatorAddress: oAddr, validatorIndex: 4 }), // no such seat
    signedVote(fx, N, { ...base, height: 2n, validatorAddress: nAddr, validatorIndex: at }), // a validator, the wrong height
    signedVote(fx, N, { ...base, validatorAddress: nAddr, validatorIndex: at }),
  ]);
  await withCluster({ run, clock }, async (c) => {
    for (const vote of [atIndex, outOfRange, otherHeight, genuine]) c.nodes[n]!.transport.broadcast({ t: 'VOTE', vote });
    // Deliveries are FIFO per link and the engine handles them in order: once the control counts, the rest was handled.
    await waitFor('the genuine vote counted', () => c.running().every((x) => x.run.engine.state().votes.prevote[at] === 'n'), heightBudget(fx));
    for (const x of c.running()) {
      const st = x.run.engine.state();
      assert.equal(st.votes.prevote, [0, 1, 2, 3].map((i) => (i === at ? 'n' : '_')).join(''), 'only the genuine vote counts');
      assert.equal(st.height, 1n);
      assert.equal(counted(x.run, 'votes_ignored'), 2, 'the two non-validator votes were rejected');
    }
  });
});

/** Roles at height 1: the proposers of rounds 0 and 1, the validator that locks, and the one that misses the proposal. */
const lockRoles = (fx: EngineFx): { p0: number; p1: number; l: number; lValidatorIndex: number; v3: number } => {
  const p0 = proposerIndex(fx, fx.vals1, 0);
  const p1 = proposerIndex(fx, fx.vals1, 1);
  assert.notEqual(p0, p1);
  const [l, v3] = allBut(p0, p1);
  const lockNode = l!;
  const lValidatorIndex = fx.vals1.indexOf(validatorAddress(consKeyOf(fx.f.core.cons[lockNode]!)));
  return { p0, p1, l: lockNode, lValidatorIndex, v3: v3! };
};

/**
 * Round 0 of height 1: v3 never gets the proposal (it prevotes nil after the timeout), and L's prevote does not reach
 * the nodes in `hideLFrom`. L sees the polka and locks the round-0 block; round 0 ends without a decision.
 */
const lockFilter = (r: { l: number; lValidatorIndex: number; v3: number }, hideLFrom: number[]): NetworkFilter => (_from, to, m) => {
  if (m.t === 'PROPOSAL' && m.proposal.height === 1n && m.proposal.round === 0 && to === `v${r.v3}`) return 'drop';
  if (m.t === 'VOTE' && m.vote.type === VOTE_TYPE.PREVOTE && m.vote.height === 1n && m.vote.round === 0 && m.vote.validatorIndex === r.lValidatorIndex && hideLFrom.some((i) => to === `v${i}`)) {
    return 'drop';
  }
  return 'deliver';
};

test('BlockSync catches up a round-0 locked validator from the certified alternate-round H2 block', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const vals2 = fx.vals1.advance(1);
  const p0 = proposerIndex(fx, vals2, 0);
  const p1 = proposerIndex(fx, vals2, 1);
  const [l, v3] = allBut(p0, p1);
  const r = { p0, p1, l: l!, v3: v3!, lValidatorIndex: vals2.indexOf(validatorAddress(consKeyOf(fx.f.core.cons[l!]!))) };
  const targetId = `v${r.l}`;
  let phase: 'consensus' | 'isolated' | 'sync-only' = 'consensus';
  const filter: NetworkFilter = (_from, to, m) => {
    if (m.t === 'PROPOSAL' && m.proposal.height === 2n && m.proposal.round === 0 && to === `v${r.v3}`) return 'drop';
    if (m.t === 'VOTE' && m.vote.type === VOTE_TYPE.PREVOTE && m.vote.height === 2n && m.vote.round === 0 &&
        m.vote.validatorIndex === r.lValidatorIndex && (to === `v${r.p0}` || to === `v${r.p1}`)) return 'drop';
    if (phase === 'consensus' || (to !== targetId && _from !== targetId)) return 'deliver';
    if (phase === 'isolated') return 'drop';
    return m.t === 'STATUS' || m.t === 'BLOCK_REQUEST' || m.t === 'BLOCK_RESPONSE' ? 'deliver' : 'drop';
  };

  await withCluster({ run: [0, 1, 2, 3], config: { emptyBlockIntervalMs: 0 }, filter }, async (c) => {
    const syncs = c.running().map((n) => new BlockSync({ engine: n.run.engine, transport: n.transport, store: n.run.store }));
    try {
      for (const sync of syncs) sync.start();
      await waitFor('the target locks H2 round 0', () => {
        const state = c.nodes[r.l]!.run!.engine.state();
        return state.height === 2n && state.lockedRound === 0 &&
          c.log.vote(targetId, VOTE_TYPE.PRECOMMIT, 2n, 0)?.blockId instanceof Uint8Array;
      }, 2 * heightBudget(fx));

      phase = 'isolated';
      await waitFor('the other validators to commit H2 in round 1 and enter H3', () => c.running()
        .filter((n) => n.i !== r.l)
        .every((n) => n.run.blocks.length >= 2 && n.run.engine.state().height >= 3n), 3 * heightBudget(fx));
      const certified = c.nodes[r.p0]!.run!.blocks[1]!;
      assert.equal(certified.commit.round, 1, 'H2 is certified in an alternate round');
      assert.equal(c.nodes[r.l]!.run!.engine.state().lockedRound, 0, 'the isolated target retains its round-0 lock');
      assert.equal(c.nodes[r.l]!.run!.blocks.length, 1, 'the target is still one height behind');

      phase = 'sync-only';
      await waitFor('BlockSync to apply the certified H2 block despite the older local lock', () =>
        c.nodes[r.l]!.run!.blocks.length >= 2 && syncs[r.l]!.applied() >= 1, 3 * heightBudget(fx));
      const applied = c.nodes[r.l]!.run!.blocks[1]!;
      assert.equal(c.nodes[r.l]!.run!.engine.state().height, 3n);
      assert.equal(idOf(applied), idOf(certified), 'the target stores the same H2 candidate');
      assert.deepEqual(applied.commit, certified.commit, 'the target applies the exact alternate-round certificate');
      assert.ok((await verifyCommit(fx.backend, fx.f.chainId, applied.validators, headerHash(applied.block.header), 2n, applied.commit)).ok);
      for (const n of c.running()) assert.deepEqual(n.run.halts, [], `${n.id} remains live`);
    } finally {
      await Promise.all(syncs.map((sync) => sync.stop()));
    }
  });
});

test('certified catch-up reuses exact live precommit verification without weakening quorum or signatures', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const block = heightOneBlock(fx, { proposer: fx.vals1.proposer().address });
  const id = headerHash(block.header);
  const votes = new VoteSet(1n, 0, VOTE_TYPE.PRECOMMIT, fx.vals1);
  const verifier = new PrecommitVerifier();
  verifier.enterHeight(1n, fx.vals1.validators.length);
  for (let i = 0; i < fx.f.core.cons.length; i++) {
    const keys = fx.f.core.cons[i]!;
    const consKey = consKeyOf(keys);
    const vote = await signedVote(fx, keys, {
      type: VOTE_TYPE.PRECOMMIT, height: 1n, round: 0,
      validatorAddress: validatorAddress(consKey), validatorIndex: fx.vals1.indexOf(validatorAddress(consKey)),
      blockId: id, timestampMs: block.header.timeMs + 1n,
    });
    votes.add(vote);
    verifier.rememberVerified(vote, consKey, voteSignBytes(fx.f.chainId, vote), vote.signature);
  }
  const commit = votes.toCommit();
  let backendChecks = 0;
  const measuredBackend: CryptoBackend = {
    ...fx.backend,
    verify: async (algo, publicKey, message, context, signature) => {
      backendChecks++;
      return fx.backend.verify(algo, publicKey, message, context, signature);
    },
  };

  assert.equal((await verifyCommit(verifier.forHeight(measuredBackend, 1n), fx.f.chainId, fx.vals1, id, 1n, commit)).ok, true);
  assert.equal(backendChecks, 0, 'the live, fully verified QC-SUITE-1 receipts cover this exact certificate');

  const partial = {
    ...commit,
    signatures: commit.signatures.map((sig, i) => i < 2 ? sig : {
      flag: BLOCK_ID_FLAG.ABSENT,
      validatorAddress: new Uint8Array(20),
      timestampMs: 0n,
      signature: null,
    }),
  };
  assert.equal((await verifyCommit(verifier.forHeight(measuredBackend, 1n), fx.f.chainId, fx.vals1, id, 1n, partial)).ok, false,
    'cached receipts cannot make a certificate with only two of four validators pass quorum');

  const forged = {
    ...commit,
    signatures: commit.signatures.map((sig, i) => i === 0 && sig.signature !== null
      ? { ...sig, signature: sig.signature.map((byte, at) => at === 0 ? byte ^ 1 : byte) }
      : sig),
  };
  assert.equal((await verifyCommit(verifier.forHeight(measuredBackend, 1n), fx.f.chainId, fx.vals1, id, 1n, forged)).ok, false,
    'a changed signature misses the exact receipt and still undergoes cryptographic verification');
  assert.ok(backendChecks > 0);
});

test('locked validator does not prevote a different block without a newer POL', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const r = lockRoles(fx);
  await withCluster({ run: [0, 1, 2, 3], filter: lockFilter(r, [r.p0, r.p1]) }, async (c) => {
    await waitFor('every node commits height 1', () => c.running().every((n) => n.run.blocks.length >= 1), 3 * heightBudget(fx));
    sameChain(c, 1);
    const b = c.log.proposal(`v${r.p0}`, 1n, 0)!;
    const lPrecommit0 = c.log.vote(`v${r.l}`, VOTE_TYPE.PRECOMMIT, 1n, 0)!;
    assert.equal(hex(lPrecommit0.blockId!), hex(b.blockId), 'L locked the round-0 block');
    const b1 = c.log.proposal(`v${r.p1}`, 1n, 1)!;
    assert.equal(b1.polRound, -1, 'P1 saw no polka in round 0: a new block');
    assert.notEqual(hex(b1.blockId), hex(b.blockId));
    assert.equal(c.log.vote(`v${r.l}`, VOTE_TYPE.PREVOTE, 1n, 1)!.blockId, null, 'L, locked on round 0, prevotes nil on a new block without a POL');
    const s = c.nodes[0]!.run!.blocks[0]!;
    assert.equal(s.commit.round, 1);
    assert.equal(idOf(s), hex(b1.blockId), 'round 1 commits the new block with the other three');
  });
});

test('block with validRound is re-proposed and committed', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const r = lockRoles(fx);
  // As above, but L's prevote reaches P1: P1 sees the polka, so the round-0 block becomes its valid value.
  await withCluster({ run: [0, 1, 2, 3], filter: lockFilter(r, [r.p0]) }, async (c) => {
    await waitFor('every node commits height 1', () => c.running().every((n) => n.run.blocks.length >= 1), 3 * heightBudget(fx));
    sameChain(c, 1);
    const b = c.log.proposal(`v${r.p0}`, 1n, 0)!;
    const again = c.log.proposal(`v${r.p1}`, 1n, 1)!;
    assert.equal(again.polRound, 0, 'P1 re-proposes with validRound 0 (L15-L16)');
    assert.equal(hex(again.blockId), hex(b.blockId));
    for (const n of c.running()) {
      const s = n.run.blocks[0]!;
      assert.equal(idOf(s), hex(b.blockId));
      assert.equal(s.commit.round, 1);
      assert.equal(hex(s.block.header.proposerAddress), hex(c.nodes[r.p0]!.address), 'the block keeps the address of the proposer that made it');
    }
  });
});

test('a current re-proposal immediately pulls its missing POL before signing a prevote', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const p0 = proposerIndex(fx, fx.vals1, 0);
  const p1 = proposerIndex(fx, fx.vals1, 1);
  const target = allBut(p0, p1)[0]!;
  const targetId = `v${target}`;
  const block = heightOneBlock(fx, { proposer: fx.vals1.proposer().address });
  const proposal = await signedProposal(fx, fx.f.core.cons[p1]!, block, 1, 0);
  const clock = new ManualClock(GENESIS_TIME_MS);
  const longTimers = {
    proposeMs: 60_000, proposeDeltaMs: 0,
    prevoteMs: 60_000, prevoteDeltaMs: 0,
    precommitMs: 60_000, precommitDeltaMs: 0,
    commitMs: 60_000,
  };

  await withCluster({ run: [target], clock, config: longTimers }, async (c) => {
    const requests: { to: string; message: Extract<P2PMessage, { t: 'ROUND_REQUEST' }> }[] = [];
    for (const node of c.nodes) {
      if (node.i === target) continue;
      node.transport.onMessage((peer, message) => {
        if (peer === targetId && message.t === 'ROUND_REQUEST') requests.push({ to: node.id, message });
      });
    }

    // Two round-1 prevotes are enough to enter R1, but do not give the target a current-round proposal.
    const r1Voters = allBut(target).slice(0, 2);
    const r1Votes = await Promise.all(r1Voters.map((i) => signedVote(fx, fx.f.core.cons[i]!, {
      type: VOTE_TYPE.PREVOTE, height: 1n, round: 1,
      validatorAddress: validatorAddress(consKeyOf(fx.f.core.cons[i]!)),
      validatorIndex: fx.vals1.indexOf(validatorAddress(consKeyOf(fx.f.core.cons[i]!))),
      blockId: headerHash(block.header), timestampMs: block.header.timeMs + 1n,
    })));
    for (let i = 0; i < r1Votes.length; i++) {
      c.nodes[r1Voters[i]!]!.transport.send(targetId, { t: 'VOTE', vote: r1Votes[i]! });
    }
    await waitFor('the target to enter round 1', () => c.nodes[target]!.run!.engine.state().round === 1, heightBudget(fx));

    const source = c.nodes[p1]!;
    source.transport.send(targetId, proposal);
    await waitFor('an immediate compact pull for the proposal’s round-0 POL', () => requests.length > 0, 2_000);
    assert.equal(clock.now(), GENESIS_TIME_MS, 'the pull precedes any scheduled clock tick');
    assert.equal(requests.length, 1, 'the four-validator set needs only one bounded vote page');
    assert.equal(requests[0]!.to, source.id, 'the re-proposal source is tried first');
    assert.deepEqual(requests[0]!.message, {
      t: 'ROUND_REQUEST', height: 1n, round: 0, firstValidator: 0,
      missingPrevotes: 0b1111, missingPrecommits: 0, needProposal: false,
    });
    assert.equal(c.log.vote(targetId, VOTE_TYPE.PREVOTE, 1n, 1), undefined,
      'a signed proposal alone cannot make the target prevote without a verified POL');

    const polVotes = await Promise.all(allBut(target).map((i) => signedVote(fx, fx.f.core.cons[i]!, {
      type: VOTE_TYPE.PREVOTE, height: 1n, round: 0,
      validatorAddress: validatorAddress(consKeyOf(fx.f.core.cons[i]!)),
      validatorIndex: fx.vals1.indexOf(validatorAddress(consKeyOf(fx.f.core.cons[i]!))),
      blockId: headerHash(block.header), timestampMs: block.header.timeMs + 1n,
    })));
    for (const vote of polVotes.slice(0, 2)) source.transport.send(targetId, { t: 'VOTE', vote });
    await settle();
    assert.equal(c.log.vote(targetId, VOTE_TYPE.PREVOTE, 1n, 1), undefined,
      'two verified matching votes are still below the two-thirds POL threshold');

    source.transport.send(targetId, { t: 'VOTE', vote: polVotes[2]! });
    await waitFor('the verified round-0 POL to unlock the round-1 prevote', () =>
      c.log.vote(targetId, VOTE_TYPE.PREVOTE, 1n, 1) !== undefined, heightBudget(fx));
    assert.equal(c.log.vote(targetId, VOTE_TYPE.PREVOTE, 1n, 1)!.blockId &&
      hex(c.log.vote(targetId, VOTE_TYPE.PREVOTE, 1n, 1)!.blockId!), hex(headerHash(block.header)));
  });
});

test('equivocating proposer cannot produce two commits at one height', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const p = proposerIndex(fx, fx.vals1, 0);
  assert.notEqual(proposerIndex(fx, fx.vals1, 1), p);
  const keys = fx.f.core.cons[p]!;
  const address = validatorAddress(consKeyOf(keys));
  const bA = heightOneBlock(fx, { proposer: address });
  const bB = heightOneBlock(fx, { proposer: address, txs: [fx.f.tx.aliceSeq0] }); // also valid, another id
  const [mA, mB] = await Promise.all([signedProposal(fx, keys, bA, 0), signedProposal(fx, keys, bB, 0)]);
  const [h0, h1, h2] = allBut(p);
  await withCluster({ run: allBut(p) }, async (c) => {
    c.nodes[p]!.transport.send(`v${h0}`, mA);
    c.nodes[p]!.transport.send(`v${h1}`, mA);
    c.nodes[p]!.transport.send(`v${h2}`, mB);
    await waitFor('the honest nodes commit height 1', () => c.running().every((n) => n.run.blocks.length >= 1), 3 * heightBudget(fx));
    sameChain(c, 1);
    for (const i of [h0, h1]) assert.equal(hex(c.log.vote(`v${i}`, VOTE_TYPE.PREVOTE, 1n, 0)!.blockId!), idOf(bA));
    assert.equal(hex(c.log.vote(`v${h2}`, VOTE_TYPE.PREVOTE, 1n, 0)!.blockId!), idOf(bB));
    for (const n of c.running()) {
      const s = n.run.blocks[0]!;
      assert.ok(s.commit.round >= 1, 'no 2/3 for either block in round 0');
      assert.notEqual(idOf(s), idOf(bA));
      assert.notEqual(idOf(s), idOf(bB));
    }
  });
});

test('a proposal copy with a tampered body does not shadow the genuine proposal', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  // The signature covers the header only: a peer can resend the genuine proposal with another body.
  const p = proposerIndex(fx, fx.vals1, 0);
  const keys = fx.f.core.cons[p]!;
  const tx = fx.f.tx.aliceSeq0;
  const block = heightOneBlock(fx, { proposer: validatorAddress(consKeyOf(keys)), txs: [tx] });
  const genuine = await signedProposal(fx, keys, block, 0);
  assert.equal(genuine.t, 'PROPOSAL');
  if (genuine.t !== 'PROPOSAL') return;
  const flipped = tx.slice();
  flipped[flipped.length - 1]! ^= 0x01;
  const tampered: P2PMessage[] = [
    { ...genuine, block: encodeBlock({ ...block, txs: [] }) }, // the transaction removed
    { ...genuine, block: encodeBlock({ ...block, txs: [flipped] }) }, // one byte of it changed
  ];
  const x = allBut(p)[0]!;
  await withCluster({ run: allBut(p) }, async (c) => {
    const from = c.nodes[p]!.transport;
    for (const m of tampered) from.send(`v${x}`, m); // FIFO per link: both reach x before the genuine one
    from.broadcast(genuine);
    await waitFor('the honest nodes commit height 1', () => c.running().every((n) => n.run.blocks.length >= 1), 2 * heightBudget(fx));
    sameChain(c, 1);
    const target = c.nodes[x]!.run!;
    const prevote = c.log.vote(`v${x}`, VOTE_TYPE.PREVOTE, 1n, 0)!;
    assert.equal(prevote.blockId === null ? 'nil' : hex(prevote.blockId), idOf(block), 'the node still prevotes the block');
    assert.equal(counted(target, 'proposals_ignored'), 2, 'both tampered copies were ignored');
    assert.equal(counted(target, 'blocks_invalid'), 0, 'nothing was judged, so nothing is cached as invalid');
    for (const n of c.running()) {
      const s = n.run.blocks[0]!;
      assert.equal(idOf(s), idOf(block));
      assert.equal(s.commit.round, 0, 'the height commits the genuine block in round 0');
      assert.deepEqual(s.block.txs.map((t) => hex(t)), [hex(tx)]);
      if (n.i !== x) assert.equal(counted(n.run, 'proposals_ignored'), 0);
    }
  });
});

test('round advances on propose timeout', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const p = proposerIndex(fx, fx.vals1, 0);
  const clock = new ManualClock(GENESIS_TIME_MS);
  await withCluster({ run: allBut(p), down: [p], clock }, async (c) => {
    await settle();
    for (const n of c.running()) assert.deepEqual([n.run.engine.state().round, n.run.engine.state().step], [0, 'PROPOSE']);
    await sleep(fx.config.proposeMs / 4);
    for (const n of c.running()) assert.equal(n.run.engine.state().step, 'PROPOSE', 'nothing happens until the clock moves');
    clock.advance(fx.config.proposeMs); // L57: timeoutPropose -> prevote nil
    await waitFor('nil prevotes of the three', () => c.running().every((n) => countChar(n.run.engine.state().votes.prevote, 'n') === 3), heightBudget(fx));
    // L44: 2f+1 nil prevotes -> nil precommits at once; L47 then starts timeoutPrecommit.
    await waitFor('nil precommits of the three', () => c.running().every((n) => countChar(n.run.engine.state().votes.precommit, 'n') === 3), heightBudget(fx));
    for (const n of c.running()) assert.equal(n.run.engine.state().round, 0);
    clock.advance(fx.config.precommitMs); // L65: timeoutPrecommit -> round 1
    await waitFor('round 1 decides', () => c.running().every((n) => n.run.engine.state().step === 'COMMIT'), heightBudget(fx));
    for (const n of c.running()) {
      assert.ok(n.run.steps.some((s) => s.height === 1n && s.round === 1 && s.step === 'PROPOSE'));
      assert.equal(n.run.engine.state().round, 1);
    }
    clock.advance(fx.config.commitMs); // the down validator never precommits: the commit closes after commitMs
    await waitFor('block 1', () => c.running().every((n) => n.run.blocks.length >= 1), heightBudget(fx));
    sameChain(c, 1);
    assert.equal(c.nodes[allBut(p)[0]!]!.run!.blocks[0]!.commit.round, 1);
  });
});

for (const admission of ['before-deadline', 'after-deadline'] as const) test(
  `an admitted current-round proposal ${admission === 'before-deadline' ? 'wins before' : 'after'} the propose timeout queued behind peer verification`,
  ENGINE_TEST,
  async () => {
    const fx = await getEngineFx();
    const proposer = proposerIndex(fx, fx.vals1, 0);
    const target = allBut(proposer)[0]!;
    const blocker = allBut(proposer, target)[0]!;
    const block = heightOneBlock(fx, { proposer: validatorAddress(consKeyOf(fx.f.core.cons[proposer]!)) });
    const proposal = await signedProposal(fx, fx.f.core.cons[proposer]!, block, 0);
    assert.equal(proposal.t, 'PROPOSAL');
    const blockerAddress = validatorAddress(consKeyOf(fx.f.core.cons[blocker]!));
    const blockerVote: Omit<Vote, 'signature'> = {
      type: VOTE_TYPE.PREVOTE,
      height: 1n,
      round: 0,
      blockId: null,
      timestampMs: BigInt(GENESIS_TIME_MS) + 1n,
      validatorAddress: blockerAddress,
      validatorIndex: fx.vals1.indexOf(blockerAddress),
    };
    const signedBlockerVote = await signedVote(fx, fx.f.core.cons[blocker]!, blockerVote);
    const blockerSignBytes = voteSignBytes(fx.f.chainId, blockerVote);
    const originalVerify = fx.backend.verify;
    let releaseVerification!: () => void;
    const verificationGate = new Promise<void>((resolve) => { releaseVerification = resolve; });
    let gateClaimed = false;
    fx.backend.verify = async (algo, pk, message, ctx, signature) => {
      if (!gateClaimed && equal(message, blockerSignBytes)) {
        gateClaimed = true;
        await verificationGate;
      }
      return originalVerify.call(fx.backend, algo, pk, message, ctx, signature);
    };

    const clock = new ManualClock(GENESIS_TIME_MS);
    let targetAcceptedProposal = false;
    const targetPrevotes: Vote[] = [];
    try {
      await withCluster({
        run: [target],
        clock,
        filter: (from, _to, message) => {
          if (from === `v${target}` && message.t === 'STATUS' && message.height === 1n && message.step === 0xfe) {
            targetAcceptedProposal = true;
          }
          return 'deliver';
        },
      }, async (c) => {
        const targetTransport = c.nodes[target]!.transport;
        const broadcast = targetTransport.broadcast.bind(targetTransport);
        targetTransport.broadcast = (message) => {
          if (message.t === 'VOTE' && message.vote.type === VOTE_TYPE.PREVOTE
            && message.vote.height === 1n && message.vote.round === 0) targetPrevotes.push(message.vote);
          broadcast(message);
        };
        await waitFor('target starts round-zero PROPOSE', () => c.nodes[target]!.run!.engine.state().step === 'PROPOSE', 2_000);
        c.nodes[blocker]!.transport.send(`v${target}`, { t: 'VOTE', vote: signedBlockerVote });
        await waitFor('blocker vote verification to pause', () => gateClaimed, 5_000);

        if (admission === 'before-deadline') {
          c.nodes[proposer]!.transport.send(`v${target}`, proposal);
          await settle(); // the proposal is admitted before the timeout fires
          clock.advance(fx.config.proposeMs);
        } else {
          clock.advance(fx.config.proposeMs); // the timeout is queued behind the paused vote verification
          c.nodes[proposer]!.transport.send(`v${target}`, proposal);
          await settle(); // the proposal is admitted after the timer fired, but before its queued job runs
        }
        assert.equal(c.nodes[target]!.run!.engine.state().step, 'PROPOSE');

        releaseVerification();
        await waitFor('the queued proposal to be accepted', () => targetAcceptedProposal, heightBudget(fx));
        await waitFor('the target to prevote the proposal', () => c.log.vote(`v${target}`, VOTE_TYPE.PREVOTE, 1n, 0) !== undefined, heightBudget(fx));
        const ownPrevote = c.log.vote(`v${target}`, VOTE_TYPE.PREVOTE, 1n, 0)!;
        assert.equal(targetPrevotes.length, 1, 'the target signs exactly one prevote for this height and round');
        if (admission === 'before-deadline') {
          assert.deepEqual(ownPrevote.blockId, headerHash(block.header),
            'an already-admitted complete proposal is processed before the later-enqueued propose timeout');
        } else {
          assert.equal(ownPrevote.blockId, null,
            'a proposal admitted after the deadline cannot bypass the already-enqueued propose timeout');
        }
      });
    } finally {
      releaseVerification();
      fx.backend.verify = originalVerify;
    }
  },
);

/** VALIDATOR_ROTATE_KEY from alice (the operator of cons[0]) to `newKeys`: sequence 0, revealing her policy. */
const rotateKeyTx = async (fx: EngineFx, newKeys: SuiteKeys): Promise<Bytes> => {
  const { f, backend } = fx;
  const alice = f.core.alice;
  const policy = policyOf(alice);
  const consKey = consKeyOf(newKeys);
  const pop = await consSign(backend, newKeys, consKeyPopMessage(f.chainId, f.ids.alice, consKey, 1), CTX.pop);
  const cut = ALGOS[QC_SUITE_1.algoA].sigLen;
  const body = { type: 'VALIDATOR_ROTATE_KEY' as const, consKey, popSigA: pop.slice(0, cut), popSigB: pop.slice(cut) };
  const m = encodeM(
    {
      chainId: f.chainId,
      txType: TX_TYPE.VALIDATOR_ROTATE_KEY,
      accountId: accountIdOf(f.chainId, policy),
      policyEpoch: 0,
      policyHash: policyHash(policy),
      sequence: 0n,
      expiryHeight: 1000n,
      maxFee: 10n ** 9n,
    },
    encodeBody(body),
  );
  const { sigA, sigB } = await suiteSign(backend, QC_SUITE_1, alice, m, CTX.tx);
  return encodeTx(m, { suiteId: QC_SUITE_1.id, sigA, sigB, reveal: policy });
};

test('validator keeps signing across a key rotation at the H+2 boundary', ENGINE_TEST, async () => {
  const fx = await getEngineFx();
  const newKeys = fx.f.core.lightVals[0]!;
  const oldKey = consKeyOf(fx.f.core.cons[0]!);
  const newKey = consKeyOf(newKeys);
  const tx = await rotateKeyTx(fx, newKeys);
  await withCluster(
    {
      run: [0, 1, 2, 3],
      extraKeys: new Map([[0, [newKeys]]]), // v0's privval holds the old and the new key
      beforeStart: async (c) => {
        for (const n of c.running()) assert.equal((await n.run.mempool.add(tx)).code, 'OK');
      },
    },
    async (c) => {
      await waitFor('4 blocks', () => c.running().every((n) => n.run.blocks.length >= 4), 4 * heightBudget(fx));
      sameChain(c, 4);
      const chain = c.nodes[0]!.run!.blocks;
      const h = 1n; // the rotation is in block 1
      assert.equal(chain[0]!.block.txs.length, 1);
      const rotated = chain[0]!.events.find((e) => e.kind === 'KEY_ROTATED');
      assert.equal(rotated?.data.effectiveHeight, String(h + 2n));
      const updates = chain[0]!.validatorUpdates.map((u) => `${hex(u.consKey)}:${u.power > 0n}`).sort();
      assert.deepEqual(updates, [`${hex(oldKey)}:false`, `${hex(newKey)}:true`].sort());
      const oldAddr = validatorAddress(oldKey);
      const newAddr = validatorAddress(newKey);
      for (const s of chain.slice(0, 4)) {
        const at = s.block.header.height;
        const holds = (a: Bytes): boolean => s.validators.indexOf(a) >= 0;
        assert.deepEqual([holds(oldAddr), holds(newAddr)], at < h + 2n ? [true, false] : [false, true], `vals(${at})`);
      }
      // v0's own votes on the wire: the old key for H and H+1, the new key from H+2 on.
      for (let at = 1n; at <= 4n; at++) {
        const votes = c.log.votesOf('v0').filter((v) => v.height === at);
        assert.ok(votes.some((v) => v.type === VOTE_TYPE.PRECOMMIT), `v0 precommitted at height ${at}`);
        const key = at < h + 2n ? oldKey : newKey;
        const other = at < h + 2n ? newKey : oldKey;
        for (const v of votes) {
          assert.equal(hex(v.validatorAddress), hex(validatorAddress(key)));
          assert.equal(await consVerify(fx.backend, key, voteSignBytes(fx.f.chainId, v), CTX.cons, v.signature), true);
          assert.equal(await consVerify(fx.backend, other, voteSignBytes(fx.f.chainId, v), CTX.cons, v.signature), false);
        }
      }
      for (const s of chain.slice(0, 4)) {
        assert.equal((await verifyCommit(fx.backend, fx.f.chainId, s.validators, headerHash(s.block.header), s.block.header.height, s.commit)).ok, true);
      }
    },
  );
});
