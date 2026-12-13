import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpensslBackend } from '../src/crypto/openssl.ts';
import { CryptoBackendError } from '../src/crypto/types.ts';
import type { CryptoBackend } from '../src/crypto/types.ts';
import { ALGOS } from '../src/crypto/algos.ts';
import { QC_SUITE_1, QC_SUITE_T2, SuiteRegistry, registryForProfile } from '../src/crypto/suites.ts';
import type { Suite } from '../src/crypto/suites.ts';
import { consKeyOf } from '../src/crypto/suite-ops.ts';
import { U128_MAX, hex } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { TX_TYPE } from '../src/constants.ts';
import type { ErrorCode } from '../src/constants.ts';
import { DEFAULT_PARAMS } from '../src/params.ts';
import { accountIdOf, consKeyHash, policyHash } from '../src/policy.ts';
import type { Policy } from '../src/policy.ts';
import { LedgerState } from '../src/state/state.ts';
import type { Account, Validator } from '../src/state/state.ts';
import { decodeTx, encodeM, encodeTx } from '../src/tx/codec.ts';
import { encodeBody } from '../src/tx/bodies.ts';
import type { TxBody } from '../src/tx/bodies.ts';
import { SigCache, staticCheck, validateTx } from '../src/validate.ts';
import type { ValidationEnv, ValidationResult } from '../src/validate.ts';
import { FIXTURE_AMOUNT, FIXTURE_BOND, FIXTURE_MAX_FEE, FIXTURE_SELF_BOND, FIXTURE_UNBOND, getFixture, policyOf } from './fixtures.ts';
import type { Fixture, TxName } from './fixtures.ts';

const backend = createOpensslBackend();
const DEVNET = registryForProfile('devnet'); // QC-SUITE-1 and QC-SUITE-T2, both active from height 1
const HEIGHT = 10n;
const BALANCE = 10n ** 13n;
const FEE_EXISTING = 507_920n; // transfer to an existing recipient
const FEE_NEW = 1_007_920n; // transfer to a new recipient
const FEE_SELF = 457_920n;

const ids = (f: Fixture) => ({
  alice: accountIdOf(f.chainId, policyOf(f.alice)),
  bob: accountIdOf(f.chainId, policyOf(f.bob)),
  carol: accountIdOf(f.chainId, policyOf(f.carol)),
});

const account = (id: Bytes, policy: Policy | null, o: Partial<Account> = {}): Account => ({
  id,
  balance: BALANCE,
  sequence: 1n,
  policyEpoch: 0,
  policy,
  createdHeight: 1n,
  ...o,
});

const validatorOf = (f: Fixture, o: Partial<Validator> = {}): Validator => ({
  operator: ids(f).alice,
  consKey: consKeyOf(f.val1),
  keyEpoch: 0,
  pendingKey: null,
  bond: 1000n,
  jailedUntilMs: 0n,
  tombstoned: false,
  createdHeight: 1n,
  missedHeights: [],
  ...o,
});

/** Alice (policy, sequence 1) and bob exist; bob's balance can be overridden. */
const stateOf = (f: Fixture, o: { aliceBalance?: bigint; bobBalance?: bigint | null; bob?: boolean } = {}): LedgerState => {
  const s = new LedgerState();
  const i = ids(f);
  s.accounts.set(hex(i.alice), account(i.alice, policyOf(f.alice), { balance: o.aliceBalance ?? BALANCE }));
  if (o.bobBalance !== null) s.accounts.set(hex(i.bob), account(i.bob, policyOf(f.bob), { balance: o.bobBalance ?? 5n }));
  return s;
};

const envOf = (f: Fixture, state: LedgerState, o: Partial<ValidationEnv> = {}): ValidationEnv => ({
  state,
  height: HEIGHT,
  chainId: f.chainId,
  registry: DEVNET,
  params: DEFAULT_PARAMS,
  backend,
  ...o,
});

const addValidator = (state: LedgerState, v: Validator): void => {
  state.validators.set(hex(v.operator), v);
  state.consKeyOwners.set(hex(consKeyHash(v.consKey)), { operator: hex(v.operator), address: 'aa' });
};

const failed = (r: ValidationResult, code: ErrorCode, step: number): void => {
  assert.equal(r.ok, false, `expected ${code}, got ok`);
  if (r.ok) return;
  assert.equal(`${r.code}@${r.step}`, `${code}@${step}`, r.message);
};
const passed = (r: ValidationResult): Extract<ValidationResult, { ok: true }> => {
  if (!r.ok) assert.fail(`expected ok, got ${r.code} at step ${r.step}: ${r.message}`);
  return r;
};
const messageOf = (r: ValidationResult): string => (r.ok ? '' : r.message);

