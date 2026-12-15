import { decodeAddress, encodeAddress, equal, hex, fromHex, policyHash, QC_SUITE_1, suiteKeygen } from '@qubitcent/core';
import type { AlgoId, Bytes, CryptoBackend, KeyPair, Suite, SuiteKeys } from '@qubitcent/core';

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
/** Version 1 (read only): PBKDF2-SHA-256 with 310,000 rounds. Files written before December 2026 still open. */
export interface EncryptedBackupV1 { kind: 'qubitcent-encrypted-backup'; version: 1; kdf: 'PBKDF2-SHA-256'; iterations: 310000; cipher: 'AES-256-GCM'; saltHex: string; ivHex: string; ciphertextHex: string; }
/** Version 2: memory-hard scrypt (N = 2^17, r = 8, p = 1, 128 MiB) over the NFC password; the header is AES-GCM additional data. */
export interface EncryptedBackupV2 { kind: 'qubitcent-encrypted-backup'; version: 2; kdf: 'scrypt'; N: 131072; r: 8; p: 1; cipher: 'AES-256-GCM'; saltHex: string; ivHex: string; ciphertextHex: string; }
export type EncryptedBackup = EncryptedBackupV1 | EncryptedBackupV2;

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

const V1_ITERATIONS = 310_000;
// OWASP's scrypt minimum. Fixed, so a crafted file cannot request an unbounded amount of memory.
const SCRYPT = { N: 131_072, r: 8, p: 1 } as const;
const V2_ASSOCIATED = new TextEncoder().encode('qubitcent-encrypted-backup/2 scrypt N=131072 r=8 p=1 AES-256-GCM');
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

async function v1Key(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const c = subtleCrypto();
  // Legacy backups require the original UTF-8 bytes, without normalization.
  const secret = new TextEncoder().encode(password);
  try {
    const material = await c.importKey('raw', secret, 'PBKDF2', false, ['deriveKey']);
    return c.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: asBufferSource(salt), iterations: V1_ITERATIONS }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  } finally {
    secret.fill(0);
  }
}

/** Only for writing new backups. Count Unicode code points after the same NFC conversion as scrypt. */
export function backupPasswordLongEnough(password: string): boolean {
  return Array.from(password.normalize('NFC')).length >= 12;
}

async function v2Key(password: string, salt: Uint8Array, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const c = subtleCrypto();
  // Loaded on first use, so pages that never touch a backup do not download it.
  const { scryptAsync } = await import('@noble/hashes/scrypt.js');
  const secret = new TextEncoder().encode(password.normalize('NFC'));
  let derived: Uint8Array<ArrayBuffer> | undefined;
  try {
    derived = await scryptAsync(secret, salt, { ...SCRYPT, dkLen: 32 });
    return await c.importKey('raw', derived, { name: 'AES-GCM' }, false, [usage]);
  } finally {
    secret.fill(0);
    derived?.fill(0);
  }
}

/** Encrypts one complete backup file with a password; salts and IVs are random and file-specific. */
export async function encryptBackup(backupJson: string, password: string): Promise<string> {
  if (!backupPasswordLongEnough(password)) throw new BackupError('PASSWORD_TOO_SHORT');
  // Reject malformed/plain data before encrypting it.
  let raw: unknown;
  try { raw = JSON.parse(backupJson); } catch { throw new BackupError('INVALID_JSON'); }
  if (typeof raw !== 'object' || raw === null || (raw as { kind?: string }).kind !== 'qubitcent-key-backup') throw new BackupError('INVALID_FORMAT');
  const c = subtleCrypto();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16)); const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await v2Key(password, salt, 'encrypt');
  const plain = new TextEncoder().encode(backupJson);
  let ciphertext: ArrayBuffer;
  try {
    ciphertext = await c.encrypt({ name: 'AES-GCM', iv, additionalData: V2_ASSOCIATED }, key, plain);
  } finally {
    plain.fill(0);
  }
  const data: EncryptedBackupV2 = { kind: 'qubitcent-encrypted-backup', version: 2, kdf: 'scrypt', ...SCRYPT, cipher: 'AES-256-GCM', saltHex: bytesToHex(salt), ivHex: bytesToHex(iv), ciphertextHex: bytesToHex(new Uint8Array(ciphertext)) };
  return JSON.stringify(data, null, 2);
}

/** Authenticates and decrypts a protected file (version 1 or 2); a wrong password never returns partial plaintext. */
export async function decryptBackup(encryptedJson: string, password: string): Promise<string> {
  let raw: unknown;
  try { raw = JSON.parse(encryptedJson); } catch { throw new BackupError('INVALID_JSON'); }
  if (typeof raw !== 'object' || raw === null) throw new BackupError('INVALID_ENCRYPTED_BACKUP');
  const data = raw as Record<string, unknown>;
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  const v1 = data.version === 1 && data.kdf === 'PBKDF2-SHA-256' && data.iterations === V1_ITERATIONS;
  const v2 = data.version === 2 && data.kdf === 'scrypt' && data.N === SCRYPT.N && data.r === SCRYPT.r && data.p === SCRYPT.p;
  if (data.kind !== 'qubitcent-encrypted-backup' || data.cipher !== 'AES-256-GCM' || !(v1 || v2)) throw new BackupError('INVALID_ENCRYPTED_BACKUP');
  const salt = fromHexStrict(text(data.saltHex)); const iv = fromHexStrict(text(data.ivHex)); const ciphertext = fromHexStrict(text(data.ciphertextHex));
  if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 17 || password.length === 0) throw new BackupError('INVALID_ENCRYPTED_BACKUP');
  try {
    const key = v2 ? await v2Key(password, salt, 'decrypt') : await v1Key(password, salt);
    const params: AesGcmParams = v2 ? { name: 'AES-GCM', iv: asBufferSource(iv), additionalData: asBufferSource(V2_ASSOCIATED) } : { name: 'AES-GCM', iv: asBufferSource(iv) };
    const plain = await subtleCrypto().decrypt(params, key, asBufferSource(ciphertext));
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(plain);
    } finally {
      new Uint8Array(plain).fill(0);
    }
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

