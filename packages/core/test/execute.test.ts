import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ascii, hex, U128_MAX, U64_MAX } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { CTX, HEADER_LEN, TX_TYPE } from '../src/constants.ts';
import { createOpensslBackend } from '../src/crypto/openssl.ts';
import { consKeyOf, suiteSign } from '../src/crypto/suite-ops.ts';
import { QC_SUITE_1, registryForProfile } from '../src/crypto/suites.ts';
import { activeSet, applyTx, beginBlock, endBlock, executeBlock, recordTx } from '../src/execute.ts';
import type { BlockContext, BlockRun, CommitInfoEntry, FinalizeOutput, Misbehavior, ValidatorUpdate } from '../src/execute.ts';
import { checkInvariants } from '../src/invariants.ts';
import type { ExecTrace } from '../src/invariants.ts';
import { DEFAULT_PARAMS } from '../src/params.ts';
import { consKeyHash, policyEquals, policyHash, validatorAddress } from '../src/policy.ts';
import { stateLeaves } from '../src/state/apphash.ts';
import { serializeState } from '../src/state/serialize.ts';
import { LedgerState } from '../src/state/state.ts';
import type { Account } from '../src/state/state.ts';
import { decodeTx, encodeM, encodeTx } from '../src/tx/codec.ts';
import {
  FIXTURE_AMOUNT,
  FIXTURE_BALANCE,
  FIXTURE_SELF_BOND,
  FIXTURE_UNBOND,
  accountOf,
  blockCtx,
  fixtureIds,
  getFixture,
  policyOf,
  putAccount,
  putValidator,
  syntheticValidator,
  validatorOf,
  withBalancedSupply,
} from './fixtures.ts';
import type { Fixture } from './fixtures.ts';

const DEVNET = registryForProfile('devnet');
/** Block time of the first block of most tests (ms). */
const T0 = 1_800_000_000_000n;
const DAY = 86_400_000n;
const FEE_EXISTING = 507_920n; // transfer to an existing recipient
const FEE_NEW = 1_007_920n; // transfer to a new recipient
const FEE_SELF = 457_920n;
const POWER_REDUCTION = DEFAULT_PARAMS.powerReduction;

const codes = (out: FinalizeOutput): string[] => out.txResults.map((r) => r.code);
const kinds = (out: FinalizeOutput): string[] => out.events.map((e) => e.kind);
const txIdHex = (bytes: Bytes): string => hex(decodeTx(bytes, DEVNET).txId);
const byKey = (u: ValidatorUpdate[]): ValidatorUpdate[] => [...u].sort((a, b) => (hex(a.consKey) < hex(b.consKey) ? -1 : 1));

/** No runtime invariant fired and the supply equation holds. */
const clean = (out: FinalizeOutput): void => {
  assert.deepEqual(out.invariants.violations, []);
  assert.equal(out.state.supplyLeft(), out.state.supplyRight());
};

/** Alice with her P0 stored at sequence 1, the state the fixture's sequence-1 transactions expect. */
const aliceState = (f: Fixture, o: Partial<Account> = {}): LedgerState => {
  const s = new LedgerState();
  putAccount(s, accountOf(fixtureIds(f).alice, policyOf(f.alice), { sequence: 1n, ...o }));
  return s;
};

/**
 * executeBlock's composition done by hand (R44): beginBlock, then applyTx and the production recordTx
 * per transaction, then endBlock. The run is returned so tests can read its trace.
 */
const runByHand = async (prev: LedgerState, ctx: BlockContext, txs: Bytes[]): Promise<{ run: BlockRun; out: FinalizeOutput }> => {
  const run = beginBlock(prev, ctx);
  for (const bytes of txs) recordTx(run, await applyTx(run.state, ctx, bytes));
  return { run, out: endBlock(run, ctx) };
};

const missed = (key: Bytes, power = 20_000n): CommitInfoEntry => ({ validatorAddress: validatorAddress(key), power, signed: false });
const signedBy = (key: Bytes, power = 20_000n): CommitInfoEntry => ({ validatorAddress: validatorAddress(key), power, signed: true });
const doubleVote = (key: Bytes, height: bigint, timeMs: bigint): Misbehavior => ({ kind: 'DUPLICATE_VOTE', validatorAddress: validatorAddress(key), height, timeMs });

// ---------------------------------------------------------------- transactions

/** Keep the signed fixture's body and PoP intact when testing the u64 envelope limits. */
async function atLimit(f: Fixture, bytes: Bytes, fields: { sequence?: bigint; expiryHeight?: bigint }): Promise<Bytes> {
  const tx = decodeTx(bytes, DEVNET);
  const m = encodeM({ ...tx.header, ...fields }, tx.m.slice(HEADER_LEN));
  const signatures = await suiteSign(createOpensslBackend(), QC_SUITE_1, f.alice, m, CTX.tx);
  return encodeTx(m, { ...tx.witness, ...signatures });
}

test('the last encodable sequence increment succeeds once and exhausted accounts pay nothing', async () => {
  const f = await getFixture();
  const { alice } = fixtureIds(f);
  const ctx = blockCtx(f, 10n, T0);
  const s = withBalancedSupply(aliceState(f, { sequence: U64_MAX - 1n }));
  const last = await atLimit(f, f.transferSeq1, { sequence: U64_MAX - 1n });
  const exhausted = await atLimit(f, f.transferSeq1, { sequence: U64_MAX });
  const out = await executeBlock(s, ctx, [last]);
  assert.deepEqual(codes(out), ['OK']);
  assert.equal(out.state.account(alice)!.sequence, U64_MAX);
  assert.equal(out.appHash.length, 48);
  clean(out);
  const before = serializeState(out.state);
  const applied = await applyTx(out.state, ctx, exhausted);
  assert.equal(applied.result.code, 'E_SEQ');
  assert.equal(applied.result.fee, 0n);
  assert.deepEqual(applied.events, []);
  assert.equal(serializeState(out.state), before);
});

test('fee pool overflow never debits a single transfer or a validator operation', async () => {
  const f = await getFixture();
  const ctx = blockCtx(f, 10n, T0);
  const s = aliceState(f);
  putValidator(s, validatorOf(fixtureIds(f).alice, consKeyOf(f.val1)));
  // A synthetic pool isolates the guard. A balanced v0.1 supply cannot overflow it.
  s.globals.feePool = U128_MAX;
  const before = serializeState(s);
  for (const tx of [f.transferSeq1, f.tx.transferSelf, f.tx.bond, f.tx.unbond]) {
    const applied = await applyTx(s, ctx, tx);
    assert.equal(applied.result.code, 'E_OVERFLOW');
    assert.equal(applied.result.fee, 0n);
    assert.deepEqual(applied.events, []);
    assert.equal(serializeState(s), before);
  }
});

