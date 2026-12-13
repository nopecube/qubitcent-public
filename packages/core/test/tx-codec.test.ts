import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, equal, hex } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { CTX, FORMAT_VERSION, MAGIC, MAX_OTHER_BYTES, MAX_TRANSFER_BYTES, TX_TYPE } from '../src/constants.ts';
import { createOpensslBackend } from '../src/crypto/openssl.ts';
import { suiteVerify } from '../src/crypto/suite-ops.ts';
import { QC_SUITE_1, QC_SUITE_T2, registryForProfile } from '../src/crypto/suites.ts';
import { QcError } from '../src/errors.ts';
import { taggedHash } from '../src/hash.ts';
import { accountIdOf, encodePolicy, policyHash } from '../src/policy.ts';
import type { Policy } from '../src/policy.ts';
import {
  decodeTx,
  decodeWitness,
  encodeBody,
  encodeM,
  encodeTx,
  encodeWitness,
  maxTxBytes,
  peekTxType,
  txIdOf,
  txTypeName,
  wtxIdOf,
} from '../src/tx/codec.ts';
import type { TxBody } from '../src/tx/bodies.ts';
import type { TxHeader, Witness } from '../src/tx/types.ts';
import { getFixture } from './fixtures.ts';

// Deterministic filler: structural tests need no real signatures.
const fill = (n: number, v: number): Bytes => new Uint8Array(n).fill(v);
const reg = registryForProfile('devnet');
const p1: Policy = { suiteId: QC_SUITE_1.id, pkA: fill(1952, 1), pkB: fill(48, 2) };
const pT2: Policy = { suiteId: QC_SUITE_T2.id, pkA: fill(2592, 3), pkB: fill(48, 4) };

const hdr = (txType: number): Omit<TxHeader, 'magic' | 'formatVersion'> => ({
  chainId: fill(48, 0xc1),
  txType,
  accountId: fill(48, 0xa1),
  policyEpoch: 7,
  policyHash: fill(48, 0xb1),
  sequence: 5n,
  expiryHeight: 1000n,
  maxFee: 12345n,
});
const wit = (reveal: Policy | null): Witness => ({
  suiteId: QC_SUITE_1.id,
  sigA: fill(3309, 0x5a),
  sigB: fill(16224, 0x5b),
  reveal,
});
const transferBody: TxBody = { type: 'TRANSFER', recipient: fill(48, 9), amount: 1000n };
const build = (txType: number, body: TxBody, w: Witness): Bytes =>
  encodeTx(encodeM(hdr(txType), encodeBody(body)), w);

const bodies: TxBody[] = [
  transferBody,
  { type: 'POLICY_ROTATE', newPolicy: p1, popSigA: fill(3309, 1), popSigB: fill(16224, 2) },
  { type: 'VALIDATOR_CREATE', consKey: fill(2000, 3), popSigA: fill(3309, 4), popSigB: fill(16224, 5), selfBond: 77n },
  { type: 'VALIDATOR_BOND', amount: 5n },
  { type: 'VALIDATOR_UNBOND', amount: 6n },
  { type: 'VALIDATOR_ROTATE_KEY', consKey: fill(2000, 6), popSigA: fill(3309, 7), popSigB: fill(16224, 8) },
];
const codeOf = (b: TxBody): number => TX_TYPE[b.type as keyof typeof TX_TYPE];

const decodeError = (f: () => unknown): void =>
  assert.throws(f, (e: unknown) => e instanceof QcError && e.code === 'E_DECODE' && e.step === 2);

test('header is 192 bytes', () => {
  assert.equal(encodeM(hdr(1), new Uint8Array(0)).length, 192);
  const m = encodeM(hdr(1), new Uint8Array(0));
  assert.equal(new TextDecoder().decode(m.subarray(0, 4)), MAGIC);
  assert.equal(m[4], 0);
  assert.equal(m[5], FORMAT_VERSION);
});

test('transfer is 19792 bytes, 21794 with reveal', () => {
  assert.equal(build(1, transferBody, wit(null)).length, 19792);
  assert.equal(build(1, transferBody, wit(p1)).length, 21794);
});

test('policy rotate suite1->suite1 is 41263 bytes', () => {
  assert.equal(build(2, bodies[1]!, wit(null)).length, 41263);
});

