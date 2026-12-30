import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import {
  ALGOS,
  BLOCK_ID_FLAG,
  CONS_SIG_BYTES,
  CTX,
  CryptoBackendError,
  DEFAULT_PARAMS,
  QC_SUITE_1,
  TX_TYPE,
  VOTE_TYPE,
  ValidatorSet,
  accountIdOf,
  chainIdOf,
  consKeyOf,
  consKeyPopMessage,
  consSign,
  decodeBlock,
  decodeCommit,
  decodeHeader,
  encodeAddress,
  encodeBlock,
  encodeBody,
  encodeCommit,
  encodeM,
  encodePolicy,
  encodeResultLeaf,
  encodeTx,
  equal,
  fromHex,
  headerHash,
  hex,
  paramsToJson,
  policyHash,
  registryForProfile,
  serializeState,
  sha256,
  suiteSign,
  validatorAddress,
  verifyAccountProof,
  verifyCommit,
  verifyMerkleProof,
} from '@qubitcent/core';
import type { Block, Bytes, CryptoBackend, DuplicateVoteEvidence, Genesis, SuiteKeys, TxBody, ValidatorUpdate, Vote } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { frameReadNextDelayMs } from '../src/p2p/tcp.ts';
import {
  BlockStore,
  BlockSync,
  ConsensusEngine,
  DEFAULT_MEMPOOL_CONFIG,
  FilePrivVal,
  InMemoryNetwork,
  ManualClock,
  MAX_FRAME_BYTES,
  MAX_TX_BODY_BYTES,
  Mempool,
  Metrics,
  QubitcentApp,
  QubitcentNode,
  RpcServer,
  StateStore,
  StoreError,
  TcpTransport,
  loadNodeConfig,
  nodeConfigFrom,
} from '../src/index.ts';
import type { Clock, EngineConfig, EngineHalt, EngineStep, Logger, NodeConfig, NodeStatus, P2PMessage, RpcSource, StoredBlock, Transport } from '../src/index.ts';
import { getFixture, policyOf } from '../../core/test/fixtures.ts';
import type { Fixture } from '../../core/test/fixtures.ts';
import { beginSnapshotSync, snapshotCandidateMaxHeight } from '../src/trust/snapshot-sync.ts';
import { BIG_BALANCE, FIXTURE_AMOUNT, GENESIS_TIME_MS, RESERVE, SELF_BOND, getAppFixture } from './app-fixture.ts';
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

// ---------------------------------------------------------------- config and state store

test('config: observer RPC requires a non-signing node on a literal loopback address', async () => {
  const observer = { rpcMode: 'observer' };
  for (const rpcMode of [null, true, 'public', 'Observer']) {
    assert.throws(() => nodeConfigFrom('/h', { rpcMode }), /config\.rpcMode/);
  }
  assert.equal(nodeConfigFrom('/h', { rpcMode: 'full', validator: true }).rpcMode, 'full');
  assert.equal(nodeConfigFrom('/h', { ...observer, rpcHost: '::1' }).rpcMode, 'observer');
  for (const rpcHost of ['localhost', '0.0.0.0', '::', '']) {
    assert.throws(() => nodeConfigFrom('/h', { ...observer, rpcHost }), /config\.rpcHost/);
  }
  assert.throws(() => nodeConfigFrom('/h', { ...observer, validator: true }), /config\.validator/);
  assert.throws(() => nodeConfigFrom('/h', { ...observer, faucetKeyDir: '' }), /config\.faucetKeyDir/);
  await assert.rejects(QubitcentNode.start({ ...nodeConfigFrom('/h', observer), validator: true }), /config\.validator/);
});

test('config: defaults, nested merge, unknown fields and wrong types are named', () => {
  const c = nodeConfigFrom('/tmp/h', { moniker: 'n1', mempool: { maxTxs: 7 }, engine: { createEmptyBlocks: true } });
  assert.equal(c.moniker, 'n1');
  assert.equal(c.listenHost, '127.0.0.1');
  assert.equal(c.p2pPort, 26656);
  assert.equal(c.rpcPort, 26657);
  assert.equal(c.mempool.maxTxs, 7);
  assert.equal(c.mempool.maxPendingPerAccount, 16, 'the other mempool fields keep their defaults');
  assert.equal(c.engine.createEmptyBlocks, true);
  assert.equal(c.engine.proposeMs, 3000);
  assert.equal(c.snapshotInterval, 100);
  assert.deepEqual(c.trust, { sources: [] });
  assert.throws(() => nodeConfigFrom('/h', { home: '/x' }), /config\.home: unknown field/);
  assert.throws(() => nodeConfigFrom('/h', { mempool: { maxTx: 1 } }), /config\.mempool\.maxTx: unknown field/);
  assert.throws(() => nodeConfigFrom('/h', { p2pPort: '1' }), /config\.p2pPort/);
  assert.throws(() => nodeConfigFrom('/h', { engine: { createEmptyBlocks: 1 } }), /config\.engine\.createEmptyBlocks/);
  assert.throws(() => nodeConfigFrom('/h', { moniker: 'a b' }), /config\.moniker/);
  assert.throws(() => nodeConfigFrom('/h', { trust: { sources: [1] } }), /config\.trust\.sources\[0\]/);
});

test('truncated state file is detected on load', async () => {
  const f = await getAppFixture();
  const app = new QubitcentApp({ genesis: f.genesis, registry: registryForProfile('devnet'), backend: createOpensslBackend(), strict: true });
  const { appHash } = await app.initChain();
  const dir = await tmp('qc-state-');
  const store = new StateStore(dir);
  assert.equal(await store.load(), null, 'no file: nothing saved yet');
  await store.save(app.state(), appHash, 0n);
  const loaded = await store.load();
  assert.ok(loaded !== null);
  assert.equal(loaded.height, 0n);
  assert.equal(hex(loaded.appHash), hex(appHash));

  const path = join(dir, 'state.json');
  const text = await readFile(path, 'utf8');
  await writeFile(path, text.slice(0, Math.floor(text.length / 2)));
  await assert.rejects(store.load(), (e: unknown) => e instanceof StoreError && e.code === 'CORRUPT');
  // A whole file whose AppHash or height disagrees with its state is CORRUPT too.
  const o = JSON.parse(text) as { height: string; appHash: string };
  await writeFile(path, JSON.stringify({ ...o, appHash: 'ab'.repeat(48) }));
  await assert.rejects(store.load(), (e: unknown) => e instanceof StoreError && e.code === 'CORRUPT' && /AppHash/.test(e.message));
  await writeFile(path, JSON.stringify({ ...o, height: '5' }));
  await assert.rejects(store.load(), (e: unknown) => e instanceof StoreError && e.code === 'CORRUPT' && /height/.test(e.message));

  // Snapshots: the two newest and highest checkpoint at or below H=100 are kept; latest is highest.
  assert.equal(await store.latestSnapshot(), null);
  const snap = app.exportSnapshot();
  const snapshotsDir = join(dir, 'snapshots');
  // An unrelated file with a .tmp suffix is not a published snapshot or one of our atomic-write temps.
  const unrelatedTemp = join(snapshotsDir, 'snapshot-reader.tmp');
  await writeFile(unrelatedTemp, 'unrelated temp artifact', { flag: 'wx' });
  for (const h of [3n, 1n, 2n]) await store.saveSnapshot({ ...snap, height: h });
  assert.equal((await store.latestSnapshot())?.height, 3n);
  const entries = await readdir(snapshotsDir);
  const published = entries.filter((name) => /^snapshot-(0|[1-9][0-9]*)\.json$/.test(name)).sort();
  assert.deepEqual(published, ['snapshot-2.json', 'snapshot-3.json']);
  const leakedAtomicTemps = entries.filter((name) => /^snapshot-(0|[1-9][0-9]*)\.json\.\d+\.[0-9a-f]{12}\.tmp$/i.test(name));
  assert.deepEqual(leakedAtomicTemps, [], 'atomic writes leave no temp file after completion');
  assert.equal(await store.latestSnapshotAtOrBelow(1n), null, 'old snapshots below the retained bootstrap checkpoint remain pruned');
  assert.equal(await readFile(unrelatedTemp, 'utf8'), 'unrelated temp artifact', 'unrelated temporary files are left untouched');

  // Both bounded bootstrap checkpoints survive rolling retention.
  for (const h of [10n, 100n, 200n, 600n, 700n]) await store.saveSnapshot({ ...snap, height: h });
  const retained = (await readdir(snapshotsDir)).filter((name) => /^snapshot-(0|[1-9][0-9]*)\.json$/.test(name)).sort();
  assert.deepEqual(retained, ['snapshot-10.json', 'snapshot-100.json', 'snapshot-600.json', 'snapshot-700.json']);
  assert.equal((await store.latestSnapshot())?.height, 700n, 'latestSnapshot still returns the highest retained snapshot');
  assert.equal((await store.latestSnapshotAtOrBelow(106n))?.height, 100n, 'the H=100 bootstrap checkpoint survives later snapshots');
  assert.equal((await store.latestSnapshotAtOrBelow(10n))?.height, 10n, 'the shorter prefix remains available');

  const nonDefaultStore = new StateStore(await tmp('qc-state-nondefault-'));
  for (const h of [50n, 150n, 300n]) await nonDefaultStore.saveSnapshot({ ...snap, height: h });
  assert.equal((await nonDefaultStore.latestSnapshotAtOrBelow(106n))?.height, 50n,
    'a non-default interval keeps its first checkpoint inside the dense replay bound');
});

test('snapshot candidate replay bound accounts for genesis validator signature payload', () => {
  assert.equal(snapshotCandidateMaxHeight(4), 511n, 'small validator chains keep the existing replay bound');
  assert.ok(snapshotCandidateMaxHeight(64) >= 100n && snapshotCandidateMaxHeight(64) < 500n,
    'the 64-validator common case can select the retained H=100 checkpoint instead of H=500');
  assert.throws(() => snapshotCandidateMaxHeight(0), /positive safe integer/);
});

// ---------------------------------------------------------------- TCP transport

const silent: Logger = () => undefined;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const waitFor = async (what: string, pred: () => boolean, ms: number): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(20);
  }
};

const handshakeFrame = (chainId: Bytes, id: string): Buffer => {
  const idB = Buffer.from(id, 'utf8');
  const payload = Buffer.concat([Buffer.from('QCP1'), Buffer.from(chainId), Buffer.from([idB.length]), idB]);
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(payload.length);
  return Buffer.concat([prefix, payload]);
};

/** A raw socket that completes the handshake as `id` and then waits. */
const rawPeer = async (port: number, chainId: Bytes, id: string): Promise<{ socket: Socket; closed: Promise<void>; hsBytes: number }> => {
  const socket = connect({ host: '127.0.0.1', port });
  const closed = new Promise<void>((r) => socket.on('close', () => r()));
  socket.on('error', () => undefined);
  const hs = handshakeFrame(chainId, id);
  socket.write(hs);
  await once(socket, 'data'); // the transport's own handshake
  return { socket, closed, hsBytes: hs.length };
};

const closedWithin = (p: Promise<void>, ms: number): Promise<boolean> => Promise.race([p.then(() => true), sleep(ms).then(() => false)]);

test('large TCP frames extend read time only with size-aware progress and a hard deadline', () => {
  const delayFor = (size: number | null, elapsed: number, received: number) =>
    frameReadNextDelayMs({ frameExpectedBytes: size, buffered: received, frameProgressBytes: 0 }, elapsed);
  const windowMs = 10_000;
  const hardDeadlineMs = 60_000;
  const smallFrameBytes = 128 * 1024;
  const mediumFrameBytes = 2 * 1024 * 1024;
  const largestFrameBytes = MAX_FRAME_BYTES + 4;
  const progressWindows = hardDeadlineMs / windowMs - 1;
  const mediumProgressBytes = Math.ceil(mediumFrameBytes / progressWindows);
  const largestProgressBytes = Math.ceil(largestFrameBytes / progressWindows);
  assert.equal(delayFor(null, windowMs, smallFrameBytes), null, 'an unknown or incomplete header keeps the base timeout');
  assert.equal(delayFor(smallFrameBytes, windowMs, smallFrameBytes), null, 'small frames keep the base timeout');
  assert.equal(delayFor(null, windowMs - 0.4, 0), 1, 'an early timer callback waits out the base window');
  assert.equal(delayFor(mediumFrameBytes, windowMs, mediumProgressBytes - 1), null, 'sub-threshold progress does not extend');
  assert.equal(delayFor(mediumFrameBytes, windowMs, mediumProgressBytes), windowMs);
  assert.equal(delayFor(largestFrameBytes, windowMs, smallFrameBytes), null);
  assert.equal(delayFor(largestFrameBytes, windowMs, largestProgressBytes), windowMs, 'progress requirement scales with frame size');
  assert.equal(delayFor(mediumFrameBytes, hardDeadlineMs - 5_000, mediumProgressBytes), 5_000);
  assert.equal(delayFor(mediumFrameBytes, hardDeadlineMs, mediumProgressBytes), null, 'the hard frame deadline never moves');
});

test('an early TCP timer preserves progress until the full read window closes', () => {
  const chunk = 256 * 1024;
  const frame = { frameExpectedBytes: 1024 * 1024, frameProgressBytes: 4, buffered: 4 + chunk };
  assert.equal(frameReadNextDelayMs(frame, 9999.6), 1);
  assert.equal(frame.frameProgressBytes, 4);
  assert.equal(frameReadNextDelayMs(frame, 10000.6), 10000);
  assert.equal(frame.frameProgressBytes, frame.buffered);
  assert.equal(frameReadNextDelayMs(frame, 20000.6), null, 'the same bytes cannot extend a second window');
});

test('oversized frame closes the connection without allocating', async () => {
  const { chainId } = await getAppFixture();
  const t = await TcpTransport.listen({ id: 'server', port: 0, peers: [], chainId, log: silent });
  try {
    const before = t.stats().bytesIn;
    const raw = await rawPeer(t.port(), chainId, 'raw');
    await waitFor('the handshake', () => t.peers().includes('raw'), 2000);
    assert.equal(t.stats().bytesIn - before, raw.hsBytes);
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(MAX_FRAME_BYTES + 1);
    raw.socket.write(prefix);
    assert.equal(await closedWithin(raw.closed, 1000), true, 'closed within 1 s');
    assert.ok(t.stats().bytesIn - before <= raw.hsBytes + 4, 'nothing of the body was read');
    assert.deepEqual(t.peers(), []);
  } finally {
    await t.close();
  }
});