test('at maximum supply the sender can spend the exact balance and only the actual fee enters the pool', async () => {
  const f = await getFixture();
  const { alice, bob } = fixtureIds(f);
  const s = aliceState(f, { balance: FIXTURE_AMOUNT + FEE_EXISTING });
  putAccount(s, accountOf(bob, null, { balance: 0n }));
  s.globals.feePool = U128_MAX - s.supplyLeft();
  withBalancedSupply(s);
  const out = await executeBlock(s, blockCtx(f, 10n, T0), [f.transferSeq1, f.transferSeq1]);
  assert.deepEqual(codes(out), ['OK', 'E_SEQ']);
  assert.deepEqual(out.txResults.map((r) => r.fee), [FEE_EXISTING, 0n]);
  assert.equal(out.state.account(alice)!.balance, 0n);
  assert.equal(out.state.account(bob)!.balance, FIXTURE_AMOUNT);
  assert.equal(out.state.globals.feePool, U128_MAX - FIXTURE_AMOUNT);
  assert.equal(out.state.supplyLeft(), U128_MAX);
  clean(out);
});

test('key rotation accepts the last encodable H+2 and rejects a later activation without debiting', async () => {
  const f = await getFixture();
  const { alice } = fixtureIds(f);
  const s = aliceState(f);
  putValidator(s, validatorOf(alice, consKeyOf(f.val1)));
  withBalancedSupply(s);
  const tx = await atLimit(f, f.tx.rotateKey, { expiryHeight: U64_MAX });
  const last = await executeBlock(s, blockCtx(f, U64_MAX - 2n, T0), [tx]);
  assert.deepEqual(codes(last), ['OK']);
  assert.equal(last.state.validator(alice)!.pendingKey?.effectiveHeight, U64_MAX);
  clean(last);
  const before = serializeState(s);
  const applied = await applyTx(s, blockCtx(f, U64_MAX - 1n, T0), tx);
  assert.equal(applied.result.code, 'E_OVERFLOW');
  assert.equal(applied.result.fee, 0n);
  assert.equal(serializeState(s), before);
});

test('transfer to unknown address creates account without policy', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const prev = withBalancedSupply(aliceState(f));
  const before = serializeState(prev);
  const ctx = blockCtx(f, 10n, T0);
  const { run, out } = await runByHand(prev, ctx, [f.transferSeq1]);
  assert.deepEqual(out.txResults, [{ txId: decodeTx(f.transferSeq1, DEVNET).txId, code: 'OK', fee: FEE_NEW, weight: FEE_NEW }]);
  assert.deepEqual(out.state.account(i.bob), { id: i.bob, balance: FIXTURE_AMOUNT, sequence: 0n, policyEpoch: 0, policy: null, createdHeight: 10n });
  const alice = out.state.account(i.alice)!;
  assert.equal(alice.balance, FIXTURE_BALANCE - FEE_NEW - FIXTURE_AMOUNT);
  assert.equal(alice.sequence, 2n);
  assert.equal(out.state.globals.feePool, FEE_NEW);
  const txId = txIdHex(f.transferSeq1);
  assert.deepEqual(out.events, [
    { kind: 'ACCOUNT_CREATED', data: { txId, account: hex(i.bob) } },
    { kind: 'TRANSFER', data: { txId, from: hex(i.alice), to: hex(i.bob), amount: '1000000' } },
  ]);
  assert.deepEqual(run.trace.createdAccounts, [i.bob]);
  assert.equal(run.trace.fees, FEE_NEW);
  assert.equal(out.state.lastHeight, 10n);
  assert.equal(out.state.lastBlockTimeMs, T0);
  clean(out);
  assert.equal(serializeState(prev), before, 'prev is not modified');
});

test('first spend reveals policy and stores it', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = new LedgerState();
  putAccount(s, accountOf(i.alice, null));
  putAccount(s, accountOf(i.bob, policyOf(f.bob)));
  withBalancedSupply(s);
  const out = await executeBlock(s, blockCtx(f, 10n, T0), [f.transferSeq0Reveal]);
  assert.deepEqual(codes(out), ['OK']);
  // the reveal makes the transaction 2002 bytes longer, 10 weight units per byte
  assert.equal(out.txResults[0]!.fee, FEE_EXISTING + 10n * 2002n);
  const alice = out.state.account(i.alice)!;
  assert.ok(alice.policy !== null && policyEquals(alice.policy, policyOf(f.alice)));
  assert.equal(alice.sequence, 1n);
  assert.equal(alice.policyEpoch, 0);
  assert.equal(alice.balance, FIXTURE_BALANCE - out.txResults[0]!.fee - FIXTURE_AMOUNT);
  assert.deepEqual(kinds(out), ['POLICY_REVEALED', 'TRANSFER']);
  assert.deepEqual(out.events[0]!.data, {
    txId: txIdHex(f.transferSeq0Reveal),
    account: hex(i.alice),
    policyHash: hex(policyHash(policyOf(f.alice))),
    suiteId: '1',
  });
  clean(out);
  assert.equal(s.account(i.alice)!.policy, null, 'prev keeps the unrevealed account');

  // the stored policy authorizes the next spend; the reveal cannot be repeated
  const next = await executeBlock(out.state, blockCtx(f, 11n, T0 + 6000n), [f.transferSeq0Reveal, f.transferSeq1]);
  assert.deepEqual(codes(next), ['E_POLICY', 'OK']);
  assert.deepEqual(kinds(next), ['TRANSFER']);
  clean(next);
});

test('rotation increments epoch and old keys can no longer spend', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = aliceState(f);
  putAccount(s, accountOf(i.bob, policyOf(f.bob)));
  withBalancedSupply(s);
  const out = await executeBlock(s, blockCtx(f, 10n, T0), [f.tx.rotateToBob]);
  assert.deepEqual(codes(out), ['OK']);
  const alice = out.state.account(i.alice)!;
  assert.ok(alice.policy !== null && policyEquals(alice.policy, policyOf(f.bob)));
  assert.equal(alice.policyEpoch, 1);
  assert.equal(alice.sequence, 2n);
  assert.equal(alice.balance, FIXTURE_BALANCE - out.txResults[0]!.fee, 'a rotation draws only its fee');
  assert.deepEqual(out.events, [
    {
      kind: 'POLICY_ROTATED',
      data: { txId: txIdHex(f.tx.rotateToBob), account: hex(i.alice), policyHash: hex(policyHash(policyOf(f.bob))), policyEpoch: '1', suiteId: '1' },
    },
  ]);
  clean(out);

  // the old header (epoch 0), old keys under the new policy, then the new keys
  const next = await executeBlock(out.state, blockCtx(f, 11n, T0 + 6000n), [f.transferSeq1, f.tx.oldKeysSpend, f.tx.newKeysSpend]);
  assert.deepEqual(codes(next), ['E_POLICY', 'E_SIG_A', 'OK']);
  assert.equal(next.state.account(i.alice)!.balance, alice.balance - FEE_EXISTING - FIXTURE_AMOUNT);
  assert.equal(next.state.account(i.alice)!.sequence, 3n);
  clean(next);
});