/** Wraps a backend, counting verify calls and optionally throwing a CryptoBackendError from call number `throwAt` on. */
const spy = (inner: CryptoBackend, throwAt = Infinity): { backend: CryptoBackend; calls: () => number } => {
  let n = 0;
  return {
    backend: {
      ...inner,
      name: inner.name,
      keygen: inner.keygen.bind(inner),
      keyFromSecret: inner.keyFromSecret.bind(inner),
      sign: inner.sign.bind(inner),
      async verify(algo, pk, msg, ctx, sig) {
        n += 1;
        if (n >= throwAt) throw new CryptoBackendError(inner.name, algo, new Error('injected'));
        return inner.verify(algo, pk, msg, ctx, sig);
      },
    },
    calls: () => n,
  };
};

const fillerSigs = (suite: Suite) => ({ sigA: new Uint8Array(ALGOS[suite.algoA].sigLen), sigB: new Uint8Array(ALGOS[suite.algoB].sigLen) });

/** Builds a structurally valid transaction with zero-filled signatures (for tests that fail before step 11). */
const forge = (
  f: Fixture,
  o: {
    header?: Partial<{ chainId: Bytes; txType: number; accountId: Bytes; policyEpoch: number; policyHash: Bytes; sequence: bigint; expiryHeight: bigint; maxFee: bigint }>;
    body?: TxBody;
    suite?: Suite;
    reveal?: Policy | null;
  } = {},
): Bytes => {
  const body = o.body ?? { type: 'TRANSFER', recipient: ids(f).bob, amount: FIXTURE_AMOUNT };
  const txType = body.type === 'UNKNOWN' ? 0x99 : TX_TYPE[body.type];
  const header = {
    chainId: f.chainId,
    txType,
    accountId: ids(f).alice,
    policyEpoch: 0,
    policyHash: decodeTx(f.transferSeq1, DEVNET).header.policyHash,
    sequence: 1n,
    expiryHeight: 1000n,
    maxFee: FIXTURE_MAX_FEE,
    ...o.header,
  };
  const suite = o.suite ?? QC_SUITE_1;
  return encodeTx(encodeM(header, encodeBody(body)), { suiteId: suite.id, ...fillerSigs(suite), reveal: o.reveal ?? null });
};

const withSigs = (bytes: Bytes, edit: (w: { sigA: Bytes; sigB: Bytes }) => void): Bytes => {
  const d = decodeTx(bytes, DEVNET);
  const sigA = d.witness.sigA.slice();
  const sigB = d.witness.sigB.slice();
  const w = { sigA, sigB };
  edit(w);
  return encodeTx(d.m, { ...d.witness, sigA: w.sigA, sigB: w.sigB });
};

const validate = (f: Fixture, bytes: Bytes, state = stateOf(f), o: Partial<ValidationEnv> = {}) => validateTx(envOf(f, state, o), bytes);
const named = (f: Fixture, name: TxName) => f.tx[name];

// ---------------------------------------------------------------- steps 1-4

test('E_SIZE: 24577-byte transfer', async () => {
  const f = await getFixture();
  const padded = new Uint8Array(24577);
  padded.set(f.transferSeq1);
  failed(await validate(f, padded), 'E_SIZE', 1);
  // exactly 24576 passes the size check (and fails later, at decoding)
  failed(await validate(f, padded.slice(0, 24576)), 'E_DECODE', 2);
  // non-transfer types may use 48 KiB
  const other = new Uint8Array(49153);
  other.set(forge(f, { body: { type: 'VALIDATOR_BOND', amount: 1n } }));
  failed(await validate(f, other), 'E_SIZE', 1);
  failed(await validate(f, other.slice(0, 49152)), 'E_DECODE', 2);
  // input too short to carry a type uses the general limit
  failed(await validate(f, new Uint8Array(10)), 'E_DECODE', 2);
  failed(await validate(f, new Uint8Array(49153)), 'E_SIZE', 1);
});

test('E_DECODE: truncated, trailing byte, unknown witness suite', async () => {
  const f = await getFixture();
  failed(await validate(f, f.transferSeq1.slice(0, 5000)), 'E_DECODE', 2);
  const trailing = new Uint8Array(f.transferSeq1.length + 1);
  trailing.set(f.transferSeq1);
  failed(await validate(f, trailing), 'E_DECODE', 2);
  // QC-SUITE-T2 is not in a testnet registry: its witness cannot be decoded
  failed(await validate(f, forge(f, { suite: QC_SUITE_T2 }), stateOf(f), { registry: registryForProfile('testnet') }), 'E_DECODE', 2);
});

