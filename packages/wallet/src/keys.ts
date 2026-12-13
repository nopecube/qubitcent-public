import { decodeAddress, encodeAddress, equal, hex, fromHex, policyHash, QC_SUITE_1, suiteKeygen } from '@qubitcent/core';
import type { Bytes, CryptoBackend, Suite, SuiteKeys } from '@qubitcent/core';

export interface BackupMeta { accountId: Bytes; chainId: Bytes; networkName: string; hrp: 'tqc' | 'qc'; policyEpoch: number; }
export interface KeyBackup {
  kind: 'qubitcent-key-backup'; version: 2; part: 'A' | 'B'; suiteId: number; algo: string;
  secretKeyHex: string; publicKeyHex: string; policyHashHex: string; policyEpoch: number;
  accountIdHex: string; address: string; chainIdHex: string; networkName: string; createdAt: string;
}
export type BackupWarning = 'OTHER_CHAIN' | 'POLICY_CHANGED' | 'ACCOUNT_NOT_FOUND';
export class BackupError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; this.name = 'BackupError'; }
}
export interface EncryptedBackup { kind: 'qubitcent-encrypted-backup'; version: 1; kdf: 'PBKDF2-SHA-256'; iterations: 310000; cipher: 'AES-256-GCM'; saltHex: string; ivHex: string; ciphertextHex: string; }

export const walletPolicy = (keys: SuiteKeys) => ({ suiteId: keys.suiteId, pkA: keys.a.publicKey, pkB: keys.b.publicKey });
export async function generateWalletKeys(backend: CryptoBackend, suite: Suite = QC_SUITE_1): Promise<SuiteKeys> {
  return suiteKeygen(backend, suite);
}

function backup(keys: SuiteKeys, part: 'A' | 'B', meta: BackupMeta): KeyBackup {
  const p = walletPolicy(keys);
  const key = part === 'A' ? keys.a : keys.b;
  const suite = [QC_SUITE_1].find((x) => x.id === keys.suiteId);
  if (!suite) throw new BackupError('UNKNOWN_SUITE');
  return {
    kind: 'qubitcent-key-backup', version: 2, part, suiteId: keys.suiteId,
    algo: part === 'A' ? suite.algoA : suite.algoB, secretKeyHex: hex(key.secretKey), publicKeyHex: hex(key.publicKey),
    policyHashHex: hex(policyHash(p)), policyEpoch: meta.policyEpoch, accountIdHex: hex(meta.accountId),
    address: encodeAddress(meta.hrp, meta.accountId), chainIdHex: hex(meta.chainId), networkName: meta.networkName,
    createdAt: new Date().toISOString(),
  };
}
export const backupFileA = (keys: SuiteKeys, meta: BackupMeta): string => JSON.stringify(backup(keys, 'A', meta), null, 2);
export const backupFileB = (keys: SuiteKeys, meta: BackupMeta): string => JSON.stringify(backup(keys, 'B', meta), null, 2);

const BACKUP_ITERATIONS = 310_000;
const subtleCrypto = (): SubtleCrypto => {
  if (globalThis.crypto?.subtle === undefined) throw new BackupError('WEB_CRYPTO_UNAVAILABLE');
  return globalThis.crypto.subtle;
};
const bytesToHex = (bytes: Uint8Array): string => hex(bytes);
const asBufferSource = (bytes: Uint8Array): ArrayBuffer => Uint8Array.from(bytes).buffer as ArrayBuffer;
const fromHexStrict = (s: string): Uint8Array => {
  if (!/^(?:[0-9a-f]{2})+$/.test(s)) throw new BackupError('INVALID_ENCRYPTED_BACKUP');
  return fromHex(s);
};