test('validator create bonds, appears in updates', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const key1 = consKeyOf(f.val1);
  const s = aliceState(f);
  const other = syntheticValidator(7, { bond: 3n * FIXTURE_SELF_BOND });
  putValidator(s, other);
  withBalancedSupply(s);
  const out = await executeBlock(s, blockCtx(f, 10n, T0), [f.tx.createGood]);
  assert.deepEqual(codes(out), ['OK']);
  assert.deepEqual(out.state.validator(i.alice), {
    operator: i.alice,
    consKey: key1,
    keyEpoch: 0,
    pendingKey: null,
    bond: FIXTURE_SELF_BOND,
    jailedUntilMs: 0n,
    tombstoned: false,
    createdHeight: 10n,
    missedHeights: [],
  });
  assert.deepEqual(out.state.consKeyOwners.get(hex(consKeyHash(key1))), { operator: hex(i.alice), address: hex(validatorAddress(key1)) });
  assert.equal(out.state.account(i.alice)!.balance, FIXTURE_BALANCE - out.txResults[0]!.fee - FIXTURE_SELF_BOND);
  assert.deepEqual(out.validatorUpdates, [{ consKey: key1, power: FIXTURE_SELF_BOND / POWER_REDUCTION }]);
  assert.deepEqual(out.events, [
    {
      kind: 'VALIDATOR_CREATED',
      data: { txId: txIdHex(f.tx.createGood), operator: hex(i.alice), address: hex(validatorAddress(key1)), bond: FIXTURE_SELF_BOND.toString() },
    },
  ]);
  assert.deepEqual(
    activeSet(out.state, DEFAULT_PARAMS).map((v) => [hex(v.operator), hex(v.consKey), v.power]),
    [
      [hex(other.operator), hex(other.consKey), 30_000n],
      [hex(i.alice), hex(key1), 10_000n],
    ],
  );
  clean(out);
});

test('unbond completes after 21 days from the last block its stake backs', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const key1 = consKeyOf(f.val1);
  const s = aliceState(f);
  putValidator(s, validatorOf(i.alice, key1));
  withBalancedSupply(s);
  const out = await executeBlock(s, blockCtx(f, 10n, T0), [f.tx.unbond]);
  assert.deepEqual(codes(out), ['OK']);
  const earliest = T0 + 21n * DAY;
  assert.deepEqual(out.state.unbonding, [{ operator: i.alice, amount: FIXTURE_UNBOND, creationHeight: 10n, completionTimeMs: earliest, seq: 0 }]);
  assert.equal(out.state.validator(i.alice)!.bond, 2n * FIXTURE_SELF_BOND - FIXTURE_UNBOND);
  const balance = FIXTURE_BALANCE - out.txResults[0]!.fee;
  assert.equal(out.state.account(i.alice)!.balance, balance, 'an unbond draws only its fee');
  assert.deepEqual(out.validatorUpdates, [{ consKey: key1, power: 19_999n }]);
  assert.deepEqual(out.events, [
    {
      kind: 'UNBOND_STARTED',
      data: { txId: txIdHex(f.tx.unbond), operator: hex(i.alice), amount: '3000', completionTimeMs: earliest.toString(), seq: '0' },
    },
  ]);
  clean(out);

  const lastActiveTime = T0 + 6000n;
  const next = await executeBlock(out.state, blockCtx(f, 11n, lastActiveTime), []);
  const done = lastActiveTime + 21n * DAY;
  assert.equal(next.state.unbonding[0]!.completionTimeMs, done);
  assert.equal(next.state.unbonding[0]!.seq, 0);
  clean(next);

  // One millisecond early, the amount is still in the queue.
  const early = await executeBlock(next.state, blockCtx(f, 12n, done - 1n), []);
  assert.equal(early.state.unbonding.length, 1);
  assert.equal(early.state.account(i.alice)!.balance, balance);
  assert.deepEqual(early.events, []);
  clean(early);

  // after 21 days of block time the amount returns to the operator's balance
  const paid = await executeBlock(early.state, blockCtx(f, 13n, done), []);
  assert.deepEqual(paid.state.unbonding, []);
  assert.equal(paid.state.account(i.alice)!.balance, balance + FIXTURE_UNBOND);
  assert.deepEqual(paid.events, [
    { kind: 'UNBOND_COMPLETED', data: { operator: hex(i.alice), amount: '3000', completionTimeMs: done.toString(), seq: '0' } },
  ]);
  assert.deepEqual(paid.validatorUpdates, []);
  clean(paid);
});

test('u64 maturity overflow is rejected at transaction application and H+1 maturity extension', async () => {
  const f = await getFixture();
  const params = { ...DEFAULT_PARAMS, unbondingMs: U64_MAX, evidenceMaxAgeMs: 0n, trustPeriodMs: 1n };
  const txCtx = blockCtx(f, 10n, 1n, { params });
  const i = fixtureIds(f);
  const s = aliceState(f);
  putValidator(s, validatorOf(i.alice, consKeyOf(f.val1)));
  withBalancedSupply(s);
  const txRun = await executeBlock(s, txCtx, [f.tx.unbond]);
  assert.equal(txRun.txResults[0]!.code, 'E_OVERFLOW');
  assert.deepEqual(txRun.state.unbonding, []);

  const pending = s.clone();
  pending.unbonding.push({ operator: i.alice, amount: 1n, creationHeight: 9n, completionTimeMs: U64_MAX, seq: 0 });
  assert.throws(() => beginBlock(pending, blockCtx(f, 10n, 1n, { params })), /u64 timestamp range/);
});

