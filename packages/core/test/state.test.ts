import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concat, hex, Writer, ascii } from '../src/bytes.ts';
import type { Bytes } from '../src/bytes.ts';
import { sha3_384 } from '../src/hash.ts';
import { merkleRoot } from '../src/merkle.ts';
import { QC_SUITE_1, QC_SUITE_T2, registryForProfile } from '../src/crypto/suites.ts';
import { ALGOS } from '../src/crypto/algos.ts';
import { consKeyHash, encodePolicy, validatorAddress } from '../src/policy.ts';
import type { Policy } from '../src/policy.ts';
import { LedgerState } from '../src/state/state.ts';
import type { Account, UnbondingEntry, Validator } from '../src/state/state.ts';
import { accountProof, appHashOf, stateLeaves, verifyAccountProof } from '../src/state/apphash.ts';
import { deserializeState, serializeState } from '../src/state/serialize.ts';

const fill = (n: number, v: number): Bytes => new Uint8Array(n).fill(v);
const policy = (v: number): Policy => ({ suiteId: QC_SUITE_1.id, pkA: fill(1952, v), pkB: fill(48, v + 1) });

const mkAccount = (v: number, balance: bigint, withPolicy = true): Account => ({
  id: fill(48, v),
  balance,
  sequence: BigInt(v),
  policyEpoch: v,
  policy: withPolicy ? policy(v) : null,
  createdHeight: BigInt(v) + 10n,
});

const mkValidator = (v: number, pending = false): Validator => ({
  operator: fill(48, v),
  consKey: fill(2000, v),
  keyEpoch: 1,
  pendingKey: pending ? { key: fill(2000, v + 50), effectiveHeight: 99n } : null,
  bond: 1000n * BigInt(v),
  jailedUntilMs: 5n,
  tombstoned: false,
  createdHeight: 3n,
  missedHeights: [4n, 9n, 12n],
});

test('account proof policy is decoded using the pinned network profile', () => {
  const state = new LedgerState();
  const account = mkAccount(1, 200n);
  account.policy = { suiteId: QC_SUITE_T2.id, pkA: fill(ALGOS[QC_SUITE_T2.algoA].pkLen, 1), pkB: fill(ALGOS[QC_SUITE_T2.algoB].pkLen, 2) };
  state.accounts.set(hex(account.id), account);
  const root = appHashOf(state);
  const proof = accountProof(state, account.id)!;
  assert.deepEqual(verifyAccountProof(root, account.id, proof, registryForProfile('devnet')), account);
  assert.equal(verifyAccountProof(root, account.id, proof, registryForProfile('mainnet')), null);
});

const mkUnbond = (v: number, completion: bigint, seq: number): UnbondingEntry => ({
  operator: fill(48, v),
  amount: 77n,
  creationHeight: 8n,
  completionTimeMs: completion,
  seq,
});

function build(order: 'fwd' | 'rev'): LedgerState {
  const s = new LedgerState();
  const accts = [mkAccount(1, 100n), mkAccount(2, 200n, false), mkAccount(3, 300n)];
  const vals = [mkValidator(7), mkValidator(8, true)];
  const unbs = [mkUnbond(7, 1000n, 0), mkUnbond(7, 1000n, 1), mkUnbond(8, 500n, 0)];
  if (order === 'rev') {
    accts.reverse();
    vals.reverse();
    unbs.reverse();
  }
  for (const a of accts) s.accounts.set(hex(a.id), a);
  for (const v of vals) {
    s.validators.set(hex(v.operator), v);
    s.consKeyOwners.set(hex(consKeyHash(v.consKey)), { operator: hex(v.operator), address: hex(validatorAddress(v.consKey)) });
  }
  s.unbonding.push(...unbs);
  s.globals = { genesisSupply: 10_000n, reserve: 1n, feePool: 2n, minted: 3n, burned: 4n };
  s.lastHeight = 42n;
  s.lastBlockTimeMs = 123456n;
  return s;
}

test('app hash does not depend on insertion order', () => {
  assert.equal(hex(appHashOf(build('fwd'))), hex(appHashOf(build('rev'))));
  const keysF = stateLeaves(build('fwd')).map((l) => hex(l.key));
  const keysR = stateLeaves(build('rev')).map((l) => hex(l.key));
  assert.deepEqual(keysF, keysR);
  assert.deepEqual(keysF, [...keysF].sort());
});

test('empty state still has the glob/ leaf', () => {
  const leaves = stateLeaves(new LedgerState());
  assert.equal(leaves.length, 1);
  assert.equal(hex(leaves[0]!.key), hex(ascii('glob/')));
  assert.equal(leaves[0]!.value.length, 80);
});

test('account proof verifies and fails after a balance change', () => {
  const s = build('fwd');
  const a = mkAccount(2, 200n, false);
  const proof = accountProof(s, a.id);
  assert.ok(proof);
  const got = verifyAccountProof(appHashOf(s), a.id, proof);
  assert.ok(got);
  assert.equal(hex(got.id), hex(a.id));
  assert.equal(got.balance, 200n);
  assert.equal(got.policy, null);
  const withPolicy = accountProof(s, fill(48, 1))!;
  assert.deepEqual(verifyAccountProof(appHashOf(s), fill(48, 1), withPolicy)?.policy, policy(1));
  assert.equal(accountProof(s, fill(48, 99)), null);
  s.accounts.get(hex(a.id))!.balance += 1n;
  assert.equal(verifyAccountProof(appHashOf(s), a.id, proof), null);
});