test('E_CHAIN: other chain id, bad magic, bad format version', async () => {
  const f = await getFixture();
  const r = await validate(f, forge(f, { header: { chainId: new Uint8Array(48).fill(7) } }));
  failed(r, 'E_CHAIN', 3);
  assert.ok(!r.ok && r.tx !== undefined, 'a failure after decoding carries the decoded tx');
  const badMagic = f.transferSeq1.slice();
  badMagic[0] ^= 1;
  failed(await validate(f, badMagic), 'E_CHAIN', 3);
  const badVersion = f.transferSeq1.slice();
  badVersion[5] = 2;
  failed(await validate(f, badVersion), 'E_CHAIN', 3);
  // the environment's chain id is what counts
  failed(await validate(f, f.transferSeq1, stateOf(f), { chainId: new Uint8Array(48).fill(1) }), 'E_CHAIN', 3);
});

test('E_TYPE: type 0x0099', async () => {
  const f = await getFixture();
  failed(await validate(f, forge(f, { body: { type: 'UNKNOWN', raw: new Uint8Array(8) } })), 'E_TYPE', 4);
});

test('staticCheck covers steps 1-4 only', async () => {
  const f = await getFixture();
  const ok = staticCheck(f.transferSeq1, DEVNET, f.chainId);
  assert.equal(ok.ok, true);
  const padded = new Uint8Array(24577);
  padded.set(f.transferSeq1);
  const big = staticCheck(padded, DEVNET, f.chainId);
  assert.ok(!big.ok && big.code === 'E_SIZE' && big.step === 1);
  const r = staticCheck(forge(f, { header: { chainId: new Uint8Array(48) } }), DEVNET, f.chainId);
  assert.ok(!r.ok && r.code === 'E_CHAIN' && r.step === 3);
  const t = staticCheck(forge(f, { body: { type: 'UNKNOWN', raw: new Uint8Array(1) } }), DEVNET, f.chainId);
  assert.ok(!t.ok && t.code === 'E_TYPE' && t.step === 4);
  // an expired transaction still passes the static steps
  assert.equal(staticCheck(forge(f, { header: { expiryHeight: 0n } }), DEVNET, f.chainId).ok, true);
});

// ---------------------------------------------------------------- steps 5-10

test('E_EXPIRED: expiry below height and above h+14400', async () => {
  const f = await getFixture();
  failed(await validate(f, forge(f, { header: { expiryHeight: HEIGHT - 1n } })), 'E_EXPIRED', 5);
  failed(await validate(f, forge(f, { header: { expiryHeight: HEIGHT + 14400n + 1n } })), 'E_EXPIRED', 5);
  // both boundaries are inclusive: the forged signatures fail much later, at step 11
  failed(await validate(f, forge(f, { header: { expiryHeight: HEIGHT } })), 'E_SIG_A', 11);
  failed(await validate(f, forge(f, { header: { expiryHeight: HEIGHT + 14400n } })), 'E_SIG_A', 11);
});

test('E_NOACCT', async () => {
  const f = await getFixture();
  failed(await validate(f, f.transferSeq1, new LedgerState()), 'E_NOACCT', 6);
});

test('E_POLICY: reveal on revealed account; wrong epoch; P0 hash mismatch', async () => {
  const f = await getFixture();
  const i = ids(f);
  const p0 = policyOf(f.alice);
  // account has a policy but the transaction reveals one
  failed(await validate(f, forge(f, { reveal: p0 })), 'E_POLICY', 7);
  // account without policy: no reveal
  const bare = (o: Partial<Account> = {}) => {
    const s = new LedgerState();
    s.accounts.set(hex(i.alice), account(i.alice, null, { sequence: 0n, ...o }));
    return s;
  };
  failed(await validate(f, forge(f, { header: { sequence: 0n } }), bare()), 'E_POLICY', 7);
  // reveal of someone else's policy: account_id(P0) does not match the sender
  // (bob's policy with its own matching hash: only the account-id check can stop this)
  const stolen = await validate(f, forge(f, { header: { sequence: 0n, policyHash: policyHash(policyOf(f.bob)) }, reveal: policyOf(f.bob) }), bare());
  failed(stolen, 'E_POLICY', 7);
  assert.match(messageOf(stolen), /account id/);
  // reveal of the right policy under a wrong policy_hash
  failed(await validate(f, forge(f, { header: { sequence: 0n, policyHash: new Uint8Array(48) }, reveal: p0 }), bare()), 'E_POLICY', 7);
  // revealed policy with a non-zero epoch
  failed(await validate(f, forge(f, { header: { sequence: 0n, policyEpoch: 1 }, reveal: p0 }), bare()), 'E_POLICY', 7);
  // wrong epoch against a stored policy (both directions)
  failed(await validate(f, forge(f, { header: { policyEpoch: 1 } })), 'E_POLICY', 7);
  const s2 = stateOf(f);
  s2.accounts.get(hex(i.alice))!.policyEpoch = 2;
  failed(await validate(f, forge(f), s2), 'E_POLICY', 7);
  // policy_hash must match the stored policy
  failed(await validate(f, forge(f, { header: { policyHash: new Uint8Array(48) } })), 'E_POLICY', 7);
  // the real first spend passes step 7 and everything else
  const first = passed(await validate(f, f.transferSeq0Reveal, bare()));
  assert.equal(first.verified.pop, false);
});

