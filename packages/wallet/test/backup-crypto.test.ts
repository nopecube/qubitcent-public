import test from 'node:test';
import assert from 'node:assert/strict';
import { backupPasswordLongEnough, decryptBackup, encryptBackup } from '../src/keys.ts';

const source = JSON.stringify({ kind: 'qubitcent-key-backup', version: 2, part: 'A', suiteId: 1, secretKeyHex: 'deadc0de' });
const password = 'fixture-only-password-2026';

// Written by the version 1 code (PBKDF2-SHA-256, 310,000 rounds) before the scrypt format.
const VERSION_1 = JSON.stringify({
  kind: 'qubitcent-encrypted-backup', version: 1, kdf: 'PBKDF2-SHA-256', iterations: 310000, cipher: 'AES-256-GCM',
  saltHex: '5dccafc17bce53eafc927d4cdcfa8b94', ivHex: '86a2af09d6e5c566405cedb9',
  ciphertextHex: '61b2c33642880f0e301bb3bc39d9a2ce9297c731a4a1eefe709127a21aad14f29de62fbb34bf5bfa9ceaf4715c26eac3a20b77aa544d499bec1d74117a277af7e66e12ba5f4e4f58613db87f6cc70cafd40b1e0072dcdb76c8590524a0608ab273a27aacc6c499c473e51b30',
});

test('encrypted backup does not contain secret text and decrypts only with its password', async () => {
  const encrypted = await encryptBackup(source, password);
  assert.equal(encrypted.includes('deadc0de'), false);
  assert.equal(await decryptBackup(encrypted, password), source);
  await assert.rejects(() => decryptBackup(encrypted, 'wrong-fixture-password'), /DECRYPT_FAILED/);
});

test('new backups use memory-hard scrypt with fixed parameters and fresh salts', async () => {
  const a = JSON.parse(await encryptBackup(source, password));
  const b = JSON.parse(await encryptBackup(source, password));
  assert.deepEqual({ ...a, saltHex: undefined, ivHex: undefined, ciphertextHex: undefined },
    { kind: 'qubitcent-encrypted-backup', version: 2, kdf: 'scrypt', N: 131072, r: 8, p: 1, cipher: 'AES-256-GCM', saltHex: undefined, ivHex: undefined, ciphertextHex: undefined });
  assert.notEqual(a.saltHex, b.saltHex);
  assert.notEqual(a.ivHex, b.ivHex);
});

test('version 1 backups written before the scrypt format still open', async () => {
  assert.equal(await decryptBackup(VERSION_1, password), source);
  await assert.rejects(() => decryptBackup(VERSION_1, 'wrong-fixture-password'), /DECRYPT_FAILED/);
});

test('a backup header cannot be rewritten to other parameters or another version', async () => {
  const file = JSON.parse(await encryptBackup(source, password));
  for (const change of [{ N: 2 ** 30 }, { N: 1024 }, { r: 1 }, { p: 2 }, { kdf: 'PBKDF2-SHA-256' }, { version: 3 }, { cipher: 'AES-128-GCM' }]) {
    await assert.rejects(() => decryptBackup(JSON.stringify({ ...file, ...change }), password), /INVALID_ENCRYPTED_BACKUP/, JSON.stringify(change));
  }
  // Relabelled as version 1, the same bytes fail authentication instead of decrypting.
  const relabelled = { kind: file.kind, version: 1, kdf: 'PBKDF2-SHA-256', iterations: 310000, cipher: file.cipher, saltHex: file.saltHex, ivHex: file.ivHex, ciphertextHex: file.ciphertextHex };
  await assert.rejects(() => decryptBackup(JSON.stringify(relabelled), password), /DECRYPT_FAILED/);
});

test('the password is compared after Unicode normalization', async () => {
  const composed = 'Şifre-çok-güçlü-é-2026';
  const decomposed = composed.normalize('NFD');
  assert.notEqual(composed, decomposed);
  const encrypted = await encryptBackup(source, composed);
  assert.equal(await decryptBackup(encrypted, decomposed), source);
});

test('backup encryption rejects short passwords', async () => {
  for (const short of ['short', 'é'.repeat(6).normalize('NFD'), 'é'.repeat(6), '🎨'.repeat(11)]) {
    assert.equal(backupPasswordLongEnough(short), false);
    await assert.rejects(() => encryptBackup(source, short), /PASSWORD_TOO_SHORT/);
  }
  assert.equal(backupPasswordLongEnough('é'.repeat(12).normalize('NFD')), true);
  assert.equal(backupPasswordLongEnough('🎨'.repeat(12)), true);
});

test('a v2 file saved with twelve UTF-16 units before NFC length checks still opens', async () => {
  const old = JSON.stringify({
    kind: 'qubitcent-encrypted-backup', version: 2, kdf: 'scrypt', N: 131072, r: 8, p: 1, cipher: 'AES-256-GCM',
    saltHex: '443296b34732af47460b65e413b427e7', ivHex: 'cb5f0d81c7fc8066a3a1d554',
    ciphertextHex: '3d531227c2a213dd5eba52bc185a9ffd77cb740c4ad5dfcd2e4c0405c66e751a19be6a89a7047eba7ea2620fc8973f51b29f798464c66ff93db59c68bc55202f62dec38c1bbcff4a339aee06144acb9ed0abd48aa6bce0cdcbcc07ff768f14cec0f441b7c232bb2838532a8d',
  });
  assert.equal(await decryptBackup(old, 'é'.repeat(6)), source);
});