test('tcp transport: handshake, ordered delivery, gossip dedupe, refused and duplicate connections, bans', async () => {
  const { chainId } = await getAppFixture();
  const a = await TcpTransport.listen({ id: 'a', port: 0, peers: [], chainId, banMs: 3000, log: silent });
  const b = await TcpTransport.listen({ id: 'b', port: 0, peers: [`127.0.0.1:${a.port()}`], chainId, log: silent });
  const extra: TcpTransport[] = [];
  try {
    await waitFor('a and b connected', () => a.peers().includes('b') && b.peers().includes('a'), 5000);
    const peerConnected: string[] = [];
    const unsubscribeConnected = a.onPeerConnected((peer) => peerConnected.push(peer));
    assert.deepEqual(peerConnected, ['b'], 'subscribing reports an already authenticated connection');
    const got: string[] = [];
    a.onMessage((peer, m, size) => got.push(`${peer}:${m.t}:${size}`));
    const status: P2PMessage = { t: 'STATUS', height: 3n, round: 1, step: 2 };
    const tx: P2PMessage = { t: 'TX', tx: new Uint8Array(40).fill(7) };
    b.broadcast(status);
    b.broadcast(tx);
    b.send('a', status);
    b.send('a', tx); // a gossip duplicate: dropped before the subscribers
    b.send('a', { t: 'BLOCK_REQUEST', height: 9n });
    await waitFor('three messages', () => got.length >= 4, 5000);
    await sleep(100);
    assert.deepEqual(got, ['b:STATUS:14', 'b:TX:41', 'b:STATUS:14', 'b:BLOCK_REQUEST:9']);
    const st = b.stats();
    assert.equal(st.byType.STATUS?.out, 2);
    assert.equal(st.byType.TX?.out, 2);
    assert.equal(a.stats().byType.TX?.in, 2, 'the duplicate was received, then dropped');
    assert.equal(st.byType.TX?.bytesOut, 2 * (4 + 41));

    // Another chain id and our own id are refused.
    const other = chainId.slice();
    other[0]! ^= 1;
    const foreign = await rawPeer(a.port(), other, 'f');
    assert.equal(await closedWithin(foreign.closed, 1000), true, 'another chain is refused');
    const self = await rawPeer(a.port(), chainId, 'a');
    assert.equal(await closedWithin(self.closed, 1000), true, 'our own id is refused');

    // Two inbound connections of one id: the first stays.
    const z1 = await rawPeer(a.port(), chainId, 'z');
    await waitFor('z', () => a.peers().includes('z'), 2000);
    const z2 = await rawPeer(a.port(), chainId, 'z');
    assert.equal(await closedWithin(z2.closed, 1000), true, 'the second connection of z is closed');
    assert.equal(await closedWithin(z1.closed, 200), false, 'the first stays');
    z1.socket.destroy();

    // Inbound and outbound to one peer: the one dialed by the smaller id stays ('a' < 'y': a's own dial).
    const server = createServer((s) => {
      s.on('error', () => undefined);
      s.write(handshakeFrame(chainId, 'y'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const a2 = await TcpTransport.listen({ id: 'a', port: 0, peers: [`127.0.0.1:${(server.address() as AddressInfo).port}`], chainId, log: silent });
    extra.push(a2);
    await waitFor('a2 dialed y', () => a2.peers().includes('y'), 5000);
    const y = await rawPeer(a2.port(), chainId, 'y');
    assert.equal(await closedWithin(y.closed, 1000), true, 'the inbound duplicate is closed');
    assert.deepEqual(a2.peers(), ['y']);
    await a2.close();
    server.close();

    // disconnect() refuses the id for banMs; b redials every 2 s and gets back in afterwards.
    a.disconnect('b', 'test');
    assert.deepEqual(a.peers(), []);
    await sleep(2500);
    assert.deepEqual(a.peers(), [], 'b is refused while banned');
    await waitFor('b back after the ban', () => a.peers().includes('b') && b.peers().includes('a'), 6000);
    await waitFor('reconnect notification', () => peerConnected.filter((peer) => peer === 'b').length >= 2, 1000);
    assert.equal(peerConnected.filter((peer) => peer === 'b').length, 2);
    unsubscribeConnected();
  } finally {
    await a.close();
    await b.close();
    for (const t of extra) await t.close();
  }
});

test('R71: a repeated PROPOSAL or VOTE frame reaches the subscribers every time; a repeated TX only once', async () => {
  const { chainId } = await getAppFixture();
  const a = await TcpTransport.listen({ id: 'a', port: 0, peers: [], chainId, log: silent });
  const b = await TcpTransport.listen({ id: 'b', port: 0, peers: [`127.0.0.1:${a.port()}`], chainId, log: silent });
  try {
    await waitFor('a and b connected', () => a.peers().includes('b') && b.peers().includes('a'), 5000);
    const got: string[] = [];
    a.onMessage((peer, m) => got.push(`${peer}:${m.t}`));
    const fill = (n: number, v: number): Bytes => new Uint8Array(n).fill(v);
    const proposal: P2PMessage = {
      t: 'PROPOSAL',
      proposal: { height: 7n, round: 1, polRound: -1, blockId: fill(32, 0xb2), timestampMs: 1_700_000_000_456n, signature: fill(CONS_SIG_BYTES, 0x6b) },
      block: fill(64, 0x11),
    };
    const vote: P2PMessage = {
      t: 'VOTE',
      vote: { type: VOTE_TYPE.PREVOTE, height: 7n, round: 1, blockId: fill(32, 0xb2), timestampMs: 1_700_000_000_789n, validatorAddress: fill(20, 0xa1), validatorIndex: 3, signature: fill(CONS_SIG_BYTES, 0x5a) },
    };
    const tx: P2PMessage = { t: 'TX', tx: fill(40, 7) };
    for (const m of [proposal, vote, tx, proposal, vote, tx]) b.send('a', m); // the second three are byte-identical frames
    b.send('a', { t: 'BLOCK_REQUEST', height: 1n }); // frames are handled in order: once this one is in, so is everything before it
    await waitFor('the marker frame', () => got.includes('b:BLOCK_REQUEST'), 5000);
    assert.deepEqual(got, ['b:PROPOSAL', 'b:VOTE', 'b:TX', 'b:PROPOSAL', 'b:VOTE', 'b:BLOCK_REQUEST']);
    const st = a.stats().byType;
    assert.equal(st.PROPOSAL?.in, 2);
    assert.equal(st.VOTE?.in, 2);
    assert.equal(st.TX?.in, 2, 'the repeated TX was received, then dropped');
  } finally {
    await a.close();
    await b.close();
  }
});

// ================================================================ fixtures with real signatures
// Every engine and node below signs with QC-SUITE-1 on OpenSSL. consSign is measured once, and every timeout
// derives from it: each at least twice the signing time (F17).

interface Timing {
  /** Measured consSign (max of 3 after a warm-up, at least 250 ms). */
  signMs: number;
  config: EngineConfig;
}

let timing: Promise<Timing> | undefined;
const getTiming = (): Promise<Timing> =>
  (timing ??= (async () => {
    const core = await getFixture();
    const backend = createOpensslBackend();
    const msg = new Uint8Array(64).fill(7);
    await consSign(backend, core.cons[0]!, msg, CTX.cons); // warm-up
    const samples: number[] = [];
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      await consSign(backend, core.cons[0]!, msg, CTX.cons);
      samples.push(performance.now() - t0);
    }
    const s = Math.max(250, Math.ceil(Math.max(...samples)));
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
      `node tests: UV_THREADPOOL_SIZE=${process.env.UV_THREADPOOL_SIZE}; consSign ${samples.map((x) => x.toFixed(0)).join('/')} ms (S = ${s}); ` +
        `timeouts propose ${config.proposeMs}+${half}r, prevote ${config.prevoteMs}+${half}r, precommit ${config.precommitMs}+${half}r, commit ${config.commitMs} ms`,
    );
    return { signMs: s, config };
  })());

/** Generous wait for one height: several full rounds. */
const heightBudget = (t: Timing): number => 12 * t.config.proposeMs;
const SLOW = { timeout: 600_000 };

/** A one-validator chain: alice operates cons[0]; alice and bob hold BIG_BALANCE each. */
interface ChainFx {
  core: Fixture;
  genesis: Genesis;
  chainId: Bytes;
  backend: CryptoBackend;
  genesisValidators: ValidatorUpdate[];
  ids: { alice: Bytes; bob: Bytes };
  /** alice -> bob seq 0 (reveal) and seq 1; bob -> alice seq 0 (reveal); alice's VALIDATOR_ROTATE_KEY to `newConsKeys` (seq 2). */
  tx: { aliceSeq0: Bytes; aliceSeq1: Bytes; bobSeq0: Bytes; rotate: Bytes };
  newConsKeys: SuiteKeys;
}

let chainFx: Promise<ChainFx> | undefined;
const getChainFx = (): Promise<ChainFx> =>
  (chainFx ??= (async () => {
    const core = await getFixture();
    const backend = createOpensslBackend();
    const genesis: Genesis = {
      chainName: 'qubitcent-node-test',
      networkProfile: 'devnet',
      addressHrp: 'tqc',
      genesisTimeMs: GENESIS_TIME_MS,
      params: paramsToJson(DEFAULT_PARAMS),
      genesisSupply: (2n * BIG_BALANCE + SELF_BOND + RESERVE).toString(10),
      reserve: RESERVE.toString(10),
      accounts: [core.alice, core.bob].map((k) => ({ policy: hex(encodePolicy(policyOf(k))), balance: BIG_BALANCE.toString(10) })),
      validators: [{ operatorPolicy: hex(encodePolicy(policyOf(core.alice))), consKey: hex(consKeyOf(core.cons[0]!)), selfBond: SELF_BOND.toString(10) }],
    };
    const chainId = chainIdOf(genesis);
    const ids = { alice: accountIdOf(chainId, policyOf(core.alice)), bob: accountIdOf(chainId, policyOf(core.bob)) };
    const signed = async (keys: SuiteKeys, body: TxBody, sequence: bigint, reveal: boolean): Promise<Bytes> => {
      const p = policyOf(keys);
      const m = encodeM(
        { chainId, txType: TX_TYPE[body.type as keyof typeof TX_TYPE], accountId: accountIdOf(chainId, p), policyEpoch: 0, policyHash: policyHash(p), sequence, expiryHeight: 1000n, maxFee: 10n ** 9n },
        encodeBody(body),
      );
      const { sigA, sigB } = await suiteSign(backend, QC_SUITE_1, keys, m, CTX.tx);
      return encodeTx(m, { suiteId: QC_SUITE_1.id, sigA, sigB, reveal: reveal ? p : null });
    };
    const newConsKeys = core.lightVals[0]!;
    const newKey = consKeyOf(newConsKeys);
    const pop = await consSign(backend, newConsKeys, consKeyPopMessage(chainId, ids.alice, newKey, 1), CTX.pop);
    const cut = ALGOS[QC_SUITE_1.algoA].sigLen;
    const [aliceSeq0, aliceSeq1, bobSeq0, rotate] = await Promise.all([
      signed(core.alice, { type: 'TRANSFER', recipient: ids.bob, amount: FIXTURE_AMOUNT }, 0n, true),
      signed(core.alice, { type: 'TRANSFER', recipient: ids.bob, amount: FIXTURE_AMOUNT }, 1n, false),
      signed(core.bob, { type: 'TRANSFER', recipient: ids.alice, amount: FIXTURE_AMOUNT }, 0n, true),
      signed(core.alice, { type: 'VALIDATOR_ROTATE_KEY', consKey: newKey, popSigA: pop.slice(0, cut), popSigB: pop.slice(cut) }, 2n, false),
    ]);
    const init = await newApp(genesis, backend).initChain();
    return { core, genesis, chainId, backend, genesisValidators: init.validators, ids, tx: { aliceSeq0, aliceSeq1, bobSeq0, rotate }, newConsKeys };
  })());

const newApp = (genesis: Genesis, backend: CryptoBackend): QubitcentApp => new QubitcentApp({ genesis, registry: registryForProfile('devnet'), backend, strict: true });

// ================================================================ engines on the in-memory network

interface Member {
  id: string;
  transport: Transport;
  engine: ConsensusEngine;
  app: QubitcentApp;
  privval: FilePrivVal | null;
  store: BlockStore;
  sync: BlockSync;
  metrics: Metrics;
  blocks: StoredBlock[];
  halts: EngineHalt[];
  evidence: DuplicateVoteEvidence[];
  steps: { height: bigint; round: number; step: EngineStep; at: number }[];
}

interface MemberOptions {
  genesis: Genesis;
  chainId: Bytes;
  genesisValidators: ValidatorUpdate[];
  /** null: an observer. */
  keys: SuiteKeys | null;
  config: EngineConfig;
  clock?: Clock;
  backend?: CryptoBackend;
  store?: BlockStore;
  afterCommit?: (s: StoredBlock) => Promise<void>;
}

/** An engine with its block sync on `transport` (not started). */
const member = async (id: string, transport: Transport, o: MemberOptions): Promise<Member> => {
  const backend = o.backend ?? createOpensslBackend();
  const app = newApp(o.genesis, backend);
  await app.initChain();
  const mempool = new Mempool({ app, config: DEFAULT_MEMPOOL_CONFIG });
  let privval: FilePrivVal | null = null;
  if (o.keys !== null) {
    const dir = await tmp('qc-pv-');
    await FilePrivVal.addKeyFile(dir, o.keys);
    privval = await FilePrivVal.open(dir, backend, { log: () => undefined });
  }
  const store = o.store ?? new BlockStore(null);
  const metrics = new Metrics();
  const engine = new ConsensusEngine({
    chainId: o.chainId,
    genesis: o.genesis,
    app,
    mempool,
    privval,
    transport,
    store,
    backend,
    config: o.config,
    clock: o.clock,
    metrics,
    genesisValidators: o.genesisValidators,
    afterCommit: o.afterCommit,
  });
  const sync = new BlockSync({ engine, transport, store, log: silent });
  const m: Member = { id, transport, engine, app, privval, store, sync, metrics, blocks: [], halts: [], evidence: [], steps: [] };
  engine.on('block', (s) => m.blocks.push(s));
  engine.on('halt', (h) => m.halts.push(h));
  engine.on('evidence', (ev) => m.evidence.push(ev));
  engine.on('step', (s) => m.steps.push({ ...s, at: Date.now() }));
  return m;
};

const startMember = async (m: Member): Promise<void> => {
  await m.engine.start();
  m.sync.start();
};

const stopMembers = async (ms: Member[]): Promise<void> => {
  for (const m of ms) {
    await m.sync.stop();
    await m.engine.stop();
  }
  for (const m of ms) await m.privval?.close();
};

/** Four validators of the app fixture genesis (cons[0..3]), as v0..v3. */
interface Four {
  t: Timing;
  f: AppFixture;
  vals1: ValidatorSet;
  genesisValidators: ValidatorUpdate[];
}

let four: Promise<Four> | undefined;
const getFour = (): Promise<Four> =>
  (four ??= (async () => {
    const t = await getTiming();
    const f = await getAppFixture();
    const init = await newApp(f.genesis, createOpensslBackend()).initChain();
    const vals1 = new ValidatorSet(init.validators.map((u) => ({ address: validatorAddress(u.consKey), consKey: u.consKey, power: u.power, priority: 0n })));
    return { t, f, vals1, genesisValidators: init.validators };
  })());

const fourMember = async (x: Four, net: InMemoryNetwork, id: string, keys: SuiteKeys | null, o: Partial<MemberOptions> = {}): Promise<Member> =>
  member(id, net.join(id), { genesis: x.f.genesis, chainId: x.f.chainId, genesisValidators: x.genesisValidators, keys, config: x.t.config, ...o });

/** Fixture index of the proposer of `round` for the set `vals`. */
const proposerIndex = (x: Four, vals: ValidatorSet, round: number): number => {
  const address = vals.advance(round).proposer().address;
  return x.f.core.cons.findIndex((k) => equal(validatorAddress(consKeyOf(k)), address));
};

const idOf = (b: StoredBlock): string => hex(headerHash(b.block.header));
const counted = (m: Member, name: string): number => m.metrics.counts()[name] ?? 0;
const allBut = (...skip: number[]): number[] => [0, 1, 2, 3].filter((i) => !skip.includes(i));

test('block sync: a cut-off node catches up through a re-proposed block; a tampered body is rejected and its peer disconnected', SLOW, async () => {
  const x = await getFour();
  // Height 1 is decided in round 1 on a block re-proposed from round 0 (as in Task 19's re-proposal test):
  // v3 misses the round-0 proposal, and L's round-0 prevote does not reach P0.
  const p0 = proposerIndex(x, x.vals1, 0);
  const p1 = proposerIndex(x, x.vals1, 1);
  assert.notEqual(p0, p1);
  const [l, v3] = allBut(p0, p1) as [number, number];
  const lAddress = validatorAddress(consKeyOf(x.f.core.cons[l]!));
  let phase: 'isolated' | 'bad' | 'open' = 'isolated';
  const net = new InMemoryNetwork();
  net.setFilter((from, to, m) => {
    if (m.t === 'PROPOSAL' && m.proposal.height === 1n && m.proposal.round === 0 && to === `v${v3}`) return 'drop';
    if (m.t === 'VOTE' && m.vote.type === VOTE_TYPE.PREVOTE && m.vote.height === 1n && m.vote.round === 0 && equal(m.vote.validatorAddress, lAddress) && to === `v${p0}`) return 'drop';
    const ends = [from, to];
    if (ends.includes('obs')) {
      if (phase === 'isolated') return 'drop';
      if (phase === 'bad') return ends.includes('bad') ? 'deliver' : 'drop';
    }
    return 'deliver';
  });
  const vs = await Promise.all([0, 1, 2, 3].map((i) => fourMember(x, net, `v${i}`, x.f.core.cons[i]!)));
  const obs = await fourMember(x, net, 'obs', null);
  const bad = net.join('bad');
  const all = [...vs, obs];
  try {
    for (const m of all) await startMember(m);
    await waitFor('3 blocks on the validators', () => vs.every((m) => m.blocks.length >= 3), 4 * heightBudget(x.t));
    const b1 = vs[0]!.blocks[0]!;
    assert.equal(b1.commit.round, 1, 'block 1 was committed in round 1');
    assert.equal(hex(b1.block.header.proposerAddress), hex(validatorAddress(consKeyOf(x.f.core.cons[p0]!))), 'and keeps the address of its round-0 maker (R70)');
    assert.equal(obs.blocks.length, 0);

    // The bad peer reports a high height and answers with block 1's genuine header and commit around another body.
    phase = 'bad';
    const tampered: Block = { ...b1.block, txs: [new Uint8Array(100).fill(0x5a)] };
    bad.onMessage((peer, m) => {
      if (peer === 'obs' && m.t === 'BLOCK_REQUEST') bad.send('obs', { t: 'BLOCK_RESPONSE', block: encodeBlock(tampered), commit: encodeCommit(b1.commit) });
    });
    bad.send('obs', { t: 'STATUS', height: 10n, round: 0, step: 0 });
    await waitFor('obs disconnects the bad peer', () => !obs.transport.peers().includes('bad'), 10_000);
    assert.equal(obs.blocks.length, 0, 'the tampered block was not applied');

    phase = 'open';
    const target = vs[0]!.blocks.length;
    await waitFor(`obs catches up to ${target} blocks`, () => obs.blocks.length >= target, 4 * heightBudget(x.t));
    assert.ok(obs.sync.applied() >= 2, `obs applied ${obs.sync.applied()} blocks through sync`);
    for (let k = 0; k < target; k++) {
      const s = obs.blocks[k]!;
      assert.equal(idOf(s), idOf(vs[0]!.blocks[k]!), `same block ${k + 1}`);
      assert.equal((await verifyCommit(createOpensslBackend(), x.f.chainId, s.validators, headerHash(s.block.header), s.block.header.height, s.commit)).ok, true);
    }
    assert.equal(obs.blocks[0]!.commit.round, 1);
    for (const m of all) assert.deepEqual(m.halts, [], `${m.id} must not halt`);
  } finally {
    await stopMembers(all);
    net.close();
  }
});

test('a peer at our height that is behind in (round, step) gets our proposal and votes again', SLOW, async () => {
  const x = await getFour();
  const p = proposerIndex(x, x.vals1, 0);
  const [other, late] = allBut(p) as [number, number];
  const net = new InMemoryNetwork();
  const toLate: string[] = [];
  net.setFilter((from, to, m) => {
    if (to === `v${late}` && (m.t === 'PROPOSAL' || m.t === 'VOTE')) toLate.push(`${from}:${m.t === 'VOTE' ? `vote${m.vote.type}@${m.vote.height}/${m.vote.round}` : `proposal@${m.proposal.height}/${m.proposal.round}`}`);
    return 'deliver';
  });
  const running = await Promise.all([p, other].map((i) => fourMember(x, net, `v${i}`, x.f.core.cons[i]!)));
  const lateM = await fourMember(x, net, `v${late}`, x.f.core.cons[late]!);
  net.setDown(`v${late}`, true);
  const all = [...running, lateM];
  try {
    for (const m of running) await startMember(m);
    await waitFor('both prevote the proposal', () => running.every((m) => m.engine.state().votes.prevote.split('').filter((c) => c === 'x').length === 2), heightBudget(x.t));
    assert.equal(toLate.length, 0, 'nothing reached the late node while it was down');
    // It comes back at height 1 in an earlier step: its STATUS makes the others send their messages again.
    net.setDown(`v${late}`, false);
    await startMember(lateM);
    await waitFor('block 1 on the three', () => all.every((m) => m.blocks.length >= 1), 2 * heightBudget(x.t));
    assert.ok(toLate.includes(`v${p}:proposal@1/0`), `the proposal was resent: ${toLate.join(', ')}`);
    for (const i of [p, other]) assert.ok(toLate.includes(`v${i}:vote${VOTE_TYPE.PREVOTE}@1/0`), `v${i}'s prevote was resent`);
    for (const m of all) assert.equal(idOf(m.blocks[0]!), idOf(running[0]!.blocks[0]!));
    assert.equal(lateM.blocks[0]!.commit.round, 0, 'decided in round 0 with the late node');
    for (const m of all) assert.deepEqual(m.halts, []);
  } finally {
    await stopMembers(all);
    net.close();
  }
});

test('R71 over TCP: a validator whose transport heard round 0 before its engine started still gets the resent proposal and votes', SLOW, async () => {
  const x = await getFour();
  const p = proposerIndex(x, x.vals1, 0);
  const [other, late] = allBut(p) as [number, number];
  const listen = (i: number, dial: TcpTransport[]): Promise<TcpTransport> =>
    TcpTransport.listen({ id: `v${i}`, port: 0, peers: dial.map((t) => `127.0.0.1:${t.port()}`), chainId: x.f.chainId, log: silent });
  const validator = (i: number, t: TcpTransport): Promise<Member> =>
    member(`v${i}`, t, { genesis: x.f.genesis, chainId: x.f.chainId, genesisValidators: x.genesisValidators, keys: x.f.core.cons[i]!, config: x.t.config });
  const transports: TcpTransport[] = [];
  const all: Member[] = [];
  try {
    const tp = await listen(p, []);
    transports.push(tp);
    const to = await listen(other, [tp]);
    transports.push(to);
    const tl = await listen(late, [tp, to]);
    transports.push(tl);
    await waitFor('the three transports connected', () => [tp, to, tl].every((t) => t.peers().length === 2), 10_000);
    const running = [await validator(p, tp), await validator(other, to)];
    all.push(...running);
    const lateM = await validator(late, tl);
    all.push(lateM);
    // Capture delivered frames, not packet counters. Two copies from one
    // signer must not stand in for the two different H1/R0 prevotes.
    const proposals: string[] = [];
    const voters = new Map<number, string>();
    tl.onMessage((_peer, msg) => {
      if (msg.t === 'PROPOSAL' && msg.proposal.height === 1n && msg.proposal.round === 0) {
        proposals.push(hex(msg.proposal.blockId));
      }
      if (msg.t === 'VOTE' && msg.vote.type === VOTE_TYPE.PREVOTE && msg.vote.height === 1n &&
          msg.vote.round === 0 && msg.vote.blockId !== null) {
        voters.set(msg.vote.validatorIndex, hex(msg.vote.blockId));
      }
    });
    // The follower's proposal timer must not race the initial signature.
    // Both starts and both prevotes share one original height budget.
    const deadline = Date.now() + heightBudget(x.t);
    await startMember(running[0]!);
    await waitFor('the signed proposal and first prevote on the wire', () =>
      running[0]!.engine.state().votes.prevote.includes('x') && proposals.length > 0 && voters.size === 1,
    deadline - Date.now());
    await startMember(running[1]!);
    await waitFor('both prevote the proposal', () => running.every((m) => {
      const state = m.engine.state();
      return state.height === 1n && state.round === 0 && state.lockedRound === -1 &&
        state.votes.prevote.split('').filter((c) => c === 'x').length === 2;
    }), deadline - Date.now());
    await waitFor('the late transport heard both original voters', () => voters.size === 2, 5000);
    const proposal = proposals[0]!;
    const originalVotes = new Map(voters);
    assert.deepEqual([...originalVotes.values()], [proposal, proposal]);
    proposals.length = 0;
    voters.clear();
    await startMember(lateM); // STATUS requests frames its transport saw before the engine subscribed.
    await waitFor('block 1 on the three', () => all.every((m) => m.blocks.length >= 1), 2 * heightBudget(x.t));
    assert.ok(proposals.includes(proposal), 'the late engine received the original proposal again');
    for (const [index, id] of originalVotes) assert.equal(voters.get(index), id, 'resent vote from signer ' + index);
    assert.equal(idOf(lateM.blocks[0]!), proposal);
    for (const m of all) assert.equal(idOf(m.blocks[0]!), idOf(running[0]!.blocks[0]!));
    assert.equal(lateM.blocks[0]!.commit.round, 0, 'decided in round 0: the resent frames reached the late engine');
    for (const m of all) assert.deepEqual(m.halts, []);
  } finally {
    await stopMembers(all);
    for (const t of transports) await t.close();
  }
});

/** The height of a vote's sign bytes when they are a precommit's, else null (layout: u8 type, chain id, u64 height). */
const precommitHeight = (msg: Bytes): bigint | null =>
  msg.length > 57 && msg[0] === VOTE_TYPE.PRECOMMIT ? new DataView(msg.buffer, msg.byteOffset + 49, 8).getBigUint64(0) : null;

test('a CryptoBackendError in block validation gives a nil prevote and no evidence', SLOW, async () => {
  const x = await getFour();
  // v_x is not the proposer of height 2, round 0. From its commit of height 1 until its height-2 prevote, verifying a
  // height-1 precommit fails in the backend: exactly the lastCommit check validateBlock runs on block 2.
  const vals2 = x.vals1.advance(1);
  const xi = allBut(proposerIndex(x, vals2, 0))[0]!;
  let armed = false;
  const base = createOpensslBackend();
  const failing: CryptoBackend = {
    ...base,
    verify: async (algo, pk, msg, ctx, sig) => {
      if (armed && precommitHeight(msg) === 1n) throw new CryptoBackendError('openssl', algo, new Error('injected failure'));
      return base.verify(algo, pk, msg, ctx, sig);
    },
  };
  const net = new InMemoryNetwork();
  const sent: P2PMessage[] = [];
  // A proposal timeout also produces a nil vote. Keep protocol time still while the
  // real signatures are in flight, and record the error before releasing the fault.
  const clock = new ManualClock(GENESIS_TIME_MS);
  let errorsAtPrevote = 0;
  let xPrevote2: Vote | undefined;
  const xAddress = validatorAddress(consKeyOf(x.f.core.cons[xi]!));
  net.setFilter((_from, _to, m) => {
    sent.push(m);
    if (m.t === 'VOTE' && equal(m.vote.validatorAddress, xAddress) && m.vote.type === VOTE_TYPE.PREVOTE && m.vote.height === 2n && xPrevote2 === undefined) {
      xPrevote2 = m.vote;
      errorsAtPrevote = counted(target, 'validate_backend_errors');
      armed = false;
    }
    return 'deliver';
  });
  const ms = await Promise.all([0, 1, 2, 3].map((i) => fourMember(x, net, `v${i}`, x.f.core.cons[i]!, {
    clock,
    ...(i === xi ? { backend: failing } : {}),
  })));
  const target = ms[xi]!;
  target.engine.on('block', (s) => {
    if (s.block.header.height === 1n) armed = true;
  });
  try {
    for (const m of ms) await startMember(m);
    const deadline = Date.now() + 3 * heightBudget(x.t);
    for (const height of [1n, 2n]) {
      // A full set of signatures can finalize immediately. Check the recorded step
      // so a member that already advanced cannot make the barrier miss its decision.
      await waitFor('all members decide height ' + height, () => ms.every((m) =>
        m.steps.some((s) => s.height === height && s.step === 'COMMIT')), deadline - Date.now());
      clock.advance(x.t.config.commitMs);
    }
    await waitFor('block 2 on every node', () => ms.every((m) => m.blocks.length >= 2), deadline - Date.now());
    assert.ok(xPrevote2 !== undefined);
    assert.ok(errorsAtPrevote >= 1, 'the backend error must precede the nil prevote');
    assert.equal(xPrevote2.round, 0);
    assert.equal(xPrevote2.blockId, null, 'the backend failure gives a nil prevote');
    assert.ok(counted(target, 'validate_backend_errors') >= 1, 'counted as a backend error');
    assert.equal(counted(target, 'blocks_invalid'), 0, 'not judged invalid');
    assert.deepEqual(target.evidence, [], 'no evidence');
    assert.equal(sent.filter((m) => m.t === 'EVIDENCE').length, 0, 'none gossiped');
    for (const m of ms) assert.equal(idOf(m.blocks[1]!), idOf(ms[0]!.blocks[1]!), `${m.id} commits the same block 2`);
    for (const m of ms) assert.deepEqual(m.halts, []);
  } finally {
    await stopMembers(ms);
    net.close();
  }
});

test('R69: a precommit that arrives after the first +2/3 but within commitMs is in the stored commit', SLOW, async () => {
  const x = await getFour();
  const slow = allBut(proposerIndex(x, x.vals1, 0))[0]!;
  const slowIndex = x.vals1.indexOf(validatorAddress(consKeyOf(x.f.core.cons[slow]!)));
  const net = new InMemoryNetwork();
  // Keep initial proposal setup within the height budget. The late vote still faces the real commitMs deadline.
  const config = { ...x.t.config, proposeMs: heightBudget(x.t) };
  const ms = await Promise.all([0, 1, 2, 3].map((i) => fourMember(x, net, `v${i}`, x.f.core.cons[i]!, { config })));
  const source = ms[slow]!;
  const isLateVote = (m: P2PMessage) => m.t === 'VOTE' && m.vote.validatorIndex === slowIndex &&
    m.vote.type === VOTE_TYPE.PRECOMMIT && m.vote.height === 1n && m.vote.round === 0;
  // Signing can finish in any order. Hold this validator's actual vote for each
  // recipient until that recipient decides with the other three signatures.
  const held = new Map<string, P2PMessage>();
  const decidedAt = new Map<string, number>();
  const receivedAt = new Map<string, number>();
  const delivered = new Map<string, Uint8Array>();
  net.setFilter((from, to, msg) => {
    if (!isLateVote(msg)) return 'deliver';
    if (from !== source.id) return 'drop';
    if (decidedAt.has(to)) return 'deliver';
    held.set(to, msg);
    return 'drop';
  });
  for (const m of ms) {
    if (m === source) continue;
    m.engine.on('step', (step) => {
      if (step.height !== 1n || step.step !== 'COMMIT' || decidedAt.has(m.id)) return;
      decidedAt.set(m.id, performance.now());
      const vote = held.get(m.id);
      if (vote) source.transport.send(m.id, vote);
    });
    m.transport.onMessage((_peer, msg) => {
      if (msg.t === 'VOTE' && isLateVote(msg) && !receivedAt.has(m.id)) {
        receivedAt.set(m.id, performance.now());
        delivered.set(m.id, Uint8Array.from(msg.vote.signature));
      }
    });
  }
  try {
    // A sync response must not supply the fourth signature instead of the delayed vote.
    for (const m of ms) await m.engine.start();
    await waitFor('block 1 on every node', () => ms.every((m) => m.blocks.length >= 1), 2 * heightBudget(x.t));
    for (const m of ms) {
      const s = m.blocks[0]!;
      assert.equal(s.commit.round, 0);
      assert.deepEqual(
        s.commit.signatures.map((e) => e.flag),
        [BLOCK_ID_FLAG.COMMIT, BLOCK_ID_FLAG.COMMIT, BLOCK_ID_FLAG.COMMIT, BLOCK_ID_FLAG.COMMIT],
        `${m.id}: all four precommits are in the commit`,
      );
      assert.equal(idOf(s), idOf(source.blocks[0]!));
      if (m === source) continue;
      const decided = decidedAt.get(m.id);
      const received = receivedAt.get(m.id);
      assert.ok(decided !== undefined && received !== undefined, `${m.id} decided and received the signed vote`);
      assert.ok(received > decided && received - decided < x.t.config.commitMs, `${m.id} received the late precommit inside the collection window`);
      assert.equal(s.commit.signatures[slowIndex]!.flag, BLOCK_ID_FLAG.COMMIT);
      assert.deepEqual(s.commit.signatures[slowIndex]!.signature, delivered.get(m.id), `${m.id} stored the actual delayed signature`);
    }
    for (const m of ms) assert.deepEqual(m.halts, []);
  } finally {
    await stopMembers(ms);
    net.close();
  }
});

/** A block store whose save fails at one height. */
class FailingStore extends BlockStore {
  readonly #at: bigint;
  readonly error = new Error('injected: disk full');
  constructor(at: bigint) {
    super(null);
    this.#at = at;
  }
  override save(e: StoredBlock): Promise<void> {
    return e.block.header.height === this.#at ? Promise.reject(this.error) : super.save(e);
  }
}

test('a failing store.save or afterCommit halts the engine with STORE and no further votes', SLOW, async () => {
  const t = await getTiming();
  const c = await getChainFx();
  const run = async (variant: 'save' | 'afterCommit'): Promise<void> => {
    const net = new InMemoryNetwork();
    net.join('watch');
    let order = 0;
    let haltOrder = -1;
    const emitted: { m: P2PMessage; order: number }[] = [];
    net.setFilter((from, to, m) => {
      if (from === 'v' && to === 'watch' && (m.t === 'VOTE' || m.t === 'PROPOSAL')) {
        emitted.push({ m, order: ++order });
      }
      return 'deliver';
    });
    const transport = net.join('v');
    const injected = new Error('injected: state write failed');
    const store = variant === 'save' ? new FailingStore(2n) : new BlockStore(null);
    const m = await member('v', transport, {
      genesis: c.genesis,
      chainId: c.chainId,
      genesisValidators: c.genesisValidators,
      keys: c.core.cons[0]!,
      config: t.config,
      store,
      afterCommit: variant === 'afterCommit' ? async (s) => {
        if (s.block.header.height === 2n) throw injected;
      } : undefined,
    });
    m.engine.on('halt', () => (haltOrder = ++order));
    try {
      await startMember(m);
      await waitFor(`${variant}: the halt`, () => m.halts.length > 0, 3 * heightBudget(t));
      assert.equal(m.halts.length, 1);
      assert.equal(m.halts[0]!.reason, 'STORE');
      assert.equal(m.halts[0]!.error, variant === 'save' ? (store as FailingStore).error : injected);
      assert.equal(m.blocks.length, 1, 'block 2 was never announced');
      assert.equal(m.store.height(), variant === 'save' ? 1n : 2n);
      await sleep(t.config.proposeMs + t.config.commitMs);
      assert.notEqual(haltOrder, -1, `${variant}: the halt event was observed`);
      assert.deepEqual(emitted.filter((event) => event.order > haltOrder).map((event) => event.m.t), [],
        `${variant}: the engine admitted no proposal or vote for delivery after the halt`);
      assert.equal(m.engine.state().height, 2n);
    } finally {
      await stopMembers([m]);
      net.close();
    }
  };
  await Promise.all([run('save'), run('afterCommit')]);
});

test('BLOCK_REQUEST is answered from the store outside the engine, rate-limited; an unknown height gets nothing', SLOW, async () => {
  const t = await getTiming();
  const c = await getChainFx();
  const net = new InMemoryNetwork();
  const m = await member('v', net.join('v'), { genesis: c.genesis, chainId: c.chainId, genesisValidators: c.genesisValidators, keys: c.core.cons[0]!, config: t.config });
  const asker = net.join('asker');
  const answers: Extract<P2PMessage, { t: 'BLOCK_RESPONSE' }>[] = [];
  asker.onMessage((_p, msg) => {
    if (msg.t === 'BLOCK_RESPONSE') answers.push(msg);
  });
  try {
    await startMember(m);
    await waitFor('2 blocks', () => m.blocks.length >= 2, 3 * heightBudget(t));
    for (const h of [0n, 999n, 1n]) asker.send('v', { t: 'BLOCK_REQUEST', height: h });
    await waitFor('the answer', () => answers.length >= 1, 5000);
    await sleep(300);
    assert.equal(answers.length, 1, 'heights 0 and 999 get nothing');
    const s1 = (await m.store.load(1n))!;
    assert.equal(hex(answers[0]!.block), hex(encodeBlock(s1.block)));
    assert.equal(hex(answers[0]!.commit), hex(encodeCommit(s1.commit)));
    // A flood within one second: 20 are answered, the rest dropped.
    await sleep(1100);
    answers.length = 0;
    for (let k = 0; k < 30; k++) asker.send('v', { t: 'BLOCK_REQUEST', height: 1n });
    await waitFor('20 answers', () => answers.length >= 20, 5000);
    await sleep(500);
    assert.equal(answers.length, 20);
    assert.deepEqual(m.halts, []);
  } finally {
    await stopMembers([m]);
    net.close();
  }
});

// ================================================================ RPC server

interface HttpReply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: any;
  /** Whether the server closed the connection after the reply. */
  closed: Promise<boolean>;
}

/** One HTTP request on a fresh connection to 127.0.0.1. */
const http = (port: number, method: string, path: string, o: { body?: Uint8Array; headers?: Record<string, string> } = {}): Promise<HttpReply> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: o.headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      const closed = new Promise<boolean>((r) => {
        res.socket.once('close', () => r(true));
        setTimeout(() => r(false), 1000).unref();
      });
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try {
          json = text === '' ? null : JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode!, headers: res.headers, text, json, closed });
      });
    });
    req.on('error', reject);
    req.end(o.body === undefined ? undefined : Buffer.from(o.body));
  });