test('E_SEQ', async () => {
  const f = await getFixture();
  for (const seq of [0n, 2n]) {
    failed(await validate(f, forge(f, { header: { sequence: seq } })), 'E_SEQ', 8);
  }
});

test('E_FEE: max_fee below fee', async () => {
  const f = await getFixture();
  failed(await validate(f, forge(f, { header: { maxFee: FEE_EXISTING - 1n } })), 'E_FEE', 9);
  // max_fee equal to the fee passes step 9
  failed(await validate(f, forge(f, { header: { maxFee: FEE_EXISTING } })), 'E_SIG_A', 11);
  // a new recipient costs more
  const s = stateOf(f, { bobBalance: null });
  failed(await validate(f, forge(f, { header: { maxFee: FEE_NEW - 1n } }), s), 'E_FEE', 9);
});

test('E_BALANCE: amount+fee above balance', async () => {
  const f = await getFixture();
  const need = FEE_EXISTING + FIXTURE_AMOUNT;
  failed(await validate(f, f.transferSeq1, stateOf(f, { aliceBalance: need - 1n })), 'E_BALANCE', 9);
  const r = passed(await validate(f, f.transferSeq1, stateOf(f, { aliceBalance: need })));
  assert.equal(r.debit, need);
  // a validator self-bond counts as drawn amount
  failed(await validate(f, named(f, 'createGood'), stateOf(f, { aliceBalance: FIXTURE_SELF_BOND })), 'E_BALANCE', 9);
});

test('E_SUITE: witness suite differs from policy; rotate to DEPRECATED suite', async () => {
  const f = await getFixture();
  // alice's policy is QC-SUITE-1; the witness claims QC-SUITE-T2
  failed(await validate(f, forge(f, { suite: QC_SUITE_T2 })), 'E_SUITE', 10);
  // rotation target deprecated
  const t2Deprecated = new SuiteRegistry([
    { suite: QC_SUITE_1, activationHeight: 1n },
    { suite: QC_SUITE_T2, activationHeight: 1n, deprecationHeight: 5n },
  ]);
  failed(await validate(f, named(f, 'rotateToCarol'), stateOf(f), { registry: t2Deprecated }), 'E_SUITE', 10);
  // witness suite not yet active
  const notYet = new SuiteRegistry([{ suite: QC_SUITE_1, activationHeight: 100n }]);
  failed(await validate(f, f.transferSeq1, stateOf(f), { registry: notYet }), 'E_SUITE', 10);
});

test('DEPRECATED suite still spends and rotates out to an ACTIVE suite', async () => {
  const f = await getFixture();
  const i = ids(f);
  // QC-SUITE-1 deprecated, QC-SUITE-T2 active: alice spends and rotates to carol's T2 policy
  const qc1Deprecated = new SuiteRegistry([
    { suite: QC_SUITE_1, activationHeight: 1n, deprecationHeight: 5n },
    { suite: QC_SUITE_T2, activationHeight: 1n },
  ]);
  assert.equal(qc1Deprecated.statusAt(QC_SUITE_1.id, HEIGHT), 'DEPRECATED');
  passed(await validate(f, f.transferSeq1, stateOf(f), { registry: qc1Deprecated }));
  const rot = passed(await validate(f, named(f, 'rotateToCarol'), stateOf(f), { registry: qc1Deprecated }));
  assert.equal(rot.verified.pop, true);
  // and the other way round: carol on a deprecated T2 spends and rotates to QC-SUITE-1
  const t2Deprecated = new SuiteRegistry([
    { suite: QC_SUITE_1, activationHeight: 1n },
    { suite: QC_SUITE_T2, activationHeight: 1n, deprecationHeight: 5n },
  ]);
  const s = stateOf(f);
  s.accounts.set(hex(i.carol), account(i.carol, policyOf(f.carol), { sequence: 0n }));
  const spend = passed(await validate(f, named(f, 'carolTransfer'), s, { registry: t2Deprecated }));
  assert.equal(spend.suite.id, QC_SUITE_T2.id);
  passed(await validate(f, named(f, 'carolRotateToAlice'), s, { registry: t2Deprecated }));
});

