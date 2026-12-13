import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountIdOf, createNobleBackend, hex } from '@qubitcent/core';
import { getFixture } from '../../core/test/fixtures.ts';
import { backupFileA, backupFileB, encryptBackup, openEncryptedBackups, walletPolicy } from '../src/keys.ts';

test('saved encrypted parts must recover the current wallet on its pinned network', async () => {
  const { alice, bob } = await getFixture();
  const backend = createNobleBackend();
  const chainId = new Uint8Array(48).fill(9);
  const network = { chainIdHex: hex(chainId), hrp: 'tqc' as const };
  const accountId = accountIdOf(chainId, walletPolicy(alice));
  const meta = { accountId, chainId, networkName: 'fixture', hrp: network.hrp, policyEpoch: 0 };
  const password = 'test-only-password';
  const a = await encryptBackup(backupFileA(alice, meta), password);
  const b = await encryptBackup(backupFileB(alice, meta), password);
  const pair = { a, b, password };
  const active = { accountId, keys: alice };
  const opened = await openEncryptedBackups(pair, backend, network, active);
  assert.equal(hex(opened.accountId), hex(accountId));
  assert.deepEqual(walletPolicy(opened.keys), walletPolicy(alice));
  await assert.rejects(openEncryptedBackups({ ...pair, password: 'wrong' }, backend, network), /DECRYPT_FAILED/);
  await assert.rejects(openEncryptedBackups({ ...pair, b: a }, backend, network), /INVALID_FORMAT/);
  await assert.rejects(openEncryptedBackups(pair, backend, { ...network, chainIdHex: '00'.repeat(48) }), /OTHER_CHAIN/);
  await assert.rejects(openEncryptedBackups(pair, backend, { ...network, hrp: 'qc' }), /ADDRESS_MISMATCH/);
  await assert.rejects(openEncryptedBackups(pair, backend, network, { ...active, keys: bob }), /DIFFERENT_WALLET/);
  await assert.rejects(openEncryptedBackups(pair, backend, network, { ...active, accountId: accountId.slice().fill(3) }), /DIFFERENT_WALLET/);

  // The original address remains valid when an account rotates its two keys.
  const rotated = { ...meta, policyEpoch: 1 };
  const otherA = await encryptBackup(backupFileA(bob, rotated), password);
  const otherB = await encryptBackup(backupFileB(bob, rotated), password);
  await assert.rejects(openEncryptedBackups({ ...pair, b: otherB }, backend, network), /PARTS_MISMATCH/);
  const recovered = await openEncryptedBackups({ a: otherA, b: otherB, password }, backend, network);
  assert.equal(hex(recovered.accountId), hex(accountId));
  assert.deepEqual(walletPolicy(recovered.keys), walletPolicy(bob));
});