const FIXED_STATUS: NodeStatus = {
  chainIdHex: '',
  chainName: 'qubitcent-app-test',
  moniker: 'rpc-test',
  height: '0',
  round: 0,
  step: 'NEW_HEIGHT',
  appHashHex: '',
  latestBlockTimeMs: '0',
  catchingUp: false,
  peers: 0,
  mempool: { txs: 0, bytes: 0 },
  votingPower: null,
  finality: { state: 'unverified', reason: 'NO_TRUST_ROOT' },
  invariants: 'ok',
  version: 'qubitcent/test',
};

/** An RPC server over an app at genesis with an empty block store; no node around it. */
const rpcAlone = async (status: NodeStatus = FIXED_STATUS, rpcMode?: NodeConfig['rpcMode'], log: Logger = silent) => {
  const f = await getAppFixture();
  const app = newApp(f.genesis, createOpensslBackend());
  await app.initChain();
  const mempool = new Mempool({ app, config: { ...DEFAULT_MEMPOOL_CONFIG } });
  const broadcasts: P2PMessage[] = [];
  const source: RpcSource = {
    status: () => status,
    genesisText: JSON.stringify(f.genesis),
    hrp: f.genesis.addressHrp,
    app,
    mempool,
    store: new BlockStore(null),
    stateStore: new StateStore(await tmp('qc-rpc-state-')),
    metrics: new Metrics(),
    transport: { broadcast: (m) => broadcasts.push(m), stats: () => ({ bytesIn: 0, bytesOut: 0, byType: {} }) },
    txLocation: () => null,
    penalties: () => [],
    invariants: () => ({ status: 'ok', report: null }),
    settled: async () => undefined,
  };
  const rpc = await RpcServer.listen({ host: '127.0.0.1', port: 0, rpcMode, corsOrigins: ['https://explorer.example'], source, log });
  return { rpc, port: rpc.port(), app, mempool, broadcasts, f, source, stateStore: source.stateStore, store: source.store };
};