test('two unbonds in one block produce distinct leaves', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = aliceState(f);
  putValidator(s, validatorOf(i.alice, consKeyOf(f.val1)));
  withBalancedSupply(s);
  const done = T0 + 21n * DAY;
  const unbLeaves = (st: LedgerState): string[] =>
    stateLeaves(st)
      .map((l) => hex(l.key))
      .filter((k) => k.startsWith(hex(ascii('unb/'))));
  const mine = (st: LedgerState): [bigint, number, bigint][] =>
    st.unbonding
      .filter((u) => u.creationHeight === 10n)
      .map((u): [bigint, number, bigint] => [u.completionTimeMs, u.seq, u.amount])
      .sort((a, b) => a[1] - b[1]);

  const out = await executeBlock(s, blockCtx(f, 10n, T0), [f.tx.unbond, f.tx.unbondSeq2]);
  assert.deepEqual(codes(out), ['OK', 'OK']);
  assert.deepEqual(mine(out.state), [
    [done, 0, FIXTURE_UNBOND],
    [done, 1, FIXTURE_UNBOND],
  ]);
  assert.equal(new Set(unbLeaves(out.state)).size, 2);
  assert.equal(out.state.validator(i.alice)!.bond, 2n * FIXTURE_SELF_BOND - 2n * FIXTURE_UNBOND);
  clean(out);

  // the sequence number is one above the highest one of the operator at that completion time
  const withOlder = s.clone();
  withOlder.unbonding.push({ operator: i.alice, amount: 7n, creationHeight: 3n, completionTimeMs: done, seq: 4 });
  withBalancedSupply(withOlder);
  const out2 = await executeBlock(withOlder, blockCtx(f, 10n, T0), [f.tx.unbond, f.tx.unbondSeq2]);
  assert.deepEqual(mine(out2.state), [
    [done, 5, FIXTURE_UNBOND],
    [done, 6, FIXTURE_UNBOND],
  ]);
  assert.equal(new Set(unbLeaves(out2.state)).size, 3);
  clean(out2);

  const shifted = await executeBlock(out2.state, blockCtx(f, 11n, T0 + 6000n), []);
  assert.deepEqual(mine(shifted.state), [
    [done + 6000n, 5, FIXTURE_UNBOND],
    [done + 6000n, 6, FIXTURE_UNBOND],
  ]);
  assert.equal(new Set(unbLeaves(shifted.state)).size, 3);
  clean(shifted);
});

test('a voluntary unbond cannot remove the last active validator', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = aliceState(f);
  const bond = DEFAULT_PARAMS.minSelfBond;
  putValidator(s, validatorOf(i.alice, consKeyOf(f.val1), { bond }));
  withBalancedSupply(s);

  const out = await executeBlock(s, blockCtx(f, 10n, T0), [f.tx.unbond]);
  assert.deepEqual(codes(out), ['E_BODY']);
  assert.equal(out.state.validator(i.alice)!.bond, bond);
  assert.equal(out.state.account(i.alice)!.balance, FIXTURE_BALANCE);
  assert.deepEqual(out.state.unbonding, []);
  assert.deepEqual(out.validatorUpdates, []);
  clean(out);
});

test('self-transfer conserves supply', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = withBalancedSupply(aliceState(f));
  const out = await executeBlock(s, blockCtx(f, 10n, T0), [f.tx.transferSelf]);
  assert.deepEqual(codes(out), ['OK']);
  assert.equal(out.txResults[0]!.fee, FEE_SELF);
  assert.equal(out.state.account(i.alice)!.balance, FIXTURE_BALANCE - FEE_SELF);
  assert.equal(out.state.globals.feePool, FEE_SELF);
  assert.equal(out.state.supplyLeft(), s.supplyLeft());
  assert.equal(out.state.accounts.size, 1, 'no account is created');
  assert.deepEqual(out.events, [{ kind: 'TRANSFER', data: { txId: txIdHex(f.tx.transferSelf), from: hex(i.alice), to: hex(i.alice), amount: '1000000' } }]);
  clean(out);
});

// ---------------------------------------------------------------- validators: evidence, downtime, keys, power

test('double vote evidence slashes 5% burned and tombstones', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const key1 = consKeyOf(f.val1);
  const s = new LedgerState();
  const other = syntheticValidator(7);
  putValidator(s, validatorOf(i.alice, key1)); // bond 2 × 10 000 QC
  putValidator(s, other);
  const later = T0 + 21n * DAY;
  s.unbonding.push(
    { operator: i.alice, amount: 10_000n, creationHeight: 5n, completionTimeMs: later + 1n, seq: 0 }, // before the double vote
    { operator: i.alice, amount: 1_999n, creationHeight: 8n, completionTimeMs: later + 2n, seq: 0 }, // at its height
    { operator: i.alice, amount: 4_000n, creationHeight: 9n, completionTimeMs: later + 3n, seq: 0 }, // after it
    { operator: other.operator, amount: 5_000n, creationHeight: 9n, completionTimeMs: later + 4n, seq: 0 },
  );
  withBalancedSupply(s);
  const ev = doubleVote(key1, 8n, T0 - 60_000n);
  // the second copy finds the validator tombstoned and is ignored
  const { run, out } = await runByHand(s, blockCtx(f, 10n, T0, { misbehavior: [ev, ev] }), []);
  const bondCut = (2n * FIXTURE_SELF_BOND * 500n) / 10_000n;
  const total = bondCut + 99n + 200n; // floor(1999 × 5%) and 5% of 4000
  const v = out.state.validator(i.alice)!;
  assert.equal(v.bond, 2n * FIXTURE_SELF_BOND - bondCut);
  assert.equal(v.tombstoned, true);
  const amounts = [...out.state.unbonding].sort((a, b) => (a.completionTimeMs < b.completionTimeMs ? -1 : 1)).map((u) => u.amount);
  assert.deepEqual(amounts, [10_000n, 1_900n, 3_800n, 5_000n]);
  assert.equal(out.state.globals.burned, total);
  assert.deepEqual([run.trace.slashed, run.trace.burned, run.trace.minted], [total, total, 0n]);
  const address = hex(validatorAddress(key1));
  assert.deepEqual(out.events, [
    { kind: 'SLASHED', data: { operator: hex(i.alice), address, evidenceHeight: '8', amount: total.toString() } },
    { kind: 'TOMBSTONED', data: { operator: hex(i.alice), address } },
  ]);
  assert.deepEqual(out.validatorUpdates, [{ consKey: key1, power: 0n }]);
  assert.equal(out.state.validator(other.operator)!.bond, other.bond);
  clean(out);
});

test('evidence older than 21 days is ignored', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const key1 = consKeyOf(f.val1);
  const s = new LedgerState();
  putValidator(s, validatorOf(i.alice, key1));
  withBalancedSupply(s);
  const ctx = (misbehavior: Misbehavior[]) => blockCtx(f, 10n, T0, { misbehavior });
  const untouched = await executeBlock(s, ctx([]), []);
  const ignored: [string, Misbehavior][] = [
    ['older than 21 days', doubleVote(key1, 5n, T0 - 21n * DAY - 1n)],
    ['from a later height', doubleVote(key1, 11n, T0)],
    ['for an unknown address', { ...doubleVote(key1, 5n, T0), validatorAddress: new Uint8Array(20).fill(9) }],
  ];
  for (const [why, ev] of ignored) {
    const out = await executeBlock(s, ctx([ev]), []);
    assert.deepEqual(out.events, [], why);
    assert.equal(out.state.validator(i.alice)!.tombstoned, false, why);
    assert.equal(out.state.globals.burned, 0n, why);
    assert.equal(hex(out.appHash), hex(untouched.appHash), why);
  }
  // exactly 21 days old still counts
  const out = await executeBlock(s, ctx([doubleVote(key1, 5n, T0 - 21n * DAY)]), []);
  assert.deepEqual(kinds(out), ['SLASHED', 'TOMBSTONED']);
  clean(out);
  // a tombstoned validator is not slashed again
  const again = await executeBlock(out.state, blockCtx(f, 11n, T0 + 6000n, { misbehavior: [doubleVote(key1, 10n, T0)] }), []);
  assert.deepEqual(again.events, []);
  assert.equal(again.state.globals.burned, out.state.globals.burned);
});

