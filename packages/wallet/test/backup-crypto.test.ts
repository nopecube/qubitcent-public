import test from 'node:test';
import assert from 'node:assert/strict';
import { decryptBackup, encryptBackup } from '../src/keys.ts';

const source = JSON.stringify({ kind: 'qubitcent-key-backup', version: 2, part: 'A', suiteId: 1, secretKeyHex: 'deadc0de' });

test('encrypted backup does not contain secret text and decrypts only with its password', async () => {
  const encrypted = await encryptBackup(source, 'fixture-only-password-2026');
  assert.equal(encrypted.includes('deadc0de'), false);
  assert.equal(await decryptBackup(encrypted, 'fixture-only-password-2026'), source);
  await assert.rejects(() => decryptBackup(encrypted, 'wrong-fixture-password'), /DECRYPT_FAILED/);
});

test('backup encryption rejects short passwords', async () => {
  await assert.rejects(() => encryptBackup(source, 'short'), /PASSWORD_TOO_SHORT/);
});