test('rpc: observer exposes only canonical proof reads and hides private status and pending data', async () => {
  const { rpc, port, f, source, mempool } = await rpcAlone({
    ...FIXED_STATUS, signingPausedUntil: '7',
    finality: { state: 'final', reason: 'verified', trustRoot: { height: '1', hash: '', sources: ['internal'], ageMs: '1' } },
  }, 'observer');
  try {
    const status = await http(port, 'GET', '/status');
    assert.equal(status.headers['cache-control'], 'no-store');
    assert.equal(status.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(status.json, {
      rpcMode: 'observer', chainIdHex: '', chainName: FIXED_STATUS.chainName, height: '0', step: FIXED_STATUS.step,
      appHashHex: '', latestBlockTimeMs: '0', catchingUp: false, votingPower: null, finality: { state: 'final' }, invariants: 'ok',
    });
    assert.equal((await http(port, 'GET', '/genesis')).text, source.genesisText);
    const target = '/account/' + encodeAddress('tqc', f.ids.alice);
    const pending = await mempool.add(f.tx.aliceSeq0);
    assert.equal(pending.code, 'OK');
    const proof = await http(port, 'GET', target + '?prove=1');
    assert.equal(proof.status, 200);
    assert.ok(proof.json.proof);
    assert.equal(proof.json.account.sequence, '0');
    assert.ok(!('nextSequence' in proof.json));
    for (const path of [
      '/tx/' + hex(pending.txId), '/tx/' + hex(pending.txId) + '?prove=1',
      '/events', '/metrics', '/snapshot/latest', '/blocks', '/mempool', '/invariants',
      '/validators', '/penalties', '/unbonding', '/commit/1', '/block/latest', '/block/1?encoding=base64',
      target, target + '?prove=0', target + '?prove=1&prove=0', '/%73tatus', '/metrics/../status', '//status', '/status?x',
    ]) assert.equal((await http(port, 'GET', path)).status, 404, path);
    const preflight = await http(port, 'OPTIONS', '/status', { headers: { Origin: 'https://explorer.example' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-methods'], 'GET');
    assert.equal(preflight.headers['access-control-allow-origin'], 'https://explorer.example');
    assert.equal((await http(port, 'OPTIONS', '/tx')).status, 404);
    const denied = await http(port, 'GET', '/status', { headers: { Origin: 'https://other.example' } });
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
    const extra = { ...f.genesis, validators: f.genesis.validators.map((v) => ({ ...v, note: 'internal' })) };
    await assert.rejects(RpcServer.listen({
      host: '127.0.0.1', port: 0, rpcMode: 'observer', corsOrigins: [], source: { ...source, genesisText: JSON.stringify(extra) },
    }), /unexpected genesis field/);
  } finally {
    await rpc.close();
  }
});

test('rpc: observer rejects writes before 100 Continue and never admits transactions', async () => {
  const { rpc, port, f, broadcasts, mempool } = await rpcAlone(FIXED_STATUS, 'observer');
  try {
    const code = await new Promise<number>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port, path: '/tx', method: 'POST', agent: false,
        headers: { Expect: '100-continue', 'Content-Length': '1024' },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode!));
      });
      req.once('continue', () => reject(new Error('observer invited an upload')));
      req.once('error', reject);
      req.setTimeout(3000, () => req.destroy(new Error('observer waited for a request body')));
      req.flushHeaders();
    });
    assert.equal(code, 405);
    const rejected = await http(port, 'POST', '/tx', { body: f.tx.aliceSeq0 });
    assert.equal(rejected.status, 405);
    assert.equal(rejected.headers.allow, 'GET, OPTIONS');
    assert.equal(rejected.headers.connection, 'close');
    assert.equal((await http(port, 'HEAD', '/status')).status, 405);
    const body = await http(port, 'GET', '/status', { headers: { 'Content-Length': '1' }, body: Uint8Array.of(1) });
    assert.equal(body.status, 400);
    assert.equal(body.json.code, 'BODY_NOT_ALLOWED');
    assert.equal(mempool.size().txs, 0);
    assert.deepEqual(broadcasts, []);
  } finally {
    await rpc.close();
  }
});

test('rpc: observer caps serialized replies and logs failed lookups without identifiers', async () => {
  const messages: string[] = [];
  const { rpc, port, source } = await rpcAlone(FIXED_STATUS, 'observer', (_, message) => messages.push(message));
  try {
    source.status = () => ({ ...FIXED_STATUS, chainName: 'x'.repeat(16 * 1024 * 1024) });
    const large = await http(port, 'GET', '/status');
    assert.equal(large.status, 503);
    assert.deepEqual(large.json, { code: 'RESPONSE_TOO_LARGE' });
    source.txLocation = (id) => { throw new Error('lookup failed for ' + id); };
    const failed = await http(port, 'GET', '/tx/' + 'ab'.repeat(48));
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.json, { code: 'INTERNAL' });
    assert.deepEqual(messages, ['observer RPC: GET /tx failed']);
  } finally {
    await rpc.close();
  }
});

test('rpc: observer bounds in-flight reads and recovers after they finish', async () => {
  const { rpc, port, f, source } = await rpcAlone(FIXED_STATUS, 'observer');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  source.settled = () => { reads++; return gate; };
  const target = '/account/' + encodeAddress('tqc', f.ids.alice) + '?prove=1';
  const pending = Promise.all(Array.from({ length: 4 }, () => http(port, 'GET', target)));
  try {
    await waitFor('four account reads', () => reads === 4, 3000);
    const busy = await http(port, 'GET', '/status');
    assert.equal(busy.status, 429);
    assert.equal(busy.headers['retry-after'], '1');
    release();
    assert.ok((await pending).every((reply) => reply.status === 200));
    assert.equal((await http(port, 'GET', '/status')).status, 200);
  } finally {
    release();
    await rpc.close();
  }
});

test('rpc: receipt queries are opt-in on research profiles and unavailable to mainnet observers', async () => {
  const { rpc, source, f } = await rpcAlone();
  const target = '/tx/' + 'ab'.repeat(48);
  try {
    for (const profile of ['devnet', 'testnet', 'mainnet'] as const) {
      const genesis: Genesis = { ...f.genesis, networkProfile: profile, addressHrp: profile === 'mainnet' ? 'qc' : 'tqc' };
      const app = new QubitcentApp({ genesis, registry: registryForProfile(profile), backend: createOpensslBackend(), strict: true });
      await app.initChain();
      const server = await RpcServer.listen({
        host: '127.0.0.1', port: 0, rpcMode: 'observer', corsOrigins: [],
        source: { ...source, app, hrp: genesis.addressHrp, genesisText: JSON.stringify(genesis) },
      });
      try {
        const preflight = async (url: string) => (await http(server.port(), 'OPTIONS', url)).status;
        assert.equal(await preflight(target), 204);
        assert.equal(await preflight(target + '?prove=1'), profile === 'mainnet' ? 404 : 204);
        assert.equal(await preflight(target.toUpperCase() + '?prove=1'), 404);
      } finally { await server.close(); }
    }
  } finally { await rpc.close(); }
});

test('rpc: snapshot replay budget checks the complete prefix including the successor', async (t) => {
  const { rpc, port, stateStore, store } = await rpcAlone();
  try {
    let tip = 101n;
    let base = 1n;
    let cold = false;
    t.mock.method(store, 'height', () => tip);
    t.mock.method(store, 'base', () => base);
    t.mock.method(store, 'snapshotReplayBytes', (top: bigint) => cold ? null : Number(top) * 100);
    const choose = (bytes: string) => http(port, 'GET', `/snapshot/latest?maxHeight=106&maxReplayBytes=${bytes}`);
    await stateStore.saveSnapshot({ height: 100n, appHash: '00'.repeat(48), state: '{}' });
    assert.equal((await choose('10099')).status, 404, 'no short checkpoint on an older installation');
    await stateStore.saveSnapshot({ height: 10n, appHash: '11'.repeat(48), state: '{}' });
    assert.equal((await choose('10100')).json.height, '100');
    assert.equal((await choose('10099')).json.height, '10');
    assert.equal((await choose('1099')).status, 404, 'even the short replay exceeds this budget');
    cold = true;
    assert.equal((await choose('1100')).json.height, '100', 'unknown sizes preserve legacy selection');
    cold = false;
    tip = 100n;
    assert.equal((await choose('10100')).json.height, '10', 'a snapshot at the tip has no successor');
    base = 2n;
    assert.equal((await choose('10100')).status, 404, 'a pruned prefix cannot support full replay');
    assert.equal((await http(port, 'GET', '/snapshot/latest?maxHeight=106')).json.height, '100', 'legacy lookup remains available');
    for (const bytes of ['0', '01', '-1', '1e2', '268435457', '1&maxReplayBytes=2']) {
      assert.equal((await choose(bytes)).status, 400, bytes);
    }
    assert.equal((await http(port, 'GET', '/snapshot/latest?maxReplayBytes=1')).status, 400);
  } finally {
    await rpc.close();
  }
});

