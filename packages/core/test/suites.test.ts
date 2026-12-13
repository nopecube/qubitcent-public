import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ALGOS } from '../src/crypto/algos.ts';
import { createOpensslBackend } from '../src/crypto/openssl.ts';
import { CryptoBackendError } from '../src/crypto/types.ts';
import type { CryptoBackend } from '../src/crypto/types.ts';
import { QC_SUITE_1, QC_SUITE_T2, SuiteRegistry, registryForProfile } from '../src/crypto/suites.ts';
import type { SuiteKeys } from '../src/crypto/suites.ts';
import {
  consKeyOf,
  consSign,
  consVerify,
  suiteKeygen,
  suiteSign,
  suiteVerify,
} from '../src/crypto/suite-ops.ts';
import { ascii } from '../src/bytes.ts';
import { CTX } from '../src/constants.ts';

const real = createOpensslBackend();
let calls = 0;
const counting: CryptoBackend = {
  name: real.name,
  keygen: (a) => real.keygen(a),
  keyFromSecret: (a, sk) => real.keyFromSecret(a, sk),
  sign: (a, sk, m, c) => real.sign(a, sk, m, c),
  verify: (a, pk, m, c, s) => {
    calls++;
    return real.verify(a, pk, m, c, s);
  },
};

const msg = ascii('hello qubitcent');
let keys: SuiteKeys;
let sig: { sigA: Uint8Array; sigB: Uint8Array };
let cons: Uint8Array;

before(async () => {
  keys = await suiteKeygen(real, QC_SUITE_1);
  sig = await suiteSign(real, QC_SUITE_1, keys, msg, CTX.tx);
  cons = await consSign(real, keys, msg, CTX.cons);
});

const flip = (b: Uint8Array, i: number): Uint8Array => {
  const c = b.slice();
  c[i] ^= 1;
  return c;
};

test('suite constants match algorithm sizes', () => {
  for (const s of [QC_SUITE_1, QC_SUITE_T2]) {
    assert.equal(s.policyLen, 2 + ALGOS[s.algoA].pkLen + ALGOS[s.algoB].pkLen);
    assert.equal(s.sigPackageLen, 2 + ALGOS[s.algoA].sigLen + ALGOS[s.algoB].sigLen);
  }
  assert.deepEqual(
    [QC_SUITE_1.id, QC_SUITE_1.name, QC_SUITE_1.policyLen, QC_SUITE_1.sigPackageLen, QC_SUITE_1.verifyWeight],
    [0x0001, 'QC-SUITE-1', 2002, 19535, 200000n],
  );
  assert.deepEqual(
    [QC_SUITE_T2.id, QC_SUITE_T2.name, QC_SUITE_T2.policyLen, QC_SUITE_T2.sigPackageLen, QC_SUITE_T2.verifyWeight],
    [0xf002, 'QC-SUITE-T2', 2642, 20853, 220000n],
  );
});

test('dual signature verifies', async () => {
  assert.equal(keys.suiteId, 0x0001);
  assert.equal(sig.sigA.length, 3309);
  assert.equal(sig.sigB.length, 16224);
  assert.equal(
    await suiteVerify(real, QC_SUITE_1, keys.a.publicKey, keys.b.publicKey, msg, CTX.tx, sig.sigA, sig.sigB),
    'OK',
  );
});

test('tampered sigA fails as E_SIG_A and B is not checked', async () => {
  calls = 0;
  const r = await suiteVerify(counting, QC_SUITE_1, keys.a.publicKey, keys.b.publicKey, msg, CTX.tx, flip(sig.sigA, 10), sig.sigB);
  assert.equal(r, 'E_SIG_A');
  assert.equal(calls, 1);
});

test('tampered sigB fails as E_SIG_B', async () => {
  calls = 0;
  const r = await suiteVerify(counting, QC_SUITE_1, keys.a.publicKey, keys.b.publicKey, msg, CTX.tx, sig.sigA, flip(sig.sigB, 10));
  assert.equal(r, 'E_SIG_B');
  assert.equal(calls, 2);
});

test('signature under tx context fails under cons context', async () => {
  const r = await suiteVerify(real, QC_SUITE_1, keys.a.publicKey, keys.b.publicKey, msg, CTX.cons, sig.sigA, sig.sigB);
  assert.equal(r, 'E_SIG_A');
});