// ---------------------------------------------------------------- steps 11-13

test('E_SIG_A and E_SIG_B', async () => {
  const f = await getFixture();
  const badA = withSigs(f.transferSeq1, (w) => (w.sigA[100] ^= 1));
  failed(await validate(f, badA), 'E_SIG_A', 11);
  const badB = withSigs(f.transferSeq1, (w) => (w.sigB[100] ^= 1));
  failed(await validate(f, badB), 'E_SIG_B', 12);
  // both bad: A is checked first
  const both = withSigs(f.transferSeq1, (w) => {
    w.sigA[1] ^= 1;
    w.sigB[1] ^= 1;
  });
  failed(await validate(f, both), 'E_SIG_A', 11);
});

test('E_BODY: zero amount', async () => {
  const f = await getFixture();
  const r = await validate(f, named(f, 'transferZero'));
  failed(r, 'E_BODY', 13);
  assert.ok(!r.ok && r.tx?.body.type === 'TRANSFER');
});

test('E_OVERFLOW: recipient balance would exceed u128', async () => {
  const f = await getFixture();
  failed(await validate(f, f.transferSeq1, stateOf(f, { bobBalance: U128_MAX - FIXTURE_AMOUNT + 1n })), 'E_OVERFLOW', 13);
  passed(await validate(f, f.transferSeq1, stateOf(f, { bobBalance: U128_MAX - FIXTURE_AMOUNT })));
});

test('E_POP: wrong pop', async () => {
  const f = await getFixture();
  failed(await validate(f, named(f, 'rotateBadPop')), 'E_POP', 13);
  failed(await validate(f, named(f, 'createBadPop')), 'E_POP', 13);
  const s = stateOf(f);
  addValidator(s, validatorOf(f, { consKey: consKeyOf(f.val1) }));
  failed(await validate(f, named(f, 'rotateKeyBadPop'), s), 'E_POP', 13);
});

test('first failing step wins: bad chain and bad sig gives E_CHAIN', async () => {
  const f = await getFixture();
  const bad = withSigs(f.transferSeq1, (w) => (w.sigA[5] ^= 1)).slice();
  bad[10] ^= 1; // inside chain_id
  failed(await validate(f, bad), 'E_CHAIN', 3);
  // expired and unknown account: expiry (5) comes before the account lookup (6)
  failed(await validate(f, forge(f, { header: { expiryHeight: 0n } }), new LedgerState()), 'E_EXPIRED', 5);
  // bad sequence and bad signature: sequence (8) first
  failed(await validate(f, withSigs(forge(f, { header: { sequence: 7n } }), () => {})), 'E_SEQ', 8);
});

test('sig cache prevents second verification of same wtx_id', async () => {
  const f = await getFixture();
  const cache = new SigCache();
  const s = spy(backend);
  const env = envOf(f, stateOf(f), { backend: s.backend, sigCache: cache });
  passed(await validateTx(env, f.transferSeq1));
  assert.equal(s.calls(), 2);
  assert.equal(cache.get(`${hex(decodeTx(f.transferSeq1, DEVNET).wtxId)}:tx`), 'OK');
  passed(await validateTx(env, f.transferSeq1));
  assert.equal(s.calls(), 2, 'the second validation made no backend call');
  // negative results are cached too
  const bad = withSigs(f.transferSeq1, (w) => (w.sigB[0] ^= 1));
  failed(await validateTx(env, bad), 'E_SIG_B', 12);
  assert.equal(s.calls(), 4);
  assert.equal(cache.get(`${hex(decodeTx(bad, DEVNET).wtxId)}:tx`), 'E_SIG_B');
  failed(await validateTx(env, bad), 'E_SIG_B', 12);
  assert.equal(s.calls(), 4);
  // the PoP result is cached under its own key
  const p = new SigCache();
  const s2 = spy(backend);
  const env2 = envOf(f, stateOf(f), { backend: s2.backend, sigCache: p });
  passed(await validateTx(env2, named(f, 'rotateToBob')));
  assert.equal(s2.calls(), 4);
  assert.equal(p.get(`${hex(decodeTx(named(f, 'rotateToBob'), DEVNET).wtxId)}:pop:1`), 'OK');
  passed(await validateTx(env2, named(f, 'rotateToBob')));
  assert.equal(s2.calls(), 4);
  failed(await validateTx(env2, named(f, 'rotateBadPop')), 'E_POP', 13);
  assert.equal(p.get(`${hex(decodeTx(named(f, 'rotateBadPop'), DEVNET).wtxId)}:pop:1`), 'E_POP');
});