test('rpc rejects malformed tx with the error code', async () => {
  const { rpc, port } = await rpcAlone();
  try {
    const r = await http(port, 'POST', '/tx', { body: new Uint8Array(100).fill(1) });
    assert.equal(r.status, 400);
    assert.equal(typeof r.json.code, 'string');
    assert.match(r.json.code, /^E_/);
    assert.equal(typeof r.json.step, 'number');
    assert.equal(typeof r.json.message, 'string');
    const empty = await http(port, 'POST', '/tx', { body: new Uint8Array(0) });
    assert.equal(empty.status, 400);
    assert.match(empty.json.code, /^E_/);
  } finally {
    await rpc.close();
  }
});

test('a transient recheck outage preserves dependent transactions and RPC resumes with the correct next sequence', async (t) => {
  const { rpc, port, app, mempool, f } = await rpcAlone();
  try {
    const add = (body: Bytes) => http(port, 'POST', '/tx', { body });
    const account = () => http(port, 'GET', '/account/' + encodeAddress('tqc', f.ids.alice));
    for (const tx of [f.tx.bobSeq0, f.tx.aliceSeq0, f.tx.aliceSeq1]) assert.equal((await add(tx)).json.code, 'OK');
    const check = app.checkTx.bind(app);
    let unavailable = true;
    let attempts = 0;
    t.mock.method(app, 'checkTx', async (tx: Bytes, mode: 'NEW' | 'RECHECK') => {
      if (mode === 'RECHECK') {
        attempts++;
        if (unavailable && equal(tx, f.tx.aliceSeq0)) {
          return { ok: false, code: 'M_BACKEND', txId: new Uint8Array(), wtxId: new Uint8Array() };
        }
      }
      return check(tx, mode);
    });
    await app.finalizeBlock({ height: 1n, timeMs: BigInt(f.genesis.genesisTimeMs) + 5000n, txs: [], lastCommit: [], misbehavior: [] });
    await mempool.update(1n, [], async () => { await app.commit(); });
    assert.equal(attempts, 2);
    assert.equal(mempool.size().txs, 3);
    const waiting = await account();
    assert.deepEqual([waiting.status, waiting.json.code], [503, 'M_BACKEND']);
    assert.equal((await add(f.tx.aliceSeq2)).json.code, 'M_BACKEND');
    unavailable = false;
    assert.equal((await add(f.tx.aliceSeq2)).json.code, 'OK');
    assert.equal(attempts, 5, 'retry resumes at the failed item without reapplying the verified prefix');
    assert.equal((await account()).json.nextSequence, '3');
    assert.equal(mempool.size().txs, 4);
  } finally {
    await rpc.close();
  }
});

test('halted RPC refuses transaction admission and state-dependent queries', async () => {
  const { rpc, port, f, mempool, broadcasts } = await rpcAlone({
    ...FIXED_STATUS, step: 'HALTED', finality: { state: 'halted', reason: 'STORE' },
  });
  try {
    const post = await http(port, 'POST', '/tx', { body: f.tx.aliceSeq0 });
    assert.deepEqual([post.status, post.json.code], [503, 'NODE_HALTED']);
    const validators = await http(port, 'GET', '/validators');
    assert.deepEqual([validators.status, validators.json.code], [503, 'NODE_HALTED']);
    assert.deepEqual(mempool.size(), { txs: 0, bytes: 0 });
    assert.deepEqual(broadcasts, []);
    assert.equal((await http(port, 'GET', '/status')).json.finality.reason, 'STORE');
  } finally {
    await rpc.close();
  }
});

test('POST /tx above 48 KiB returns E_SIZE; above 128 KiB 413 and a closed connection', async () => {
  const { rpc, port } = await rpcAlone();
  try {
    const big = await http(port, 'POST', '/tx', { body: new Uint8Array(49_153) });
    assert.equal(big.status, 400);
    assert.deepEqual([big.json.code, big.json.step], ['E_SIZE', 1]);
    const max = await http(port, 'POST', '/tx', { body: new Uint8Array(MAX_TX_BODY_BYTES) });
    assert.equal(max.status, 400, 'exactly 128 KiB is read');
    assert.equal(max.json.code, 'E_SIZE');
    const over = await http(port, 'POST', '/tx', { body: new Uint8Array(MAX_TX_BODY_BYTES + 1) });
    assert.equal(over.status, 413);
    assert.deepEqual(over.json, { code: 'TOO_LARGE' });
    assert.equal(over.headers.connection, 'close');
    assert.equal(await over.closed, true, 'the server closed the connection');
  } finally {
    await rpc.close();
  }
});

test('rpc: loopback full RPC refuses foreign Host names used for DNS rebinding', async () => {
  const { rpc, port, broadcasts } = await rpcAlone();
  const observer = await rpcAlone(FIXED_STATUS, 'observer');
  try {
    for (const [host, allowed] of [
      [`127.0.0.1:${port}`, true],
      [`localhost:${port}`, true],
      ['[::1]', true],
      ['wallet.localhost:5173', true],
      ['evil.example', false],
      [`evil.example:${port}`, false],
      ['127.0.0.1.evil.example', false],
      ['localhost.evil.example', false],
    ] as const) {
      const r = await http(port, 'GET', '/status', { headers: { Host: host, Origin: 'https://evil.example' } });
      assert.equal(r.status, allowed ? 200 : 403, host);
      assert.equal(r.headers['access-control-allow-origin'], undefined, host);
      if (!allowed) assert.deepEqual(r.json, { code: 'HOST_NOT_ALLOWED' }, host);
    }
    const post = await http(port, 'POST', '/tx', { headers: { Host: 'evil.example' }, body: new Uint8Array(16) });
    assert.deepEqual([post.status, post.json], [403, { code: 'HOST_NOT_ALLOWED' }]);
    assert.equal(broadcasts.length, 0);
    // A TLS gateway forwards the public name to an observer, which serves public reads only.
    assert.equal((await http(observer.port, 'GET', '/status', { headers: { Host: 'observer.example' } })).status, 200);
  } finally {
    await rpc.close();
    await observer.rpc.close();
  }
});

test('rpc: full RPC exposes Prometheus metrics; an observer does not', async () => {
  const { rpc, port, source } = await rpcAlone({ ...FIXED_STATUS, height: '42', peers: 3, step: 'HALTED', latestBlockTimeMs: '1797300000500' });
  const observer = await rpcAlone(FIXED_STATUS, 'observer');
  try {
    source.metrics.observe('verify_ms', 4);
    source.metrics.count('votes signed');
    const r = await http(port, 'GET', '/metrics?format=prometheus');
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'text/plain; version=0.0.4; charset=utf-8');
    for (const line of ['qubitcent_height 42', 'qubitcent_peers 3', 'qubitcent_halted 1', 'qubitcent_catching_up 0',
      'qubitcent_latest_block_time_seconds 1797300000.500', 'qubitcent_timing_milliseconds{name="verify_ms",quantile="0.95"} 4',
      'qubitcent_events_total{name="votes_signed"} 1', 'qubitcent_p2p_bytes_total{direction="in"} 0', '# TYPE qubitcent_height gauge']) {
      assert.ok(r.text.split('\n').includes(line), line);
    }
    assert.match(r.text, /^qubitcent_node_info\{chain_id="",chain_name="qubitcent-app-test",moniker="rpc-test",version="[^"]+"\} 1$/m);
    assert.equal((await http(port, 'GET', '/metrics')).json.p2p.bytesIn, 0, 'JSON stays the default');
    assert.equal((await http(observer.port, 'GET', '/metrics?format=prometheus')).status, 404);
  } finally {
    await rpc.close();
    await observer.rpc.close();
  }
});

test('rpc: CORS, routing errors, parameters, duplicates and the event stream', async () => {
  const { rpc, port, broadcasts, f, stateStore } = await rpcAlone();
  try {
    // CORS: local origins and configured ones are echoed, others get nothing.
    const pre = await http(port, 'OPTIONS', '/tx', { headers: { Origin: 'http://localhost:5173' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers['access-control-allow-origin'], 'http://localhost:5173');
    assert.equal(pre.headers['access-control-allow-methods'], 'GET, POST');
    assert.equal(pre.headers['access-control-allow-headers'], 'content-type');
    for (const [origin, allowed] of [
      ['http://127.0.0.1:8080', true],
      ['http://[::1]', true],
      ['https://explorer.example', true],
      ['http://localhost.evil.example', false],
      ['https://evil.example', false],
    ] as const) {
      const r = await http(port, 'GET', '/status', { headers: { Origin: origin } });
      assert.equal(r.status, 200);
      assert.equal(r.headers['access-control-allow-origin'], allowed ? origin : undefined, origin);
      assert.equal(r.headers.vary, 'Origin');
    }
    assert.deepEqual((await http(port, 'GET', '/status')).json, FIXED_STATUS);
    assert.deepEqual(JSON.parse((await http(port, 'GET', '/genesis')).text), f.genesis);

    // Routing and parameters.
    const nf = await http(port, 'GET', '/nope');
    assert.deepEqual([nf.status, nf.json], [404, { code: 'NOT_FOUND' }]);
    assert.equal((await http(port, 'DELETE', '/status')).status, 405);
    assert.equal((await http(port, 'GET', '/tx')).status, 405);
    for (const q of ['limit=0', 'limit=101', 'limit=x', 'from=-1']) assert.equal((await http(port, 'GET', `/blocks?${q}`)).json.code, 'BAD_REQUEST', q);
    assert.deepEqual((await http(port, 'GET', '/blocks')).json, []);
    assert.equal((await http(port, 'GET', '/block/1')).status, 404);
    assert.equal((await http(port, 'GET', '/block/latest')).status, 404);
    assert.equal((await http(port, 'GET', '/block/1x')).status, 400);
    assert.equal((await http(port, 'GET', '/block/%E0')).status, 400, 'a malformed escape is a bad request');
    assert.equal((await http(port, 'GET', '/penalties?limit=101')).status, 400);
    assert.equal((await http(port, 'GET', '/snapshot/latest')).status, 404);
    await stateStore.saveSnapshot({ height: 500n, appHash: '00'.repeat(48), state: '{}' });
    await stateStore.saveSnapshot({ height: 600n, appHash: '11'.repeat(48), state: '{}' });
    assert.equal((await http(port, 'GET', '/snapshot/latest?maxHeight=nope')).status, 400);
    assert.equal((await http(port, 'GET', '/snapshot/latest?maxHeight=18446744073709551616')).status, 400);
    const boundedSnapshot = await http(port, 'GET', '/snapshot/latest?maxHeight=511');
    assert.equal(boundedSnapshot.status, 200);
    assert.equal(boundedSnapshot.json.height, '500', 'a too-new latest snapshot falls back to the highest retained bounded checkpoint');
    const bad = await http(port, 'GET', '/account/qc1notanaddress');
    assert.deepEqual([bad.status, bad.json.code], [400, 'BAD_ADDRESS']);
    const alice = encodeAddress('tqc', f.ids.alice);
    const acct = await http(port, 'GET', `/account/${alice}`);
    assert.equal(acct.status, 200);
    assert.deepEqual([acct.json.height, acct.json.nextSequence, acct.json.account.balance], ['0', '0', BIG_BALANCE.toString(10)]);

    // An event stream receives what is published.
    const events: string[] = [];
    const sse = request({ host: '127.0.0.1', port, path: '/events', agent: false });
    const opened = new Promise<IncomingMessage>((r) => sse.on('response', r));
    sse.end();
    const res = await opened;
    assert.equal(res.headers['content-type'], 'text/event-stream');
    res.setEncoding('utf8');
    res.on('data', (c: string) => events.push(c));

    // A transaction: accepted, broadcast, pending; the same again is M_DUPLICATE with the original id.
    const ok = await http(port, 'POST', '/tx', { body: f.tx.aliceSeq0 });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.code, 'OK');
    assert.match(ok.json.txIdHex, /^[0-9a-f]+$/);
    assert.match(ok.json.fee, /^[0-9]+$/);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0]!.t, 'TX');
    const dup = await http(port, 'POST', '/tx', { body: f.tx.aliceSeq0Resigned });
    assert.deepEqual([dup.status, dup.json.code, dup.json.txIdHex], [200, 'M_DUPLICATE', ok.json.txIdHex]);
    assert.equal(broadcasts.length, 1, 'only accepted transactions are broadcast');
    assert.deepEqual((await http(port, 'GET', `/tx/${ok.json.txIdHex}`)).json, { txIdHex: ok.json.txIdHex, pending: true });
    assert.deepEqual((await http(port, 'GET', `/tx/${ok.json.txIdHex}?prove=1`)).json, { txIdHex: ok.json.txIdHex, pending: true });
    assert.equal((await http(port, 'GET', `/tx/${'00'.repeat(32)}`)).status, 404);
    const mp = await http(port, 'GET', '/mempool');
    assert.deepEqual([mp.json.txs, mp.json.txIdsHex], [1, [ok.json.txIdHex]]);
    assert.equal((await http(port, 'GET', `/account/${alice}`)).json.nextSequence, '1', 'the pending transaction counts');

    rpc.publish('step', { height: 7n, round: 1, step: 'PREVOTE' });
    await waitFor('the step event', () => events.join('').includes('event: step'), 2000);
    assert.ok(events.join('').includes('event: step\ndata: {"height":"7","round":1,"step":"PREVOTE"}\n\n'));

    // A client that stops reading is dropped once more than 1 MiB waits for it: when it reads again, the stream
    // ends long before all that was published.
    res.pause();
    const closed = new Promise<void>((r) => res.socket.once('close', () => r()));
    const blob = 'x'.repeat(100_000);
    const published = 400 * blob.length;
    for (let k = 0; k < 400; k++) {
      rpc.publish('tx', { txIdHex: blob, code: 'OK' });
      if (k % 20 === 0) await sleep(5);
    }
    res.resume();
    assert.equal(await closedWithin(closed, 5000), true, 'the slow client was dropped');
    const received = events.reduce((n, c) => n + c.length, 0);
    assert.ok(received < published / 2, `received ${received} of ${published} bytes`);
  } finally {
    await rpc.close();
  }
});

// ================================================================ the node

/** A node home in ruling 1's layout: config.json (ports 0), genesis.json and, for a validator, its key files. */
const makeHome = async (o: { genesis: Genesis; config: Record<string, unknown>; keys?: SuiteKeys[] }): Promise<string> => {
  const home = await tmp('qc-home-');
  await writeFile(join(home, 'genesis.json'), JSON.stringify(o.genesis, null, 2));
  await writeFile(join(home, 'config.json'), JSON.stringify({ p2pPort: 0, rpcPort: 0, ...o.config }, null, 2));
  for (const k of o.keys ?? []) await FilePrivVal.addKeyFile(join(home, 'privval'), k);
  return home;
};

const startHome = async (home: string, patch: Partial<NodeConfig> = {}): Promise<QubitcentNode> =>
  QubitcentNode.start({ ...(await loadNodeConfig(home)), ...patch }, { log: silent });

/** The error a start fails with; a node that starts after all is stopped, and the result is null. */
const startError = async (home: string, patch: Partial<NodeConfig> = {}): Promise<unknown> =>
  startHome(home, patch).then(
    async (n) => {
      await n.stop();
      return null;
    },
    (e: unknown) => e,
  );

/** A copy of a home without its privval directory (whose lock and keys belong to the original). */
const copyHome = (from: string, to: string): void => {
  cpSync(from, to, { recursive: true, filter: (src) => !src.slice(from.length).split(/[\\/]/).includes('privval') });
};

const statePath = (home: string): string => join(home, 'data', 'state', 'state.json');

