import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BLOCK_ID_FLAG,
  CTX,
  CryptoBackendError,
  QC_SUITE_1,
  TX_TYPE,
  accountIdOf,
  accountProof,
  appHashOf,
  chainIdOf,
  decodeAddress,
  encodeAddress,
  encodeBlock,
  encodeBody,
  encodeM,
  encodeTx,
  fromHex,
  genesisValidators,
  hex,
  paramsFromJson,
  paramsToJson,
  policyHash,
  registryForProfile,
  suiteSign,
  validatorAddress,
  U64_MAX,
  verifyAccountProof,
} from '@qubitcent/core';
import type { Bytes, Genesis, SuiteKeys, TxBody } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { DEFAULT_MEMPOOL_CONFIG, HaltError, Mempool, QubitcentApp, readSnapshot, writeSnapshot } from '../src/index.ts';
import type { Snapshot } from '../src/index.ts';
import { fixtureHeader1, policyOf } from '../../core/test/fixtures.ts';
import { BIG_BALANCE, FIXTURE_AMOUNT, GENESIS_TIME_MS, RESERVE, SELF_BOND, SMALL_BALANCE, getAppFixture } from './app-fixture.ts';
import type { AppFixture } from './app-fixture.ts';

const T1 = BigInt(GENESIS_TIME_MS) + 5_000n;
const cloneGenesis = (g: Genesis): Genesis => JSON.parse(JSON.stringify(g)) as Genesis;

/** Recomputes genesisSupply so that the supply equation holds for the edited genesis. */
const rebalanced = (g: Genesis): Genesis => {
  const sum = g.accounts.reduce((s, a) => s + BigInt(a.balance), 0n) + g.validators.reduce((s, v) => s + BigInt(v.selfBond), 0n) + BigInt(g.reserve);
  return { ...g, genesisSupply: sum.toString(10) };
};

const makeApp = (f: AppFixture, o: { strict?: boolean; genesis?: Genesis; backend?: ReturnType<typeof createOpensslBackend> } = {}): QubitcentApp =>
  new QubitcentApp({
    genesis: o.genesis ?? f.genesis,
    registry: registryForProfile('devnet'),
    backend: o.backend ?? createOpensslBackend(),
    strict: o.strict ?? true,
  });

const started = async (f: AppFixture, o: Parameters<typeof makeApp>[1] = {}): Promise<QubitcentApp> => {
  const app = makeApp(f, o);
  await app.initChain();
  return app;
};

const failingBackend = (): ReturnType<typeof createOpensslBackend> =>
  createOpensslBackend({
    verifyImpl: (() => {
      throw new Error('injected verifier failure');
    }) as never,
  });

const finalize = (app: QubitcentApp, height: bigint, txs: Bytes[]) =>
  app.finalizeBlock({ height, timeMs: BigInt(GENESIS_TIME_MS) + 5_000n * height, txs, lastCommit: [], misbehavior: [] });

// ---------------------------------------------------------------- initChain

test('initChain builds the devnet genesis state: four validators, supply holds, accounts reveal P0 later', async () => {
  const f = await getAppFixture();
  const app = makeApp(f);
  const out = await app.initChain();
  assert.equal(out.validators.length, 4);
  const expectedKeys = genesisValidators(f.genesis, registryForProfile('devnet')).map((v) => hex(v.consKey)).sort();
  assert.deepEqual(out.validators.map((v) => hex(v.consKey)), expectedKeys);
  for (const v of out.validators) assert.equal(v.power, SELF_BOND / 100_000_000n);
  const s = app.state();
  assert.equal(s.supplyLeft(), s.supplyRight());
  assert.equal(s.accounts.size, 4);
  for (const a of s.accounts.values()) {
    assert.equal(a.policy, null);
    assert.equal(a.sequence, 0n);
    assert.equal(a.policyEpoch, 0);
    assert.equal(a.createdHeight, 0n);
  }
  assert.equal(s.validators.size, 4);
  assert.equal(s.consKeyOwners.size, 4);
  assert.equal(s.lastHeight, 0n);
  assert.equal(s.lastBlockTimeMs, BigInt(GENESIS_TIME_MS));
  assert.deepEqual(out.appHash, appHashOf(s));
  assert.deepEqual(app.info(), { lastHeight: 0n, lastAppHash: out.appHash });
  const c = app.chain();
  assert.deepEqual(c.chainId, chainIdOf(f.genesis));
  assert.equal(c.hrp, 'tqc');
  assert.deepEqual(c.params, paramsFromJson(f.genesis.params));
  await assert.rejects(() => app.initChain(), Error);
});