/** Encrypts one complete backup file with a password; salts and IVs are random and file-specific. */
export async function encryptBackup(backupJson: string, password: string): Promise<string> {
  if (password.length < 12) throw new BackupError('PASSWORD_TOO_SHORT');
  // Reject malformed/plain data before encrypting it.
  let raw: unknown;
  try { raw = JSON.parse(backupJson); } catch { throw new BackupError('INVALID_JSON'); }
  if (typeof raw !== 'object' || raw === null || (raw as { kind?: string }).kind !== 'qubitcent-key-backup') throw new BackupError('INVALID_FORMAT');
  const c = subtleCrypto();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16)); const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const material = await c.importKey('raw', asBufferSource(new TextEncoder().encode(password)), 'PBKDF2', false, ['deriveKey']);
  const key = await c.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: asBufferSource(salt), iterations: BACKUP_ITERATIONS }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ciphertext = await c.encrypt({ name: 'AES-GCM', iv: asBufferSource(iv) }, key, asBufferSource(new TextEncoder().encode(backupJson)));
  const data: EncryptedBackup = { kind: 'qubitcent-encrypted-backup', version: 1, kdf: 'PBKDF2-SHA-256', iterations: BACKUP_ITERATIONS, cipher: 'AES-256-GCM', saltHex: bytesToHex(salt), ivHex: bytesToHex(iv), ciphertextHex: bytesToHex(new Uint8Array(ciphertext)) };
  return JSON.stringify(data, null, 2);
}

/** Authenticates and decrypts a protected file; a wrong password never returns partial plaintext. */
export async function decryptBackup(encryptedJson: string, password: string): Promise<string> {
  let raw: unknown;
  try { raw = JSON.parse(encryptedJson); } catch { throw new BackupError('INVALID_JSON'); }
  if (typeof raw !== 'object' || raw === null) throw new BackupError('INVALID_ENCRYPTED_BACKUP');
  const data = raw as Partial<EncryptedBackup>;
  if (data.kind !== 'qubitcent-encrypted-backup' || data.version !== 1 || data.kdf !== 'PBKDF2-SHA-256' || data.cipher !== 'AES-256-GCM' || data.iterations !== BACKUP_ITERATIONS) throw new BackupError('INVALID_ENCRYPTED_BACKUP');
  const salt = fromHexStrict(data.saltHex ?? ''); const iv = fromHexStrict(data.ivHex ?? ''); const ciphertext = fromHexStrict(data.ciphertextHex ?? '');
  if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 17 || password.length === 0) throw new BackupError('INVALID_ENCRYPTED_BACKUP');
  try {
    const c = subtleCrypto();
    const material = await c.importKey('raw', asBufferSource(new TextEncoder().encode(password)), 'PBKDF2', false, ['deriveKey']);
    const key = await c.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: asBufferSource(salt), iterations: BACKUP_ITERATIONS }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const plain = await c.decrypt({ name: 'AES-GCM', iv: asBufferSource(iv) }, key, asBufferSource(ciphertext));
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch { throw new BackupError('DECRYPT_FAILED'); }
}

function readBackup(input: string | KeyBackup, part: 'A' | 'B'): KeyBackup {
  let value: unknown = input;
  if (typeof input === 'string') { try { value = JSON.parse(input); } catch { throw new BackupError('INVALID_JSON'); } }
  if (typeof value !== 'object' || value === null) throw new BackupError('INVALID_FORMAT');
  const v = value as Partial<KeyBackup>;
  if (v.kind !== 'qubitcent-key-backup' || v.version !== 2 || v.part !== part || !Number.isInteger(v.suiteId) || !Number.isInteger(v.policyEpoch)) throw new BackupError('INVALID_FORMAT');
  for (const field of ['secretKeyHex','publicKeyHex','policyHashHex','accountIdHex','chainIdHex'] as const) if (typeof v[field] !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(v[field]!)) throw new BackupError('INVALID_FORMAT');
  if (typeof v.address !== 'string' || typeof v.networkName !== 'string' || typeof v.algo !== 'string') throw new BackupError('INVALID_FORMAT');
  return v as KeyBackup;
}