/** What one run of a one-validator node recorded: its home, state copies, and real RPC replies. */
interface Run {
  c: ChainFx;
  /** Node A's home, stopped; a validator holding the old and the new consensus key. */
  home: string;
  /** A copy taken when the block with the key rotation's validator updates was committed. */
  homeAtRotation: string;
  rotationHeight: bigint;
  /** Block store height at the stop. */
  top: bigint;
  appHashes: Map<bigint, string>;
  stateCopies: Map<bigint, string>;
  posts: Record<'aliceSeq0' | 'bobSeq0' | 'aliceSeq1' | 'rotate', HttpReply>;
  committed: HttpReply;
  /** GET /account/alice?prove=1 after all four committed, and GET /light/<its height + 1>. */
  account: HttpReply;
  light: HttpReply;
  status: HttpReply;
  block: HttpReply;
  blocks: HttpReply;
  validators: HttpReply;
  metrics: HttpReply;
  invariants: HttpReply;
  trustRoot: HttpReply;
  commit: HttpReply;
  snapshot: HttpReply;
  sse: string;
}

let run: Promise<Run> | undefined;
const getRun = (): Promise<Run> =>
  (run ??= (async () => {
    const t = await getTiming();
    const c = await getChainFx();
    const home = await makeHome({
      genesis: c.genesis,
      // An archive: later tests read, copy and serve its whole history (a pruning node would drop
      // block 1, whose genesis time is years before the other blocks).
      config: { moniker: 'a', validator: true, archive: true, snapshotInterval: 2, engine: t.config },
      keys: [c.core.cons[0]!, c.newConsKeys],
    });
    const homeAtRotation = join(await tmp('qc-home-r-'), 'home');
    const stateCopies = new Map<bigint, string>();
    const appHashes = new Map<bigint, string>();
    let rotationHeight = 0n;
    const node = await startHome(home);
    try {
      node.engine.on('block', (s) => {
        const h = s.block.header.height;
        stateCopies.set(h, readFileSync(statePath(home), 'utf8'));
        appHashes.set(h, hex(node.app.info().lastAppHash));
        if (s.validatorUpdates.length > 0 && rotationHeight === 0n) {
          rotationHeight = h;
          copyHome(home, homeAtRotation);
        }
      });
      const port = node.rpcPort();
      let sse = '';
      const sseReq = request({ host: '127.0.0.1', port, path: '/events', agent: false });
      sseReq.on('response', (res) => {
        res.setEncoding('utf8');
        res.on('data', (x: string) => (sse += x));
      });
      sseReq.on('error', () => undefined);
      sseReq.end();

      // Posted once block 1 is in, so the rotation lands at a height with a saved state before it.
      await waitFor('block 1', () => stateCopies.has(1n), 3 * heightBudget(t));
      const posts = {} as Run['posts'];
      for (const name of ['aliceSeq0', 'bobSeq0', 'aliceSeq1', 'rotate'] as const) posts[name] = await http(port, 'POST', '/tx', { body: c.tx[name] });
      const ids = Object.values(posts).map((r) => r.json.txIdHex as string);
      const heights = new Map<string, bigint>();
      const deadline = Date.now() + 6 * heightBudget(t);
      while (heights.size < ids.length) {
        if (Date.now() > deadline) throw new Error('timed out waiting for the four transactions');
        for (const id of ids) {
          if (heights.has(id)) continue;
          const r = await http(port, 'GET', `/tx/${id}`);
          if (r.status === 200 && r.json.height !== undefined) heights.set(id, BigInt(r.json.height));
        }
        await sleep(50);
      }
      const committed = await http(port, 'GET', `/tx/${posts.aliceSeq0.json.txIdHex}`);
      const account = await http(port, 'GET', `/account/${encodeAddress('tqc', c.ids.alice)}?prove=1`);
      const x = BigInt(account.json.height);
      await waitFor(`committed block ${x + 1n}`, () => stateCopies.has(x + 1n), 3 * heightBudget(t));
      const light = await http(port, 'GET', `/light/${x + 1n}`);
      await waitFor('the rotation', () => rotationHeight > 0n, 3 * heightBudget(t));
      await waitFor(`committed block ${rotationHeight + 3n}`, () => stateCopies.has(rotationHeight + 3n), 6 * heightBudget(t));
      const txHeight = heights.get(posts.aliceSeq0.json.txIdHex)!;
      const r: Omit<Run, 'top'> = {
        c,
        home,
        homeAtRotation,
        rotationHeight,
        appHashes,
        stateCopies,
        posts,
        committed,
        account,
        light,
        status: await http(port, 'GET', '/status'),
        block: await http(port, 'GET', `/block/${txHeight}`),
        blocks: await http(port, 'GET', '/blocks?limit=100'),
        validators: await http(port, 'GET', '/validators'),
        metrics: await http(port, 'GET', '/metrics'),
        invariants: await http(port, 'GET', '/invariants'),
        trustRoot: await http(port, 'GET', `/trust-root/${txHeight}`),
        commit: await http(port, 'GET', `/commit/${txHeight}`),
        snapshot: await http(port, 'GET', '/snapshot/latest'),
        sse: '',
      };
      await node.stop();
      r.sse = sse;
      sseReq.destroy();
      return { ...r, top: node.blocks.height() };
    } finally {
      await node.stop();
    }
  })());

test('rpc: voting power detects two-key blocking at exactly one third, even above safe integer range', async () => {
  const { genesis, core } = await getAppFixture();
  const operators = [core.alice, core.bob, core.val1, core.val2, ...core.cons.slice(0, 3)];
  const accounts = operators.map((k) => ({ policy: hex(encodePolicy(policyOf(k))), balance: '0' }));
  const unit = 10n ** 16n;
  // Six keys of weight 2u, one of weight 3u or 3u-1. Peer count stays zero in both runs.
  for (const gap of [1n, 0n]) {
    const total = 15n * unit - gap;
    const candidate = {
      ...genesis, accounts, params: { ...genesis.params, powerReduction: '1' },
      genesisSupply: (total + BigInt(genesis.reserve)).toString(10),
      validators: accounts.map(({ policy }, i) => ({
        operatorPolicy: policy, consKey: hex(consKeyOf(core.lightVals[i]!)),
        selfBond: (i === 6 ? 3n * unit - gap : 2n * unit).toString(10),
      })),
    };
    const node = await startHome(await makeHome({ genesis: candidate, config: { moniker: 'observer' } }));
    try {
      const status = (await http(node.rpcPort(), 'GET', '/status')).json as NodeStatus;
      assert.equal(status.height, '0');
      assert.equal(status.peers, 0);
      const expected = {
        validatorKeys: 7, totalVotingPower: total.toString(10),
        minimumCommitPower: (10n * unit + 1n - gap).toString(10), minimumBlockingPower: (5n * unit).toString(10),
        minimumCommitKeys: 5, minimumBlockingKeys: gap === 0n ? 2 : 3, twoKeysCanBlock: gap === 0n,
      };
      assert.deepEqual(status.votingPower, { current: { ...expected, height: '1' }, next: { ...expected, height: '2' } });
      const summary = node.status().votingPower!.current;
      assert.ok(Object.isFrozen(summary));
      assert.equal(node.status().votingPower!.current, summary);
    } finally {
      await node.stop();
    }
  }
});

test('rpc: observer preserves committed receipt and light client evidence after a key rotation', SLOW, async (t) => {
  const r = await getRun();
  const work = join(await tmp('qc-observer-'), 'home');
  copyHome(r.home, work);
  // Startup replays and indexes history in one pass: each stored block is read once.
  const reads = new Map<bigint, number>();
  const original = BlockStore.prototype.load;
  const counting = t.mock.method(BlockStore.prototype, 'load', function (this: BlockStore, h: bigint) {
    reads.set(h, (reads.get(h) ?? 0) + 1);
    return original.call(this, h);
  });
  const node = await startHome(work, { validator: false, rpcMode: 'observer' });
  counting.mock.restore();
  try {
    // Before the change every height was read twice (replay, then indexing). Consensus startup may
    // still read the newest blocks again; older history must be read exactly once.
    const top = node.blocks.height();
    const again = [...reads].filter(([h, n]) => n > 1 && h < top - 1n).map(([h, n]) => `${h}:${n}`);
    console.log(`startup block reads: ${JSON.stringify(Object.fromEntries([...reads].map(([h, n]) => [String(h), n])))}`);
    assert.ok(reads.size >= Number(top) && top > 2n, 'the restarted node replayed stored history');
    assert.deepEqual(again, [], 'older history is read once during startup');
    const read = (target: string) => http(node.rpcPort(), 'GET', target);
    const tx = r.committed.json;
    assert.equal((await read('/status')).json.rpcMode, 'observer');
    assert.deepEqual((await read('/tx/' + tx.txIdHex)).json, tx);
    assert.deepEqual((await read('/trust-root/' + tx.height)).json, r.trustRoot.json);
    const block = await read('/block/' + tx.height);
    const { height, blockHex, results } = r.block.json;
    assert.deepEqual(block.json, { height, blockHex, results });
    assert.ok(Buffer.byteLength(block.text) < Buffer.byteLength(r.block.text));
    const target = '/tx/' + tx.txIdHex;
    for (const suffix of ['?prove=0', '?prove=1&prove=1', '?prove=%31', '?prove=1&x=1', '?prove=1&']) {
      assert.equal((await read(target + suffix)).status, 404, suffix);
    }
    const load = node.blocks.load.bind(node.blocks);
    let loads = 0;
    t.mock.method(node.blocks, 'load', async (h: bigint) => {
      loads++;
      if (loads === 1) throw new Error('test read unavailable');
      return load(h);
    });
    assert.equal((await read(target + '?prove=1')).status, 500);
    const [compact, repeated] = await Promise.all([read(target + '?prove=1'), read(target + '?prove=1')]);
    assert.equal(loads, 2, 'one shared read after the initial failure');
    assert.deepEqual(compact.json, repeated.json);
    assert.equal(compact.status, 200);
    assert.ok(Buffer.byteLength(compact.text) < Buffer.byteLength(block.text));
    const { proof, ...location } = compact.json;
    assert.deepEqual(location, tx);
    assert.deepEqual(Object.keys(proof).sort(), ['resultPath', 'total', 'txHex', 'txPath', 'version']);
    assert.equal(proof.version, 1);
    const { txs, header } = decodeBlock(fromHex(blockHex));
    assert.equal(proof.total, txs.length);
    assert.equal(proof.txHex, hex(txs[tx.index]!));
    const successor = decodeHeader(fromHex((await read('/light/' + (BigInt(height) + 1n))).json.header));
    assert.deepEqual(successor.lastBlockId, headerHash(header));
    const leaf = encodeResultLeaf({ txId: fromHex(tx.txIdHex), code: tx.code, fee: BigInt(tx.fee), weight: BigInt(tx.weight) });
    assert.ok(verifyMerkleProof(sha256, header.dataHash, sha256(fromHex(proof.txHex)), tx.index, proof.total, proof.txPath.map(fromHex)));
    assert.ok(verifyMerkleProof(sha256, successor.lastResultsHash, leaf, tx.index, proof.total, proof.resultPath.map(fromHex)));
    assert.deepEqual((await read('/light/' + r.light.json.height)).json, r.light.json);
    assert.equal((await read('/light/latest')).json.height, r.top.toString(10));
    assert.equal((await read('/light/' + (r.top + 1n))).status, 404);
    t.mock.method(node.blocks, 'base', () => BigInt(height) + 1n);
    assert.equal((await read(target + '?prove=1')).status, 404, 'pruned proof is never served from cache');
  } finally {
    await node.stop();
  }
});

test('rpc: post tx, get status, get account with proof', SLOW, async () => {
  const r = await getRun();
  for (const [name, p] of Object.entries(r.posts)) {
    assert.equal(p.status, 200, `${name}: ${p.text}`);
    assert.equal(p.json.code, 'OK');
    assert.match(p.json.txIdHex, /^[0-9a-f]{96}$/);
  }
  const tx = r.committed.json;
  assert.equal(tx.txIdHex, r.posts.aliceSeq0.json.txIdHex);
  assert.equal(tx.code, 'OK');
  assert.match(tx.height, /^[1-9][0-9]*$/);
  assert.equal(typeof tx.index, 'number');
  assert.equal(tx.fee, r.posts.aliceSeq0.json.fee);

  const st = r.status.json as NodeStatus;
  assert.equal(st.chainIdHex, hex(r.c.chainId));
  assert.equal(st.chainName, 'qubitcent-node-test');
  assert.equal(st.moniker, 'a');
  assert.equal(st.version, 'qubitcent/0.1.0');
  assert.equal(st.invariants, 'ok');
  assert.deepEqual(st.finality, { state: 'unverified', reason: 'NO_TRUST_ROOT' });
  assert.equal(st.catchingUp, false);
  assert.notEqual(st.step, 'HALTED');
  assert.ok(BigInt(st.height) >= r.rotationHeight + 3n);
  assert.equal(st.votingPower?.current.height, (BigInt(st.height) + 1n).toString(10));
  assert.equal(st.votingPower?.next.height, (BigInt(st.height) + 2n).toString(10));
  assert.equal(st.votingPower?.current.minimumBlockingKeys, 1);
  assert.equal(st.votingPower?.current.twoKeysCanBlock, true);
  assert.equal(st.appHashHex, r.appHashes.get(BigInt(st.height)), 'status height and app hash identify the same completed commit');

  const acct = r.account.json;
  assert.equal(acct.account.sequence, '3', 'seq 0, 1 and the rotation (2) are committed');
  assert.equal(acct.nextSequence, '3');
  assert.ok(acct.proof !== undefined, 'prove=1 gives a proof');

  const b = r.block.json;
  assert.ok(b.txIdsHex.includes(r.posts.aliceSeq0.json.txIdHex));
  assert.equal(b.results[b.txIdsHex.indexOf(r.posts.aliceSeq0.json.txIdHex)].code, 'OK');
  assert.ok(b.events.some((e: { kind: string }) => e.kind === 'TRANSFER'));
  assert.equal(b.header.height, b.height);
  assert.match(b.header.appHashHex, /^[0-9a-f]{96}$/);
  assert.equal(r.trustRoot.json.headerHashHex, b.hashHex);
  assert.equal(r.trustRoot.json.headerTimeMs, b.header.timeMs);
  assert.equal(r.commit.json.height, b.height);
  const heights = (r.blocks.json as { height: string }[]).map((x) => BigInt(x.height));
  assert.deepEqual(heights, [...heights].sort((p, q) => (p < q ? -1 : 1)), '/blocks is ascending');
  assert.equal(heights[0], 1n);
  const vals = r.validators.json as { consKey: string; active: boolean }[];
  assert.deepEqual(vals.map((v) => [v.consKey, v.active]), [[hex(consKeyOf(r.c.newConsKeys)), true]], 'the rotated key is the active one');
  assert.ok(r.metrics.json.blocks.length > 0);
  assert.equal(typeof r.metrics.json.p2p.bytesIn, 'number');
  assert.equal(r.invariants.json.status, 'ok');
  assert.deepEqual(r.invariants.json.report.violations, []);
  assert.equal(r.snapshot.status, 200);
  assert.equal(BigInt(r.snapshot.json.height) % 2n, 0n, 'snapshots every 2 heights');
  for (const ev of ['event: block\n', 'event: step\n', 'event: tx\n']) assert.ok(r.sse.includes(ev), `the stream carried ${ev.trim()}`);
});

test('account proof at H verifies against header H+1', SLOW, async () => {
  const r = await getRun();
  const h = BigInt(r.account.json.height);
  const light = r.light.json;
  assert.equal(light.height, (h + 1n).toString(10));
  const header = decodeHeader(fromHex(light.header));
  assert.equal(header.height, h + 1n);
  // The header H+1 is itself committed by its validators.
  const vals = ValidatorSet.fromJSON(light.validators);
  const v = await verifyCommit(createOpensslBackend(), r.c.chainId, vals, headerHash(header), h + 1n, decodeCommit(fromHex(light.commit)));
  assert.equal(v.ok, true);
  const proven = verifyAccountProof(header.appHash, r.c.ids.alice, r.account.json.proof);
  assert.ok(proven !== null, 'the proof verifies against the AppHash in header H+1');
  assert.equal(proven.sequence, 3n);
  assert.equal(proven.balance.toString(10), r.account.json.account.balance);
  // The same proof does not verify against another AppHash.
  const other = header.appHash.slice();
  other[0]! ^= 1;
  assert.equal(verifyAccountProof(other, r.c.ids.alice, r.account.json.proof), null);
});