test('decode(encode(tx)) round-trips every type', () => {
  for (const body of bodies) {
    for (const reveal of [null, p1]) {
      const bytes = build(codeOf(body), body, wit(reveal));
      const d = decodeTx(bytes, reg);
      assert.deepEqual(d.body, body, body.type);
      assert.deepEqual(d.witness, wit(reveal));
      assert.equal(d.header.txType, codeOf(body));
      assert.equal(d.header.sequence, 5n);
      assert.equal(d.header.expiryHeight, 1000n);
      assert.equal(d.header.maxFee, 12345n);
      assert.equal(d.header.policyEpoch, 7);
      assert.equal(d.header.magic.length, 4);
      assert.equal(d.header.formatVersion, 1);
      assert.ok(equal(d.bytes, bytes));
      assert.ok(equal(d.m, bytes.subarray(0, 192 + encodeBody(body).length)));
      assert.equal(hex(encodeTx(d.m, d.witness)), hex(bytes));
    }
  }
});

test('policy rotate to a QC-SUITE-T2 policy has body size 23493', () => {
  const body: TxBody = { type: 'POLICY_ROTATE', newPolicy: pT2, popSigA: fill(4627, 1), popSigB: fill(16224, 2) };
  assert.equal(encodeBody(body).length, 23493);
  const d = decodeTx(build(2, body, wit(null)), reg);
  assert.deepEqual(d.body, body);
});

test('trailing byte is E_DECODE', () => {
  const bytes = build(1, transferBody, wit(null));
  decodeError(() => decodeTx(concat(bytes, new Uint8Array(1)), reg));
  decodeError(() => decodeTx(bytes.subarray(0, bytes.length - 1), reg));
  decodeError(() => decodeTx(new Uint8Array(10), reg));
});

test('body_len mismatch is E_DECODE', () => {
  const body = encodeBody({ type: 'VALIDATOR_BOND', amount: 1n });
  const m = encodeM(hdr(TX_TYPE.VALIDATOR_BOND), concat(body, new Uint8Array(1)));
  decodeError(() => decodeTx(encodeTx(m, wit(null)), reg));
  // body_len field larger than the data present
  const good = build(TX_TYPE.VALIDATOR_BOND, { type: 'VALIDATOR_BOND', amount: 1n }, wit(null));
  const bad = good.slice();
  bad[191] = 0xff;
  decodeError(() => decodeTx(bad, reg));
});

test('reveal_flag 0x02 is E_DECODE', () => {
  const bytes = build(1, transferBody, wit(null));
  const bad = bytes.slice();
  bad[bad.length - 1] = 2;
  decodeError(() => decodeTx(bad, reg));
});

test('unknown suite_id is E_DECODE', () => {
  const bytes = build(1, transferBody, wit(null));
  const bad = bytes.slice();
  bad[256] = 0x12;
  bad[257] = 0x34;
  decodeError(() => decodeTx(bad, reg));
  // T2 is unknown under the testnet profile
  const t2 = encodeWitness({ suiteId: QC_SUITE_T2.id, sigA: fill(4627, 1), sigB: fill(16224, 2), reveal: null });
  const m = encodeM(hdr(1), encodeBody(transferBody));
  assert.equal(decodeTx(encodeTx(m, wit(null)), registryForProfile('testnet')).witness.suiteId, 1);
  decodeError(() => decodeTx(concat(m, t2), registryForProfile('testnet')));
  assert.equal(decodeTx(concat(m, t2), reg).witness.suiteId, QC_SUITE_T2.id);
});

test('unknown suite in the revealed policy or in P_new is E_DECODE', () => {
  const w = encodeWitness(wit(p1));
  const badW = w.slice();
  badW[badW.length - 2002] = 0x99;
  badW[badW.length - 2001] = 0x99;
  decodeError(() => decodeWitness(badW, reg));
  const body = encodeBody(bodies[1]!).slice();
  body[0] = 0x99;
  body[1] = 0x99;
  decodeError(() => decodeTx(encodeTx(encodeM(hdr(2), body), wit(null)), reg));
});

test('decodeWitness alone: 19536 bytes, 21538 with reveal; trailing byte is E_DECODE', () => {
  const w0 = encodeWitness(wit(null));
  const w1 = encodeWitness(wit(p1));
  assert.equal(w0.length, 19536);
  assert.equal(w1.length, 21538);
  assert.deepEqual(decodeWitness(w0, reg), wit(null));
  assert.deepEqual(decodeWitness(w1, reg), wit(p1));
  assert.ok(equal(encodePolicy(decodeWitness(w1, reg).reveal!), encodePolicy(p1)));
  decodeError(() => decodeWitness(concat(w0, new Uint8Array(1)), reg));
  decodeError(() => decodeWitness(w1.subarray(0, w1.length - 1), reg));
  decodeError(() => decodeWitness(w0.subarray(0, w0.length - 1), reg));
  const bad = w0.slice();
  bad[bad.length - 1] = 2;
  decodeError(() => decodeWitness(bad, reg));
});