test('verifyAccountProof rejects a proof for another account', () => {
  const s = build('fwd');
  const proofFor1 = accountProof(s, fill(48, 1))!;
  assert.equal(verifyAccountProof(appHashOf(s), fill(48, 3), proofFor1), null);
  assert.ok(verifyAccountProof(appHashOf(s), fill(48, 1), proofFor1));
  // malformed input never throws
  assert.equal(verifyAccountProof(appHashOf(s), fill(48, 1), { ...proofFor1, value: 'zz' }), null);
  assert.equal(verifyAccountProof(appHashOf(s), fill(48, 1), { ...proofFor1, path: ['xyz'] }), null);
  assert.equal(verifyAccountProof(appHashOf(s), fill(48, 1), { ...proofFor1, value: proofFor1.value + '00' }), null);
});

test('leaf bytes follow the binding encoding', () => {
  const s = new LedgerState();
  const a = mkAccount(5, 12345n);
  s.accounts.set(hex(a.id), a);
  s.unbonding.push(mkUnbond(6, 0x0102030405n, 2));
  const leaves = stateLeaves(s);
  const acct = leaves.find((l) => hex(l.key).startsWith(hex(ascii('acct/'))))!;
  const expKey = concat(ascii('acct/'), a.id);
  const expVal = new Writer().u128(12345n).u64(5n).u32(5).u8(1).bytes(encodePolicy(a.policy!)).u64(15n).finish();
  assert.equal(hex(acct.key), hex(expKey));
  assert.equal(hex(acct.value), hex(expVal));
  const unb = leaves.find((l) => hex(l.key).startsWith(hex(ascii('unb/'))))!;
  assert.equal(hex(unb.key), hex(new Writer().bytes(ascii('unb/')).bytes(fill(48, 6)).u64(0x0102030405n).u32(2).finish()));
  assert.equal(hex(unb.value), hex(new Writer().u128(77n).u64(8n).finish()));
  // leaf data = u16 keylen || key || u32 vallen || value; root = Merkle root over leaf data
  const data = (l: { key: Bytes; value: Bytes }): Bytes =>
    new Writer().u16(l.key.length).bytes(l.key).u32(l.value.length).bytes(l.value).finish();
  assert.equal(hex(appHashOf(s)), hex(merkleRoot(sha3_384, leaves.map(data))));
  // validator and ckey leaves
  const v = build('fwd');
  const vl = stateLeaves(v);
  const val8 = vl.find((l) => hex(l.key) === hex(concat(ascii('val/'), fill(48, 8))))!;
  const exp8 = new Writer()
    .bytes(fill(2000, 8)).u32(1).u8(1).bytes(fill(2000, 58)).u64(99n)
    .u128(8000n).u64(5n).u8(0).u64(3n).u16(3).u64(4n).u64(9n).u64(12n)
    .finish();
  assert.equal(hex(val8.value), hex(exp8));
  const ck = vl.find((l) => hex(l.key) === hex(concat(ascii('ckey/'), consKeyHash(fill(2000, 7)))))!;
  assert.equal(hex(ck.value), hex(concat(fill(48, 7), validatorAddress(fill(2000, 7)))));
  const g = vl.find((l) => hex(l.key) === hex(ascii('glob/')))!;
  assert.equal(hex(g.value), hex(new Writer().u128(10000n).u128(1n).u128(2n).u128(3n).u128(4n).finish()));
});

test('two unbonds with the same operator and completion time get distinct leaves', () => {
  const s = new LedgerState();
  s.unbonding.push(mkUnbond(7, 1000n, 0), mkUnbond(7, 1000n, 1));
  const keys = stateLeaves(s).filter((l) => hex(l.key).startsWith(hex(ascii('unb/')))).map((l) => hex(l.key));
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
});

test('clone is independent', () => {
  const s = build('fwd');
  const before = hex(appHashOf(s));
  const c = s.clone();
  assert.equal(hex(appHashOf(c)), before);
  c.accounts.get(hex(fill(48, 1)))!.balance = 1n;
  c.validators.get(hex(fill(48, 8)))!.pendingKey!.effectiveHeight = 1n;
  c.validators.get(hex(fill(48, 7)))!.missedHeights.push(99n);
  c.unbonding[0]!.amount = 1n;
  c.globals.minted = 0n;
  c.consKeyOwners.clear();
  c.lastHeight = 0n;
  assert.equal(hex(appHashOf(s)), before);
  assert.equal(s.lastHeight, 42n);
  assert.equal(s.consKeyOwners.size, 2);
  assert.notEqual(hex(appHashOf(c)), before);
});

test('supply sums follow invariant I4', () => {
  const s = new LedgerState();
  s.accounts.set(hex(fill(48, 1)), mkAccount(1, 10n));
  s.validators.set(hex(fill(48, 2)), { ...mkValidator(2), bond: 20n });
  s.unbonding.push({ ...mkUnbond(2, 1n, 0), amount: 30n });
  s.globals = { genesisSupply: 100n, reserve: 4n, feePool: 5n, minted: 7n, burned: 2n };
  assert.equal(s.supplyLeft(), 10n + 20n + 30n + 4n + 5n);
  assert.equal(s.supplyRight(), 105n);
});

test('serialize round-trips and keeps app hash', () => {
  const s = build('fwd');
  const json = serializeState(s);
  assert.equal(json, serializeState(build('rev')));
  const back = deserializeState(json);
  assert.equal(hex(appHashOf(back)), hex(appHashOf(s)));
  assert.equal(back.lastHeight, 42n);
  assert.equal(back.lastBlockTimeMs, 123456n);
  assert.equal(serializeState(back), json);
  assert.throws(() => deserializeState('{'), TypeError);
  assert.throws(() => deserializeState('{"accounts":1}'), TypeError);
  assert.throws(() => deserializeState('null'), TypeError);
});