test('restart after crash between block and state save replays the block', SLOW, async () => {
  const r = await getRun();
  const h = r.top;
  const work = join(await tmp('qc-crash-'), 'home');
  copyHome(r.home, work);
  // The crash: block H is in the block store, the state file still says H-1.
  writeFileSync(statePath(work), r.stateCopies.get(h - 1n)!);
  assert.equal(JSON.parse(readFileSync(statePath(work), 'utf8')).height, (h - 1n).toString(10));
  const node = await startHome(work, { validator: false });
  try {
    assert.equal(node.app.info().lastHeight, h);
    assert.equal(hex(node.app.info().lastAppHash), r.appHashes.get(h), 'the same AppHash as before the crash');
    const saved = await node.stateStore.load();
    assert.equal(saved?.height, h, 'the replayed state was saved');
    assert.equal(node.engine.state().height, h + 1n);
  } finally {
    await node.stop();
  }
});

test('AppHash and validator updates are identical after state save/load and replay', SLOW, async () => {
  const r = await getRun();
  const blocks = new BlockStore(join(r.home, 'data', 'blocks'));
  const rot = (await blocks.load(r.rotationHeight))!;
  assert.ok(rot.validatorUpdates.length === 2, 'the rotation block carries validator updates, which replay must reproduce');
  // (a) No state file: initChain and replay of every block. (b) The state of the height before the rotation:
  // importSnapshot, then replay through the rotation block.
  for (const from of [null, r.rotationHeight - 1n]) {
    const work = join(await tmp('qc-replay-'), 'home');
    copyHome(r.home, work);
    if (from === null) await rm(statePath(work));
    else writeFileSync(statePath(work), r.stateCopies.get(from)!);
    const node = await startHome(work, { validator: false });
    try {
      assert.equal(node.app.info().lastHeight, r.top, `from ${from ?? 'genesis'}`);
      assert.equal(hex(node.app.info().lastAppHash), r.appHashes.get(r.top));
      assert.equal(serializeState(node.app.state()), JSON.parse(r.stateCopies.get(r.top)!).state, 'the whole state is the same');
    } finally {
      await node.stop();
    }
  }
  // A stored result that the replay does not reproduce stops the start.
  const work = join(await tmp('qc-replay-bad-'), 'home');
  copyHome(r.home, work);
  writeFileSync(statePath(work), r.stateCopies.get(r.rotationHeight - 1n)!);
  const store = new BlockStore(join(work, 'data', 'blocks'));
  const all: StoredBlock[] = [];
  for (let h = 1n; h <= r.top; h++) all.push((await store.load(h))!);
  await rm(join(work, 'data', 'blocks'), { recursive: true });
  const rewritten = new BlockStore(join(work, 'data', 'blocks'));
  for (const s of all) await rewritten.save(s.block.header.height === r.rotationHeight ? { ...s, validatorUpdates: [] } : s);
  const e = await startError(work, { validator: false });
  assert.ok(e instanceof StoreError && e.code === 'APPHASH_MISMATCH', `the start fails with APPHASH_MISMATCH: ${String(e)}`);
});

test('a pruning node keeps the retention window and restarts from its newest checkpoint', SLOW, async (t) => {
  const c = await getChainFx();
  const timing = await getTiming();
  // A short unbonding window (4 s) so pruning starts within seconds; the rules are the production ones.
  const params = { ...paramsToJson(DEFAULT_PARAMS), unbondingMs: '4000', evidenceMaxAgeMs: '4000', trustPeriodMs: '3000' };
  const genesis: Genesis = { ...c.genesis, chainName: 'qubitcent-prune-test', genesisTimeMs: Date.now(), params };
  const home = await makeHome({
    genesis, config: { moniker: 'pruner', validator: true, snapshotInterval: 2, engine: timing.config }, keys: [c.core.cons[0]!],
  });
  const node = await startHome(home);
  try {
    await waitFor('pruned history', () => node.blocks.base() > 4n, 60 * heightBudget(timing));
    const base = node.blocks.base();
    assert.equal(await node.blocks.load(base - 1n), null);
    assert.equal((await http(node.rpcPort(), 'GET', `/block/${base - 1n}`)).status, 404, 'a pruned height is gone from RPC');
    assert.equal((await http(node.rpcPort(), 'GET', `/block/${base}`)).status, 200);
  } finally {
    await node.stop();
  }
  const blocksDir = join(home, 'data', 'blocks');
  const stateDir = join(home, 'data', 'state');
  const store = new BlockStore(blocksDir);
  const top = store.height();
  const base = store.base();
  const checkpoints = (await new StateStore(stateDir).snapshotHeights()).filter((h) => h <= top);
  assert.ok(base <= checkpoints[1]!, `heights from the second-newest checkpoint (${checkpoints[1]}) up are kept; base ${base}`);
  assert.ok((await readdir(blocksDir)).every((n) => n === 'sets' || BigInt(/^block-(\d+)\.qcb$/.exec(n)![1]!) >= base));

  // A restart reads full blocks only from the checkpoint up; older heights come from record metadata.
  const checkpoint = (await new StateStore(stateDir).snapshotHeights()).find((h) => h < top)!;
  const full = new Set<bigint>();
  const original = BlockStore.prototype.load;
  const counting = t.mock.method(BlockStore.prototype, 'load', function (this: BlockStore, h: bigint) {
    full.add(h);
    return original.call(this, h);
  });
  const saved = await new StateStore(stateDir).load();
  const restarted = await startHome(home, { validator: false });
  counting.mock.restore();
  try {
    assert.equal(restarted.app.info().lastHeight, top);
    assert.equal(hex(restarted.app.info().lastAppHash), hex(saved!.appHash));
    assert.equal(restarted.blocks.base(), base);
    assert.deepEqual([...full].filter((h) => h < checkpoint), [], `no full read below checkpoint ${checkpoint}`);
    assert.ok(full.has(top), 'the newest height was verified');
  } finally {
    await restarted.stop();
  }

  const startCode = async (patch: Partial<NodeConfig> = {}) => {
    const e = await startError(home, { validator: false, ...patch });
    return e instanceof StoreError ? e.message : `not a StoreError: ${String(e)}`;
  };
  // A checkpoint that disagrees with the signed header after it stops the start.
  const snapshotPath = join(stateDir, 'snapshots', `snapshot-${checkpoint}.json`);
  const good = await readFile(snapshotPath, 'utf8');
  const parsed = JSON.parse(good) as { height: string; appHash: string; state: string };
  // The state Merkle root does not include the clock. Check it against block H independently.
  const clock = JSON.parse(parsed.state) as { lastBlockTimeMs: string };
  clock.lastBlockTimeMs = String(BigInt(clock.lastBlockTimeMs) - 1n);
  await writeFile(snapshotPath, JSON.stringify({ ...parsed, state: JSON.stringify(clock) }));
  assert.match(await startCode(), /^APPHASH_MISMATCH: .*checkpoint .*block time/);
  await writeFile(snapshotPath, JSON.stringify({ ...parsed, appHash: '00'.repeat(48) }));
  assert.match(await startCode(), /^APPHASH_MISMATCH: .*checkpoint .* does not match the AppHash/);
  const other = (await new StateStore(stateDir).snapshotHeights()).find((h) => h !== checkpoint)!;
  const otherState = (JSON.parse(await readFile(join(stateDir, 'snapshots', `snapshot-${other}.json`), 'utf8')) as { state: string }).state;
  await writeFile(snapshotPath, JSON.stringify({ ...parsed, state: otherState }));
  assert.match(await startCode(), /^APPHASH_MISMATCH: .*snapshot app hash mismatch/);
  await writeFile(snapshotPath, '{');
  assert.match(await startCode(), /^CORRUPT: checkpoint/);
  await writeFile(snapshotPath, good);
  // An archive cannot start from pruned history, and neither can a node without a usable checkpoint.
  assert.match(await startCode({ archive: true }), /^MISSING_BLOCKS: .*archive needs the history from height 1/);
  for (const h of await new StateStore(stateDir).snapshotHeights()) await rm(join(stateDir, 'snapshots', `snapshot-${h}.json`));
  assert.match(await startCode(), /^MISSING_BLOCKS: .*no checkpoint/);
});

test('start() resumes from the block store at H and enters H+1 with vals(H+1) and vals(H+2)', SLOW, async () => {
  const r = await getRun();
  const h = r.rotationHeight;
  const work = join(await tmp('qc-resume-'), 'home');
  copyHome(r.homeAtRotation, work);
  const node = await startHome(work, { validator: false });
  try {
    assert.equal(node.blocks.height(), h);
    assert.equal(node.engine.state().height, h + 1n);
    const s = (await node.blocks.load(h))!;
    const next2 = s.nextValidators.withUpdates(s.validatorUpdates).advance(1);
    assert.deepEqual(node.engine.validatorsAt(h).toJSON(), s.validators.toJSON());
    assert.deepEqual(node.engine.validatorsAt(h + 1n).toJSON(), s.nextValidators.toJSON(), 'vals(H+1)');
    assert.deepEqual(node.engine.validatorsAt(h + 2n).toJSON(), next2.toJSON(), 'vals(H+2)');
    const newAddr = validatorAddress(consKeyOf(r.c.newConsKeys));
    assert.equal(node.engine.validatorsAt(h + 1n).indexOf(newAddr), -1, 'the new key is not in vals(H+1)');
    assert.equal(node.engine.validatorsAt(h + 2n).indexOf(newAddr), 0, 'and is the only one in vals(H+2)');
  } finally {
    await node.stop();
  }
  // A state ahead of the block store is refused.
  const ahead = join(await tmp('qc-ahead-'), 'home');
  copyHome(r.homeAtRotation, ahead);
  writeFileSync(statePath(ahead), r.stateCopies.get(r.top)!);
  const e = await startError(ahead, { validator: false });
  assert.ok(e instanceof StoreError && e.code === 'STATE_AHEAD', `the start fails with STATE_AHEAD: ${String(e)}`);
});

test('restart checks that stored blocks belong to the configured genesis', SLOW, async () => {
  const r = await getRun();
  const home = join(await tmp('qc-replay-chain-'), 'home');
  copyHome(r.home, home);
  const genesisPath = join(home, 'genesis.json');
  writeFileSync(genesisPath, JSON.stringify({ ...r.c.genesis, chainName: 'another-research-network' }));
  const before = readFileSync(statePath(home), 'utf8');
  const e = await startError(home, { validator: false });
  assert.ok(e instanceof StoreError && e.code === 'APPHASH_MISMATCH');
  assert.match(e.message, /chain id differs from configured genesis/);
  assert.equal(readFileSync(statePath(home), 'utf8'), before);
});

test('node reports finality after two configured sources agree with its verified history', SLOW, async () => {
  const r = await getRun();
  const home = join(await tmp('qc-finality-home-'), 'home');
  copyHome(r.home, home);
  const store = new BlockStore(join(home, 'data', 'blocks'));
  const s = (await store.load(r.top))!;
  const root = { height: r.top.toString(10), hash: hex(headerHash(s.block.header)) };
  const node = await startHome(home, {
    validator: false,
    trust: { sources: [], manual: [{ ...root, source: 'operator one' }, { ...root, source: 'operator two' }] },
  });
  try {
    await waitFor('manual trust sources checked', () => node.status().finality.state === 'final', 5000);
    const result = await http(node.rpcPort(), 'GET', '/status');
    assert.equal(result.json.finality.state, 'final');
    assert.equal(result.json.finality.trustRoot.hash, root.hash);
  } finally {
    await node.stop();
  }
});

test('snapshot H=10 is saved by default and backfilled only after complete verified replay', SLOW, async () => {
  const c = await getChainFx();
  const t = await getTiming();
  const home = await makeHome({
    genesis: c.genesis,
    config: { moniker: 'bootstrap', validator: true, archive: true, engine: t.config },
    keys: [c.core.cons[0]!],
  });
  const node = await startHome(home);
  try {
    await waitFor('snapshot successor', () => node.blocks.height() >= 11n, 12 * heightBudget(t));
  } finally {
    await node.stop();
  }
  const path = join(home, 'data', 'state', 'snapshots', 'snapshot-10.json');
  const expected = await readFile(path, 'utf8');
  const successorPath = join(home, 'data', 'blocks', 'block-11.qcb');
  const successor = await readFile(successorPath);
  await rm(path); // A pre-upgrade store without the short checkpoint.
  await writeFile(successorPath, '{}');
  const error = await startError(home, { validator: false });
  assert.ok(error instanceof StoreError && error.code === 'CORRUPT');
  await assert.rejects(readFile(path), { code: 'ENOENT' }, 'a later verification failure cannot publish H=10');
  await writeFile(successorPath, successor);
  const restarted = await startHome(home, { validator: false });
  try {
    assert.equal(await readFile(path, 'utf8'), expected, 'immutable H=10 state reproduced exactly');
    const budget = restarted.blocks.snapshotReplayBytes(11n);
    assert.ok(budget !== null);
    const route = '/snapshot/latest?maxHeight=106&maxReplayBytes=';
    assert.equal((await http(restarted.rpcPort(), 'GET', route + budget)).json.height, '10');
    assert.equal((await http(restarted.rpcPort(), 'GET', route + (budget - 1))).status, 404);
  } finally {
    await restarted.stop();
  }
});

