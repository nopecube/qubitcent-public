import assert from 'node:assert/strict';
import { verify as cryptoVerify } from 'node:crypto';
import { test } from 'node:test';
import { decodeTx, encodeTx, hex, registryForProfile } from '@qubitcent/core';
import type { Bytes } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { DEFAULT_MEMPOOL_CONFIG, Mempool, QubitcentApp } from '../src/index.ts';
import type { MempoolConfig } from '../src/index.ts';
import { GENESIS_TIME_MS, getAppFixture } from './app-fixture.ts';
import type { AppFixture } from './app-fixture.ts';

type Backend = ReturnType<typeof createOpensslBackend>;
type VerifyImpl = NonNullable<Parameters<typeof createOpensslBackend>[0]>['verifyImpl'];

/** A backend whose verifier counts its calls and can be held back until `gate` resolves. */
const countingBackend = (gate?: { wait: Promise<void>; started: () => void }): { backend: Backend; calls: () => number } => {
  let n = 0;
  const verifyImpl = ((...args: Parameters<typeof cryptoVerify>) => {
    n += 1;
    gate?.started();
    const run = (): void => void (cryptoVerify as (...a: unknown[]) => unknown)(...args);
    if (gate === undefined) run();
    else void gate.wait.then(run);
  }) as unknown as VerifyImpl;
  return { backend: createOpensslBackend({ verifyImpl }), calls: () => n };
};

const failingBackend = (): Backend =>
  createOpensslBackend({
    verifyImpl: (() => {
      throw new Error('injected verifier failure');
    }) as never,
  });

const setup = async (
  o: { backend?: Backend; config?: Partial<MempoolConfig>; now?: () => bigint } = {},
): Promise<{ f: AppFixture; app: QubitcentApp; mp: Mempool }> => {
  const f = await getAppFixture();
  const app = new QubitcentApp({ genesis: f.genesis, registry: registryForProfile('devnet'), backend: o.backend ?? createOpensslBackend(), strict: true });
  await app.initChain();
  const mp = new Mempool({ app, config: { ...DEFAULT_MEMPOOL_CONFIG, ...o.config }, ...(o.now === undefined ? {} : { now: o.now }) });
  return { f, app, mp };
};

const finalize = (app: QubitcentApp, height: bigint, txs: Bytes[]): Promise<unknown> =>
  app.finalizeBlock({ height, timeMs: BigInt(GENESIS_TIME_MS) + 5_000n * height, txs, lastCommit: [], misbehavior: [] });

/** Finalizes a block and runs mempool.update with app.commit() as its commit step, as the engine does. */
const commitAndUpdate = async (app: QubitcentApp, mp: Mempool, height: bigint, txs: Bytes[]): Promise<void> => {
  await finalize(app, height, txs);
  await mp.update(height, txs, async () => void (await app.commit()));
};

/** Another M (the low byte of max_fee changes) under the old signatures: a distinct tx_id whose signature is invalid. */
const otherMBadSig = (tx: Bytes, variant: number): Bytes => {
  const d = decodeTx(tx, registryForProfile('devnet'));
  const m = d.m.slice();
  m[187] = m[187]! ^ (variant + 1);
  return encodeTx(m, d.witness);
};

/** The same transaction with one bit of sigA flipped: a structurally valid transaction with a bad signature. */
const badSig = (tx: Bytes): Bytes => {
  const d = decodeTx(tx, registryForProfile('devnet'));
  const sigA = d.witness.sigA.slice();
  sigA[0] = sigA[0]! ^ 1;
  return encodeTx(d.m, { ...d.witness, sigA });
};

test('the default config has the specified limits and is frozen', () => {
  assert.deepEqual(
    { ...DEFAULT_MEMPOOL_CONFIG },
    { maxPendingPerAccount: 16, maxTxs: 5000, maxBytes: 67_108_864, invalidSigThreshold: 3, invalidSigWindowMs: 600_000, banMs: 600_000 },
  );
  assert.ok(Object.isFrozen(DEFAULT_MEMPOOL_CONFIG));
});

test('17th pending tx returns M_ACCOUNT_LIMIT, not a ledger code (limit lowered to 2 for the test)', async () => {
  const { f, mp } = await setup({ config: { maxPendingPerAccount: 2 } });
  const alice = f.ids.alice;
  assert.equal((await mp.add(f.tx.aliceSeq0)).code, 'OK');
  assert.equal((await mp.add(f.tx.aliceSeq1)).code, 'OK');
  assert.equal(mp.pendingFor(alice), 2);
  const r = await mp.add(f.tx.aliceSeq2);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'M_ACCOUNT_LIMIT');
  assert.equal(mp.pendingFor(alice), 2);
  assert.equal(mp.size().txs, 2);
  // Another account is not affected by alice's limit.
  assert.equal((await mp.add(f.tx.bobSeq0)).code, 'OK');
});