test('initChain builds an explicit mainnet candidate with QC-SUITE-1 and qc addresses', async () => {
  const f = await getAppFixture();
  const genesis: Genesis = { ...f.genesis, networkProfile: 'mainnet', addressHrp: 'qc' };
  const app = new QubitcentApp({ genesis, registry: registryForProfile('mainnet'), backend: createOpensslBackend(), strict: true });
  const initialized = await app.initChain();
  assert.equal(initialized.validators.length, genesis.validators.length);
  assert.equal(app.chain().hrp, 'qc');
  assert.deepEqual(initialized.validators.map((v) => v.power), Array(4).fill(SELF_BOND / 100_000_000n));
  assert.equal(app.state().supplyLeft(), app.state().supplyRight());
});

test('mainnet node initialization rejects an undersized certificate block budget and u64 maturity overflow', async () => {
  const f = await getAppFixture();
  const base: Genesis = { ...f.genesis, networkProfile: 'mainnet', addressHrp: 'qc' };
  const smallBudget: Genesis = { ...base, params: { ...base.params, maxBlockBytes: 1 } };
  await assert.rejects(
    () => new QubitcentApp({ genesis: smallBudget, registry: registryForProfile('mainnet'), backend: createOpensslBackend(), strict: true }).initChain(),
    /full validator certificate block/,
  );
  const maturity: Genesis = {
    ...base,
    genesisTimeMs: 1,
    params: { ...base.params, unbondingMs: U64_MAX.toString(), evidenceMaxAgeMs: '0', trustPeriodMs: '1' },
  };
  await assert.rejects(
    () => new QubitcentApp({ genesis: maturity, registry: registryForProfile('mainnet'), backend: createOpensslBackend(), strict: true }).initChain(),
    /u64 maturity timestamp range/,
  );
});

test('chain() and state() are unavailable before initChain', () => {
  return getAppFixture().then((f) => {
    const app = makeApp(f);
    assert.throws(() => app.chain(), Error);
    assert.throws(() => app.state(), Error);
    assert.throws(() => app.info(), Error);
  });
});

test('initChain rejects duplicate and missing genesis entries with a RangeError that names the entry', async () => {
  const f = await getAppFixture();
  const cases: [string, (g: Genesis) => void, RegExp][] = [
    ['duplicate account', (g) => void g.accounts.push({ ...g.accounts[0]!, balance: '0' }), /duplicate account/],
    ['duplicate operator', (g) => void (g.validators[1]!.operatorPolicy = g.validators[0]!.operatorPolicy), /duplicate operator/],
    ['duplicate consensus key', (g) => void (g.validators[1]!.consKey = g.validators[0]!.consKey), /duplicate consensus key/],
    ['operator without an account', (g) => void g.accounts.splice(3, 1), /no genesis account/],
    ['self-bond below minimum', (g) => void (g.validators[0]!.selfBond = '1'), /minSelfBond|self-bond/],
    ['empty active set', (g) => void (g.validators = []), /active set/],
  ];
  for (const [name, edit, re] of cases) {
    const g = cloneGenesis(f.genesis);
    edit(g);
    const app = makeApp(f, { genesis: rebalanced(g) });
    await assert.rejects(() => app.initChain(), (e: unknown) => e instanceof RangeError && re.test(e.message), name);
  }
  const bad = cloneGenesis(f.genesis);
  bad.genesisSupply = (BigInt(bad.genesisSupply) + 1n).toString(10);
  await assert.rejects(() => makeApp(f, { genesis: bad }).initChain(), RangeError, 'supply mismatch');
});

// ---------------------------------------------------------------- checkTx

test('checkTx chains sequences of pending txs', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  const r0 = await app.checkTx(f.tx.aliceSeq0, 'NEW');
  assert.equal(r0.ok, true);
  assert.equal(r0.code, 'OK');
  assert.deepEqual(r0.sender, f.ids.alice);
  assert.equal(r0.sequence, 0n);
  assert.ok((r0.fee ?? 0n) > 0n);
  assert.equal(r0.txId.length, 48);
  assert.equal(r0.wtxId.length, 48);
  // The same transaction again: alice's P0 is revealed in the check state, so a second reveal is refused (step 7).
  const dup = await app.checkTx(f.tx.aliceSeq0, 'NEW');
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'E_POLICY');
  assert.equal(dup.step, 7);
  assert.deepEqual(dup.txId, r0.txId);
  // The next sequence validates on top of the pending one; so does the one after it, concurrently queued.
  const [r1, r2] = await Promise.all([app.checkTx(f.tx.aliceSeq1, 'NEW'), app.checkTx(f.tx.aliceSeq2, 'NEW')]);
  assert.equal(r1.code, 'OK');
  assert.equal(r2.code, 'OK');
  assert.equal(r2.sequence, 2n);
  // checkTx never touches the committed state.
  assert.equal(app.state().account(f.ids.alice)!.sequence, 0n);
});

