import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { sign as cryptoSign } from 'node:crypto';
import { test } from 'node:test';
import { createOpensslBackend } from '../src/crypto/openssl.ts';
import type { Bytes } from '../src/bytes.ts';

interface NativeCall {
  id: number;
  message: Bytes;
  context: Bytes;
  done: (error: Error | null, signature?: Buffer) => void;
}

const secretKey = (algo: 'slh-dsa-sha2-192s' | 'ml-dsa-65'): Bytes => {
  const generate = generateKeyPairSync as unknown as (type: string) => { privateKey: KeyObject };
  const { privateKey } = generate(algo);
  const jwk = privateKey.export({ format: 'jwk' }) as Record<string, unknown>;
  return new Uint8Array(Buffer.from(jwk['priv'] as string, 'base64url'));
};

test('OpenSSL limits SLH native signatures fairly and releases the FIFO after a thrown signer error', async () => {
  const calls: NativeCall[] = [];
  const started: number[] = [];
  let activeSlh = 0;
  let maxActiveSlh = 0;
  const boom = new Error('injected SLH signer failure');
  const signImpl = ((
    _algorithm: unknown,
    data: Bytes,
    options: { context?: Bytes },
    callback: (error: Error | null, signature?: Buffer) => void,
  ) => {
    const id = data[0]!;
    started.push(id);
    if (id !== 99) {
      activeSlh++;
      maxActiveSlh = Math.max(maxActiveSlh, activeSlh);
    }
    if (id === 1) {
      activeSlh--;
      throw boom;
    }
    calls.push({ id, message: data, context: options.context!, done: callback });
  }) as unknown as typeof cryptoSign;
  const backend = createOpensslBackend({ signImpl });
  const slhSk = secretKey('slh-dsa-sha2-192s');
  const mlSk = secretKey('ml-dsa-65');
  const inputs = Array.from({ length: 5 }, (_, id) => ({ message: Uint8Array.of(id), context: Uint8Array.of(10 + id) }));
  const jobs = inputs.map(({ message, context }) => backend.sign('slh-dsa-sha2-192s', slhSk, message, context));
  const failure = assert.rejects(jobs[1]!, (error: unknown) => error === boom);

  // The native slot is released after the synchronous throw and the oldest waiting job starts next.
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [0, 1, 2, 3]);
  assert.equal(maxActiveSlh, 3);

  // Mutate queued caller buffers after submission. Delayed native jobs must see the admission snapshot.
  inputs[3]!.message[0] = 77;
  inputs[3]!.context[0] = 77;
  inputs[4]!.message[0] = 77;
  inputs[4]!.context[0] = 77;

  // ML-DSA does not wait behind a saturated SLH queue.
  const ml = backend.sign('ml-dsa-65', mlSk, Uint8Array.of(99), Uint8Array.of(109));
  assert.deepEqual(started, [0, 1, 2, 3, 99]);

  const finish = (id: number): void => {
    const at = calls.findIndex((call) => call.id === id);
    assert.notEqual(at, -1, `native call ${id} should be active`);
    const [call] = calls.splice(at, 1);
    if (id !== 99) activeSlh--;
    call!.done(null, Buffer.from([id]));
  };
  finish(0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [0, 1, 2, 3, 99, 4], 'next SLH job starts in FIFO order');
  const call3 = calls.find((call) => call.id === 3)!;
  assert.equal(call3.message[0], 3);
  assert.equal(call3.context[0], 13);
  const call4 = calls.find((call) => call.id === 4)!;
  assert.equal(call4.message[0], 4);
  assert.equal(call4.context[0], 14);
  finish(2);
  finish(3);
  finish(4);
  finish(99);
  await failure;
  const [sig0, sig2, sig3, sig4, sigMl] = await Promise.all([jobs[0]!, jobs[2]!, jobs[3]!, jobs[4]!, ml]);
  assert.deepEqual([sig0[0], sig2[0], sig3[0], sig4[0], sigMl[0]], [0, 2, 3, 4, 99]);
  assert.equal(activeSlh, 0);
});

test('eight OpenSSL backends sharing a worker pool retain SLH capacity for other native work', async () => {
  const started: number[] = [];
  const finish: Array<() => void> = [];
  const signImpl = ((_algorithm: unknown, message: Bytes, _options: unknown,
    callback: (error: Error | null, signature: Buffer) => void) => {
    const id = message[0]!;
    started.push(id);
    finish.push(() => callback(null, Buffer.from([id])));
  }) as unknown as typeof cryptoSign;
  const sk = secretKey('slh-dsa-sha2-192s');
  const jobs = Array.from({ length: 8 }, (_, id) =>
    createOpensslBackend({ signImpl }).sign('slh-dsa-sha2-192s', sk, Uint8Array.of(id), Uint8Array.of(1)));
  assert.deepEqual(started, [0, 1, 2]);
  for (let id = 0; id < jobs.length; id++) {
    finish[id]!();
    assert.deepEqual(await jobs[id], Uint8Array.of(id));
    assert.deepEqual(started, Array.from({ length: Math.min(id + 4, jobs.length) }, (_, i) => i));
  }
});
