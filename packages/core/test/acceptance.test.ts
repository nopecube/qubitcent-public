import assert from 'node:assert/strict';
import { test } from 'node:test';
import { concat, fromHex, hex, U128_MAX, Writer } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { HEADER_LEN } from '../src/constants.ts';
import type { ErrorCode } from '../src/constants.ts';
import { ALGOS } from '../src/crypto/algos.ts';
import { createOpensslBackend } from '../src/crypto/openssl.ts';
import { consKeyOf } from '../src/crypto/suite-ops.ts';
import { QC_SUITE_1, QC_SUITE_T2, SuiteRegistry, registryForProfile } from '../src/crypto/suites.ts';
import { CryptoBackendError } from '../src/crypto/types.ts';
import type { CryptoBackend } from '../src/crypto/types.ts';
import { activeSet, applyTx, beginBlock, executeBlock } from '../src/execute.ts';
import type { FinalizeOutput, Misbehavior } from '../src/execute.ts';
import { DEFAULT_PARAMS } from '../src/params.ts';
import { policyEquals, validatorAddress } from '../src/policy.ts';
import { serializeState } from '../src/state/serialize.ts';
import { LedgerState } from '../src/state/state.ts';
import { encodeBody } from '../src/tx/bodies.ts';
import { decodeTx, encodeM, encodeTx } from '../src/tx/codec.ts';
import {
  FIXTURE_AMOUNT,
  FIXTURE_BOND,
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
const T0 = 1_800_000_000_000n;
const FEE_EXISTING = 507_920n;

const codes = (out: FinalizeOutput): string[] => out.txResults.map((r) => r.code);

/** No runtime invariant fired and the supply equation holds. */
const clean = (out: FinalizeOutput): void => {
  assert.deepEqual(out.invariants.violations, []);
  assert.equal(out.state.supplyLeft(), out.state.supplyRight());
};

/** The ledger as JSON without the height and time that every executed block sets. */
const books = (s: LedgerState): string => {
  const c = s.clone();
  c.lastHeight = 0n;
  c.lastBlockTimeMs = 0n;
  return serializeState(c);
};

/** Alice with her P0 stored at sequence 1 and bob with his, supply balanced. */
const twoAccounts = (f: Fixture): LedgerState => {
  const i = fixtureIds(f);
  const s = new LedgerState();
  putAccount(s, accountOf(i.alice, policyOf(f.alice), { sequence: 1n }));
  putAccount(s, accountOf(i.bob, policyOf(f.bob)));
  return withBalancedSupply(s);
};

const flipped = (b: Bytes): Bytes => {
  const c = b.slice();
  c[100] = c[100]! ^ 1;
  return c;
};

/** Wraps a backend, counting verify calls and throwing a CryptoBackendError at call number `throwAt`. */
const spy = (inner: CryptoBackend, throwAt = Infinity): { backend: CryptoBackend; calls: () => number } => {
  let n = 0;
  return {
    backend: {
      name: inner.name,
      keygen: inner.keygen.bind(inner),
      keyFromSecret: inner.keyFromSecret.bind(inner),
      sign: inner.sign.bind(inner),
      async verify(algo, pk, msg, ctx, sig) {
        n += 1;
        if (n === throwAt) throw new CryptoBackendError(inner.name, algo, new Error('injected'));
        return inner.verify(algo, pk, msg, ctx, sig);
      },
    },
    calls: () => n,
  };
};

// Seeded PRNG (mulberry32): the seed is printed so a failing run can be reproduced.
const seedFromEnv = process.env['QC_TEST_SEED'];
const seed = seedFromEnv === undefined ? (Date.now() ^ (process.pid << 8)) >>> 0 : Number(seedFromEnv) >>> 0;
console.log(`acceptance test seed: ${seed} (set QC_TEST_SEED to reproduce)`);
const mulberry32 = (start: number): (() => number) => {
  let s = start;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

test('AT-1 spend needs both A and B', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = twoAccounts(f);
  const own = decodeTx(f.transferSeq1, DEVNET);
  const foreign = decodeTx(f.tx.transferSeq1ByBob, DEVNET).witness; // bob's valid signatures over the same M
  const witnessed = (sigA: Bytes, sigB: Bytes): Bytes => encodeTx(own.m, { ...own.witness, sigA, sigB });
  // the two signatures in each other's place: the package has the same length, so it decodes
  const swapped = concat(own.m, new Writer().u16(QC_SUITE_1.id).bytes(own.witness.sigB).bytes(own.witness.sigA).u8(0).finish());
  const attempts: [string, Bytes, ErrorCode][] = [
    ['only A (B by another key)', witnessed(own.witness.sigA, foreign.sigB), 'E_SIG_B'],
    ['only B (A by another key)', witnessed(foreign.sigA, own.witness.sigB), 'E_SIG_A'],
    ['A and B swapped', swapped, 'E_SIG_A'],
    ['a foreign key pair', f.tx.transferSeq1ByBob, 'E_SIG_A'],
  ];
  assert.equal(swapped.length, f.transferSeq1.length);
  const out = await executeBlock(s, blockCtx(f, 10n, T0), attempts.map(([, b]) => b));
  assert.deepEqual(codes(out), attempts.map(([, , c]) => c));
  assert.equal(books(out.state), books(s), 'balance, sequence and policy are unchanged');
  assert.equal(out.state.globals.feePool, 0n, 'a rejected spend pays no fee');
  assert.deepEqual(out.events, []);
  clean(out);
  // the rejected attempts consumed nothing: the real transaction still spends
  const next = await executeBlock(out.state, blockCtx(f, 11n, T0 + 6000n), [f.transferSeq1]);
  assert.deepEqual(codes(next), ['OK']);
  assert.equal(next.state.account(i.alice)!.balance, s.account(i.alice)!.balance - FEE_EXISTING - FIXTURE_AMOUNT);
  clean(next);
});

test('AT-2 replay and cross-chain are rejected', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = twoAccounts(f);
  // replay inside the block
  const first = await executeBlock(s, blockCtx(f, 10n, T0), [f.transferSeq1, f.transferSeq1]);
  assert.deepEqual(codes(first), ['OK', 'E_SEQ']);
  clean(first);
  // replay in a later block, and another transaction with the used sequence
  const later = await executeBlock(first.state, blockCtx(f, 11n, T0 + 6000n), [f.transferSeq1, f.tx.transferSelf]);
  assert.deepEqual(codes(later), ['E_SEQ', 'E_SEQ']);
  assert.equal(books(later.state), books(first.state));
  clean(later);
  // a transaction of another network
  const other = new Uint8Array(48).fill(7);
  const foreignChain = await executeBlock(s, blockCtx(f, 10n, T0, { chainId: other }), [f.transferSeq1]);
  assert.deepEqual(codes(foreignChain), ['E_CHAIN']);
  // relabelling it for that network breaks the signatures (the chain id is signed, I5)
  const d = decodeTx(f.transferSeq1, DEVNET);
  const relabelled = encodeTx(encodeM({ ...d.header, chainId: other }, d.m.slice(HEADER_LEN)), d.witness);
  const relabelledOut = await executeBlock(s, blockCtx(f, 10n, T0, { chainId: other }), [relabelled]);
  assert.deepEqual(codes(relabelledOut), ['E_SIG_A']);
  assert.equal(relabelledOut.state.account(i.alice)!.balance, s.account(i.alice)!.balance);
  clean(relabelledOut);
});