test('evidence at the last voting height is applied before paying the matured unbond', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const key = consKeyOf(f.val1);
  const s = aliceState(f);
  putValidator(s, validatorOf(i.alice, key));
  putValidator(s, syntheticValidator(7));
  withBalancedSupply(s);
  const h = await executeBlock(s, blockCtx(f, 10n, T0), [f.tx.unbond]);
  const lastActiveTime = T0 + 6000n;
  const h1 = await executeBlock(h.state, blockCtx(f, 11n, lastActiveTime), []);
  const afterActiveTime = lastActiveTime + 6000n;
  const h2 = await executeBlock(h1.state, blockCtx(f, 12n, afterActiveTime), []);
  const maturity = lastActiveTime + DEFAULT_PARAMS.unbondingMs;
  const balance = h2.state.account(i.alice)!.balance;
  const bondCut = (h2.state.validator(i.alice)!.bond * DEFAULT_PARAMS.slashDoubleSignBps) / 10_000n;
  const unbondCut = (FIXTURE_UNBOND * DEFAULT_PARAMS.slashDoubleSignBps) / 10_000n;

  const atCreation = await executeBlock(h2.state, blockCtx(f, 13n, T0 + DEFAULT_PARAMS.evidenceMaxAgeMs, {
    misbehavior: [doubleVote(key, 10n, T0)],
  }), []);
  assert.equal(atCreation.state.unbonding[0]!.amount, FIXTURE_UNBOND - unbondCut);
  assert.equal(atCreation.state.globals.burned, bondCut + unbondCut);
  clean(atCreation);

  const atLastActive = await executeBlock(h2.state, blockCtx(f, 13n, maturity, {
    misbehavior: [doubleVote(key, 11n, lastActiveTime)],
  }), []);
  assert.deepEqual(kinds(atLastActive), ['SLASHED', 'TOMBSTONED', 'UNBOND_COMPLETED']);
  assert.equal(atLastActive.state.account(i.alice)!.balance, balance + FIXTURE_UNBOND - unbondCut);
  assert.equal(atLastActive.state.globals.burned, bondCut + unbondCut);
  assert.deepEqual(atLastActive.state.unbonding, []);
  clean(atLastActive);

  const afterLastActive = await executeBlock(h2.state, blockCtx(f, 13n, maturity, {
    misbehavior: [doubleVote(key, 12n, afterActiveTime)],
  }), []);
  assert.equal(afterLastActive.state.account(i.alice)!.balance, balance + FIXTURE_UNBOND);
  assert.equal(afterLastActive.state.globals.burned, bondCut);
  clean(afterLastActive);
});

test('validator missing >50% of last 100 blocks is jailed 600s then returns', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const key1 = consKeyOf(f.val1);
  const other = syntheticValidator(7);
  const s = new LedgerState();
  putValidator(s, validatorOf(i.alice, key1));
  putValidator(s, other);
  withBalancedSupply(s);
  const commit = [missed(key1), signedBy(other.consKey)];
  const at = (h: bigint): bigint => T0 + h * 6000n;
  let state = s;
  // blocks 2..51 report alice's misses of heights 1..50
  for (let h = 2n; h <= 51n; h++) {
    const out = await executeBlock(state, blockCtx(f, h, at(h), { lastCommit: commit }), []);
    assert.deepEqual(out.events, [], `height ${h}`);
    state = out.state;
  }
  assert.equal(state.validator(i.alice)!.missedHeights.length, 50);
  assert.equal(state.validator(i.alice)!.jailedUntilMs, 0n, '50 of 100 is not below half');

  const jailedAt = await executeBlock(state, blockCtx(f, 52n, at(52n), { lastCommit: commit }), []);
  const until = at(52n) + 600_000n;
  const v = jailedAt.state.validator(i.alice)!;
  assert.equal(v.jailedUntilMs, until);
  assert.deepEqual(v.missedHeights, []);
  assert.equal(v.bond, 2n * FIXTURE_SELF_BOND, 'downtime does not slash');
  assert.deepEqual(jailedAt.events, [{ kind: 'JAILED', data: { operator: hex(i.alice), jailedUntilMs: until.toString(), missed: '51' } }]);
  assert.deepEqual(jailedAt.validatorUpdates, [{ consKey: key1, power: 0n }]);
  clean(jailedAt);

  // one millisecond before the end: still jailed, and a jailed validator's misses are not counted
  const still = await executeBlock(jailedAt.state, blockCtx(f, 53n, until - 1n, { lastCommit: commit }), []);
  assert.equal(still.state.validator(i.alice)!.jailedUntilMs, until);
  assert.deepEqual(still.state.validator(i.alice)!.missedHeights, []);
  assert.deepEqual(still.validatorUpdates, []);

  // 600 s of block time later it returns by itself
  const back = await executeBlock(still.state, blockCtx(f, 54n, until, { lastCommit: [signedBy(other.consKey)] }), []);
  assert.equal(back.state.validator(i.alice)!.jailedUntilMs, 0n);
  assert.deepEqual(back.events, [{ kind: 'UNJAILED', data: { operator: hex(i.alice) } }]);
  assert.deepEqual(back.validatorUpdates, [{ consKey: key1, power: 20_000n }]);
  clean(back);
});

test('key rotation takes effect two blocks later', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const key1 = consKeyOf(f.val1);
  const key2 = consKeyOf(f.val2);
  const s = aliceState(f);
  putValidator(s, validatorOf(i.alice, key1));
  putValidator(s, syntheticValidator(7));
  withBalancedSupply(s);

  // H: processed; the updates already move the power to the new key
  const h10 = await executeBlock(s, blockCtx(f, 10n, T0), [f.tx.rotateKey]);
  assert.deepEqual(codes(h10), ['OK']);
  const v10 = h10.state.validator(i.alice)!;
  assert.deepEqual(v10.pendingKey, { key: key2, effectiveHeight: 12n });
  assert.equal(v10.keyEpoch, 1);
  assert.equal(hex(v10.consKey), hex(key1), 'the state key changes at H+2');
  for (const k of [key1, key2]) assert.equal(h10.state.consKeyOwners.get(hex(consKeyHash(k)))?.operator, hex(i.alice));
  assert.deepEqual(
    h10.validatorUpdates,
    byKey([
      { consKey: key1, power: 0n },
      { consKey: key2, power: 20_000n },
    ]),
  );
  assert.deepEqual(h10.events, [
    {
      kind: 'KEY_ROTATED',
      data: { txId: txIdHex(f.tx.rotateKey), operator: hex(i.alice), address: hex(validatorAddress(key2)), keyEpoch: '1', effectiveHeight: '12' },
    },
  ]);
  assert.equal(hex(activeSet(h10.state, DEFAULT_PARAMS).find((v) => hex(v.operator) === hex(i.alice))!.consKey), hex(key2));
  clean(h10);

  // H+1: nothing changes
  const h11 = await executeBlock(h10.state, blockCtx(f, 11n, T0 + 6000n), []);
  assert.deepEqual(h11.validatorUpdates, []);
  assert.equal(hex(h11.state.validator(i.alice)!.consKey), hex(key1));

  // H+2: the state key is the new one, with no further update
  const h12 = await executeBlock(h11.state, blockCtx(f, 12n, T0 + 12_000n), []);
  const v12 = h12.state.validator(i.alice)!;
  assert.equal(hex(v12.consKey), hex(key2));
  assert.equal(v12.pendingKey, null);
  assert.deepEqual(h12.validatorUpdates, []);
  clean(h12);

  // evidence signed with the old key still reaches the operator
  const h13 = await executeBlock(h12.state, blockCtx(f, 13n, T0 + 18_000n, { misbehavior: [doubleVote(key1, 11n, T0 + 6000n)] }), []);
  assert.equal(h13.state.validator(i.alice)!.tombstoned, true);
  assert.deepEqual(h13.validatorUpdates, [{ consKey: key2, power: 0n }]);
  clean(h13);
});