test('unknown tx_type decodes as UNKNOWN body', () => {
  const raw = fill(33, 0x42);
  const bytes = build(0x7777, { type: 'UNKNOWN', raw }, wit(null));
  const d = decodeTx(bytes, reg);
  assert.equal(d.header.txType, 0x7777);
  assert.equal(d.body.type, 'UNKNOWN');
  assert.deepEqual((d.body as { raw: Bytes }).raw, raw);
  assert.equal(txTypeName(0x7777), 'UNKNOWN');
});

test('tx_id ignores witness; wtx_id does not', () => {
  const a = build(1, transferBody, wit(null));
  const w2 = wit(null);
  w2.sigA = fill(3309, 0x77);
  const b = build(1, transferBody, w2);
  const da = decodeTx(a, reg);
  const db = decodeTx(b, reg);
  assert.equal(hex(da.txId), hex(db.txId));
  assert.notEqual(hex(da.wtxId), hex(db.wtxId));
  assert.equal(hex(da.txId), hex(txIdOf(da.m)));
  assert.equal(hex(da.wtxId), hex(wtxIdOf(a)));
  assert.equal(hex(da.txId), hex(taggedHash('qubitcent/txid/1', da.m)));
  assert.equal(hex(da.wtxId), hex(taggedHash('qubitcent/wtxid/1', a)));
  assert.equal(da.txId.length, 48);
});

test('normal transfer is 98.7% signature bytes', () => {
  assert.equal(((3309 + 16224) / 19792).toFixed(3), '0.987');
  const w = decodeTx(build(1, transferBody, wit(null)), reg).witness;
  assert.equal(((w.sigA.length + w.sigB.length) / 19792).toFixed(3), '0.987');
});

test('peekTxType, maxTxBytes and txTypeName', () => {
  const bytes = build(TX_TYPE.POLICY_ROTATE, bodies[1]!, wit(null));
  assert.equal(peekTxType(bytes), 2);
  assert.equal(peekTxType(bytes.subarray(0, 55)), null);
  assert.equal(peekTxType(bytes.subarray(0, 56)), 2);
  assert.equal(maxTxBytes(TX_TYPE.TRANSFER), MAX_TRANSFER_BYTES);
  assert.equal(maxTxBytes(TX_TYPE.POLICY_ROTATE), MAX_OTHER_BYTES);
  assert.equal(maxTxBytes(null), MAX_OTHER_BYTES);
  assert.equal(maxTxBytes(0x9999), MAX_OTHER_BYTES);
  assert.equal(txTypeName(1), 'TRANSFER');
  assert.equal(txTypeName(0x13), 'VALIDATOR_ROTATE_KEY');
  assert.equal(txTypeName(0), 'UNKNOWN');
});

test('encoders reject wrong field lengths with RangeError', () => {
  assert.throws(() => encodeBody({ type: 'TRANSFER', recipient: fill(47, 1), amount: 1n }), RangeError);
  assert.throws(() => encodeBody({ type: 'VALIDATOR_BOND', amount: -1n }), RangeError);
  assert.throws(() => encodeM({ ...hdr(1), chainId: fill(47, 1) }, new Uint8Array(0)), RangeError);
  assert.throws(() => encodeWitness({ ...wit(null), sigA: fill(10, 1) }), RangeError);
  assert.deepEqual(encodeBody({ type: 'UNKNOWN', raw: fill(3, 1) }), fill(3, 1));
});

test('fixture: signed transfers decode and carry the first-spend header', async () => {
  const fx = await getFixture();
  assert.equal(fx.chainId.length, 48);
  const d0 = decodeTx(fx.transferSeq0Reveal, reg);
  const d1 = decodeTx(fx.transferSeq1, reg);
  const p0 = { suiteId: fx.alice.suiteId, pkA: fx.alice.a.publicKey, pkB: fx.alice.b.publicKey };
  assert.equal(d0.header.sequence, 0n);
  assert.equal(d0.header.policyEpoch, 0);
  assert.equal(hex(d0.header.policyHash), hex(policyHash(p0)));
  assert.equal(hex(d0.header.accountId), hex(accountIdOf(fx.chainId, p0)));
  assert.equal(d0.bytes.length, 21794);
  assert.notEqual(d0.witness.reveal, null);
  assert.equal(d1.header.sequence, 1n);
  assert.equal(d1.witness.reveal, null);
  assert.equal(d1.bytes.length, 19792);
  // the stored signature verifies over M
  const v = await suiteVerify(
    createOpensslBackend(),
    QC_SUITE_1,
    fx.alice.a.publicKey,
    fx.alice.b.publicKey,
    d0.m,
    CTX.tx,
    d0.witness.sigA,
    d0.witness.sigB,
  );
  assert.equal(v, 'OK');
});