test('the account limit counts transactions still in the queue', async () => {
  const { f, mp } = await setup({ config: { maxPendingPerAccount: 2 } });
  const [a, b, c] = await Promise.all([mp.add(f.tx.aliceSeq0), mp.add(f.tx.aliceSeq1), mp.add(f.tx.aliceSeq2)]);
  assert.deepEqual([a.code, b.code, c.code], ['OK', 'OK', 'M_ACCOUNT_LIMIT']);
});

test('sequence gap is rejected', async () => {
  const { f, mp } = await setup();
  assert.equal((await mp.add(f.tx.aliceSeq0)).code, 'OK');
  const r = await mp.add(f.tx.aliceSeq2);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_SEQ');
  assert.equal(mp.size().txs, 1);
  assert.equal(mp.pendingFor(f.ids.alice), 1);
  // Filling the gap makes the same transaction acceptable.
  assert.equal((await mp.add(f.tx.aliceSeq1)).code, 'OK');
  assert.equal((await mp.add(f.tx.aliceSeq2)).code, 'OK');
});

test('oversize transfer is E_SIZE before decoding', async () => {
  const { f, mp } = await setup();
  const padded = new Uint8Array(24_577);
  padded.set(f.tx.aliceSeq0);
  const r = await mp.add(padded);
  assert.equal(r.code, 'E_SIZE');
  assert.equal(r.step, 1);
  assert.equal(r.txId.length, 0);
  assert.equal(r.wtxId.length, 0);
  // At the limit, the size is no longer the reason: trailing bytes fail the decode instead.
  const atLimit = new Uint8Array(24_576);
  atLimit.set(f.tx.aliceSeq0);
  assert.equal((await mp.add(atLimit)).code, 'E_DECODE');
});

test('undecodable bytes return the static check code with empty ids', async () => {
  const { mp } = await setup();
  const r = await mp.add(Uint8Array.of(1, 2, 3));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_DECODE');
  assert.equal(r.txId.length, 0);
  assert.equal(mp.size().txs, 0);
});

test('expired txs are evicted after update', async () => {
  const { f, app, mp } = await setup();
  assert.equal((await mp.add(f.tx.aliceSeq0Short)).code, 'OK');
  assert.equal((await mp.add(f.tx.bobSeq0)).code, 'OK');
  assert.equal(mp.size().txs, 2);
  await commitAndUpdate(app, mp, 1n, []);
  // alice's transaction expired at height 1; bob's is still valid and was rechecked in place.
  assert.equal(mp.size().txs, 1);
  assert.equal(mp.pendingFor(f.ids.alice), 0);
  assert.equal(mp.pendingFor(f.ids.bob), 1);
  assert.equal(mp.has(hex(decodeTx(f.tx.bobSeq0, registryForProfile('devnet')).wtxId)), true);
});

test('update removes committed txs and keeps the sender chain valid', async () => {
  const { f, app, mp } = await setup();
  for (const t of [f.tx.aliceSeq0, f.tx.aliceSeq1, f.tx.aliceSeq2]) assert.equal((await mp.add(t)).code, 'OK');
  await commitAndUpdate(app, mp, 1n, [f.tx.aliceSeq0]);
  assert.equal(mp.size().txs, 2);
  assert.deepEqual(mp.reap(1_000_000), [f.tx.aliceSeq1, f.tx.aliceSeq2]);
  assert.equal(mp.pendingFor(f.ids.alice), 2);
});

test('same wtx_id is not verified twice', async () => {
  const { backend, calls } = countingBackend();
  const { f, app, mp } = await setup({ backend });
  assert.equal((await mp.add(f.tx.aliceSeq0)).code, 'OK');
  const afterAdd = calls();
  assert.ok(afterAdd > 0);
  // A duplicate submission does not reach CheckTx.
  assert.equal((await mp.add(f.tx.aliceSeq0)).code, 'M_DUPLICATE');
  assert.equal(calls(), afterAdd);
  // The recheck after a commit hits the signature cache.
  await commitAndUpdate(app, mp, 1n, []);
  assert.equal(mp.size().txs, 1);
  assert.equal(calls(), afterAdd);
});