test('snapshot sync verifies and promotes a locally replayed generation that can restart offline', SLOW, async () => {
  const oldSignaturePayload = 201 * 43 * CONS_SIG_BYTES * 2;
  const streamedSignaturePayload = Math.ceil(101 * 43 * CONS_SIG_BYTES * 4 / 3);
  assert.ok(oldSignaturePayload > 256 * 1024 * 1024, 'the old 64-validator H=100 lower bound exceeds the transfer budget');
  assert.ok(streamedSignaturePayload < 256 * 1024 * 1024, 'embedded predecessor commits plus one top commit fit the lower-bound transfer budget');
  const r = await getRun();
  const top = r.top;
  const snapshotHeight = top - 1n;
  const saved = JSON.parse(r.stateCopies.get(snapshotHeight)!) as { height: string; appHash: string; state: string };
  const snapshot = { height: saved.height, appHash: saved.appHash, state: saved.state };
  const wrongState = (JSON.parse(r.stateCopies.get(1n)!) as { state: string }).state;
  const history = new BlockStore(join(r.home, 'data', 'blocks'));
  let servedSnapshot = snapshot;
  let exposeTooNewLatest = false;
  let ignoreCompactEncoding = false;
  let forceHistoryUnavailable = false;
  let firstWitnessOnly = false;
  let statusRequests = 0;
  const replayBudgets: (string | null)[] = [];
  const standaloneCommitRequests: string[] = [];
  let base64ReplyBytes = 0;
  let hexReplyBytes = 0;
  const serve = async (first: boolean) => {
    const server = createHttpServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://rpc.invalid');
        let result: unknown;
        if (first && firstWitnessOnly && url.pathname !== '/status' && !url.pathname.startsWith('/trust-root/')) {
          res.writeHead(404).end();
          return;
        }
        if (url.pathname === '/snapshot/latest') {
          replayBudgets.push(url.searchParams.get('maxReplayBytes'));
          if (exposeTooNewLatest && url.searchParams.get('maxHeight') !== null) result = servedSnapshot;
          else if (exposeTooNewLatest) result = { ...servedSnapshot, height: '600' };
          else result = servedSnapshot;
        }
        else if (url.pathname === '/status') {
          statusRequests++;
          result = { chainIdHex: hex(r.c.chainId), height: top.toString() };
        }
        else {
          const match = /^\/(trust-root|block|commit)\/([1-9][0-9]*)$/.exec(url.pathname);
          if (match?.[1] === 'commit') standaloneCommitRequests.push(match[2]!);
          if (forceHistoryUnavailable && match?.[1] === 'block') {
            res.writeHead(413).end();
            return;
          }
          const entry = match === null ? null : await history.load(BigInt(match[2]!));
          if (match === null || entry === null) {
            res.writeHead(404).end();
            return;
          }
          const header = entry.block.header;
          if (match[1] === 'trust-root') result = {
            height: header.height.toString(), headerHashHex: hex(headerHash(header)), headerTimeMs: header.timeMs.toString(),
          };
          else if (match[1] === 'block') {
            if (url.searchParams.get('encoding') === 'base64' && !ignoreCompactEncoding) {
              const blockBase64 = Buffer.from(encodeBlock(entry.block)).toString('base64');
              base64ReplyBytes += Buffer.byteLength(JSON.stringify({ height: entry.block.header.height.toString(), blockBase64 }));
              hexReplyBytes += Buffer.byteLength(JSON.stringify({ height: entry.block.header.height.toString(), blockHex: hex(encodeBlock(entry.block)) }));
              result = { height: entry.block.header.height.toString(), blockBase64 };
            } else {
              const blockHex = hex(encodeBlock(entry.block));
              hexReplyBytes += Buffer.byteLength(JSON.stringify({ blockHex }));
              result = { blockHex };
            }
          } else if (url.searchParams.get('encoding') === 'base64' && !ignoreCompactEncoding) {
            const commitBase64 = Buffer.from(encodeCommit(entry.commit)).toString('base64');
            base64ReplyBytes += Buffer.byteLength(JSON.stringify({ height: entry.block.header.height.toString(), commitBase64 }));
            hexReplyBytes += Buffer.byteLength(JSON.stringify({ height: entry.block.header.height.toString(), commitHex: hex(encodeCommit(entry.commit)) }));
            result = { height: entry.block.header.height.toString(), commitBase64 };
          } else {
            const commitHex = hex(encodeCommit(entry.commit));
            hexReplyBytes += Buffer.byteLength(JSON.stringify({ commitHex }));
            result = { commitHex };
          }
        }
        res.end(JSON.stringify(result));
      })().catch(() => { res.writeHead(500).end(); });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server;
  };
  const servers = [await serve(true), await serve(false)];
  const sources = servers.map((server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const home = await makeHome({ genesis: r.c.genesis, config: { moniker: 'snapshot-follower', stateSync: true } });
  try {
    servedSnapshot = { ...snapshot, height: '200' };
    exposeTooNewLatest = true;
    await assert.rejects(beginSnapshotSync(sources, r.c.chainId, 1n, 64), /no configured RPC supplies a snapshot/);
    assert.equal(replayBudgets[0], String(239 * 1024 * 1024), 'reserve space for one snapshot and witness metadata');
    assert.ok(Number(replayBudgets[1]) < Number(replayBudgets[0]), 'rejected snapshot bytes reduce the next replay budget');
    assert.equal(statusRequests, 0, 'a snapshot above the locally computed cap is rejected before witness requests');
    servedSnapshot = snapshot;
    exposeTooNewLatest = false;

    const alias = `http://[::ffff:127.0.0.1]:${new URL(sources[0]!).port}`;
    const duplicate = await startError(home, { trust: { sources: [sources[0]!, alias] } });
    assert.match(String(duplicate), /distinct RPC origins/);
    servedSnapshot = { ...snapshot, height: '18446744073709551616' };
    assert.match(String(await startError(home, { trust: { sources } })), /exceeds u64/);
    servedSnapshot = { ...snapshot, state: wrongState };
    ignoreCompactEncoding = true;
    const invalid = await startError(home, { trust: { sources } });
    assert.match(String(invalid), /snapshot app hash mismatch/);
    ignoreCompactEncoding = false;
    await assert.rejects(readFile(join(home, 'data', 'active-snapshot.json')), { code: 'ENOENT' });
    assert.equal((await readdir(join(home, 'data'))).some((name) => name.startsWith('snapshot-sync-')), false);
    await assert.rejects(readdir(join(home, 'data', 'blocks')), { code: 'ENOENT' }, 'no original block store was created');

    servedSnapshot = snapshot;
    exposeTooNewLatest = true;
    standaloneCommitRequests.length = 0;
    base64ReplyBytes = 0;
    hexReplyBytes = 0;
    firstWitnessOnly = true; // The second source selected the snapshot and can serve its measured history.
    const follower = await startHome(home, { trust: { sources } });
    try {
      assert.equal(follower.blocks.height(), top);
      assert.equal(follower.blocks.base(), 1n);
      assert.equal(hex(follower.app.info().lastAppHash), r.appHashes.get(top));
      assert.deepEqual((await follower.blocks.load(top))?.nextValidators.toJSON(), (await history.load(top))?.nextValidators.toJSON());
      assert.equal(follower.status().latestBlockTimeMs, (await history.load(top))!.block.header.timeMs.toString());
      assert.deepEqual(standaloneCommitRequests, [top.toString()], 'only the authenticated successor needs a standalone commit request');
      assert.ok(base64ReplyBytes > 0, 'snapshot replay uses compact binary payloads encoded as base64');
      assert.ok(base64ReplyBytes < hexReplyBytes, 'base64 JSON is smaller than its equivalent hex representation');
    } finally {
      firstWitnessOnly = false;
      await follower.stop();
    }
    const restarted = await startHome(home, { trust: { sources: [] } });
    try {
      assert.equal(hex(restarted.app.info().lastAppHash), r.appHashes.get(top));
      assert.ok(await restarted.blocks.load(1n));
    } finally {
      await restarted.stop();
    }

    // A bounded transfer failure may bootstrap an unverified observer, but must close an active
    // validator key before any local genesis-height proposal can be signed.
    const observerHome = await makeHome({
      genesis: r.c.genesis,
      config: { moniker: 'snapshot-observer', stateSync: true, validator: true },
      keys: [r.c.core.cons[0]!],
    });
    forceHistoryUnavailable = true;
    const observer = await startHome(observerHome, { trust: { sources } });
    try {
      assert.equal(observer.blocks.height(), 0n);
      assert.equal(observer.blocks.base(), 0n);
      assert.equal(observer.status().finality.state, 'unverified');
      assert.equal(observer.status().signingDisabledReason, 'SNAPSHOT_OBSERVER_ONLY');
      await sleep(500);
      assert.equal(observer.blocks.height(), 0n, 'the fresh observer did not sign an empty-fork block');
      await assert.rejects(readFile(join(observerHome, 'data', 'active-snapshot.json')), { code: 'ENOENT' });
      await assert.rejects(readdir(join(observerHome, 'data', 'blocks')), { code: 'ENOENT' }, 'failed staging data was discarded');
      const reopened = await FilePrivVal.open(join(observerHome, 'privval'), createOpensslBackend());
      await reopened.close();
    } finally {
      await observer.stop();
      forceHistoryUnavailable = false;
    }
    const observerOnlyPath = join(observerHome, 'data', 'state', 'snapshot-sync-observer-only.json');
    assert.equal(JSON.parse(readFileSync(observerOnlyPath, 'utf8')).reason, 'SNAPSHOT_SYNC_UNAVAILABLE');
    const peerHome = join(await tmp('qc-snapshot-peer-'), 'home');
    copyHome(r.home, peerHome);
    const peer = await startHome(peerHome, { validator: false });
    forceHistoryUnavailable = true;
    let emptyRestart: QubitcentNode | undefined;
    try {
      const observer = await startHome(observerHome, { trust: { sources }, peers: [`127.0.0.1:${peer.p2pPort()}`] });
      emptyRestart = observer;
      forceHistoryUnavailable = false;
      assert.equal(emptyRestart.status().signingDisabledReason, 'SNAPSHOT_OBSERVER_ONLY');
      assert.equal(JSON.parse(readFileSync(observerOnlyPath, 'utf8')).reason, 'SNAPSHOT_SYNC_UNAVAILABLE');
      await waitFor(`snapshot observer applies all ${top} TCP blocks`, () => observer.sync.applied() === Number(top), 60_000);
      assert.equal(emptyRestart.blocks.height(), top);
      assert.equal(hex(emptyRestart.app.info().lastAppHash), hex(peer.app.info().lastAppHash));
      assert.equal(hex(emptyRestart.app.info().lastAppHash), r.appHashes.get(top));
      assert.equal(peer.blocks.height(), top, 'the read-only source stayed at its original tip');
      for (let h = 1n; h <= top; h++) {
        const synced: StoredBlock = (await observer.blocks.load(h))!;
        const source = (await peer.blocks.load(h))!;
        assert.equal(hex(headerHash(synced.block.header)), hex(headerHash(source.block.header)), `TCP block ${h}`);
        assert.equal((await verifyCommit(createOpensslBackend(), r.c.chainId, synced.validators, headerHash(synced.block.header), h, synced.commit)).ok, true, `TCP commit ${h}`);
      }
    } finally {
      await Promise.all([emptyRestart?.stop(), peer.stop()]);
      forceHistoryUnavailable = false;
    }
    const resumedObserver = await startHome(observerHome);
    try {
      assert.equal(resumedObserver.blocks.height(), top, 'the TCP-synced history reopens at its verified nonempty tip');
      assert.equal(resumedObserver.config.validator, true, 'the marker overrides validator configuration');
      assert.equal(resumedObserver.status().signingDisabledReason, 'SNAPSHOT_OBSERVER_ONLY');
      assert.ok(await readFile(observerOnlyPath, 'utf8'), 'the operator marker remains until explicit recovery');
      await sleep(500);
      assert.equal(resumedObserver.blocks.height(), top, 'the resumed observer does not sign after restart');
      const reopened = await FilePrivVal.open(join(observerHome, 'privval'), createOpensslBackend());
      await reopened.close();
    } finally {
      await resumedObserver.stop();
    }
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    })));
  }
});

test('node B catches up from node A over TCP and verifies every commit', SLOW, async () => {
  const t = await getTiming();
  const r = await getRun();
  const a = await startHome(r.home);
  let b: QubitcentNode | null = null;
  try {
    const bHome = await makeHome({ genesis: r.c.genesis, config: { moniker: 'b', peers: [`127.0.0.1:${a.p2pPort()}`], engine: t.config } });
    b = await startHome(bHome);
    const bn = b;
    let sawCatchingUp = false;
    await waitFor(
      `b reaches ${r.top}`,
      () => {
        if (bn.status().catchingUp) sawCatchingUp = true;
        return bn.blocks.height() >= r.top;
      },
      6 * heightBudget(t),
    );
    assert.equal(sawCatchingUp, true, 'status().catchingUp while a was two or more heights ahead');
    assert.ok(bn.sync.applied() >= Number(r.top) - 1, `b applied ${bn.sync.applied()} blocks through sync`);
    const backend = createOpensslBackend();
    for (let h = 1n; h <= bn.blocks.height(); h++) {
      const s = (await bn.blocks.load(h))!;
      const id = headerHash(s.block.header);
      assert.equal((await verifyCommit(backend, r.c.chainId, s.validators, id, h, s.commit)).ok, true, `commit ${h}`);
      assert.equal(hex(id), hex(headerHash((await a.blocks.load(h))!.block.header)), `block ${h} is a's`);
    }
    assert.equal(bn.status().peers, 1);
    assert.equal(bn.halted(), null);
    // B stopped at some height; the next block of A names the AppHash B computed itself.
    await bn.stop();
    const top = bn.blocks.height();
    await waitFor(`a's block ${top + 1n}`, () => a.blocks.height() > top, 3 * heightBudget(t));
    assert.equal(hex((await a.blocks.load(top + 1n))!.block.header.appHash), hex(bn.app.info().lastAppHash), 'b computed the AppHash a committed to');
  } finally {
    await b?.stop();
    await a.stop();
  }
});

test('local mempool codes map to HTTP 429 and 503', SLOW, async () => {
  const t = await getTiming();
  const c = await getChainFx();
  // Non-validator nodes of a chain whose validator is not running: nothing commits, transactions stay pending.
  const accountLimit = await startHome(await makeHome({ genesis: c.genesis, config: { moniker: 'm1', mempool: { maxPendingPerAccount: 1 }, engine: t.config } }));
  const full = await startHome(await makeHome({ genesis: c.genesis, config: { moniker: 'm2', mempool: { maxTxs: 1 }, engine: t.config } }));
  try {
    const p1 = accountLimit.rpcPort();
    assert.equal((await http(p1, 'POST', '/tx', { body: c.tx.aliceSeq0 })).status, 200);
    const limited = await http(p1, 'POST', '/tx', { body: c.tx.aliceSeq1 });
    assert.deepEqual([limited.status, limited.json.code], [429, 'M_ACCOUNT_LIMIT']);
    const p2 = full.rpcPort();
    assert.equal((await http(p2, 'POST', '/tx', { body: c.tx.aliceSeq0 })).status, 200);
    const isFull = await http(p2, 'POST', '/tx', { body: c.tx.bobSeq0 });
    assert.deepEqual([isFull.status, isFull.json.code], [503, 'M_FULL']);
    // The account limit is per account: bob still gets in on the first node.
    assert.equal((await http(p1, 'POST', '/tx', { body: c.tx.bobSeq0 })).status, 200);
  } finally {
    await accountLimit.stop();
    await full.stop();
  }
});

test('main.ts prints its line, serves RPC and exits 0 on an IPC shutdown; bad arguments exit 2, a failed start 1', SLOW, async () => {
  const c = await getChainFx();
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const home = await makeHome({ genesis: c.genesis, config: { moniker: 'm' } });
  const child = fork(main, ['--home', home], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  try {
    let out = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (x: string) => (out += x));
    let err = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (x: string) => (err += x));
    await waitFor('the start line', () => out.includes('\n'), 30_000);
    const m = /^qubitcent node m rpc http:\/\/127\.0\.0\.1:(\d+) p2p 127\.0\.0\.1:(\d+)\n$/.exec(out);
    assert.ok(m !== null, `start line: ${out} ${err}`);
    const st = await http(Number(m[1]), 'GET', '/status');
    assert.equal(st.json.moniker, 'm');
    child.send({ type: 'shutdown' });
    assert.equal(await exited, 0);
  } finally {
    child.kill();
  }
  const usage = fork(main, ['--hom', home], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let usageErr = '';
  usage.stderr!.on('data', (x: Buffer) => (usageErr += x.toString('utf8')));
  assert.equal(await new Promise((r) => usage.on('exit', r)), 2);
  assert.match(usageErr, /usage: node packages\/node\/src\/main\.ts \[--check\] --home <dir> \| --version/);
  const missing = fork(main, ['--home', join(home, 'nope')], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let missingErr = '';
  missing.stderr!.on('data', (x: Buffer) => (missingErr += x.toString('utf8')));
  assert.equal(await new Promise((r) => missing.on('exit', r)), 1);
  assert.match(missingErr, /config\.json/);
  // --version and the read-only --check, which never starts the node.
  const run = async (args: string[]): Promise<{ code: unknown; out: string }> => {
    const p = fork(main, args, { stdio: ['ignore', 'pipe', 'ignore', 'ipc'] });
    let text = '';
    p.stdout!.on('data', (x: Buffer) => (text += x.toString('utf8')));
    const code = await new Promise((r) => p.on('exit', r));
    return { code, out: text };
  };
  const version = await run(['--version']);
  assert.equal(version.code, 0);
  assert.match(version.out, /^qubitcent\/\d+\.\d+\.\d+ node \d+\.\d+\.\d+ openssl \S+\n$/);
  for (const args of [['--check', '--home', home], ['--home', home, '--check']]) {
    const checked = await run(args);
    assert.match(checked.out, /^qubitcent node check: /, args.join(' '));
    assert.match(checked.out, /\n  ok    config +moniker m,/);
    assert.match(checked.out, /\nresult: \d+ failure\(s\), \d+ warning\(s\)\n$/);
    assert.equal(checked.code, /result: 0 failure/.test(checked.out) ? 0 : 1);
  }
  const broken = await run(['--check', '--home', join(home, 'nope')]);
  assert.equal(broken.code, 1);
  assert.match(broken.out, /fail  config/);
  assert.equal((await run(['--check', '--check', '--home', home])).code, 2, 'a repeated flag is a usage error');
});