test('jailing resets the missed counter; power is floor(bond / 1e8) and zero power leaves the set', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const key1 = consKeyOf(f.val1);

  // power = floor(bond / 10^8); order: power descending, then operator bytes; cut at maxValidators
  const s = new LedgerState();
  const a = syntheticValidator(1, { bond: FIXTURE_SELF_BOND + 99_999_999n });
  const b = syntheticValidator(2, { bond: 3n * FIXTURE_SELF_BOND });
  const c = syntheticValidator(3, { bond: FIXTURE_SELF_BOND });
  const out = [
    syntheticValidator(4, { bond: FIXTURE_SELF_BOND - 1n }), // below the minimum self-bond
    syntheticValidator(5, { bond: 5n * FIXTURE_SELF_BOND, jailedUntilMs: T0 }),
    syntheticValidator(6, { bond: 5n * FIXTURE_SELF_BOND, tombstoned: true }),
  ];
  for (const v of [a, b, c, ...out]) putValidator(s, v);
  const [first, second] = [a, c].sort((x, y) => (hex(x.operator) < hex(y.operator) ? -1 : 1));
  const set = activeSet(s, DEFAULT_PARAMS).map((v) => [hex(v.operator), v.power]);
  assert.deepEqual(set, [
    [hex(b.operator), 30_000n],
    [hex(first!.operator), 10_000n],
    [hex(second!.operator), 10_000n],
  ]);
  assert.deepEqual(activeSet(s, { ...DEFAULT_PARAMS, maxValidators: 2 }).map((v) => [hex(v.operator), v.power]), set.slice(0, 2));

  // with a minimum below 10^8 a bond can be eligible but have power 0: it stays out of the set
  const low = { ...DEFAULT_PARAMS, minSelfBond: 1n };
  const tiny = new LedgerState();
  putValidator(tiny, syntheticValidator(1, { bond: POWER_REDUCTION - 1n }));
  putValidator(tiny, syntheticValidator(2, { bond: POWER_REDUCTION }));
  assert.deepEqual(
    activeSet(tiny, low).map((v) => v.power),
    [1n],
  );
  // ...and a validator whose power drops to 0 leaves with power 0 in the updates
  const s2 = aliceState(f);
  putValidator(s2, validatorOf(i.alice, key1, { bond: POWER_REDUCTION + FIXTURE_UNBOND - 1n }));
  putValidator(s2, syntheticValidator(7, { bond: POWER_REDUCTION }));
  withBalancedSupply(s2);
  const dropped = await executeBlock(s2, blockCtx(f, 10n, T0, { params: low }), [f.tx.unbond]);
  assert.deepEqual(codes(dropped), ['OK']);
  assert.equal(dropped.state.validator(i.alice)!.bond, POWER_REDUCTION - 1n);
  assert.deepEqual(dropped.validatorUpdates, [{ consKey: key1, power: 0n }]);
  clean(dropped);

  // jailing empties the missed list: after the jail the count starts again from zero
  const s3 = new LedgerState();
  putValidator(s3, validatorOf(i.alice, key1, { missedHeights: Array.from({ length: 50 }, (_, k) => 51n + BigInt(k)) }));
  withBalancedSupply(s3);
  const jailed = await executeBlock(s3, blockCtx(f, 102n, T0, { lastCommit: [missed(key1)] }), []);
  assert.deepEqual(kinds(jailed), ['JAILED']);
  assert.deepEqual(jailed.state.validator(i.alice)!.missedHeights, []);
  const release = T0 + DEFAULT_PARAMS.downtimeJailMs;
  const again = await executeBlock(jailed.state, blockCtx(f, 104n, release, { lastCommit: [missed(key1)] }), []);
  assert.deepEqual(kinds(again), ['UNJAILED']);
  assert.deepEqual(again.state.validator(i.alice)!.missedHeights, [103n]);
  assert.equal(again.state.validator(i.alice)!.jailedUntilMs, 0n);
  clean(again);

  // the window is the 100 heights H - 100 .. H - 1 whose signatures block H knows: older misses are forgotten
  const s4 = new LedgerState();
  putValidator(s4, validatorOf(i.alice, key1, { missedHeights: Array.from({ length: 50 }, (_, k) => 1n + BigInt(k)) }));
  withBalancedSupply(s4);
  const aged = await executeBlock(s4, blockCtx(f, 140n, T0, { lastCommit: [missed(key1)] }), []);
  assert.deepEqual(aged.events, []);
  assert.deepEqual(aged.state.validator(i.alice)!.missedHeights, [...Array.from({ length: 11 }, (_, k) => 40n + BigInt(k)), 139n]);

  // at the edge of the window: 50 misses, the oldest at height 40
  const edge = [40n, ...Array.from({ length: 49 }, (_, k) => 90n + BigInt(k))];
  const s5 = new LedgerState();
  putValidator(s5, validatorOf(i.alice, key1, { missedHeights: edge }));
  withBalancedSupply(s5);
  // at block 140 the miss at 40 = H - 100 still counts: with the miss at 139 that is 51 of the last 100, a jail
  const counted = await executeBlock(s5, blockCtx(f, 140n, T0, { lastCommit: [missed(key1)] }), []);
  assert.deepEqual(counted.events, [
    { kind: 'JAILED', data: { operator: hex(i.alice), jailedUntilMs: (T0 + DEFAULT_PARAMS.downtimeJailMs).toString(), missed: '51' } },
  ]);
  // at block 141 it has left the window: with the miss at 140 that is 50 of the last 100, no jail
  const forgotten = await executeBlock(s5, blockCtx(f, 141n, T0, { lastCommit: [missed(key1)] }), []);
  assert.deepEqual(forgotten.events, []);
  assert.deepEqual(forgotten.state.validator(i.alice)!.missedHeights, [...edge.slice(1), 140n]);
});