async function restorePart(backend: CryptoBackend, algo: AlgoId, part: KeyBackup) {
  const input = fromHex(part.secretKeyHex);
  let pair: KeyPair | undefined;
  try {
    pair = await backend.keyFromSecret(algo, input);
    if (hex(pair.publicKey) !== part.publicKeyHex) {
      pair.secretKey.fill(0);
      throw new BackupError('PUBLIC_KEY_MISMATCH');
    }
    return pair;
  } finally {
    // Keep an in-place backend's returned key usable. Both built-in backends copy the input.
    if (input.buffer !== pair?.secretKey.buffer) input.fill(0);
  }
}

export async function restoreWallet(
  aInput: string | KeyBackup, bInput: string | KeyBackup, backend: CryptoBackend,
  chain?: { chainIdHex: string; account(id: Bytes): Promise<{ policyHashHex: string | null } | null> },
): Promise<{ keys: SuiteKeys; accountId: Bytes; address: string; policyEpoch: number; warnings: BackupWarning[] }> {
  const a = readBackup(aInput, 'A'); const b = readBackup(bInput, 'B');
  if (a.suiteId !== b.suiteId || a.accountIdHex !== b.accountIdHex || a.chainIdHex !== b.chainIdHex || a.policyHashHex !== b.policyHashHex || a.address !== b.address || a.policyEpoch !== b.policyEpoch) throw new BackupError('PARTS_MISMATCH');
  const suite = a.suiteId === QC_SUITE_1.id ? QC_SUITE_1 : undefined;
  if (!suite || a.algo !== suite.algoA || b.algo !== suite.algoB) throw new BackupError('UNKNOWN_SUITE');
  const accountId = fromHex(a.accountIdHex); const warnings: BackupWarning[] = [];
  try {
    const [hrp, addressId] = (() => { const cut = a.address.lastIndexOf('1'); return [a.address.slice(0, cut), decodeAddress(a.address)] as const; })();
    if ((hrp !== 'qc' && hrp !== 'tqc') || !equal(addressId, accountId)) throw new BackupError('ADDRESS_MISMATCH');
  } catch (error) { if (error instanceof BackupError) throw error; throw new BackupError('ADDRESS_MISMATCH'); }
  const keyA = await restorePart(backend, suite.algoA, a);
  let keyB: KeyPair | undefined;
  try {
    keyB = await restorePart(backend, suite.algoB, b);
    const keys: SuiteKeys = { suiteId: suite.id, a: keyA, b: keyB };
    if (hex(policyHash(walletPolicy(keys))) !== a.policyHashHex) throw new BackupError('POLICY_MISMATCH');
    if (chain) {
      if (chain.chainIdHex !== a.chainIdHex) warnings.push('OTHER_CHAIN');
      else {
        const account = await chain.account(accountId);
        if (!account) warnings.push('ACCOUNT_NOT_FOUND');
        else if (account.policyHashHex !== null && account.policyHashHex !== a.policyHashHex) warnings.push('POLICY_CHANGED');
      }
    }
    // Account identity survives key rotation. Preserve the export epoch alongside the restored keys.
    return { keys, accountId, address: a.address, policyEpoch: a.policyEpoch, warnings };
  } catch (error) {
    keyA.secretKey.fill(0);
    keyB?.secretKey.fill(0);
    throw error;
  }
}

/** Reopen both saved files against the pinned network and, when exporting, the active wallet. */
export async function openEncryptedBackups(
  files: { a: string; b: string; password: string },
  backend: CryptoBackend,
  network: { chainIdHex: string; hrp: 'qc' | 'tqc' },
  active?: { accountId: Bytes; keys: SuiteKeys },
) {
  // Each v2 derivation needs 128 MiB. Avoid running both at once, including after a failure.
  const a = readBackup(await decryptBackup(files.a, files.password), 'A');
  if (a.chainIdHex !== network.chainIdHex) throw new BackupError('OTHER_CHAIN');
  const b = readBackup(await decryptBackup(files.b, files.password), 'B');
  if (b.chainIdHex !== network.chainIdHex) throw new BackupError('OTHER_CHAIN');
  const restored = await restoreWallet(a, b, backend);
  try {
    if (restored.address !== encodeAddress(network.hrp, restored.accountId)) throw new BackupError('ADDRESS_MISMATCH');
    // An account can retain its address across a rotation. Its old backups must not unlock the new keys.
    if (active && (!equal(active.accountId, restored.accountId) ||
        !equal(active.keys.a.secretKey, restored.keys.a.secretKey) ||
        !equal(active.keys.b.secretKey, restored.keys.b.secretKey))) {
      throw new BackupError('DIFFERENT_WALLET');
    }
    return restored;
  } catch (error) {
    restored.keys.a.secretKey.fill(0);
    restored.keys.b.secretKey.fill(0);
    throw error;
  }
}