test('AT-4 rotation needs old A∧B and new PoP', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = twoAccounts(f);
  const rotate = decodeTx(f.tx.rotateToBob, DEVNET);
  const attempts: [string, Bytes, ErrorCode][] = [
    ['only the old A', encodeTx(rotate.m, { ...rotate.witness, sigB: flipped(rotate.witness.sigB) }), 'E_SIG_B'],
    ['only the old B', encodeTx(rotate.m, { ...rotate.witness, sigA: flipped(rotate.witness.sigA) }), 'E_SIG_A'],
    ['no PoP (zero-filled)', f.tx.rotateBadPop, 'E_POP'],
    ['a PoP by the old keys', f.tx.rotatePopByOldKeys, 'E_POP'],
  ];
  const out = await executeBlock(s, blockCtx(f, 10n, T0), attempts.map(([, b]) => b));
  assert.deepEqual(codes(out), attempts.map(([, , c]) => c));
  assert.equal(books(out.state), books(s), 'policy, epoch, sequence and balance are unchanged');
  clean(out);

  // old A ∧ B and the new keys' PoP: the rotation goes through, and the trace shows it (I8)
  const ctx = blockCtx(f, 11n, T0 + 6000n);
  const run = beginBlock(out.state, ctx);
  const done = await applyTx(run.state, ctx, f.tx.rotateToBob);
  assert.equal(done.result.code, 'OK');
  const t = done.trace;
  assert.deepEqual([t.sigA, t.sigB, t.pop, t.epochBefore, t.epochAfter, t.policyChanged], [true, true, true, 0, 1, true]);
  const alice = run.state.account(i.alice)!;
  assert.ok(alice.policy !== null && policyEquals(alice.policy, policyOf(f.bob)));

  // after the rotation the old keys cannot spend
  const rotated = await executeBlock(out.state, ctx, [f.tx.rotateToBob]);
  clean(rotated);
  const after = await executeBlock(rotated.state, blockCtx(f, 12n, T0 + 12_000n), [f.tx.oldKeysSpend]);
  assert.deepEqual(codes(after), ['E_SIG_A']);
  assert.equal(books(after.state), books(rotated.state));
});