// ---------------------------------------------------------------- trace, invariants, composition

test('the trace records signatures, PoP, sequence, epoch and balance per transaction', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = withBalancedSupply(aliceState(f));
  const garbage = Uint8Array.of(1, 2, 3);
  const { run, out } = await runByHand(s, blockCtx(f, 10n, T0), [garbage, f.tx.rotateBadPop, f.tx.rotateToBob, f.tx.transferZero]);
  assert.deepEqual(codes(out), ['E_DECODE', 'E_POP', 'OK', 'E_POLICY']);
  const pick = (k: number) => {
    const t = run.trace.txs[k]!;
    return {
      type: t.type,
      code: t.code,
      sigA: t.sigA,
      sigB: t.sigB,
      pop: t.pop,
      seq: [t.sequence, t.seqBefore, t.seqAfter],
      epoch: [t.epochBefore, t.epochAfter],
      suite: [t.suiteId, t.suiteStatus, t.policySuiteId],
      policyChanged: t.policyChanged,
    };
  };
  // an undecodable transaction has no id, sender or suite
  assert.deepEqual(run.trace.txs[0]!.txId, new Uint8Array(0));
  assert.deepEqual(run.trace.txs[0]!.sender, new Uint8Array(0));
  assert.deepEqual(pick(0), {
    type: 'UNKNOWN',
    code: 'E_DECODE',
    sigA: false,
    sigB: false,
    pop: null,
    seq: [0n, 0n, 0n],
    epoch: [0, 0],
    suite: [0, 'UNKNOWN', 0],
    policyChanged: false,
  });
  // a step-13 failure passed both signatures; its PoP did not pass
  assert.deepEqual(pick(1), {
    type: 'POLICY_ROTATE',
    code: 'E_POP',
    sigA: true,
    sigB: true,
    pop: false,
    seq: [1n, 1n, 1n],
    epoch: [0, 0],
    suite: [1, 'ACTIVE', 1],
    policyChanged: false,
  });
  assert.deepEqual(pick(2), {
    type: 'POLICY_ROTATE',
    code: 'OK',
    sigA: true,
    sigB: true,
    pop: true,
    seq: [1n, 1n, 2n],
    epoch: [0, 1],
    suite: [1, 'ACTIVE', 1],
    policyChanged: true,
  });
  // after the rotation the old epoch fails at step 7, before any signature; transfers have no PoP
  assert.deepEqual(pick(3), {
    type: 'TRANSFER',
    code: 'E_POLICY',
    sigA: false,
    sigB: false,
    pop: null,
    seq: [1n, 2n, 2n],
    epoch: [1, 1],
    suite: [1, 'ACTIVE', 1],
    policyChanged: false,
  });
  const rotation = run.trace.txs[2]!;
  assert.equal(hex(rotation.sender), hex(i.alice));
  assert.equal(rotation.balanceAfter, rotation.balanceBefore - out.txResults[2]!.fee);
  assert.equal(run.trace.txs[1]!.balanceAfter, run.trace.txs[1]!.balanceBefore);
  assert.deepEqual([run.trace.fees, run.trace.minted, run.trace.burned, run.trace.slashed], [out.txResults[2]!.fee, 0n, 0n, 0n]);
  // failed transactions pay nothing
  assert.deepEqual(
    out.txResults.map((r) => [r.fee, r.weight]),
    [
      [0n, 0n],
      [0n, 0n],
      [out.txResults[2]!.fee, out.txResults[2]!.weight],
      [0n, 0n],
    ],
  );
  assert.deepEqual(out.txResults[0]!.txId, new Uint8Array(0));
  clean(out);

  // an OK rotation's pop is validation's own PoP result, not merely its OK
  const ctx = blockCtx(f, 10n, T0);
  const rotated = await applyTx(beginBlock(s, ctx).state, ctx, f.tx.rotateToBob);
  assert.ok(rotated.validation.ok);
  assert.deepEqual([rotated.validation.verified.pop, rotated.trace.pop], [true, true]);
});

test('each runtime invariant reports an injected violation', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = aliceState(f);
  putAccount(s, accountOf(i.bob, policyOf(f.bob)));
  putValidator(s, syntheticValidator(7));
  withBalancedSupply(s);
  const { run } = await runByHand(s, blockCtx(f, 10n, T0), [f.tx.rotateToBob]);
  assert.deepEqual(checkInvariants(run.prev, run.state, run.trace), {
    height: 10n,
    checked: ['I1', 'I2', 'I3', 'I4', 'I6', 'I8'],
    violations: [],
  });
  const ids = (edit: (after: LedgerState, trace: ExecTrace) => void): string[] => {
    const after = run.state.clone();
    const trace = structuredClone(run.trace);
    edit(after, trace);
    const report = checkInvariants(run.prev, after, trace);
    for (const v of report.violations) assert.ok(v.detail.length > 0);
    return report.violations.map((v) => v.id);
  };
  const tx = (t: ExecTrace) => t.txs[0]!;
  // I1: a balance fell, or a policy changed, without an OK transaction signed by A and B
  assert.deepEqual(
    ids((a) => {
      a.account(i.bob)!.balance -= 1n;
      a.account(i.alice)!.balance += 1n;
    }),
    ['I1'],
  );
  assert.deepEqual(
    ids((a) => {
      a.account(i.bob)!.policy = policyOf(f.alice);
    }),
    ['I1'],
  );
  assert.equal(ids((_, t) => (tx(t).sigB = false))[0], 'I1');
  // I2: the sequence did not advance by one, or a (sender, sequence) pair was used twice
  assert.deepEqual(ids((a) => a.account(i.alice)!.sequence--), ['I2']);
  assert.deepEqual(ids((a) => a.account(i.bob)!.sequence++), ['I2']);
  assert.deepEqual(
    ids((_, t) => (tx(t).seqAfter += 1n)),
    ['I2'],
  );
  assert.deepEqual(
    ids((_, t) => t.txs.push({ ...tx(t) })),
    ['I2'],
  );
  // I3: an amount outside 0..2^128-1 (the supply equation is kept)
  assert.deepEqual(
    ids((a) => {
      const v = [...a.validators.values()][0]!;
      a.account(i.bob)!.balance += v.bond + 1n;
      v.bond = -1n;
    }),
    ['I3'],
  );
  // I4: the supply equation
  assert.deepEqual(
    ids((a) => {
      a.globals.reserve += 1n;
    }),
    ['I4'],
  );
  // Matched changes keep both sides of the supply equation equal. The block's
  // recorded fees and burns must still match, and v0.1 has no issuance or reserve moves.
  assert.deepEqual(ids((a) => {
    a.globals.feePool--;
    a.account(i.bob)!.balance++;
  }), ['I4']);
  assert.deepEqual(ids((a) => {
    a.globals.reserve++;
    a.globals.genesisSupply++;
  }), ['I4']);
  assert.deepEqual(ids((a, t) => {
    a.account(i.bob)!.balance++;
    a.globals.minted++;
    t.minted++;
  }), ['I4']);
  assert.deepEqual(ids((a, t) => {
    a.globals.feePool--;
    t.fees--;
    a.globals.burned++;
    t.burned++;
  }), ['I4']);
  // I6: an OK transaction whose suite was not the policy's, or not ACTIVE/DEPRECATED
  assert.deepEqual(
    ids((_, t) => (tx(t).suiteStatus = 'UNKNOWN')),
    ['I6'],
  );
  assert.deepEqual(
    ids((_, t) => (tx(t).policySuiteId = 0xf002)),
    ['I6'],
  );
  // I8: an OK rotation without its PoP, or whose epoch did not advance by one
  assert.deepEqual(
    ids((_, t) => (tx(t).pop = false)),
    ['I8'],
  );
  assert.deepEqual(
    ids((_, t) => (tx(t).epochAfter += 1)),
    ['I8'],
  );
});

