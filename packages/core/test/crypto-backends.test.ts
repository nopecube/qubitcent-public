import assert from 'node:assert/strict';
import { generateKeyPairSync, verify as nativeVerify } from 'node:crypto';
import type { KeyObject, verify as cryptoVerify } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { ascii } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { CTX } from '../src/constants.ts';
import { ALGOS } from '../src/crypto/algos.ts';
import { createNobleBackend } from '../src/crypto/noble.ts';
import { DER_PREFIXES, createOpensslBackend } from '../src/crypto/openssl.ts';
import { CryptoBackendError } from '../src/crypto/types.ts';
import type { AlgoId, CryptoBackend, KeyPair } from '../src/crypto/types.ts';
import { CryptoBackendError as CoreCryptoBackendError } from '../src/index.ts';

const backends: CryptoBackend[] = [createOpensslBackend(), createNobleBackend()];
const algoIds = Object.keys(ALGOS) as AlgoId[];
const [openssl, noble] = backends as [CryptoBackend, CryptoBackend];
const other = (b: CryptoBackend): CryptoBackend => (b === openssl ? noble : openssl);

const msg = ascii('qubitcent signature test message');
const txCtx = ascii(CTX.tx);
const popCtx = ascii(CTX.pop);

interface Fixture {
  kp: KeyPair;
  sig: Bytes;
}
// One key pair and one signature per (algorithm, backend), shared by every assertion.
const fixtures = new Map<string, Promise<Fixture>>();
const fixture = (b: CryptoBackend, a: AlgoId): Promise<Fixture> => {
  const k = `${b.name}/${a}`;
  let f = fixtures.get(k);
  if (f === undefined) {
    f = (async () => {
      const kp = await b.keygen(a);
      return { kp, sig: await b.sign(a, kp.secretKey, msg, txCtx) };
    })();
    fixtures.set(k, f);
  }
  return f;
};

for (const a of algoIds) {
  for (const b of backends) {
    describe(`${a} on ${b.name}`, { timeout: 120_000 }, () => {
      let fx: Fixture;
      before(async () => {
        fx = await fixture(b, a);
      });

      test('sizes match FIPS 204/205', () => {
        assert.equal(fx.kp.publicKey.length, ALGOS[a].pkLen);
        assert.equal(fx.kp.secretKey.length, ALGOS[a].skLen);
        assert.equal(fx.sig.length, ALGOS[a].sigLen);
      });

      test('signature verifies on its own backend', async () => {
        assert.equal(await b.verify(a, fx.kp.publicKey, msg, txCtx, fx.sig), true);
      });

      test('signature verifies on the other backend', async () => {
        assert.equal(await other(b).verify(a, fx.kp.publicKey, msg, txCtx, fx.sig), true);
      });

      test('keyFromSecret round-trips on both backends', async () => {
        for (const x of backends) {
          const kp = await x.keyFromSecret(a, fx.kp.secretKey);
          assert.deepEqual(kp.publicKey, fx.kp.publicKey);
          assert.deepEqual(kp.secretKey, fx.kp.secretKey);
        }
      });

      test('ctx separates signatures', async () => {
        assert.equal(await b.verify(a, fx.kp.publicKey, msg, popCtx, fx.sig), false);
        assert.equal(await other(b).verify(a, fx.kp.publicKey, msg, popCtx, fx.sig), false);
      });

      test('a different message does not verify', async () => {
        assert.equal(await b.verify(a, fx.kp.publicKey, ascii('other'), txCtx, fx.sig), false);
      });

      test('verify returns false on truncated signature', async () => {
        assert.equal(await b.verify(a, fx.kp.publicKey, msg, txCtx, fx.sig.slice(0, -1)), false);
      });

      test('verify returns false (no throw) on a wrong-length public key', async () => {
        assert.equal(await b.verify(a, fx.kp.publicKey.slice(1), msg, txCtx, fx.sig), false);
        assert.equal(await b.verify(a, new Uint8Array(0), msg, txCtx, fx.sig), false);
      });

      test('verify returns false on a corrupted public key of the right length', async () => {
        const pk = fx.kp.publicKey.slice();
        pk[0] = (pk[0] as number) ^ 0xff;
        assert.equal(await b.verify(a, pk, msg, txCtx, fx.sig), false);
      });

      test('keyFromSecret and sign throw RangeError on a wrong-length secret', async () => {
        const bad = new Uint8Array(ALGOS[a].skLen - 1);
        await assert.rejects(b.keyFromSecret(a, bad), RangeError);
        await assert.rejects(b.sign(a, bad, msg, txCtx), RangeError);
      });
    });
  }
}

