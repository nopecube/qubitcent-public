import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha3_384 } from '@noble/hashes/sha3.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { ascii, concat, hex, Reader } from '../src/bytes.ts';
import { DecodeError } from '../src/errors.ts';
import { QC_SUITE_1, QC_SUITE_T2, registryForProfile } from '../src/crypto/suites.ts';
import {
  accountIdOf,
  consKeyHash,
  consKeyPopMessage,
  encodePolicy,
  policyEquals,
  policyHash,
  policyPopMessage,
  readPolicy,
  validatorAddress,
} from '../src/policy.ts';
import type { Policy } from '../src/policy.ts';

const fill = (n: number, v: number): Uint8Array => new Uint8Array(n).fill(v);
const p1: Policy = { suiteId: QC_SUITE_1.id, pkA: fill(1952, 1), pkB: fill(48, 2) };
const pT2: Policy = { suiteId: QC_SUITE_T2.id, pkA: fill(2592, 3), pkB: fill(48, 4) };
const chainA = fill(48, 0xa1);
const chainB = fill(48, 0xb2);

test('enc(P) is 2002 bytes for QC-SUITE-1', () => {
  const enc = encodePolicy(p1);
  assert.equal(enc.length, 2002);
  assert.equal(enc.length, QC_SUITE_1.policyLen);
  assert.deepEqual([...enc.subarray(0, 2)], [0x00, 0x01]);
  assert.equal(encodePolicy(pT2).length, 2642);
});

test('policy_hash is SHA3-384 of tag and enc(P)', () => {
  const expected = sha3_384(concat(ascii('qubitcent/policy/1'), encodePolicy(p1)));
  assert.equal(hex(policyHash(p1)), hex(expected));
  assert.equal(policyHash(p1).length, 48);
});

test('same keys give different account ids on different chains', () => {
  const a = accountIdOf(chainA, p1);
  const b = accountIdOf(chainB, p1);
  assert.equal(a.length, 48);
  assert.notEqual(hex(a), hex(b));
  const expected = sha3_384(concat(ascii('qubitcent/acct/1'), chainA, encodePolicy(p1)));
  assert.equal(hex(a), hex(expected));
  assert.throws(() => accountIdOf(fill(47, 1), p1), RangeError);
});

test('pop messages are 196 and 152 bytes', () => {
  const m = policyPopMessage(chainA, fill(48, 5), fill(48, 6), fill(48, 7), 3);
  assert.equal(m.length, 196);
  const k = consKeyPopMessage(chainA, fill(48, 5), fill(2000, 9), 7);
  assert.equal(k.length, 152);
});

test('pop messages carry their fields in the specified order', () => {
  const acct = fill(48, 5);
  const oldH = fill(48, 6);
  const newH = fill(48, 7);
  const m = policyPopMessage(chainA, acct, oldH, newH, 0x01020304);
  assert.deepEqual(m.subarray(0, 48), chainA);
  assert.deepEqual(m.subarray(48, 96), acct);
  assert.deepEqual(m.subarray(96, 144), oldH);
  assert.deepEqual(m.subarray(144, 192), newH);
  assert.deepEqual([...m.subarray(192)], [1, 2, 3, 4]);

  const op = fill(48, 8);
  const ck = fill(2000, 9);
  const k = consKeyPopMessage(chainA, op, ck, 0x0a0b0c0d);
  assert.deepEqual(k.subarray(0, 4), ascii('QCVK'));
  assert.deepEqual(k.subarray(4, 52), chainA);
  assert.deepEqual(k.subarray(52, 100), op);
  assert.deepEqual(k.subarray(100, 148), consKeyHash(ck));
  assert.deepEqual([...k.subarray(148)], [0x0a, 0x0b, 0x0c, 0x0d]);
  assert.equal(hex(consKeyHash(ck)), hex(sha3_384(concat(ascii('qubitcent/conskey/1'), ck))));
});

test('pop messages reject bad field lengths and epochs', () => {
  const f = fill(48, 1);
  assert.throws(() => policyPopMessage(fill(47, 1), f, f, f, 0), RangeError);
  assert.throws(() => policyPopMessage(f, fill(49, 1), f, f, 0), RangeError);
  assert.throws(() => policyPopMessage(f, f, fill(0, 1), f, 0), RangeError);
  assert.throws(() => policyPopMessage(f, f, f, fill(47, 1), 0), RangeError);
  assert.throws(() => policyPopMessage(f, f, f, f, 2 ** 32), RangeError);
  assert.throws(() => policyPopMessage(f, f, f, f, -1), RangeError);
  assert.throws(() => policyPopMessage(f, f, f, f, 1.5), RangeError);
  assert.equal(policyPopMessage(f, f, f, f, 0xffffffff).length, 196);
  const ck = fill(2000, 1);
  assert.throws(() => consKeyPopMessage(fill(47, 1), f, ck, 0), RangeError);
  assert.throws(() => consKeyPopMessage(f, fill(47, 1), ck, 0), RangeError);
  assert.throws(() => consKeyPopMessage(f, f, fill(1999, 1), 0), RangeError);
  assert.throws(() => consKeyPopMessage(f, f, ck, 2 ** 32), RangeError);
});

test('readPolicy(encodePolicy(p)) round-trips for both suites', () => {
  const reg = registryForProfile('devnet');
  for (const p of [p1, pT2]) {
    const r = new Reader(encodePolicy(p));
    const back = readPolicy(r, reg);
    r.end();
    assert.ok(policyEquals(back, p));
  }
});

test('readPolicy rejects unknown suite ids and truncated input', () => {
  const reg = registryForProfile('testnet');
  const enc = encodePolicy(p1);
  const unknown = Uint8Array.from(enc);
  unknown[0] = 0x12;
  unknown[1] = 0x34;
  assert.throws(() => readPolicy(new Reader(unknown), reg), DecodeError);
  assert.throws(() => readPolicy(new Reader(enc.subarray(0, 2001)), reg), DecodeError);
  assert.throws(() => readPolicy(new Reader(enc.subarray(0, 1)), reg), DecodeError);
});

test('encodePolicy rejects wrong key lengths and unknown suites', () => {
  assert.throws(() => encodePolicy({ ...p1, pkA: fill(1951, 1) }), RangeError);
  assert.throws(() => encodePolicy({ ...p1, pkB: fill(49, 1) }), RangeError);
  assert.throws(() => encodePolicy({ ...pT2, pkA: fill(1952, 1) }), RangeError);
  assert.throws(() => encodePolicy({ ...p1, suiteId: 0x1234 }), RangeError);
});

test('policyEquals compares suite id and both keys', () => {
  assert.ok(policyEquals(p1, { ...p1, pkA: Uint8Array.from(p1.pkA) }));
  assert.ok(!policyEquals(p1, { ...p1, pkB: fill(48, 9) }));
  const a = Uint8Array.from(p1.pkA);
  a[10] ^= 1;
  assert.ok(!policyEquals(p1, { ...p1, pkA: a }));
  assert.ok(!policyEquals(p1, pT2));
});

test('validatorAddress is the first 20 bytes of SHA-256(consKey)', () => {
  const ck = fill(2000, 7);
  const addr = validatorAddress(ck);
  assert.equal(addr.length, 20);
  assert.equal(hex(addr), hex(nobleSha256(ck).subarray(0, 20)));
});

test('readPolicy rejects QC-SUITE-T2 under the testnet registry', () => {
  assert.throws(() => readPolicy(new Reader(encodePolicy(pT2)), registryForProfile('testnet')), DecodeError);
});