test('checkTx reports undecodable bytes with empty ids and no step beyond the validation step', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  const r = await app.checkTx(Uint8Array.of(1, 2, 3), 'NEW');
  assert.equal(r.ok, false);
  assert.notEqual(r.code, 'OK');
  assert.equal(r.txId.length, 0);
  assert.equal(r.wtxId.length, 0);
  assert.ok(typeof r.step === 'number' && r.step <= 2);
  assert.ok(typeof r.message === 'string');
});

test('check state resets to the committed state after commit', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  assert.equal((await app.checkTx(f.tx.aliceSeq0, 'NEW')).code, 'OK');
  assert.equal((await app.checkTx(f.tx.aliceSeq1, 'NEW')).code, 'OK');
  // The block holds only seq 0: after commit the pending seq 1 is gone from the check state and must be rechecked.
  const out = await finalize(app, 1n, [f.tx.aliceSeq0]);
  assert.deepEqual(out.txResults.map((t) => t.code), ['OK']);
  await app.commit();
  const again0 = await app.checkTx(f.tx.aliceSeq0, 'RECHECK');
  assert.equal(again0.code, 'E_POLICY', 'seq 0 is spent: the committed state holds the revealed policy');
  const again1 = await app.checkTx(f.tx.aliceSeq1, 'RECHECK');
  assert.equal(again1.code, 'OK');
  assert.equal((await app.checkTx(f.tx.aliceSeq2, 'RECHECK')).code, 'OK');
});

// ---------------------------------------------------------------- proposals

test('prepareProposal drops invalid txs and respects maxBytes', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  const garbage = Uint8Array.of(9, 9, 9);
  const txs = [f.tx.aliceSeq0, f.tx.aliceSeq0, garbage, f.tx.aliceSeq1];
  const kept = await app.prepareProposal({ height: 1n, timeMs: T1, txs, maxBytes: 1 << 20, lastCommit: [], misbehavior: [] });
  assert.deepEqual(kept, [f.tx.aliceSeq0, f.tx.aliceSeq1]);

  // A budget of exactly three transfers: alice 0 (with the reveal, the largest), alice 1, alice 2. bob's first spend (also with
  // a reveal) is the fourth in line; it does not fit in what is left, but the smaller alice 2 after it does.
  const cost = (t: Bytes): number => 4 + t.length;
  assert.ok(f.tx.bobSeq0.length > f.tx.aliceSeq2.length);
  const maxBytes = cost(f.tx.aliceSeq0) + cost(f.tx.aliceSeq1) + cost(f.tx.aliceSeq2);
  const order = [f.tx.aliceSeq0, f.tx.aliceSeq1, f.tx.bobSeq0, f.tx.aliceSeq2];
  const fit = await app.prepareProposal({ height: 1n, timeMs: T1, txs: order, maxBytes, lastCommit: [], misbehavior: [] });
  assert.deepEqual(fit, [f.tx.aliceSeq0, f.tx.aliceSeq1, f.tx.aliceSeq2]);
  // One byte less and the last transfer no longer fits.
  const tight = await app.prepareProposal({ height: 1n, timeMs: T1, txs: order, maxBytes: maxBytes - 1, lastCommit: [], misbehavior: [] });
  assert.deepEqual(tight, [f.tx.aliceSeq0, f.tx.aliceSeq1]);
  // With room for all of them, bob's transaction was only skipped for size, not invalid.
  const roomy = await app.prepareProposal({ height: 1n, timeMs: T1, txs: order, maxBytes: 1 << 20, lastCommit: [], misbehavior: [] });
  assert.deepEqual(roomy, order);
  // prepareProposal does not touch the committed or the check state.
  assert.equal(app.state().account(f.ids.alice)!.sequence, 0n);
  assert.equal((await app.checkTx(f.tx.aliceSeq0, 'NEW')).code, 'OK');
});

test('the 4 MiB transaction budget holds 207 transfers by arithmetic', async () => {
  const f = await getAppFixture();
  const hash = new Uint8Array(32);
  const validators = genesisValidators(f.genesis, registryForProfile('devnet'));
  const empty = encodeBlock({
    header: fixtureHeader1(f.chainId),
    txs: [],
    evidence: [],
    lastCommit: {
      height: 0n,
      round: 0,
      blockId: hash,
      signatures: validators.map((v) => ({
        flag: BLOCK_ID_FLAG.COMMIT,
        validatorAddress: validatorAddress(v.consKey),
        timestampMs: 1n,
        signature: new Uint8Array(19533),
      })),
    },
  });
  const transfer = 4 + 19792;
  const fit = Math.floor((4 * 1024 * 1024 - empty.length) / transfer);
  // The design estimates "about 208"; the exact figure for a four-validator lastCommit is 207.
  assert.equal(fit, 207);
  assert.equal(f.tx.aliceSeq1.length, 19792);
});

