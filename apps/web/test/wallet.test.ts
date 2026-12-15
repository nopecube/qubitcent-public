import assert from 'node:assert/strict';
import test from 'node:test';
import { accountIdOf, encodeAddress, hex, LightClientError, policyHash, U64_MAX } from '@qubitcent/core';
import type { SuiteKeys } from '@qubitcent/core';
import { walletPolicy } from '@qubitcent/wallet';
import { allowTestWallet, backupFileName, checkSettings, clearSecrets, matchesPolicy, nextPaymentHeight, paymentExpiry, ProofGuard, walletFetch } from '../src/lib/wallet-session.ts';
import { signInWorker } from '../src/lib/sign-in-worker.ts';

const sample = {
  rpc: 'http://localhost:26657', witness: 'http://127.0.0.1:26667',
  name: 'Test network', hrp: 'tqc' as const, rootHeight: '1', rootHashHex: '', chainIdHex: '2a'.repeat(48),
};

test('wallet network form rejects aliases, insecure origins, noncanonical heights and missing qc checkpoints', () => {
  assert.doesNotThrow(() => checkSettings(sample));
  assert.throws(() => checkSettings({ ...sample, witness: 'http://127.0.0.1:26657/proxy' }), /distinct/);
  assert.throws(() => checkSettings({ ...sample, rpc: 'http://node.example' }), /HTTPS/);
  assert.throws(() => checkSettings({ ...sample, witness: 'https://user@witness.example' }), /credentials/);
  for (const rootHeight of ['0', '01', '-2', '18446744073709551616']) {
    assert.throws(() => checkSettings({ ...sample, rootHeight }), /height/);
  }
  assert.throws(() => checkSettings({ ...sample, hrp: 'qc' }), /checkpoint hash/);
  assert.doesNotThrow(() => checkSettings({ ...sample, hrp: 'qc', rootHashHex: '22'.repeat(32) }));
});

test('payment expiry respects the pinned window, signed successor and last encodable height', () => {
  assert.equal(paymentExpiry(12n, 14_400n), 112n);
  assert.equal(nextPaymentHeight(12n), 14n);
  assert.equal(paymentExpiry(12n, 3n), 17n);
  const last = paymentExpiry(12n, 0n);
  assert.equal(last, nextPaymentHeight(12n));
  assert.ok(nextPaymentHeight(13n) > last);
  assert.equal(paymentExpiry(U64_MAX - 2n, 3n), U64_MAX);
  assert.throws(() => paymentExpiry(U64_MAX - 1n, 3n), /expired/);
});

test('wallet signing requires both a test profile and a writable primary', () => {
  for (const networkProfile of ['testnet', 'devnet'] as const) {
    const testnet = { networkProfile, addressHrp: 'tqc' as const };
    assert.equal(allowTestWallet(testnet, {}), true);
    assert.equal(allowTestWallet(testnet, { rpcMode: 'full' }), true);
    assert.equal(allowTestWallet(testnet, { rpcMode: 'observer' }), false);
    assert.equal(allowTestWallet(testnet, { rpcMode: 'unknown' }), false);
    assert.equal(allowTestWallet({ ...testnet, addressHrp: 'qc' }, {}), false);
  }
  assert.equal(allowTestWallet({ networkProfile: 'mainnet', addressHrp: 'qc' }, { rpcMode: 'full' }), false);
  assert.equal(allowTestWallet({ networkProfile: 'mainnet', addressHrp: 'tqc' }, {}), false);
});

test('a missing signed successor can arrive without reloading a proof or replaying a POST', async () => {
  const session = new AbortController();
  let calls = 0;
  const get = walletFetch(session.signal, async (_input, options) => {
    assert.equal(options?.credentials, 'omit');
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.cache, 'no-store');
    assert.equal(options?.referrerPolicy, 'no-referrer');
    return new Response(null, { status: ++calls === 3 ? 200 : 404 });
  }, 1);
  assert.equal((await get(sample.rpc + '/proxy/light/5')).status, 200);
  assert.equal(calls, 3);
  for (const [url, method] of [['/light/5', 'POST'], ['/tx', 'POST'], ['/tx/id', 'GET'], ['/light/latest', 'GET']]) {
    const before: number = calls;
    assert.equal((await get(sample.rpc + url, { method })).status, 404);
    assert.equal(calls, before + 1);
  }
  calls = 20;
  assert.equal((await get(sample.rpc + '/light/5')).status, 404);
  assert.equal(calls, 31);
});