test('PoP cache is keyed by the signed epoch: same wtx_id, different key epoch', async () => {
  const f = await getFixture();
  const rk = named(f, 'rotateKey'); // PoP signed for key epoch 1
  const wtx = hex(decodeTx(rk, DEVNET).wtxId);
  const cache = new SigCache();
  const s = spy(backend);
  const stateAt = (keyEpoch: number) => {
    const st = stateOf(f);
    addValidator(st, validatorOf(f, { keyEpoch }));
    return st;
  };
  passed(await validateTx(envOf(f, stateAt(0), { backend: s.backend, sigCache: cache }), rk));
  const afterFirst = s.calls();
  assert.equal(afterFirst, 4);
  assert.equal(cache.get(`${wtx}:pop:1`), 'OK');
  // same transaction, validator one key rotation further: needs a PoP for epoch 2
  failed(await validateTx(envOf(f, stateAt(1), { backend: s.backend, sigCache: cache }), rk), 'E_POP', 13);
  assert.ok(s.calls() > afterFirst, 'the PoP was verified again');
  assert.equal(cache.get(`${wtx}:pop:1`), 'OK');
  assert.equal(cache.get(`${wtx}:pop:2`), 'E_POP');
});

test('u32 epoch exhaustion is E_OVERFLOW at step 13, one below it reaches the PoP', async () => {
  const f = await getFixture();
  const i = ids(f);
  const U32 = 0xffffffff;
  // every verification succeeds, so the forged signatures reach step 13
  const yes: CryptoBackend = { ...backend, name: backend.name, verify: async () => true };
  const rotateBody: TxBody = { type: 'POLICY_ROTATE', newPolicy: policyOf(f.bob), popSigA: new Uint8Array(ALGOS[QC_SUITE_1.algoA].sigLen), popSigB: new Uint8Array(ALGOS[QC_SUITE_1.algoB].sigLen) };
  const rotate = async (epoch: number) => {
    const st = stateOf(f);
    st.accounts.get(hex(i.alice))!.policyEpoch = epoch;
    return validate(f, forge(f, { body: rotateBody, header: { policyEpoch: epoch } }), st, { backend: yes });
  };
  const r1 = await rotate(U32);
  failed(r1, 'E_OVERFLOW', 13);
  assert.match(messageOf(r1), /policy epoch/);
  passed(await rotate(U32 - 1));

  const keyBody: TxBody = { type: 'VALIDATOR_ROTATE_KEY', consKey: consKeyOf(f.val2), popSigA: new Uint8Array(ALGOS[QC_SUITE_1.algoA].sigLen), popSigB: new Uint8Array(ALGOS[QC_SUITE_1.algoB].sigLen) };
  const rotateKey = async (keyEpoch: number) => {
    const st = stateOf(f);
    addValidator(st, validatorOf(f, { keyEpoch }));
    return validate(f, forge(f, { body: keyBody }), st, { backend: yes });
  };
  const r2 = await rotateKey(U32);
  failed(r2, 'E_OVERFLOW', 13);
  assert.match(messageOf(r2), /key epoch/);
  passed(await rotateKey(U32 - 1));
  // the E_BODY checks still come first
  const st = stateOf(f);
  addValidator(st, validatorOf(f, { keyEpoch: U32, pendingKey: { key: consKeyOf(f.val2), effectiveHeight: 20n } }));
  failed(await validate(f, forge(f, { body: keyBody }), st, { backend: yes }), 'E_BODY', 13);
});

test('SigCache evicts the oldest entry at max', () => {
  const c = new SigCache(2);
  c.set('a', 'OK');
  c.set('b', 'E_SIG_A');
  c.set('c', 'OK');
  assert.equal(c.get('a'), undefined);
  assert.equal(c.get('b'), 'E_SIG_A');
  assert.equal(c.get('c'), 'OK');
  c.set('b', 'E_SIG_B'); // overwrite does not evict
  assert.equal(c.get('c'), 'OK');
  assert.equal(c.get('b'), 'E_SIG_B');
  assert.throws(() => new SigCache(0), RangeError);
});