test('processProposal rejects a block with one invalid tx', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  const base = { height: 1n, timeMs: T1, lastCommit: [], misbehavior: [] };
  assert.equal(await app.processProposal({ ...base, txs: [f.tx.aliceSeq0, f.tx.aliceSeq1] }), 'ACCEPT');
  assert.equal(await app.processProposal({ ...base, txs: [] }), 'ACCEPT');
  assert.equal(await app.processProposal({ ...base, txs: [f.tx.aliceSeq0, f.tx.aliceSeq0] }), 'REJECT');
  assert.equal(await app.processProposal({ ...base, txs: [f.tx.aliceSeq1, f.tx.aliceSeq0] }), 'REJECT');
  assert.equal(await app.processProposal({ ...base, txs: [f.tx.aliceSeq0, Uint8Array.of(1)] }), 'REJECT');
  // Judging a proposal leaves no trace.
  assert.equal(app.state().lastHeight, 0n);
});

// ---------------------------------------------------------------- finalize and commit

test('finalizeBlock then commit advances info and the AppHash', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  const before = app.info();
  const out = await finalize(app, 1n, [f.tx.aliceSeq0, f.tx.aliceSeq1]);
  assert.deepEqual(out.txResults.map((t) => t.code), ['OK', 'OK']);
  assert.equal(out.invariants.violations.length, 0);
  assert.equal(out.appHash.length, 48);
  // Nothing is committed before commit().
  assert.deepEqual(app.info(), before);
  assert.equal(app.state().lastHeight, 0n);
  await assert.rejects(() => finalize(app, 1n, []), Error, 'a second finalizeBlock without commit');
  const c = await app.commit();
  assert.deepEqual(c.appHash, out.appHash);
  assert.equal(c.retainHeight, 0n);
  assert.deepEqual(app.info(), { lastHeight: 1n, lastAppHash: out.appHash });
  assert.equal(app.state().account(f.ids.alice)!.sequence, 2n);
  await assert.rejects(() => app.commit(), Error, 'commit without a pending output');
  await assert.rejects(() => finalize(app, 3n, []), Error, 'a gap in heights');
  await finalize(app, 2n, []);
  await app.commit();
  assert.equal(app.info().lastHeight, 2n);
});

test('a pending 32-payment batch only pays for accounts still new at inclusion and replays exactly', async () => {
  const f = await getAppFixture();
  const initial = (1n << 80n) + 7n;
  const g = cloneGenesis(f.genesis);
  g.params.batchTransfers = 1;
  g.accounts[0]!.balance = initial.toString();
  const genesis = rebalanced(g);
  const backend = createOpensslBackend();
  const app = await started(f, { genesis, backend });
  const mp = new Mempool({ app, config: DEFAULT_MEMPOOL_CONFIG });
  const { chainId, params } = app.chain();
  const sender = accountIdOf(chainId, policyOf(f.core.alice));
  const sign = async (keys: SuiteKeys, body: Extract<TxBody, { type: 'TRANSFER' | 'TRANSFER_BATCH' }>) => {
    const reveal = policyOf(keys);
    const m = encodeM({
      chainId, txType: TX_TYPE[body.type], accountId: accountIdOf(chainId, reveal),
      policyEpoch: 0, policyHash: policyHash(reveal), sequence: 0n, expiryHeight: 10n, maxFee: 20_000_000n,
    }, encodeBody(body));
    const signatures = await suiteSign(backend, QC_SUITE_1, keys, m, CTX.tx);
    return encodeTx(m, { ...signatures, suiteId: QC_SUITE_1.id, reveal });
  };
  const outputs = Array.from({ length: 32 }, (_, i) => ({
    recipient: new Uint8Array(48).fill(i + 1), amount: i === 0 ? (1n << 60n) + 1n : BigInt(i),
  }));
  const batch = await sign(f.core.alice, { type: 'TRANSFER_BATCH', outputs });
  const earlier = await sign(f.core.bob, { type: 'TRANSFER', recipient: outputs[0]!.recipient, amount: 3n });
  const admitted = await mp.add(batch);
  assert.equal(admitted.code, 'OK');
  assert.equal(admitted.fee, 18_097_800n);
  assert.equal((await mp.add(batch)).code, 'M_DUPLICATE');
  assert.equal(mp.pendingFor(sender), 1);
  assert.equal(app.state().account(sender)!.balance, initial);

  // The other proposer created the first account. Recheck preserves the batch.
  const first = await finalize(app, 1n, [earlier]);
  await mp.update(1n, [earlier], async () => void await app.commit());
  assert.equal(mp.pendingFor(sender), 1);
  const maxBytes = batch.length + 4;
  assert.deepEqual(mp.reap(maxBytes - 1), []);
  const request = { height: 2n, timeMs: T1 + 5_000n, lastCommit: [], misbehavior: [], txs: mp.reap(maxBytes) };
  assert.deepEqual(await app.prepareProposal({ ...request, maxBytes: maxBytes - 1 }), []);
  assert.deepEqual(await app.prepareProposal({ ...request, maxBytes }), [batch]);
  assert.equal(await app.processProposal(request), 'ACCEPT');
  const second = await app.finalizeBlock(request);
  await mp.update(2n, request.txs, async () => void await app.commit());
  assert.deepEqual(mp.size(), { txs: 0, bytes: 0 });
  const fee = admitted.fee - params.wNew * params.basePrice;
  assert.deepEqual(second.txResults, [{ txId: admitted.txId, code: 'OK', fee, weight: fee / params.basePrice }]);
  assert.equal(second.events.filter(e => e.kind === 'TRANSFER').length, 32);
  const total = outputs.reduce((sum, output) => sum + output.amount, 0n);
  assert.equal(app.state().account(sender)!.balance, initial - total - fee);
  assert.equal(app.state().account(sender)!.sequence, 1n);
  outputs.forEach(({ recipient, amount }, i) =>
    assert.equal(app.state().account(recipient)!.balance, amount + (i === 0 ? 3n : 0n)));
  const supply = app.query('supply') as Record<string, string>;
  assert.equal(supply.feePool, String(first.txResults[0]!.fee + fee));
  assert.equal(supply.left, genesis.genesisSupply);
  assert.equal(supply.right, supply.left);

  const replay = await started(f, { genesis });
  await finalize(replay, 1n, [earlier]);
  await replay.commit();
  const again = await replay.finalizeBlock(request);
  await replay.commit();
  assert.deepEqual(again.txResults, second.txResults);
  assert.deepEqual(again.events, second.events);
  assert.deepEqual(replay.exportSnapshot(), app.exportSnapshot());
});

