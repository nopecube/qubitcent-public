import { ascii, concat, fromHex, hex, Reader, Writer } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { registryForProfile } from '../crypto/suites.ts';
import type { SuiteRegistry } from '../crypto/suites.ts';
import { DecodeError } from '../errors.ts';
import { sha3_384 } from '../hash.ts';
import { merkleProof, merkleRoot, prepareMerkleProofs, verifyMerkleProof } from '../merkle.ts';
import { encodePolicy, readPolicy } from '../policy.ts';
import type { Account, LedgerState } from './state.ts';

const P_ACCT = ascii('acct/');
const P_VAL = ascii('val/');
const P_UNB = ascii('unb/');
const P_GLOB = ascii('glob/');
const P_CKEY = ascii('ckey/');
const ID_LEN = 48;
const ADDR_LEN = 20;
const CONS_KEY_LEN = 2000;

export interface StateLeaf {
  key: Bytes;
  value: Bytes;
}

/** Merkle inclusion proof for one account leaf; all byte fields are lowercase hex. */
export interface AccountProof {
  key: string;
  value: string;
  index: number;
  total: number;
  path: string[];
}

/** Unsigned lexicographic comparison; a key that is a prefix of another sorts first. */
function compareBytes(a: Bytes, b: Bytes): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

function encodeAccountValue(a: Account): Bytes {
  const w = new Writer().u128(a.balance).u64(a.sequence).u32(a.policyEpoch);
  if (a.policy === null) w.u8(0);
  else w.u8(1).bytes(encodePolicy(a.policy));
  return w.u64(a.createdHeight).finish();
}

/** All state leaves, sorted by key bytes. The state's own Map order is never used. */
export function stateLeaves(s: LedgerState): StateLeaf[] {
  const leaves: StateLeaf[] = [];
  for (const a of s.accounts.values()) {
    leaves.push({ key: new Writer().bytes(P_ACCT).fixed(a.id, ID_LEN).finish(), value: encodeAccountValue(a) });
  }
  for (const v of s.validators.values()) {
    if (v.missedHeights.length > 0xffff) throw new RangeError('missedHeights too long');
    const w = new Writer().fixed(v.consKey, CONS_KEY_LEN).u32(v.keyEpoch);
    if (v.pendingKey === null) w.u8(0);
    else w.u8(1).fixed(v.pendingKey.key, CONS_KEY_LEN).u64(v.pendingKey.effectiveHeight);
    w.u128(v.bond).u64(v.jailedUntilMs).u8(v.tombstoned ? 1 : 0).u64(v.createdHeight).u16(v.missedHeights.length);
    for (const h of v.missedHeights) w.u64(h);
    leaves.push({ key: new Writer().bytes(P_VAL).fixed(v.operator, ID_LEN).finish(), value: w.finish() });
  }
  for (const u of s.unbonding) {
    leaves.push({
      key: new Writer().bytes(P_UNB).fixed(u.operator, ID_LEN).u64(u.completionTimeMs).u32(u.seq).finish(),
      value: new Writer().u128(u.amount).u64(u.creationHeight).finish(),
    });
  }
  const g = s.globals;
  leaves.push({
    key: Uint8Array.from(P_GLOB),
    value: new Writer().u128(g.genesisSupply).u128(g.reserve).u128(g.feePool).u128(g.minted).u128(g.burned).finish(),
  });
  for (const [k, o] of s.consKeyOwners) {
    leaves.push({
      key: new Writer().bytes(P_CKEY).fixed(fromHex(k), ID_LEN).finish(),
      value: new Writer().fixed(fromHex(o.operator), ID_LEN).fixed(fromHex(o.address), ADDR_LEN).finish(),
    });
  }
  leaves.sort((x, y) => compareBytes(x.key, y.key));
  for (let i = 1; i < leaves.length; i++) {
    if (compareBytes(leaves[i - 1]!.key, leaves[i]!.key) === 0) throw new RangeError(`duplicate state leaf key: ${hex(leaves[i]!.key)}`);
  }
  return leaves;
}

/** u16 key length || key || u32 value length || value. */
function leafData(l: StateLeaf): Bytes {
  return new Writer().u16(l.key.length).bytes(l.key).u32(l.value.length).bytes(l.value).finish();
}

/** AppHash: SHA3-384 Merkle root over the leaf data of stateLeaves(s). */
export function appHashOf(s: LedgerState): Bytes {
  return merkleRoot(sha3_384, stateLeaves(s).map(leafData));
}

/** Inclusion proof for an account, or null when the account does not exist. */
export function accountProof(s: LedgerState, id: Bytes): AccountProof | null {
  if (s.account(id) === undefined) return null;
  const leaves = stateLeaves(s);
  return proofFor(leaves, id, (index) => merkleProof(sha3_384, leaves.map(leafData), index));
}

/** Builds the account-proof index once for a committed, immutable state. */
export function prepareAccountProofs(s: LedgerState): (id: Bytes) => AccountProof | null {
  const leaves = stateLeaves(s);
  const proofAt = prepareMerkleProofs(sha3_384, leaves.map(leafData));
  return (id) => proofFor(leaves, id, proofAt);
}

function proofFor(leaves: StateLeaf[], id: Bytes, proofAt: (index: number) => Bytes[]): AccountProof | null {
  const key = concat(P_ACCT, id);
  let low = 0;
  let high = leaves.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (compareBytes(leaves[mid]!.key, key) < 0) low = mid + 1;
    else high = mid;
  }
  const leaf = leaves[low];
  if (leaf === undefined || compareBytes(leaf.key, key) !== 0) return null;
  return {
    key: hex(leaf.key),
    value: hex(leaf.value),
    index: low,
    total: leaves.length,
    path: proofAt(low).map(hex),
  };
}

function decodeAccountValue(id: Bytes, value: Bytes, registry: SuiteRegistry): Account {
  const r = new Reader(value);
  const balance = r.u128();
  const sequence = r.u64();
  const policyEpoch = r.u32();
  const has = r.u8();
  if (has > 1) throw new DecodeError(`invalid policy flag: ${has}`);
  const policy = has === 1 ? readPolicy(r, registry) : null;
  const createdHeight = r.u64();
  r.end();
  return { id: Uint8Array.from(id), balance, sequence, policyEpoch, policy, createdHeight };
}

/**
 * Checks `proof` against `appHash` and returns the decoded account, or null on any failure: wrong key,
 * malformed hex, undecodable value, or a path that does not reach appHash. Never throws on bad proof
 * input. `total` is not proven by the path; the guarantee comes from the key binding (R16).
 */
export function verifyAccountProof(appHash: Bytes, accountId: Bytes, proof: AccountProof, registry = registryForProfile('devnet')): Account | null {
  try {
    const key = fromHex(proof.key);
    if (hex(key) !== hex(concat(P_ACCT, accountId))) return null;
    const value = fromHex(proof.value);
    const path = proof.path.map((p) => fromHex(p));
    const account = decodeAccountValue(accountId, value, registry);
    const data = leafData({ key, value });
    return verifyMerkleProof(sha3_384, appHash, data, proof.index, proof.total, path) ? account : null;
  } catch (e) {
    if (e instanceof DecodeError || e instanceof RangeError || e instanceof TypeError) return null;
    throw e;
  }
}