test('duplicate submission returns the original txId', async () => {
  const { backend, calls } = countingBackend();
  const { f, mp } = await setup({ backend });
  const seen: Bytes[] = [];
  mp.on('tx', (tx) => seen.push(tx));
  const first = await mp.add(f.tx.aliceSeq0);
  assert.equal(first.code, 'OK');
  const verified = calls();

  const same = await mp.add(f.tx.aliceSeq0);
  assert.equal(same.ok, true);
  assert.equal(same.code, 'M_DUPLICATE');
  assert.deepEqual(same.txId, first.txId);
  assert.deepEqual(same.wtxId, first.wtxId);

  // The same M signed again: another wtx_id, the same tx_id. The original's ids come back.
  const resigned = decodeTx(f.tx.aliceSeq0Resigned, registryForProfile('devnet'));
  assert.deepEqual(resigned.txId, first.txId);
  assert.notDeepEqual(resigned.wtxId, first.wtxId);
  const again = await mp.add(f.tx.aliceSeq0Resigned);
  assert.equal(again.ok, true);
  assert.equal(again.code, 'M_DUPLICATE');
  assert.deepEqual(again.txId, first.txId);
  assert.deepEqual(again.wtxId, first.wtxId);

  assert.equal(calls(), verified, 'CheckTx did not run for either duplicate');
  assert.equal(mp.size().txs, 1);
  assert.equal(seen.length, 1, 'only the accepted transaction is announced');
  assert.equal(mp.hasTxId(hex(first.txId)), true);
  assert.equal(mp.has(hex(first.wtxId)), true);
  assert.equal(mp.has(hex(resigned.wtxId)), false);
});

test('a duplicate of a transaction still in the queue returns its ids too', async () => {
  const { f, mp } = await setup();
  const [a, b] = await Promise.all([mp.add(f.tx.aliceSeq0), mp.add(f.tx.aliceSeq0Resigned)]);
  assert.equal(a.code, 'OK');
  assert.equal(b.code, 'M_DUPLICATE');
  assert.deepEqual(b.wtxId, a.wtxId);
  assert.equal(mp.size().txs, 1);
});

test('unresolved duplicate submissions count against the pending work budget', async () => {
  const { f, mp } = await setup({ config: { maxTxs: 2 } });
  const first = mp.add(f.tx.aliceSeq0);
  const waiting = mp.add(f.tx.aliceSeq0);
  const excess = await mp.add(f.tx.aliceSeq0);
  assert.equal(excess.code, 'M_FULL');
  assert.equal((await first).code, 'OK');
  assert.equal((await waiting).code, 'M_DUPLICATE');
  assert.equal((await mp.add(f.tx.bobSeq0)).code, 'OK', 'the waiting slot was released');
});

test('queued transactions report a verifier failure and a new witness can be retried', async () => {
  let unavailable = true;
  const backend = createOpensslBackend({
    verifyImpl: ((...args: Parameters<typeof cryptoVerify>) => {
      if (unavailable) {
        unavailable = false;
        throw new Error('injected temporary verifier outage');
      }
      return (cryptoVerify as (...a: unknown[]) => unknown)(...args);
    }) as unknown as VerifyImpl,
  });
  const { f, mp } = await setup({ backend });
  const [first, identical, alternate] = await Promise.all([
    mp.add(f.tx.aliceSeq0), mp.add(f.tx.aliceSeq0), mp.add(f.tx.aliceSeq0Resigned),
  ]);
  assert.equal(first.code, 'M_BACKEND');
  assert.equal(identical.code, 'M_BACKEND');
  assert.equal(alternate.code, 'OK');
  assert.equal(mp.size().txs, 1);
});

test('full mempool returns M_FULL', async () => {
  const { f, mp } = await setup({ config: { maxTxs: 1 } });
  assert.equal((await mp.add(f.tx.aliceSeq0)).code, 'OK');
  const r = await mp.add(f.tx.bobSeq0);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'M_FULL');
  assert.equal(mp.size().txs, 1);

  // The byte limit counts the new transaction too.
  const bytes = await setup({ config: { maxBytes: f.tx.aliceSeq0.length + f.tx.bobSeq0.length - 1 } });
  assert.equal((await bytes.mp.add(f.tx.aliceSeq0)).code, 'OK');
  assert.equal((await bytes.mp.add(f.tx.bobSeq0)).code, 'M_FULL');
  assert.deepEqual(bytes.mp.size(), { txs: 1, bytes: f.tx.aliceSeq0.length });
});

