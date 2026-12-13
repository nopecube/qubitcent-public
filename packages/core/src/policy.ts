import { ascii, equal, Writer } from './bytes.ts';
import type { Bytes, Reader } from './bytes.ts';
import { TAG } from './constants.ts';
import { ALGOS } from './crypto/algos.ts';
import { QC_SUITE_1, QC_SUITE_T2 } from './crypto/suites.ts';
import type { Suite, SuiteRegistry } from './crypto/suites.ts';
import { DecodeError } from './errors.ts';
import { sha256, taggedHash } from './hash.ts';

/** An account policy: the pair of public keys (classical-hardened pair A and B) that controls an account. */
export interface Policy {
  suiteId: number;
  pkA: Bytes;
  pkB: Bytes;
}

const HASH_LEN = 48;
const CONS_KEY_LEN = 2000;
const KNOWN_SUITES: readonly Suite[] = [QC_SUITE_1, QC_SUITE_T2];

const checkLen = (b: Bytes, len: number, what: string): void => {
  if (b.length !== len) throw new RangeError(`${what}: expected ${len} bytes, got ${b.length}`);
};

/** enc(P) = u16 suite_id || pkA || pkB, no length prefixes. */
export function encodePolicy(p: Policy): Bytes {
  const suite = KNOWN_SUITES.find((s) => s.id === p.suiteId);
  if (suite === undefined) throw new RangeError(`unknown suite id: ${p.suiteId}`);
  checkLen(p.pkA, ALGOS[suite.algoA].pkLen, 'pkA');
  checkLen(p.pkB, ALGOS[suite.algoB].pkLen, 'pkB');
  return new Writer().u16(p.suiteId).bytes(p.pkA).bytes(p.pkB).finish();
}

/** Reads enc(P); an unknown suite id or short input throws DecodeError. */
export function readPolicy(r: Reader, reg: SuiteRegistry): Policy {
  const suiteId = r.u16();
  const suite = reg.get(suiteId);
  if (suite === undefined) throw new DecodeError(`unknown suite id: ${suiteId}`);
  const pkA = r.fixed(ALGOS[suite.algoA].pkLen);
  const pkB = r.fixed(ALGOS[suite.algoB].pkLen);
  return { suiteId, pkA, pkB };
}

export const policyHash = (p: Policy): Bytes => taggedHash(TAG.policy, encodePolicy(p));

export function accountIdOf(chainId: Bytes, p: Policy): Bytes {
  checkLen(chainId, HASH_LEN, 'chainId');
  return taggedHash(TAG.acct, chainId, encodePolicy(p));
}

export const policyEquals = (a: Policy, b: Policy): boolean =>
  a.suiteId === b.suiteId && equal(a.pkA, b.pkA) && equal(a.pkB, b.pkB);

/** chain_id || account_id || old policy_hash || new policy_hash || u32 new epoch (196 bytes, no magic). */
export function policyPopMessage(
  chainId: Bytes,
  accountId: Bytes,
  oldPolicyHash: Bytes,
  newPolicyHash: Bytes,
  newEpoch: number,
): Bytes {
  return new Writer()
    .fixed(chainId, HASH_LEN)
    .fixed(accountId, HASH_LEN)
    .fixed(oldPolicyHash, HASH_LEN)
    .fixed(newPolicyHash, HASH_LEN)
    .u32(newEpoch)
    .finish();
}

export const consKeyHash = (key: Bytes): Bytes => taggedHash(TAG.conskey, key);

/** "QCVK" || chain_id || operator_id || consKeyHash(consKey) || u32 key_epoch (152 bytes). */
export function consKeyPopMessage(chainId: Bytes, operatorId: Bytes, consKey: Bytes, keyEpoch: number): Bytes {
  checkLen(consKey, CONS_KEY_LEN, 'consKey');
  return new Writer()
    .bytes(ascii('QCVK'))
    .fixed(chainId, HASH_LEN)
    .fixed(operatorId, HASH_LEN)
    .bytes(consKeyHash(consKey))
    .u32(keyEpoch)
    .finish();
}

/** First 20 bytes of SHA-256(consKey). */
export const validatorAddress = (consKey: Bytes): Bytes => sha256(consKey).slice(0, 20);