test('wallet checks interrupt a missing-header wait on lock or upstream timeout', async () => {
  for (const target of ['session', 'upstream'] as const) {
    const session = new AbortController();
    const upstream = new AbortController();
    let calls = 0;
    const get = walletFetch(session.signal, async () => {
      calls++;
      setTimeout(() => ({ session, upstream })[target].abort(), 1);
      return new Response(null, { status: 404 });
    });
    await assert.rejects(get(sample.rpc + '/light/5', { signal: upstream.signal }), { name: 'AbortError' });
    assert.equal(calls, 1);
  }
});

test('wallet remembers conflicts across independent light clients, rejects rollback, and accepts historical receipts', async () => {
  const session = new ProofGuard();
  const at = (height: bigint) => async () => ({ height });
  await session.check('account', at(12n), 'failed');
  await session.check('receipt', at(4n), 'failed');
  await assert.rejects(session.check('account', at(11n), 'failed'), /older/);
  await session.check('receipt', at(13n), 'failed');
  await assert.rejects(session.check('account', at(12n), 'failed'), /older/);
  await assert.rejects(session.check('account', async () => { throw new LightClientError('NO_WITNESS_RESPONSE'); }, 'noProof'), /missing/);
  assert.equal(session.halted, false);
  await assert.rejects(session.check('account', async () => { throw new LightClientError('CONFLICT'); }, 'failed'), /conflicting/i);
  assert.equal(session.halted, true);
  let checked = false;
  await assert.rejects(session.check('receipt', async () => { checked = true; return { height: 14n }; }, 'failed'), /conflicting/i);
  assert.equal(checked, false);
});

function testKeys(seed: number): SuiteKeys {
  return { suiteId: 1,
    a: { publicKey: new Uint8Array(1952).fill(seed), secretKey: new Uint8Array([seed]) },
    b: { publicKey: new Uint8Array(48).fill(seed), secretKey: new Uint8Array([seed]) } };
}

test('an unrevealed account requires the original policy and a rotated account requires the current one', () => {
  const chainId = new Uint8Array(48).fill(5);
  const keys = testKeys(7);
  const rotated = testKeys(8);
  const id = accountIdOf(chainId, walletPolicy(keys));
  const account = { id, balance: 1n, sequence: 0n, policy: null, policyEpoch: 0, createdHeight: 1n };
  assert.equal(matchesPolicy(account, hex(chainId), id, keys), true);
  assert.equal(matchesPolicy(account, hex(chainId), id, rotated), false);
  const changed = { ...account, policyEpoch: 1, policy: walletPolicy(rotated) };
  assert.equal(matchesPolicy(changed, hex(chainId), id, keys), false);
  assert.equal(matchesPolicy(changed, hex(chainId), id, rotated), true);
});

test('locking a wallet stops its worker and clears both in-memory secret buffers', async () => {
  let terminated = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  class FakeWorker {
    postMessage() {}
    terminate() { terminated++; }
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: FakeWorker });
  try {
    const keys = testKeys(7);
    const session = new AbortController();
    const signed = signInWorker(keys, new Uint8Array([1]), null, session.signal);
    session.abort();
    clearSecrets(keys);
    await assert.rejects(signed, { name: 'AbortError' });
    assert.equal(terminated, 1);
    assert.equal(keys.a.secretKey[0], 0);
    assert.equal(keys.b.secretKey[0], 0);
    assert.equal(keys.a.publicKey[0], 7);
    await assert.rejects(signInWorker(keys, new Uint8Array([1]), null, session.signal), { name: 'AbortError' });
    assert.equal(terminated, 1);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Worker', original);
    else Reflect.deleteProperty(globalThis, 'Worker');
  }
});

test('backup files use a short address and public policy hint that changes after rotation', () => {
  const testnet = encodeAddress('tqc', new Uint8Array(48).fill(7));
  const main = encodeAddress('qc', new Uint8Array(48).fill(9));
  const keys = testKeys(7);
  const hint = hex(policyHash(walletPolicy(keys))).slice(0, 8);
  const name = backupFileName(testnet, 'A', keys);
  assert.equal(name, 'qubitcent-backup-' + testnet.slice(0, 12) + '-' + hint + '-A.encrypted.json');
  assert.equal(backupFileName(main, 'B', keys), 'qubitcent-backup-' + main.slice(0, 11) + '-' + hint + '-B.encrypted.json');
  assert.notEqual(name, backupFileName(encodeAddress('tqc', new Uint8Array(48).fill(8)), 'A', keys));
  assert.notEqual(name, backupFileName(testnet, 'A', testKeys(8)));
  clearSecrets(keys);
  assert.equal(name, backupFileName(testnet, 'A', keys));
  for (const bad of ['', 'nodigits', '1abc', 'tqc1../../x', 'TQC1ABC']) assert.throws(() => backupFileName(bad, 'A', keys), RangeError, bad);
});