test('an amount outside u128 reaching endBlock is reported as I3 with an empty AppHash', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const ctx = blockCtx(f, 10n, T0);
  const build = (edit: (s: LedgerState) => void): LedgerState => {
    const s = aliceState(f);
    putValidator(s, validatorOf(i.alice, consKeyOf(f.val1)));
    edit(s);
    return withBalancedSupply(s);
  };
  // in range, the AppHash is computed as usual
  const fine = endBlock(beginBlock(build(() => {}), ctx), ctx);
  assert.deepEqual(fine.invariants.violations, []);
  assert.equal(fine.appHash.length, 48);
  // out of range, the AppHash cannot be encoded: endBlock reports I3 and leaves it empty instead of throwing
  const cases: [string, (s: LedgerState) => void, string][] = [
    ['a balance above 2^128 - 1', (s) => (s.account(i.alice)!.balance = U128_MAX + 1n), `account ${hex(i.alice)} balance`],
    ['a negative bond', (s) => (s.validator(i.alice)!.bond = -1n), `validator ${hex(i.alice)} bond`],
  ];
  for (const [what, edit, subject] of cases) {
    const out = endBlock(beginBlock(build(edit), ctx), ctx);
    assert.deepEqual(out.appHash, new Uint8Array(0), what);
    const ids = out.invariants.violations.map((v) => v.id);
    assert.ok(ids.length > 0 && ids.every((id) => id === 'I3'), `${what}: ${ids.join(',')}`);
    assert.ok(out.invariants.violations.some((v) => v.detail.startsWith(subject)), what);
  }
});

test('I5: changing chain, account, type or policy in M invalidates both signatures', async () => {
  const f = await getFixture();
  const backend = createOpensslBackend();
  const d = decodeTx(f.transferSeq1, DEVNET);
  const body = d.m.slice(HEADER_LEN);
  const ctx = ascii(CTX.tx);
  const verify = async (m: Bytes): Promise<[boolean, boolean]> => [
    await backend.verify(QC_SUITE_1.algoA, f.alice.a.publicKey, m, ctx, d.witness.sigA),
    await backend.verify(QC_SUITE_1.algoB, f.alice.b.publicKey, m, ctx, d.witness.sigB),
  ];
  const changed = (o: Partial<typeof d.header>): Bytes => encodeM({ ...d.header, ...o }, body);
  assert.deepEqual(await verify(changed({})), [true, true], 'the unchanged M verifies');
  const cases: [string, Partial<typeof d.header>][] = [
    ['chain', { chainId: new Uint8Array(48).fill(7) }],
    ['account', { accountId: fixtureIds(f).bob }],
    ['type', { txType: TX_TYPE.VALIDATOR_BOND }],
    ['policy hash', { policyHash: policyHash(policyOf(f.bob)) }],
    ['policy epoch', { policyEpoch: 1 }],
  ];
  for (const [what, o] of cases) assert.deepEqual(await verify(changed(o)), [false, false], what);
});

test('beginBlock, applyTx and endBlock called directly give the same output as executeBlock', async () => {
  const f = await getFixture();
  const s = aliceState(f);
  const w = syntheticValidator(7);
  const x = syntheticValidator(8);
  putValidator(s, w);
  putValidator(s, x);
  s.unbonding.push({ operator: w.operator, amount: 50n, creationHeight: 1n, completionTimeMs: T0 - 1n, seq: 0 });
  withBalancedSupply(s);
  const ctx = blockCtx(f, 10n, T0, {
    lastCommit: [missed(w.consKey), signedBy(x.consKey)],
    misbehavior: [doubleVote(x.consKey, 9n, T0 - 1000n)],
  });
  const txs = [Uint8Array.of(1, 2, 3), f.transferSeq1, f.transferSeq1, f.tx.createGood];
  const before = serializeState(s);
  const direct = await executeBlock(s, ctx, txs);
  const { out: byHand } = await runByHand(s, ctx, txs);
  assert.deepEqual(codes(direct), ['E_DECODE', 'OK', 'E_SEQ', 'E_SEQ']);
  assert.deepEqual(kinds(direct), ['SLASHED', 'TOMBSTONED', 'UNBOND_COMPLETED', 'ACCOUNT_CREATED', 'TRANSFER']);
  assert.equal(hex(byHand.appHash), hex(direct.appHash));
  assert.deepEqual(byHand.txResults, direct.txResults);
  assert.deepEqual(byHand.events, direct.events);
  assert.deepEqual(byHand.validatorUpdates, direct.validatorUpdates);
  assert.deepEqual(byHand.invariants, direct.invariants);
  assert.equal(serializeState(byHand.state), serializeState(direct.state));
  assert.equal(serializeState(s), before, 'neither path modifies prev');
  clean(direct);

  // applyTx changes the state only for an OK transaction and records nothing in the run
  const run = beginBlock(s, ctx);
  const snapshot = serializeState(run.state);
  const failed = await applyTx(run.state, ctx, f.tx.transferZero);
  assert.equal(failed.result.code, 'E_BODY');
  assert.equal(failed.validation.ok, false);
  assert.deepEqual(failed.events, []);
  assert.equal(failed.createdAccount, null);
  assert.equal(serializeState(run.state), snapshot);
  assert.deepEqual([run.txResults, run.trace.txs, run.trace.createdAccounts, run.trace.fees], [[], [], [], 0n]);
  const ok = await applyTx(run.state, ctx, f.tx.transferSelf);
  assert.equal(ok.result.code, 'OK');
  assert.ok(ok.validation.ok);
  assert.notEqual(serializeState(run.state), snapshot);
  assert.deepEqual(run.txResults, []);
});