test('backend error propagates as CryptoBackendError and is not cached', async () => {
  const f = await getFixture();
  const cache = new SigCache();
  const wtx = hex(decodeTx(f.transferSeq1, DEVNET).wtxId);
  const s = spy(backend, 1);
  await assert.rejects(validateTx(envOf(f, stateOf(f), { backend: s.backend, sigCache: cache }), f.transferSeq1), CryptoBackendError);
  assert.equal(cache.get(`${wtx}:tx`), undefined);
  // failing during the second signature (B) leaves nothing cached either
  const s2 = spy(backend, 2);
  await assert.rejects(validateTx(envOf(f, stateOf(f), { backend: s2.backend, sigCache: cache }), f.transferSeq1), CryptoBackendError);
  assert.equal(cache.get(`${wtx}:tx`), undefined);
  // failing in the PoP verification: the (already complete) tx signature is cached, the PoP is not
  const rot = named(f, 'rotateToBob');
  const rotWtx = hex(decodeTx(rot, DEVNET).wtxId);
  const s3 = spy(backend, 3);
  await assert.rejects(validateTx(envOf(f, stateOf(f), { backend: s3.backend, sigCache: cache }), rot), CryptoBackendError);
  assert.equal(cache.get(`${rotWtx}:tx`), 'OK');
  assert.equal(cache.get(`${rotWtx}:pop:1`), undefined);
});

// ---------------------------------------------------------------- step 13 per type

test('step 13 sub-order and codes match the binding table', async () => {
  const f = await getFixture();
  const key1 = consKeyOf(f.val1);
  const key2 = consKeyOf(f.val2);

  // POLICY_ROTATE: same policy (E_BODY) before the PoP
  failed(await validate(f, named(f, 'rotateSame')), 'E_BODY', 13);
  assert.match(messageOf(await validate(f, named(f, 'rotateSame'))), /current policy/);

  // TRANSFER: amount > 0 (E_BODY), then recipient overflow (E_OVERFLOW)
  failed(await validate(f, named(f, 'transferZero'), stateOf(f, { bobBalance: U128_MAX })), 'E_BODY', 13);
  failed(await validate(f, f.transferSeq1, stateOf(f, { bobBalance: U128_MAX })), 'E_OVERFLOW', 13);

  // VALIDATOR_CREATE: operator -> key used -> self-bond -> PoP; createLowBond also has a bad PoP
  const create = (setup: (s: LedgerState) => void) => {
    const s = stateOf(f);
    setup(s);
    return validate(f, named(f, 'createLowBond'), s);
  };
  const usedKey = (s: LedgerState) => s.consKeyOwners.set(hex(consKeyHash(key1)), { operator: 'ff', address: 'ee' });
  const operator = (s: LedgerState) => addValidator(s, validatorOf(f, { consKey: key2 }));
  let r = await create((s) => {
    operator(s);
    usedKey(s);
  });
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /already a validator/);
  r = await create(usedKey);
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /consensus key/);
  r = await create(() => {});
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /self-bond/);
  // with a good self-bond, only the PoP is left
  failed(await validate(f, named(f, 'createBadPop')), 'E_POP', 13);
  passed(await validate(f, named(f, 'createGood')));

  // VALIDATOR_BOND: operator -> tombstoned -> amount > 0 -> overflow
  failed(await validate(f, named(f, 'bondZero')), 'E_BODY', 13);
  assert.match(messageOf(await validate(f, named(f, 'bondZero'))), /not a validator operator/);
  const bonded = (o: Partial<Validator>) => {
    const s = stateOf(f);
    addValidator(s, validatorOf(f, o));
    return s;
  };
  r = await validate(f, named(f, 'bondZero'), bonded({ tombstoned: true }));
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /tombstoned/);
  r = await validate(f, named(f, 'bondZero'), bonded({}));
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /amount must be positive/);
  // tombstoned and overflowing: E_BODY first
  failed(await validate(f, named(f, 'bond'), bonded({ tombstoned: true, bond: U128_MAX })), 'E_BODY', 13);
  failed(await validate(f, named(f, 'bond'), bonded({ bond: U128_MAX - FIXTURE_BOND + 1n })), 'E_OVERFLOW', 13);
  passed(await validate(f, named(f, 'bond'), bonded({ bond: U128_MAX - FIXTURE_BOND })));

  // VALIDATOR_UNBOND: operator -> amount > 0 -> amount <= bond
  r = await validate(f, named(f, 'unbondZero'));
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /not a validator operator/);
  r = await validate(f, named(f, 'unbondZero'), bonded({}));
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /amount must be positive/);
  r = await validate(f, named(f, 'unbond'), bonded({ bond: FIXTURE_UNBOND - 1n }));
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /exceeds/);
  passed(await validate(f, named(f, 'unbond'), bonded({ bond: FIXTURE_UNBOND })));
  // unbonding while jailed, or below the minimum, is allowed
  passed(await validate(f, named(f, 'unbond'), bonded({ bond: FIXTURE_UNBOND, jailedUntilMs: 10n ** 15n })));

  // VALIDATOR_ROTATE_KEY: operator -> pending key -> key used -> PoP
  const rk = (o: Partial<Validator> | null, used: boolean, name: TxName = 'rotateKeyBadPop') => {
    const s = stateOf(f);
    if (o !== null) addValidator(s, validatorOf(f, o));
    if (used) s.consKeyOwners.set(hex(consKeyHash(key2)), { operator: 'ff', address: 'ee' });
    return validate(f, named(f, name), s);
  };
  r = await rk(null, true);
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /not a validator operator/);
  r = await rk({ pendingKey: { key: key2, effectiveHeight: 20n } }, true);
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /pending/);
  r = await rk({}, true);
  failed(r, 'E_BODY', 13);
  assert.match(messageOf(r), /consensus key/);
  failed(await rk({}, false), 'E_POP', 13);
  // a good PoP binds key_epoch + 1: fails on a validator whose epoch moved on
  failed(await rk({ keyEpoch: 1 }, false, 'rotateKey'), 'E_POP', 13);
  passed(await rk({}, false, 'rotateKey'));
});

