// Checks that pinning a network refuses bad input and hostile responses before any proof work.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { pinWalletNetwork, verifyWalletReceipt } from '../src/finality.ts';

const backend = createOpensslBackend();
const base = {
  primary: 'http://127.0.0.1:26657', witness: 'http://127.0.0.1:26667',
  chainIdHex: 'ab'.repeat(48), rootHeight: 1n, backend,
};
const never: typeof fetch = async () => assert.fail('no request expected');

test('wallet pin: two distinct origins, a canonical chain ID and a u64 root height are required', async () => {
  await assert.rejects(pinWalletNetwork({ ...base, witness: 'http://localhost:26657', fetchImpl: never }), /distinct RPC origins/);
  for (const chainIdHex of ['', 'AB'.repeat(48), 'ab'.repeat(47), 'ab'.repeat(49), 'zz'.repeat(48)]) {
    await assert.rejects(pinWalletNetwork({ ...base, chainIdHex, fetchImpl: never }), /Invalid chain ID or root height/, chainIdHex);
  }
  for (const rootHeight of [0n, -1n, 2n ** 64n]) {
    await assert.rejects(pinWalletNetwork({ ...base, rootHeight, fetchImpl: never }), /Invalid chain ID or root height/, String(rootHeight));
  }
  await assert.rejects(pinWalletNetwork({ ...base, primary: 'http://example.org', fetchImpl: never }), /HTTPS or loopback/);
});

test('wallet pin: unavailable, oversized and malformed genesis responses are refused', async () => {
  for (const status of [404, 500]) {
    await assert.rejects(pinWalletNetwork({ ...base, fetchImpl: async () => new Response('{}', { status }) }),
      new RegExp(`Receipt data unavailable: /genesis \\(${status}\\)`));
  }
  // A response that keeps streaming past the per-response limit is cut off.
  let pulled = 0;
  const endless: typeof fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
    },
  }));
  await assert.rejects(pinWalletNetwork({ ...base, fetchImpl: endless }), /exceeds verification byte budget/);
  assert.ok(pulled <= 2 * 18, 'reading stops shortly after the 16 MiB limit for each source');
  // Invalid UTF-8 is not decoded leniently.
  await assert.rejects(pinWalletNetwork({ ...base, fetchImpl: async () => new Response(new Uint8Array([0xff, 0xfe])) }), TypeError);
  await assert.rejects(pinWalletNetwork({ ...base, fetchImpl: async () => new Response('not json') }), SyntaxError);
});

test('wallet receipt: only a canonical 48-byte transaction ID is looked up', async () => {
  for (const txHashHex of ['', 'AB'.repeat(48), 'ab'.repeat(47), 'ab'.repeat(32), 'ab'.repeat(48) + '?']) {
    await assert.rejects(
      verifyWalletReceipt({ primary: base.primary, witness: base.witness, txHashHex, backend, fetchImpl: never } as never),
      /canonical 48-byte transaction ID/, txHashHex);
  }
});