test('AT-7 supply equation holds over 40 random blocks', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const rng = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)]!;
  const randomBytes = (n: number): Bytes => Uint8Array.from({ length: n }, () => Math.floor(rng() * 256));
  // Short periods, so that unbonding completion, jailing and release, and stale evidence all occur in 40 blocks.
  const params = { ...DEFAULT_PARAMS, unbondingMs: 120_000n, evidenceMaxAgeMs: 120_000n, downtimeWindow: 10, downtimeJailMs: 30_000n };

  const s = new LedgerState();
  putAccount(s, accountOf(i.alice, null));
  putAccount(s, accountOf(i.bob, null));
  putAccount(s, accountOf(i.carol, policyOf(f.carol)));
  const genesis = [1, 2, 3, 4].map((n) => syntheticValidator(n, { bond: BigInt(n + 1) * FIXTURE_SELF_BOND }));
  for (const v of genesis) putValidator(s, v);
  s.globals.reserve = 10n ** 16n;
  withBalancedSupply(s);

  // Each lane lists one sender's transactions in sequence order: the next valid one is lane[sequence].
  const lanes = [
    {
      id: i.alice,
      txs: [
        f.transferSeq0Reveal,
        f.tx.createGood,
        f.tx.unbondSeq2,
        f.tx.bondSeq3,
        f.tx.transferNewSeq4,
        f.tx.transferSelfSeq5,
        f.tx.unbondSeq6,
        f.tx.rotateKeySeq7,
      ],
    },
    { id: i.bob, txs: [f.tx.bobRevealSeq0, f.tx.bobRotateToCarolSeq1, f.tx.bobAsCarolSeq2] },
    { id: i.carol, txs: [f.tx.carolTransfer] },
  ];
  const pool = lanes.flatMap((l) => l.txs);
  const corrupted = (b: Bytes): Bytes => {
    const c = b.slice();
    const at = Math.floor(rng() * c.length);
    c[at] = c[at]! ^ (1 + Math.floor(rng() * 255));
    return c;
  };
  const draw = (state: LedgerState): Bytes => {
    const r = rng();
    const next = lanes.map((l) => l.txs[Number(state.account(l.id)!.sequence)]).filter((t) => t !== undefined);
    if (r < 0.45 && next.length > 0) return pick(next); // valid unless the block already used its sequence
    if (r < 0.6) return pick(pool); // mostly a replay or a sequence from the future
    if (r < 0.8) return corrupted(pick(pool)); // one byte changed anywhere in M or W
    return randomBytes(1 + Math.floor(rng() * 400));
  };
  const flaky = hex(genesis[0]!.operator);
  const evidence = (state: LedgerState, height: bigint, timeMs: bigint): Misbehavior => {
    const known = [...state.consKeyOwners.keys()].sort().map((k) => state.consKeyOwners.get(k)!.address);
    return {
      kind: 'DUPLICATE_VOTE',
      validatorAddress: rng() < 0.85 ? fromHex(pick(known)) : randomBytes(20),
      height: 1n + BigInt(Math.floor(rng() * (Number(height) + 1))), // sometimes above the block height
      timeMs: timeMs - BigInt(Math.floor(rng() * 180_000)), // sometimes older than evidenceMaxAgeMs
    };
  };

  let state = s;
  let time = T0;
  const tally = new Map<string, number>();
  for (let h = 1n; h <= 40n; h++) {
    time += BigInt(1000 + Math.floor(rng() * 20_000));
    const txs = h === 1n ? [f.transferSeq0Reveal, randomBytes(64)] : Array.from({ length: Math.floor(rng() * 7) }, () => draw(state));
    // the previous block's validators signed, the first genesis validator only now and then
    const lastCommit =
      h === 1n
        ? []
        : activeSet(state, params).map((v) => ({
            validatorAddress: validatorAddress(v.consKey),
            power: v.power,
            signed: rng() < (hex(v.operator) === flaky ? 0.3 : 0.9),
          }));
    const misbehavior = rng() < 0.15 ? [evidence(state, h, time)] : [];
    const out = await executeBlock(state, blockCtx(f, h, time, { params, lastCommit, misbehavior }), txs);
    assert.deepEqual(out.invariants.violations, [], `block ${h}`);
    assert.equal(out.state.supplyLeft(), out.state.supplyRight(), `supply at block ${h}`);
    for (const r of out.txResults) tally.set(r.code, (tally.get(r.code) ?? 0) + 1);
    state = out.state;
  }
  assert.ok((tally.get('OK') ?? 0) > 0 && tally.size > 1, 'the run had accepted and rejected transactions');
});