test('peer exceeding invalid signature threshold is reported', async () => {
  let clock = 1_000_000n;
  const { f, mp } = await setup({ now: () => clock });
  const reported: string[] = [];
  mp.onBadPeer((p) => reported.push(p));
  const bad = badSig(f.tx.aliceSeq0);

  for (let i = 0; i < 2; i += 1) {
    const r = await mp.add(bad, 'peer-1');
    assert.equal(r.ok, false);
    assert.ok(r.code === 'E_SIG_A' || r.code === 'E_SIG_B', r.code);
  }
  assert.deepEqual(reported, []);
  assert.equal((await mp.add(bad, 'peer-1')).code === 'E_SIG_A', true);
  assert.deepEqual(reported, ['peer-1']);
  assert.equal(mp.size().txs, 0);

  // Banned: even a good transaction from that peer is refused; other peers and local submissions are not.
  const refused = await mp.add(f.tx.aliceSeq0, 'peer-1');
  assert.equal(refused.code, 'M_PEER_BANNED');
  assert.equal(refused.txId.length, 0);
  assert.equal((await mp.add(f.tx.aliceSeq0, 'peer-2')).code, 'OK');
  assert.deepEqual(reported, ['peer-1'], 'a refused transaction adds no strike and no second report');

  // The ban ends after banMs.
  clock += BigInt(DEFAULT_MEMPOOL_CONFIG.banMs) - 1n;
  assert.equal((await mp.add(f.tx.aliceSeq1, 'peer-1')).code, 'M_PEER_BANNED');
  clock += 1n;
  assert.equal((await mp.add(f.tx.aliceSeq1, 'peer-1')).code, 'OK');
});

test('strikes older than the window do not count, and local submissions are never blamed', async () => {
  let clock = 5_000_000n;
  const { f, mp } = await setup({ now: () => clock });
  const reported: string[] = [];
  mp.onBadPeer((p) => reported.push(p));
  const bad = badSig(f.tx.aliceSeq0);
  await mp.add(bad, 'peer-1');
  await mp.add(bad, 'peer-1');
  clock += BigInt(DEFAULT_MEMPOOL_CONFIG.invalidSigWindowMs);
  await mp.add(bad, 'peer-1');
  assert.deepEqual(reported, []);
  assert.notEqual((await mp.add(f.tx.aliceSeq0, 'peer-1')).code, 'M_PEER_BANNED');
  for (let i = 0; i < 5; i += 1) await mp.add(bad);
  assert.deepEqual(reported, []);
});