test('only one finalization can reserve the next committed height', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  const first = finalize(app, 1n, [f.tx.aliceSeq0]);
  const second = finalize(app, 1n, [f.tx.bobSeq0]);
  const [out] = await Promise.all([first, assert.rejects(second, /finalization in progress/)]);
  await app.commit();
  assert.deepEqual(app.info().lastAppHash, out.appHash);
  assert.equal(app.state().account(f.ids.alice)!.sequence, 1n);
  assert.equal(app.state().account(f.ids.bob)!.sequence, 0n);
});

test('commit never publishes partial payments from a block containing a rejected transaction', async () => {
  const f = await getAppFixture();
  for (const strict of [true, false]) {
    const app = await started(f, { strict });
    const before = app.exportSnapshot();
    const out = await finalize(app, 1n, [f.tx.aliceSeq0, f.tx.aliceSeq1, f.tx.aliceSeq1, f.tx.bobSeq0]);
    assert.deepEqual(out.txResults.map(t => t.code), ['OK', 'OK', 'E_SEQ', 'OK']);
    assert.equal(out.txResults[2]!.fee, 0n);
    assert.deepEqual(out.invariants.violations, []);
    await assert.rejects(app.commit(), (e: unknown) =>
      e instanceof HaltError && e.reason === 'INVARIANT' && /block 1.*transaction 2.*E_SEQ/.test(e.message));
    assert.deepEqual(app.exportSnapshot(), before);
    assert.equal(app.state().globals.feePool, 0n);
    await assert.rejects(app.commit(), HaltError);
  }
});

// ---------------------------------------------------------------- halts

test('strict mode halts on supply violation', async () => {
  const f = await getAppFixture();
  const app = await started(f, { strict: true });
  const halts: HaltError[] = [];
  app.onHalt((e) => halts.push(e));
  app.state().globals.reserve += 1n;
  const err = await finalize(app, 1n, [f.tx.aliceSeq0]).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof HaltError);
  assert.equal(err.reason, 'INVARIANT');
  assert.ok(err.report !== null && err.report.violations.some((v) => v.id === 'I4'));
  assert.equal(halts.length, 1);
  assert.equal(halts[0], err);
  // After a halt every consensus-facing call throws the same error, and the listeners hear nothing more.
  await assert.rejects(() => finalize(app, 1n, []), (e: unknown) => e === err);
  await assert.rejects(() => app.commit(), (e: unknown) => e === err);
  await assert.rejects(() => app.prepareProposal({ height: 1n, timeMs: T1, txs: [], maxBytes: 100, lastCommit: [], misbehavior: [] }), (e: unknown) => e === err);
  await assert.rejects(() => app.processProposal({ height: 1n, timeMs: T1, txs: [], lastCommit: [], misbehavior: [] }), (e: unknown) => e === err);
  assert.equal(halts.length, 1);
  assert.equal(app.info().lastHeight, 0n);
});

test('non-strict mode reports a violation in the output and still commits it', async () => {
  const f = await getAppFixture();
  const app = await started(f, { strict: false });
  app.state().globals.reserve += 1n;
  const out = await finalize(app, 1n, []);
  assert.ok(out.invariants.violations.some((v) => v.id === 'I4'));
  assert.equal(out.appHash.length, 48);
  await app.commit();
  assert.equal(app.info().lastHeight, 1n);
});