test('AT-13 overflow and negative attempts are rejected', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const key1 = consKeyOf(f.val1);
  // An amount is a u128: a negative one, or one above 2^128 - 1, cannot be encoded at all.
  for (const amount of [-1n, U128_MAX + 1n]) {
    assert.throws(() => encodeBody({ type: 'TRANSFER', recipient: i.bob, amount }), RangeError);
  }
  // -1 read as a u128 is 2^128 - 1: no balance covers it (step 9 rejects it before any signature)
  const minusOne = encodeTx(
    encodeM(
      { ...decodeTx(f.transferSeq1, DEVNET).header },
      encodeBody({ type: 'TRANSFER', recipient: i.bob, amount: U128_MAX }),
    ),
    { suiteId: QC_SUITE_1.id, sigA: new Uint8Array(ALGOS['ml-dsa-65'].sigLen), sigB: new Uint8Array(ALGOS['slh-dsa-sha2-192s'].sigLen), reveal: null },
  );
  const cases: [string, (s: LedgerState) => void, Bytes, ErrorCode][] = [
    ['balance below fee plus amount', (s) => (s.account(i.alice)!.balance = FEE_EXISTING + FIXTURE_AMOUNT - 1n), f.transferSeq1, 'E_BALANCE'],
    ['the u128 reading of -1', () => {}, minusOne, 'E_BALANCE'],
    ['unbonding more than the bond', (s) => putValidator(s, validatorOf(i.alice, key1, { bond: FIXTURE_UNBOND - 1n })), f.tx.unbond, 'E_BODY'],
    ['zero transfer', () => {}, f.tx.transferZero, 'E_BODY'],
    ['zero bond', (s) => putValidator(s, validatorOf(i.alice, key1)), f.tx.bondZero, 'E_BODY'],
    ['zero unbond', (s) => putValidator(s, validatorOf(i.alice, key1)), f.tx.unbondZero, 'E_BODY'],
  ];
  for (const [why, setup, bytes, code] of cases) {
    const s = new LedgerState();
    putAccount(s, accountOf(i.alice, policyOf(f.alice), { sequence: 1n }));
    putAccount(s, accountOf(i.bob, policyOf(f.bob)));
    setup(s);
    withBalancedSupply(s);
    const out = await executeBlock(s, blockCtx(f, 10n, T0), [bytes]);
    assert.deepEqual(codes(out), [code], why);
    assert.equal(books(out.state), books(s), why);
    clean(out);
  }

  // No state that keeps the supply equation can reach an overflow: every amount is part of a supply of at most
  // 2^128 - 1. The checks are defence in depth, so they are exercised on states whose sums exceed that bound.
  const overflows: [string, (s: LedgerState) => void, Bytes][] = [
    ['recipient balance', (s) => (s.account(i.bob)!.balance = U128_MAX - FIXTURE_AMOUNT + 1n), f.transferSeq1],
    ['bond', (s) => putValidator(s, validatorOf(i.alice, key1, { bond: U128_MAX - FIXTURE_BOND + 1n })), f.tx.bond],
  ];
  for (const [what, setup, bytes] of overflows) {
    const s = new LedgerState();
    putAccount(s, accountOf(i.alice, policyOf(f.alice), { sequence: 1n }));
    putAccount(s, accountOf(i.bob, policyOf(f.bob)));
    setup(s);
    const ctx = blockCtx(f, 10n, T0);
    const run = beginBlock(s, ctx);
    const snapshot = serializeState(run.state);
    const r = await applyTx(run.state, ctx, bytes);
    assert.equal(r.result.code, 'E_OVERFLOW', what);
    assert.equal(serializeState(run.state), snapshot, what);
  }
});