test('backend error in suiteVerify propagates as CryptoBackendError, not E_SIG_A', async () => {
  const boom = new Error('injected failure');
  for (const failAt of ['ml-dsa-65', 'slh-dsa-sha2-192s'] as const) {
    const failing: CryptoBackend = {
      ...real,
      verify: async (a, pk, m, c, s) => {
        if (a === failAt) throw new CryptoBackendError('openssl', a, boom);
        return real.verify(a, pk, m, c, s);
      },
    };
    await assert.rejects(
      suiteVerify(failing, QC_SUITE_1, keys.a.publicKey, keys.b.publicKey, msg, CTX.tx, sig.sigA, sig.sigB),
      (e: unknown) => e instanceof CryptoBackendError && e.algo === failAt && e.cause === boom,
    );
    await assert.rejects(consVerify(failing, consKeyOf(keys), msg, CTX.cons, cons), CryptoBackendError);
  }
});

test('registry status by height', () => {
  const reg = new SuiteRegistry([{ suite: QC_SUITE_1, activationHeight: 10n, deprecationHeight: 20n }]);
  assert.equal(reg.statusAt(0x0001, 9n), 'UNKNOWN');
  assert.equal(reg.statusAt(0x0001, 10n), 'ACTIVE');
  assert.equal(reg.statusAt(0x0001, 19n), 'ACTIVE');
  assert.equal(reg.statusAt(0x0001, 20n), 'DEPRECATED');
  assert.equal(reg.statusAt(0x1234, 10n), 'UNKNOWN');
  assert.equal(reg.get(0x0001), QC_SUITE_1);
  assert.equal(reg.get(0x1234), undefined);
  const open = new SuiteRegistry([{ suite: QC_SUITE_1, activationHeight: 1n }]);
  assert.equal(open.statusAt(0x0001, 10n ** 12n), 'ACTIVE');
});

test('registry rejects duplicate suite ids', () => {
  assert.throws(
    () =>
      new SuiteRegistry([
        { suite: QC_SUITE_1, activationHeight: 1n },
        { suite: QC_SUITE_1, activationHeight: 2n },
      ]),
    RangeError,
  );
});

test('registry profiles', () => {
  const test = registryForProfile('testnet');
  assert.equal(test.get(0xf002), undefined);
  assert.equal(test.statusAt(0x0001, 1n), 'ACTIVE');
  const dev = registryForProfile('devnet');
  assert.equal(dev.statusAt(0x0001, 1n), 'ACTIVE');
  assert.equal(dev.statusAt(0xf002, 1n), 'ACTIVE');
  assert.equal(dev.statusAt(0xf002, 0n), 'UNKNOWN');
});

test('cons key is 2000 bytes and cons signature 19533 bytes', async () => {
  const k = consKeyOf(keys);
  assert.equal(k.length, 2000);
  assert.deepEqual(k.slice(0, 1952), keys.a.publicKey);
  assert.deepEqual(k.slice(1952), keys.b.publicKey);
  assert.equal(cons.length, 19533);
  assert.equal(await consVerify(real, k, msg, CTX.cons, cons), true);
});

test('consVerify rejects bad input without throwing', async () => {
  const k = consKeyOf(keys);
  assert.equal(await consVerify(real, k.slice(1), msg, CTX.cons, cons), false);
  assert.equal(await consVerify(real, k, msg, CTX.cons, cons.slice(1)), false);
  assert.equal(await consVerify(real, k, msg, CTX.cons, flip(cons, 5)), false);
  assert.equal(await consVerify(real, k, msg, CTX.cons, flip(cons, 19000)), false);
  assert.equal(await consVerify(real, k, msg, CTX.tx, cons), false);
});

test('consVerify short-circuits on A', async () => {
  calls = 0;
  assert.equal(await consVerify(counting, consKeyOf(keys), msg, CTX.cons, flip(cons, 5)), false);
  assert.equal(calls, 1);
});

test('cons functions are defined for QC-SUITE-1 only', () => {
  const t2: SuiteKeys = { ...keys, suiteId: 0xf002 };
  assert.throws(() => consKeyOf(t2), RangeError);
});