test('an output with an empty AppHash is never committed, even in non-strict mode', async () => {
  const f = await getAppFixture();
  const app = await started(f, { strict: false });
  const halts: HaltError[] = [];
  app.onHalt((e) => halts.push(e));
  const prev = app.info();
  app.state().account(f.ids.val1)!.balance = 2n ** 128n;
  const out = await finalize(app, 1n, []);
  assert.equal(out.appHash.length, 0);
  assert.ok(out.invariants.violations.some((v) => v.id === 'I3'));
  const err = await app.commit().then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof HaltError);
  assert.equal(err.reason, 'INVARIANT');
  assert.ok(err.report !== null && err.report.violations.some((v) => v.id === 'I3'));
  assert.equal(halts.length, 1);
  assert.deepEqual(app.info(), prev);
  assert.equal(app.state().lastHeight, 0n);
  await assert.rejects(() => app.commit(), (e: unknown) => e === err);
  assert.equal(halts.length, 1);
});

test('a throwing halt listener neither hides the halt nor is swallowed', async () => {
  const f = await getAppFixture();
  const app = await started(f, { strict: true });
  const boom = new Error('listener failed');
  const heard: HaltError[] = [];
  app.onHalt(() => {
    throw boom;
  });
  app.onHalt((e) => heard.push(e));
  const uncaught = new Promise<unknown>((resolve) => {
    // The test runner has its own uncaughtException handler: take it out for the moment the error is surfaced.
    const saved = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.once('uncaughtException', (e) => {
      for (const l of saved) process.on('uncaughtException', l);
      resolve(e);
    });
  });
  app.state().globals.reserve += 1n;
  const err = await finalize(app, 1n, []).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof HaltError);
  assert.equal(heard.length, 1);
  assert.equal(heard[0], err);
  assert.equal(await uncaught, boom);
});

test('HaltError carries its reason and report', () => {
  const e = new HaltError('BACKEND', null, 'backend failed');
  assert.ok(e instanceof Error);
  assert.equal(e.reason, 'BACKEND');
  assert.equal(e.report, null);
  assert.equal(e.message, 'backend failed');
});

// ---------------------------------------------------------------- crypto backend failures (F7)

test('backend error in checkTx returns M_BACKEND and in processProposal REJECT', async () => {
  const f = await getAppFixture();
  const app = await started(f, { backend: failingBackend() });
  const r = await app.checkTx(f.tx.aliceSeq0, 'NEW');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'M_BACKEND');
  assert.equal(r.step, undefined);
  assert.equal(r.txId.length, 48);
  assert.ok(typeof r.message === 'string' && r.message.length > 0);
  // The failure was not cached, the check state is unchanged, and a working backend would accept the same bytes.
  const again = await app.checkTx(f.tx.aliceSeq0, 'NEW');
  assert.equal(again.code, 'M_BACKEND');
  assert.equal(await app.processProposal({ height: 1n, timeMs: T1, txs: [f.tx.aliceSeq0], lastCommit: [], misbehavior: [] }), 'REJECT');
  // No halt: the node keeps serving.
  const halts: HaltError[] = [];
  app.onHalt((e) => halts.push(e));
  assert.equal(await app.processProposal({ height: 1n, timeMs: T1, txs: [], lastCommit: [], misbehavior: [] }), 'ACCEPT');
  assert.equal(halts.length, 0);
});

test('prepareProposal lets a backend error propagate and judges no transaction invalid', async () => {
  const f = await getAppFixture();
  const app = await started(f, { backend: failingBackend() });
  await assert.rejects(
    () => app.prepareProposal({ height: 1n, timeMs: T1, txs: [f.tx.aliceSeq0], maxBytes: 1 << 20, lastCommit: [], misbehavior: [] }),
    (e: unknown) => e instanceof CryptoBackendError,
  );
});

test('backend error during finalizeBlock halts the node instead of marking the tx invalid', async () => {
  const f = await getAppFixture();
  const app = await started(f, { backend: failingBackend(), strict: false });
  const halts: HaltError[] = [];
  app.onHalt((e) => halts.push(e));
  const err = await finalize(app, 1n, [f.tx.aliceSeq0]).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof HaltError);
  assert.equal(err.reason, 'BACKEND');
  assert.equal(err.report, null);
  assert.equal(halts.length, 1);
  assert.equal(app.info().lastHeight, 0n);
  assert.equal(app.state().account(f.ids.alice)!.sequence, 0n);
  await assert.rejects(() => app.commit(), (e: unknown) => e === err);
});

// ---------------------------------------------------------------- query