export async function restoreWallet(
  aInput: string | KeyBackup, bInput: string | KeyBackup, backend: CryptoBackend,
  chain?: { chainIdHex: string; account(id: Bytes): Promise<{ policyHashHex: string | null } | null> },
): Promise<{ keys: SuiteKeys; accountId: Bytes; address: string; warnings: BackupWarning[] }> {
  const a = readBackup(aInput, 'A'); const b = readBackup(bInput, 'B');
  if (a.suiteId !== b.suiteId || a.accountIdHex !== b.accountIdHex || a.chainIdHex !== b.chainIdHex || a.policyHashHex !== b.policyHashHex || a.address !== b.address || a.policyEpoch !== b.policyEpoch) throw new BackupError('PARTS_MISMATCH');
  const suite = a.suiteId === QC_SUITE_1.id ? QC_SUITE_1 : undefined;
  if (!suite || a.algo !== suite.algoA || b.algo !== suite.algoB) throw new BackupError('UNKNOWN_SUITE');
  const secretA = fromHex(a.secretKeyHex); const secretB = fromHex(b.secretKeyHex);
  const [keyA, keyB] = await Promise.all([backend.keyFromSecret(suite.algoA, secretA), backend.keyFromSecret(suite.algoB, secretB)]);
  if (hex(keyA.publicKey) !== a.publicKeyHex || hex(keyB.publicKey) !== b.publicKeyHex) throw new BackupError('PUBLIC_KEY_MISMATCH');
  const keys: SuiteKeys = { suiteId: suite.id, a: keyA, b: keyB };
  const accountId = fromHex(a.accountIdHex); const warnings: BackupWarning[] = [];
  const derivedPolicyHash = hex(policyHash(walletPolicy(keys)));
  if (derivedPolicyHash !== a.policyHashHex) throw new BackupError('POLICY_MISMATCH');
  try {
    const [hrp, addressId] = (() => { const cut = a.address.lastIndexOf('1'); return [a.address.slice(0, cut), decodeAddress(a.address)] as const; })();
    if ((hrp !== 'qc' && hrp !== 'tqc') || !equal(addressId, accountId)) throw new BackupError('ADDRESS_MISMATCH');
  } catch (error) { if (error instanceof BackupError) throw error; throw new BackupError('ADDRESS_MISMATCH'); }
  if (chain) {
    if (chain.chainIdHex !== a.chainIdHex) warnings.push('OTHER_CHAIN');
    else {
      const account = await chain.account(accountId);
      if (!account) warnings.push('ACCOUNT_NOT_FOUND');
      else if (account.policyHashHex !== null && account.policyHashHex !== a.policyHashHex) warnings.push('POLICY_CHANGED');
    }
  }
  // Account identity survives key rotation and therefore is deliberately not recomputed from current keys.
  return { keys, accountId, address: a.address, warnings };
}

/** Reopen both saved files against the pinned network and, when exporting, the active wallet. */
export async function openEncryptedBackups(
  files: { a: string; b: string; password: string },
  backend: CryptoBackend,
  network: { chainIdHex: string; hrp: 'qc' | 'tqc' },
  active?: { accountId: Bytes; keys: SuiteKeys },
) {
  const [a, b] = await Promise.all([
    decryptBackup(files.a, files.password).then((text) => readBackup(text, 'A')),
    decryptBackup(files.b, files.password).then((text) => readBackup(text, 'B')),
  ]);
  if (a.chainIdHex !== network.chainIdHex || b.chainIdHex !== network.chainIdHex) throw new BackupError('OTHER_CHAIN');
  const restored = await restoreWallet(a, b, backend);
  if (restored.address !== encodeAddress(network.hrp, restored.accountId)) throw new BackupError('ADDRESS_MISMATCH');
  // An account can retain its address across a rotation. Its old backups must not unlock the new keys.
  if (active && (!equal(active.accountId, restored.accountId) ||
      !equal(active.keys.a.secretKey, restored.keys.a.secretKey) ||
      !equal(active.keys.b.secretKey, restored.keys.b.secretKey))) {
    throw new BackupError('DIFFERENT_WALLET');
  }
  return restored;
}