test('same secret gives same public key on both backends', async () => {
  for (const a of algoIds) {
    const { kp } = await fixture(openssl, a);
    assert.deepEqual((await noble.keyFromSecret(a, kp.secretKey)).publicKey, kp.publicKey);
    const n = (await fixture(noble, a)).kp;
    assert.deepEqual((await openssl.keyFromSecret(a, n.secretKey)).publicKey, n.publicKey);
  }
});

// Seeded PRNG (mulberry32): the seed is printed so a failing run can be reproduced.
const seedFromEnv = process.env['QC_TEST_SEED'];
const seed = seedFromEnv === undefined ? (Date.now() ^ (process.pid << 8)) >>> 0 : Number(seedFromEnv) >>> 0;
console.log(`crypto-backends test seed: ${seed} (set QC_TEST_SEED to reproduce)`);
const rng = (() => {
  let s = seed;
  return (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
})();
const randomBytes = (n: number): Bytes => Uint8Array.from({ length: n }, () => Math.floor(rng() * 256));

test('openssl and noble agree on 1,000 mutated signatures', { timeout: 300_000 }, async () => {
  // ML-DSA-65: 1000 copies, SLH-DSA-SHA2-192s: 200 copies, each with exactly one byte changed.
  for (const [a, count] of [
    ['ml-dsa-65', 1000],
    ['slh-dsa-sha2-192s', 200],
  ] as const) {
    const { kp, sig } = await fixture(openssl, a);
    for (let i = 0; i < count; i++) {
      const bad = sig.slice();
      const pos = Math.floor(rng() * bad.length);
      bad[pos] = (bad[pos] as number) ^ (1 + Math.floor(rng() * 255));
      for (const b of backends) {
        assert.equal(await b.verify(a, kp.publicKey, msg, txCtx, bad), false, `${a} on ${b.name}, mutation ${i} at byte ${pos}`);
      }
    }
  }
});

test('random public keys of the right length verify false on both backends', async () => {
  for (const a of ['ml-dsa-65', 'slh-dsa-sha2-192s'] as const) {
    const { sig } = await fixture(openssl, a);
    for (let i = 0; i < 20; i++) {
      const pk = randomBytes(ALGOS[a].pkLen);
      for (const b of backends) {
        assert.equal(await b.verify(a, pk, msg, txCtx, sig), false, `${a} on ${b.name}, random key ${i}`);
      }
    }
  }
});

test('a backend failure after the length checks throws CryptoBackendError', async () => {
  const a = 'ml-dsa-65';
  const { kp, sig } = await fixture(openssl, a);
  const boom = new Error('injected failure');
  const failures: Array<[string, CryptoBackend]> = [
    ['noble verifyImpl throws', createNobleBackend({ verifyImpl: () => { throw boom; } })],
    ['openssl verifyImpl throws', createOpensslBackend({ verifyImpl: (() => { throw boom; }) as unknown as typeof cryptoVerify })],
    [
      'openssl verifyImpl calls back with err',
      createOpensslBackend({
        verifyImpl: ((_alg: unknown, _data: unknown, _key: unknown, _sig: unknown, cb: (e: Error | null, ok?: boolean) => void) =>
          cb(boom)) as unknown as typeof cryptoVerify,
      }),
    ],
  ];
  for (const [label, b] of failures) {
    await assert.rejects(b.verify(a, kp.publicKey, msg, txCtx, sig), (e: unknown) => {
      assert.ok(e instanceof CryptoBackendError, label);
      assert.equal(e.name, 'CryptoBackendError');
      assert.equal(e.backend, b.name, label);
      assert.equal(e.algo, a, label);
      assert.equal(e.cause, boom, label);
      return true;
    });
    // The length checks run first: the failing verifier is never reached.
    assert.equal(await b.verify(a, kp.publicKey.slice(1), msg, txCtx, sig), false, label);
    assert.equal(await b.verify(a, kp.publicKey, msg, txCtx, sig.slice(1)), false, label);
  }
  // CryptoBackendError is importable from the package entry point.
  assert.equal(CoreCryptoBackendError, CryptoBackendError);
});

test('OpenSSL shares exactly 32 simultaneous identical native verifications and forgets completion', async () => {
  const a = 'ml-dsa-65';
  const { kp, sig } = await fixture(openssl, a);
  let calls = 0;
  const verifyImpl = ((...args: Parameters<typeof nativeVerify>) => {
    calls++;
    nativeVerify(...args);
  }) as typeof cryptoVerify;
  const backend = createOpensslBackend({ verifyImpl });
  const requests = Array.from({ length: 32 }, () => backend.verify(a, kp.publicKey, msg, txCtx, sig));
  assert.equal(calls, 1, 'the 32 validators share one in-flight native call');
  assert.deepEqual(await Promise.all(requests), Array.from({ length: 32 }, () => true));

  const afterCompletion = backend.verify(a, kp.publicKey, msg, txCtx, sig);
  assert.equal(calls, 2, 'a completed result is never cached');
  assert.equal(await afterCompletion, true);

  const invalid = sig.slice();
  invalid[0] = invalid[0]! ^ 1;
  const firstFailure = backend.verify(a, kp.publicKey, msg, txCtx, invalid);
  assert.equal(calls, 3);
  assert.equal(await firstFailure, false);
  const secondFailure = backend.verify(a, kp.publicKey, msg, txCtx, invalid);
  assert.equal(calls, 4, 'a completed false result is also never cached');
  assert.equal(await secondFailure, false);
});

test('OpenSSL coalescing requires exact key, message, context and signature bytes', async () => {
  const a = 'ml-dsa-65';
  const { kp, sig } = await fixture(openssl, a);
  const callbacks: ((error: Error | null, verified?: boolean) => void)[] = [];
  let calls = 0;
  const verifyImpl = ((_alg: unknown, _data: unknown, _key: unknown, _signature: unknown, cb: (error: Error | null, verified?: boolean) => void) => {
    calls++;
    callbacks.push(cb);
  }) as unknown as typeof cryptoVerify;
  const backend = createOpensslBackend({ verifyImpl });
  const otherKey = kp.publicKey.slice();
  otherKey[0] = otherKey[0]! ^ 0xff;
  const otherMessage = ascii('other input');
  const otherContext = ascii('other context');
  const otherSignature = sig.slice();
  otherSignature[0] = otherSignature[0]! ^ 1;
  const requests = [
    backend.verify(a, kp.publicKey, msg, txCtx, sig),
    backend.verify(a, otherKey, msg, txCtx, sig),
    backend.verify(a, kp.publicKey, otherMessage, txCtx, sig),
    backend.verify(a, kp.publicKey, msg, otherContext, sig),
    backend.verify(a, kp.publicKey, msg, txCtx, otherSignature),
  ];
  assert.equal(calls, 5, 'each changed key, input, context or signature starts an independent call');
  for (const cb of callbacks) cb(null, true);
  assert.deepEqual(await Promise.all(requests), Array.from({ length: 5 }, () => true));
});

test('OpenSSL bounds distinct in-flight jobs while still sharing known jobs at capacity', async () => {
  const a = 'ml-dsa-65';
  const { kp, sig } = await fixture(openssl, a);
  const callbacks: ((error: Error | null, verified?: boolean) => void)[] = [];
  let calls = 0;
  const verifyImpl = ((_alg: unknown, _data: unknown, _key: unknown, _signature: unknown, cb: (error: Error | null, verified?: boolean) => void) => {
    calls++;
    callbacks.push(cb);
  }) as unknown as typeof cryptoVerify;
  const backend = createOpensslBackend({ verifyImpl });
  const requests = Array.from({ length: 65 }, (_, index) => backend.verify(a, kp.publicKey, ascii(`distinct-${index}`), txCtx, sig));
  assert.equal(calls, 65, 'a distinct verification beyond the in-flight count bound runs independently');
  const duplicate = backend.verify(a, kp.publicKey, ascii('distinct-0'), txCtx, sig);
  assert.equal(calls, 65, 'an existing exact job is still shared while the map is at capacity');
  for (const cb of callbacks) cb(null, true);
  assert.deepEqual(await Promise.all([...requests, duplicate]), Array.from({ length: 66 }, () => true));
});

test('OpenSSL captures mutable caller buffers before native verification starts', async () => {
  const a = 'ml-dsa-65';
  const { kp, sig } = await fixture(openssl, a);
  let callback: ((error: Error | null, verified?: boolean) => void) | undefined;
  let nativeData: Uint8Array | undefined;
  let nativeContext: Uint8Array | undefined;
  let nativeSignature: Uint8Array | undefined;
  let nativeKey: KeyObject | undefined;
  const verifyImpl = ((_alg: unknown, data: unknown, options: { key: KeyObject; context: Uint8Array }, signature: Uint8Array,
    cb: (error: Error | null, verified?: boolean) => void) => {
    nativeData = data as Uint8Array;
    nativeContext = options.context;
    nativeSignature = signature;
    nativeKey = options.key;
    callback = cb;
  }) as unknown as typeof cryptoVerify;
  const backend = createOpensslBackend({ verifyImpl });
  const publicKey = kp.publicKey.slice();
  const message = msg.slice();
  const context = txCtx.slice();
  const signature = sig.slice();
  const originalKey = publicKey.slice();
  const originalMessage = message.slice();
  const originalContext = context.slice();
  const originalSignature = signature.slice();
  const pending = backend.verify(a, publicKey, message, context, signature);
  publicKey.fill(0);
  message.fill(0);
  context.fill(0);
  signature.fill(0);

  assert.deepEqual(nativeData, originalMessage);
  assert.deepEqual(nativeContext, originalContext);
  assert.deepEqual(nativeSignature, originalSignature);
  assert.ok(nativeKey);
  assert.deepEqual(
    new Uint8Array(nativeKey!.export({ format: 'der', type: 'spki' })),
    new Uint8Array(Buffer.concat([DER_PREFIXES[a].spki, originalKey])),
  );
  callback!(null, true);
  assert.equal(await pending, true);
});

test('a failed shared OpenSSL verification rejects every waiter and permits retry', async () => {
  const a = 'ml-dsa-65';
  const { kp, sig } = await fixture(openssl, a);
  const callbacks: ((error: Error | null, verified?: boolean) => void)[] = [];
  let calls = 0;
  const verifyImpl = ((_alg: unknown, _data: unknown, _key: unknown, _signature: unknown, cb: (error: Error | null, verified?: boolean) => void) => {
    calls++;
    callbacks.push(cb);
  }) as unknown as typeof cryptoVerify;
  const backend = createOpensslBackend({ verifyImpl });
  const requests = Array.from({ length: 32 }, () => backend.verify(a, kp.publicKey, msg, txCtx, sig));
  assert.equal(calls, 1, 'a hung native verify remains a single bounded in-flight job');
  const failure = new Error('injected delayed native failure');
  callbacks[0]!(failure);
  const results = await Promise.allSettled(requests);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 32);
  for (const result of results) {
    assert.equal(result.status, 'rejected');
    if (result.status === 'rejected') {
      assert.ok(result.reason instanceof CryptoBackendError);
      assert.equal(result.reason.cause, failure);
    }
  }

  const retry = backend.verify(a, kp.publicKey, msg, txCtx, sig);
  assert.equal(calls, 2, 'the failure was removed rather than cached');
  callbacks[1]!(null, true);
  assert.equal(await retry, true);
});