// ---------------------------------------------------------------- successes and charges

test('a valid transfer reports fee, weight, debit and verified flags', async () => {
  const f = await getFixture();
  const r = passed(await validate(f, f.transferSeq1));
  assert.equal(r.fee, FEE_EXISTING);
  assert.equal(r.weight, FEE_EXISTING);
  assert.equal(r.debit, FEE_EXISTING + FIXTURE_AMOUNT);
  assert.equal(r.recipientIsNew, false);
  assert.deepEqual(r.verified, { a: true, b: true, pop: false });
  assert.equal(r.suite.id, QC_SUITE_1.id);
  assert.equal(hex(r.policy.pkA), hex(f.alice.a.publicKey));
  assert.equal(r.tx.header.sequence, 1n);
  // a new recipient costs the new-account weight
  const n = passed(await validate(f, f.transferSeq1, stateOf(f, { bobBalance: null })));
  assert.equal(n.recipientIsNew, true);
  assert.equal(n.fee, FEE_NEW);
  assert.equal(n.debit, FEE_NEW + FIXTURE_AMOUNT);
});

test('self-transfer is valid and charges only the fee', async () => {
  const f = await getFixture();
  const r = passed(await validate(f, named(f, 'transferSelf')));
  assert.equal(r.fee, FEE_SELF);
  assert.equal(r.recipientIsNew, false);
  // the step-9 formula is applied literally (execution credits the amount back, so the net charge is the fee)
  assert.equal(r.debit, FEE_SELF + FIXTURE_AMOUNT);
  // the overflow check is skipped for a self-transfer, even at the u128 ceiling
  const s = stateOf(f);
  s.accounts.get(hex(ids(f).alice))!.balance = U128_MAX;
  passed(await validate(f, named(f, 'transferSelf'), s));
});

test('excess max_fee is not charged', async () => {
  const f = await getFixture();
  const d = decodeTx(f.transferSeq1, DEVNET);
  assert.ok(d.header.maxFee > FEE_EXISTING);
  const r = passed(await validate(f, f.transferSeq1));
  assert.equal(r.fee, r.weight * DEFAULT_PARAMS.basePrice);
  assert.ok(r.fee < d.header.maxFee);
  assert.equal(r.debit, r.fee + FIXTURE_AMOUNT);
  // a different base price scales the fee
  const priced = passed(await validate(f, f.transferSeq1, stateOf(f), { params: { ...DEFAULT_PARAMS, basePrice: 3n } }));
  assert.equal(priced.fee, FEE_EXISTING * 3n);
});

test('every transaction type validates with real signatures and PoPs', async () => {
  const f = await getFixture();
  const s = (v?: Partial<Validator>) => {
    const st = stateOf(f);
    if (v !== undefined) addValidator(st, validatorOf(f, v));
    return st;
  };
  const rot = passed(await validate(f, named(f, 'rotateToBob')));
  assert.equal(rot.verified.pop, true);
  assert.equal(rot.debit, rot.fee);
  const create = passed(await validate(f, named(f, 'createGood')));
  assert.equal(create.verified.pop, true);
  assert.equal(create.debit, create.fee + FIXTURE_SELF_BOND);
  assert.equal(create.recipientIsNew, false);
  const bond = passed(await validate(f, named(f, 'bond'), s({})));
  assert.deepEqual(bond.verified, { a: true, b: true, pop: false });
  assert.equal(bond.debit, bond.fee + FIXTURE_BOND);
  const unbond = passed(await validate(f, named(f, 'unbond'), s({ bond: FIXTURE_UNBOND })));
  assert.equal(unbond.debit, unbond.fee);
  const rk = passed(await validate(f, named(f, 'rotateKey'), s({})));
  assert.equal(rk.verified.pop, true);
});