test('account proofs use the current committed state after the proof index was built', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  const query = (id: Bytes) => app.query('account', encodeAddress('tqc', id), true) as { proof: NonNullable<ReturnType<typeof accountProof>> };
  const before = app.info().lastAppHash;
  const original = query(f.ids.alice).proof;
  assert.deepEqual(original, accountProof(app.state(), f.ids.alice));
  assert.deepEqual(query(f.ids.bob).proof, accountProof(app.state(), f.ids.bob));
  await finalize(app, 1n, [f.tx.aliceSeq0]);
  assert.deepEqual(query(f.ids.alice).proof, original);
  await app.commit();
  const updated = query(f.ids.alice).proof;
  assert.deepEqual(updated, accountProof(app.state(), f.ids.alice));
  assert.equal(verifyAccountProof(app.info().lastAppHash, f.ids.alice, updated)?.sequence, 1n);
  assert.equal(verifyAccountProof(before, f.ids.alice, updated), null);
});

test('query shapes', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  await finalize(app, 1n, [f.tx.aliceSeq0]);
  const { appHash } = await app.commit();
  const hrp = 'tqc';

  const q = app.query('account', encodeAddress(hrp, f.ids.alice), true) as {
    height: bigint;
    account: { key: string; id: string; balance: string; sequence: string; policy: { suiteId: number } | null; policyEpoch: number; createdHeight: string } | null;
    proof?: ReturnType<typeof accountProof>;
  };
  assert.equal(q.height, 1n);
  assert.equal(q.account!.id, hex(f.ids.alice));
  assert.equal(q.account!.sequence, '1');
  assert.ok(q.account!.policy !== null, 'the first spend revealed P0');
  assert.equal(typeof q.account!.balance, 'string');
  assert.ok(q.proof);
  assert.ok(verifyAccountProof(appHash, f.ids.alice, q.proof!) !== null);
  const noProof = app.query('account', encodeAddress(hrp, f.ids.alice)) as { proof?: unknown };
  assert.equal('proof' in noProof, false);
  const missing = app.query('account', encodeAddress(hrp, new Uint8Array(48).fill(7)), true) as { account: unknown; proof?: unknown };
  assert.equal(missing.account, null);
  assert.equal('proof' in missing, false);
  assert.throws(() => app.query('account', 'not-an-address'), TypeError);
  assert.throws(() => app.query('account', encodeAddress('qc', f.ids.alice)), TypeError);
  assert.throws(() => app.query('account'), TypeError);

  const vals = app.query('validators') as {
    operator: string;
    consKey: string;
    address: string;
    bond: string;
    power: string;
    jailedUntilMs: string;
    createdHeight: string;
    keyEpoch: number;
    tombstoned: boolean;
    pendingKey: unknown;
    active: boolean;
  }[];
  assert.equal(vals.length, 4);
  assert.deepEqual(vals.map((v) => v.operator), vals.map((v) => v.operator).sort());
  for (const v of vals) {
    assert.equal(v.bond, SELF_BOND.toString(10));
    assert.equal(v.power, (SELF_BOND / 100_000_000n).toString(10));
    assert.equal(v.jailedUntilMs, '0');
    assert.equal(v.createdHeight, '0');
    assert.equal(v.keyEpoch, 0);
    assert.equal(v.tombstoned, false);
    assert.equal(v.pendingKey, null);
    assert.equal(v.active, true);
    assert.equal(v.address, hex(validatorAddress(fromHex(v.consKey))));
  }

  assert.deepEqual(app.query('params'), paramsToJson(paramsFromJson(f.genesis.params)));

  const supply = app.query('supply') as Record<string, string>;
  const balances = 2n * BIG_BALANCE + 2n * SMALL_BALANCE;
  const fee = BigInt(supply.feePool);
  assert.equal(supply.genesisSupply, f.genesis.genesisSupply);
  assert.equal(supply.reserve, RESERVE.toString(10));
  assert.equal(supply.minted, '0');
  assert.equal(supply.burned, '0');
  assert.equal(supply.bonds, (4n * SELF_BOND).toString(10));
  assert.equal(supply.unbonding, '0');
  assert.equal(supply.balances, (balances - fee).toString(10));
  assert.equal(supply.left, supply.right);
  assert.ok(fee > 0n && FIXTURE_AMOUNT > 0n);

  assert.deepEqual(app.query('unbonding'), []);
  assert.throws(() => app.query('nope' as never), Error);
});

test('query unbonding lists the queue in unb/ key order', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  const s = app.state();
  const [a, b] = [f.ids.bob, f.ids.alice].sort((x, y) => (hex(x) < hex(y) ? -1 : 1));
  s.unbonding.push(
    { operator: b!, amount: 5n, creationHeight: 1n, completionTimeMs: 100n, seq: 0 },
    { operator: a!, amount: 7n, creationHeight: 1n, completionTimeMs: 300n, seq: 1 },
    { operator: a!, amount: 6n, creationHeight: 1n, completionTimeMs: 300n, seq: 0 },
  );
  assert.deepEqual(app.query('unbonding'), [
    { operator: hex(a!), amount: '6', completionTimeMs: '300', sequence: '0' },
    { operator: hex(a!), amount: '7', completionTimeMs: '300', sequence: '1' },
    { operator: hex(b!), amount: '5', completionTimeMs: '100', sequence: '0' },
  ]);
});