test('AT-15 unknown suite and malformed signatures never take a weaker path', async () => {
  const f = await getFixture();
  const i = fixtureIds(f);
  const s = twoAccounts(f);
  putAccount(s, accountOf(i.carol, policyOf(f.carol)));
  withBalancedSupply(s);
  const d = decodeTx(f.transferSeq1, DEVNET);
  const withWitness = (suiteId: number, sigA: Bytes, sigB: Bytes): Bytes =>
    concat(d.m, new Writer().u16(suiteId).bytes(sigA).bytes(sigB).u8(0).finish());
  const zeros = (n: number): Bytes => new Uint8Array(n);
  // The wire format has a fixed boundary. A random first byte of B can restore
  // the missing last byte of A, so exercise both outcomes explicitly.
  const shortA = d.witness.sigA.slice(0, -1);
  const lastA = d.witness.sigA.slice(-1);
  const different = Uint8Array.of(lastA[0]! ^ 1);
  const attempts: [string, Bytes, ErrorCode][] = [
    ['unknown suite id', withWitness(0x7777, d.witness.sigA, d.witness.sigB), 'E_DECODE'],
    ['a witness of another suite than the policy', withWitness(QC_SUITE_T2.id, zeros(ALGOS['ml-dsa-87'].sigLen), zeros(ALGOS['slh-dsa-sha2-192s'].sigLen)), 'E_SUITE'],
    ['signature package one byte short', f.transferSeq1.slice(0, -1), 'E_DECODE'],
    ['signature package one byte long', concat(f.transferSeq1, Uint8Array.of(0)), 'E_DECODE'],
    ['short A, different boundary byte', withWitness(QC_SUITE_1.id, shortA, concat(different, d.witness.sigB)), 'E_SIG_A'],
    ['short A, matching boundary byte and changed B', withWitness(QC_SUITE_1.id, shortA, concat(lastA, flipped(d.witness.sigB))), 'E_SIG_B'],
    ['corrupted A', encodeTx(d.m, { ...d.witness, sigA: flipped(d.witness.sigA) }), 'E_SIG_A'],
    ['corrupted B', encodeTx(d.m, { ...d.witness, sigB: flipped(d.witness.sigB) }), 'E_SIG_B'],
    ['all-zero signatures', encodeTx(d.m, { ...d.witness, sigA: zeros(d.witness.sigA.length), sigB: zeros(d.witness.sigB.length) }), 'E_SIG_A'],
  ];
  const out = await executeBlock(s, blockCtx(f, 10n, T0), attempts.map(([, b]) => b));
  assert.deepEqual(codes(out), attempts.map(([, , c]) => c));
  assert.equal(books(out.state), books(s));
  clean(out);

  // a suite missing from the registry, or not active yet, is rejected too
  const testnet = await executeBlock(s, blockCtx(f, 10n, T0, { registry: registryForProfile('testnet') }), [f.tx.carolTransfer]);
  assert.deepEqual(codes(testnet), ['E_DECODE']);
  const notYet = new SuiteRegistry([{ suite: QC_SUITE_1, activationHeight: 100n }]);
  const early = await executeBlock(s, blockCtx(f, 10n, T0, { registry: notYet }), [f.transferSeq1]);
  assert.deepEqual(codes(early), ['E_SUITE']);

  // an accepted spend verified A and B, a rotation also both PoP signatures
  const counting = spy(createOpensslBackend());
  const accepted = await executeBlock(s, blockCtx(f, 10n, T0, { backend: counting.backend }), [f.transferSeq1]);
  assert.deepEqual(codes(accepted), ['OK']);
  assert.equal(counting.calls(), 2);
  const counting2 = spy(createOpensslBackend());
  const rotated = await executeBlock(s, blockCtx(f, 10n, T0, { backend: counting2.backend }), [f.tx.rotateToBob]);
  assert.deepEqual(codes(rotated), ['OK']);
  assert.equal(counting2.calls(), 4);

  // a backend failure is not an invalid signature and never an A-only acceptance: the block fails as a whole
  const before = serializeState(s);
  for (const [what, throwAt, bytes] of [
    ['verifying A', 1, f.transferSeq1],
    ['verifying B', 2, f.transferSeq1],
    ['verifying the PoP', 3, f.tx.rotateToBob],
  ] as const) {
    const failing = spy(createOpensslBackend(), throwAt);
    await assert.rejects(executeBlock(s, blockCtx(f, 10n, T0, { backend: failing.backend }), [bytes]), CryptoBackendError, what);
  }
  assert.equal(serializeState(s), before, 'prev is unchanged');
});