test('DER prefixes match those of freshly generated OpenSSL keys', () => {
  for (const a of ['slh-dsa-sha2-192s', 'slh-dsa-sha2-192f'] as const) {
    const { publicKey, privateKey } = generateKeyPairSync(a);
    const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
    const spki = publicKey.export({ format: 'der', type: 'spki' });
    assert.equal(pkcs8.length, DER_PREFIXES[a].pkcs8.length + ALGOS[a].skLen);
    assert.deepEqual(new Uint8Array(pkcs8.subarray(0, DER_PREFIXES[a].pkcs8.length)), DER_PREFIXES[a].pkcs8);
    assert.equal(spki.length, DER_PREFIXES[a].spki.length + ALGOS[a].pkLen);
    assert.deepEqual(new Uint8Array(spki.subarray(0, DER_PREFIXES[a].spki.length)), DER_PREFIXES[a].spki);
  }
  for (const a of ['ml-dsa-65', 'ml-dsa-87'] as const) {
    const { publicKey } = generateKeyPairSync(a);
    const spki = publicKey.export({ format: 'der', type: 'spki' });
    assert.equal(spki.length, DER_PREFIXES[a].spki.length + ALGOS[a].pkLen);
    assert.deepEqual(new Uint8Array(spki.subarray(0, DER_PREFIXES[a].spki.length)), DER_PREFIXES[a].spki);
  }
});