// ---------------------------------------------------------------- snapshots

test('snapshot import rejects wrong app hash', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  await finalize(app, 1n, [f.tx.aliceSeq0]);
  await app.commit();
  const snap = app.exportSnapshot();
  assert.equal(snap.height, 1n);
  assert.equal(snap.appHash, hex(app.info().lastAppHash));

  const wrongTrusted = new Uint8Array(app.info().lastAppHash);
  wrongTrusted[0] ^= 1;
  const fresh = makeApp(f);
  assert.throws(() => fresh.importSnapshot(snap, wrongTrusted), /snapshot app hash mismatch/);
  assert.throws(() => fresh.chain(), Error, 'a rejected import binds nothing');
  // A snapshot whose state was tampered with: its recomputed hash differs from the trusted one.
  const tampered = JSON.parse(snap.state) as { accounts: { balance: string }[] };
  tampered.accounts[0]!.balance = '1';
  assert.throws(
    () => fresh.importSnapshot({ ...snap, state: JSON.stringify(tampered) }, app.info().lastAppHash),
    /snapshot app hash mismatch/,
  );
  // A snapshot that names another app hash than the one it carries, or another height.
  assert.throws(() => fresh.importSnapshot({ ...snap, appHash: hex(wrongTrusted) }, app.info().lastAppHash), /snapshot app hash mismatch/);
  assert.throws(() => fresh.importSnapshot({ ...snap, height: 2n }, app.info().lastAppHash), /snapshot app hash mismatch/);
  assert.throws(() => fresh.importSnapshot({ ...snap, state: '{' }, app.info().lastAppHash), TypeError);
});

test('snapshot round trip into a fresh app gives the same AppHash and the node goes on from there', async () => {
  const f = await getAppFixture();
  const app = await started(f);
  await finalize(app, 1n, [f.tx.aliceSeq0]);
  await app.commit();
  const snap = app.exportSnapshot();

  const dir = await mkdtemp(join(tmpdir(), 'qc-snap-'));
  try {
    const path = await writeSnapshot(dir, snap);
    assert.equal(path, join(dir, 'snapshot-1.json'));
    assert.deepEqual(await readdir(dir), ['snapshot-1.json'], 'no temporary file is left behind');
    const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    assert.equal(raw.height, '1');
    const back = await readSnapshot(path);
    assert.deepEqual(back, snap);
    // Writing again over an existing file replaces it atomically.
    await writeSnapshot(dir, snap);
    assert.deepEqual(await readdir(dir), ['snapshot-1.json']);

    const fresh = makeApp(f);
    fresh.importSnapshot(back, app.info().lastAppHash);
    assert.deepEqual(fresh.info(), app.info());
    assert.deepEqual(appHashOf(fresh.state()), app.info().lastAppHash);
    assert.deepEqual(fresh.chain().chainId, f.chainId);
    // The imported app continues the chain: seq 1 is next, and it commits to the same state as the original.
    assert.equal((await fresh.checkTx(f.tx.aliceSeq1, 'NEW')).code, 'OK');
    const [x, y] = [await finalize(fresh, 2n, [f.tx.aliceSeq1]), await finalize(app, 2n, [f.tx.aliceSeq1])];
    assert.deepEqual(x.appHash, y.appHash);
    // After a finalizeBlock, an import is no longer allowed.
    assert.throws(() => fresh.importSnapshot(back, app.info().lastAppHash), Error);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readSnapshot is strict', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qc-snap-'));
  try {
    const good = { height: '3', appHash: 'ab'.repeat(48), state: '{}' };
    const cases: unknown[] = [
      'text',
      [],
      { ...good, height: 3 },
      { ...good, height: '03' },
      { ...good, appHash: 'AB'.repeat(48) },
      { ...good, appHash: 'ab' },
      { ...good, state: 1 },
      { ...good, extra: 1 },
      { height: '3', appHash: good.appHash },
    ];
    const p = join(dir, 'x.json');
    for (const c of cases) {
      await writeFile(p, JSON.stringify(c));
      await assert.rejects(() => readSnapshot(p), TypeError, JSON.stringify(c));
    }
    await writeFile(p, 'not json');
    await assert.rejects(() => readSnapshot(p), TypeError);
    await writeFile(p, JSON.stringify(good));
    assert.deepEqual(await readSnapshot(p), { height: 3n, appHash: good.appHash, state: '{}' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// keep decodeAddress referenced: the address round trip the query relies on
test('the address helpers agree with the fixture ids', async () => {
  const f = await getAppFixture();
  assert.deepEqual(decodeAddress(encodeAddress('tqc', f.ids.bob), 'tqc'), f.ids.bob);
});