test('M_BACKEND stores nothing and counts against no peer', async () => {
  const { f, mp } = await setup({ backend: failingBackend() });
  const reported: string[] = [];
  mp.onBadPeer((p) => reported.push(p));
  for (let i = 0; i < 5; i += 1) {
    const r = await mp.add(f.tx.aliceSeq0, 'peer-1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'M_BACKEND');
  }
  assert.deepEqual(reported, []);
  assert.equal(mp.size().txs, 0);
  assert.equal(mp.pendingFor(f.ids.alice), 0);
  assert.equal(mp.hasTxId(hex(decodeTx(f.tx.aliceSeq0, registryForProfile('devnet')).txId)), false);
  assert.equal((await mp.add(f.tx.aliceSeq0, 'peer-1')).code, 'M_BACKEND', 'the peer is not banned');
});

test('reap keeps arrival order, skips what does not fit and removes nothing', async () => {
  const { f, mp } = await setup();
  for (const t of [f.tx.bobSeq0, f.tx.aliceSeq0, f.tx.aliceSeq1]) assert.equal((await mp.add(t)).code, 'OK');
  const big = f.tx.bobSeq0.length;
  const small = f.tx.aliceSeq1.length;
  assert.ok(f.tx.aliceSeq0.length > small, 'a revealing transaction is larger than one without a reveal');
  assert.deepEqual(mp.reap(4 + big + 4 + small), [f.tx.bobSeq0, f.tx.aliceSeq1]);
  assert.deepEqual(mp.reap(0), []);
  assert.deepEqual(mp.reap(1_000_000), [f.tx.bobSeq0, f.tx.aliceSeq0, f.tx.aliceSeq1]);
  assert.equal(mp.size().txs, 3);
});

test('a pending tx whose M was committed with another witness is removed by update', async () => {
  const { f, app, mp } = await setup();
  assert.equal((await mp.add(f.tx.aliceSeq0)).code, 'OK');
  assert.equal((await mp.add(f.tx.aliceSeq1)).code, 'OK');
  await commitAndUpdate(app, mp, 1n, [f.tx.aliceSeq0Resigned]);
  assert.equal(mp.size().txs, 1);
  assert.deepEqual(mp.reap(1_000_000), [f.tx.aliceSeq1]);
  assert.equal(mp.pendingFor(f.ids.alice), 1);
});

test('a checkTx in flight across the commit is rechecked by update against the new check state', async () => {
  let release!: () => void;
  let started!: () => void;
  const hasStarted = new Promise<void>((r) => (started = r));
  const { backend } = countingBackend({ wait: new Promise<void>((r) => (release = r)), started });
  const { f, app, mp } = await setup({ backend });

  const inFlight = mp.add(f.tx.aliceSeq0);
  await hasStarted; // checkTx is validating against the old check state
  await finalize(app, 1n, []);
  const updated = mp.update(1n, [], async () => void (await app.commit())); // queued behind the add
  release();
  assert.equal((await inFlight).code, 'OK');
  await updated;

  assert.equal(mp.size().txs, 1, 'the transaction survived the recheck');
  // update re-applied it to the new check state: the sender's next sequence validates instead of a gap.
  assert.equal((await mp.add(f.tx.aliceSeq1)).code, 'OK');
});

test('an add queued (not started) at commit time is checked before the commit and survives update', async () => {
  let release!: () => void;
  let started!: () => void;
  const hasStarted = new Promise<void>((r) => (started = r));
  const { backend } = countingBackend({ wait: new Promise<void>((r) => (release = r)), started });
  const { f, app, mp } = await setup({ backend });
  const announced: Bytes[] = [];
  mp.on('tx', (tx) => announced.push(tx));

  const p1 = mp.add(f.tx.aliceSeq0); // in flight
  const p2 = mp.add(f.tx.bobSeq0); // queued behind it
  await hasStarted;
  await finalize(app, 1n, []);
  const u = mp.update(1n, [], async () => void (await app.commit()));
  release();
  assert.deepEqual((await Promise.all([p1, p2])).map((r) => r.code), ['OK', 'OK']);
  await u;
  assert.equal(mp.size().txs, 2, 'neither accepted transaction was evicted');
  assert.equal(announced.length, 2);
  assert.equal(mp.pendingFor(f.ids.alice), 1);
  assert.equal(mp.pendingFor(f.ids.bob), 1);
  assert.equal((await app.checkTx(f.tx.aliceSeq1, 'NEW')).code, 'OK', 'alice seq 0 is in the new check state');
});

test('a next-sequence tx queued during update is accepted after it, not a false E_SEQ', async () => {
  const { f, app, mp } = await setup();
  assert.equal((await mp.add(f.tx.aliceSeq0)).code, 'OK');
  await finalize(app, 1n, []);
  const u = mp.update(1n, [], async () => void (await app.commit()));
  const next = mp.add(f.tx.aliceSeq1);
  await u;
  assert.equal((await next).code, 'OK');
  assert.equal(mp.size().txs, 2);
});

test('a throwing commit step rejects update, leaves the pool unchanged and keeps the queue working', async () => {
  const { f, mp } = await setup();
  assert.equal((await mp.add(f.tx.aliceSeq0)).code, 'OK');
  await assert.rejects(
    () => mp.update(1n, [f.tx.aliceSeq0], async () => { throw new Error('commit failed'); }),
    /commit failed/,
  );
  assert.equal(mp.size().txs, 1, 'nothing was removed or rechecked');
  assert.equal(mp.pendingFor(f.ids.alice), 1);
  assert.equal((await mp.add(f.tx.bobSeq0)).code, 'OK');
  assert.equal(mp.size().txs, 2);
});

test('a ban stops work the banned peer already queued', async () => {
  const baseline = countingBackend();
  const b = await setup({ backend: baseline.backend });
  for (let i = 0; i < 3; i += 1) await b.mp.add(otherMBadSig(b.f.tx.aliceSeq0, i), 'peer-1');
  const threeChecks = baseline.calls();
  assert.ok(threeChecks > 0);

  const { backend, calls } = countingBackend();
  const { f, mp } = await setup({ backend, config: { maxTxs: 5 } });
  const reported: string[] = [];
  mp.onBadPeer((p) => reported.push(p));
  // Five different M, so none is a duplicate of another in the queue.
  const results = await Promise.all([0, 1, 2, 3, 4].map((i) => mp.add(otherMBadSig(f.tx.aliceSeq0, i), 'peer-1')));
  assert.deepEqual(results.map((r) => r.code === 'M_PEER_BANNED'), [false, false, false, true, true]);
  assert.equal(calls(), threeChecks, 'only three reached the verifier');
  assert.deepEqual(reported, ['peer-1'], 'one report, no ban extension');
  assert.equal(mp.size().txs, 0);
  // The in-flight capacity was released: honest submissions fit.
  for (const t of [f.tx.aliceSeq0, f.tx.bobSeq0]) assert.equal((await mp.add(t, 'peer-2')).code, 'OK');
});
