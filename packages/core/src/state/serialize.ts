import { fromHex, hex, U128_MAX, U64_MAX } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { LedgerState } from './state.ts';
import type { Account, UnbondingEntry, Validator } from './state.ts';

const byKey = <T>(m: Map<string, T>): [string, T][] => [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const dec = (n: bigint): string => n.toString(10);

/** The JSON form of one account, as serializeState writes it; `key` is the lowercase hex of the account id. */
export interface AccountJson {
  key: string;
  id: string;
  balance: string;
  sequence: string;
  policyEpoch: number;
  policy: { suiteId: number; pkA: string; pkB: string } | null;
  createdHeight: string;
}

export const accountToJson = (key: string, a: Account): AccountJson => ({
  key,
  id: hex(a.id),
  balance: dec(a.balance),
  sequence: dec(a.sequence),
  policyEpoch: a.policyEpoch,
  policy: a.policy === null ? null : { suiteId: a.policy.suiteId, pkA: hex(a.policy.pkA), pkB: hex(a.policy.pkB) },
  createdHeight: dec(a.createdHeight),
});

/** Deterministic JSON: entries sorted by key bytes, bytes as lowercase hex, bigint as decimal strings. */
export function serializeState(s: LedgerState): string {
  const accounts = byKey(s.accounts).map(([k, a]) => accountToJson(k, a));
  const validators = byKey(s.validators).map(([k, v]) => ({
    key: k,
    operator: hex(v.operator),
    consKey: hex(v.consKey),
    keyEpoch: v.keyEpoch,
    pendingKey: v.pendingKey === null ? null : { key: hex(v.pendingKey.key), effectiveHeight: dec(v.pendingKey.effectiveHeight) },
    bond: dec(v.bond),
    jailedUntilMs: dec(v.jailedUntilMs),
    tombstoned: v.tombstoned,
    createdHeight: dec(v.createdHeight),
    missedHeights: v.missedHeights.map(dec),
  }));
  const unbonding = s.unbonding
    .map((u) => ({
      operator: hex(u.operator),
      amount: dec(u.amount),
      creationHeight: dec(u.creationHeight),
      completionTimeMs: dec(u.completionTimeMs),
      seq: u.seq,
    }))
    .sort((a, b) => {
      if (a.operator !== b.operator) return a.operator < b.operator ? -1 : 1;
      const ca = BigInt(a.completionTimeMs);
      const cb = BigInt(b.completionTimeMs);
      if (ca !== cb) return ca < cb ? -1 : 1;
      return a.seq - b.seq;
    });
  const consKeyOwners = byKey(s.consKeyOwners).map(([k, o]) => ({ key: k, operator: o.operator, address: o.address }));
  const g = s.globals;
  return JSON.stringify({
    accounts,
    validators,
    unbonding,
    consKeyOwners,
    globals: { genesisSupply: dec(g.genesisSupply), reserve: dec(g.reserve), feePool: dec(g.feePool), minted: dec(g.minted), burned: dec(g.burned) },
    lastHeight: dec(s.lastHeight),
    lastBlockTimeMs: dec(s.lastBlockTimeMs),
  });
}

type Json = Record<string, unknown>;

function obj(x: unknown, what: string): Json {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) throw new TypeError(`${what}: expected an object`);
  return x as Json;
}

function arr(x: unknown, what: string): unknown[] {
  if (!Array.isArray(x)) throw new TypeError(`${what}: expected an array`);
  return x;
}

function big(x: unknown, what: string, max: bigint): bigint {
  if (typeof x !== 'string' || !/^(0|[1-9][0-9]*)$/.test(x)) throw new TypeError(`${what}: expected a decimal string`);
  const n = BigInt(x);
  if (n > max) throw new TypeError(`${what}: out of range`);
  return n;
}

function int(x: unknown, what: string, max: number): number {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > max) throw new TypeError(`${what}: expected an integer in 0..${max}`);
  return x;
}

function bool(x: unknown, what: string): boolean {
  if (typeof x !== 'boolean') throw new TypeError(`${what}: expected a boolean`);
  return x;
}

function hexBytes(x: unknown, what: string, len?: number): Bytes {
  if (typeof x !== 'string' || !/^([0-9a-f]{2})*$/.test(x)) throw new TypeError(`${what}: expected lowercase hex`);
  const b = fromHex(x);
  if (len !== undefined && b.length !== len) throw new TypeError(`${what}: expected ${len} bytes`);
  return b;
}

function hexKey(x: unknown, what: string, len: number): string {
  return hex(hexBytes(x, what, len));
}

/** Exact inverse of serializeState; any malformed input throws TypeError. */
export function deserializeState(json: string): LedgerState {
  let root: Json;
  try {
    root = obj(JSON.parse(json), 'state');
  } catch (e) {
    if (e instanceof SyntaxError) throw new TypeError(`state: invalid JSON: ${e.message}`);
    throw e;
  }
  const s = new LedgerState();
  for (const raw of arr(root.accounts, 'accounts')) {
    const o = obj(raw, 'account');
    const id = hexBytes(o.id, 'account.id', 48);
    let policy: Account['policy'] = null;
    if (o.policy !== null) {
      const p = obj(o.policy, 'account.policy');
      policy = { suiteId: int(p.suiteId, 'policy.suiteId', 0xffff), pkA: hexBytes(p.pkA, 'policy.pkA'), pkB: hexBytes(p.pkB, 'policy.pkB') };
    }
    const a: Account = {
      id,
      balance: big(o.balance, 'account.balance', U128_MAX),
      sequence: big(o.sequence, 'account.sequence', U64_MAX),
      policyEpoch: int(o.policyEpoch, 'account.policyEpoch', 0xffffffff),
      policy,
      createdHeight: big(o.createdHeight, 'account.createdHeight', U64_MAX),
    };
    if (hexKey(o.key, 'account.key', 48) !== hex(id)) throw new TypeError('account: key does not match id');
    if (s.accounts.has(hex(id))) throw new TypeError('account: duplicate id');
    s.accounts.set(hex(id), a);
  }
  for (const raw of arr(root.validators, 'validators')) {
    const o = obj(raw, 'validator');
    const operator = hexBytes(o.operator, 'validator.operator', 48);
    let pendingKey: Validator['pendingKey'] = null;
    if (o.pendingKey !== null) {
      const p = obj(o.pendingKey, 'validator.pendingKey');
      pendingKey = { key: hexBytes(p.key, 'pendingKey.key', 2000), effectiveHeight: big(p.effectiveHeight, 'pendingKey.effectiveHeight', U64_MAX) };
    }
    const v: Validator = {
      operator,
      consKey: hexBytes(o.consKey, 'validator.consKey', 2000),
      keyEpoch: int(o.keyEpoch, 'validator.keyEpoch', 0xffffffff),
      pendingKey,
      bond: big(o.bond, 'validator.bond', U128_MAX),
      jailedUntilMs: big(o.jailedUntilMs, 'validator.jailedUntilMs', U64_MAX),
      tombstoned: bool(o.tombstoned, 'validator.tombstoned'),
      createdHeight: big(o.createdHeight, 'validator.createdHeight', U64_MAX),
      missedHeights: arr(o.missedHeights, 'validator.missedHeights').map((h) => big(h, 'missedHeights[]', U64_MAX)),
    };
    if (hexKey(o.key, 'validator.key', 48) !== hex(operator)) throw new TypeError('validator: key does not match operator');
    if (s.validators.has(hex(operator))) throw new TypeError('validator: duplicate operator');
    s.validators.set(hex(operator), v);
  }
  for (const raw of arr(root.unbonding, 'unbonding')) {
    const o = obj(raw, 'unbonding');
    const u: UnbondingEntry = {
      operator: hexBytes(o.operator, 'unbonding.operator', 48),
      amount: big(o.amount, 'unbonding.amount', U128_MAX),
      creationHeight: big(o.creationHeight, 'unbonding.creationHeight', U64_MAX),
      completionTimeMs: big(o.completionTimeMs, 'unbonding.completionTimeMs', U64_MAX),
      seq: int(o.seq, 'unbonding.seq', 0xffffffff),
    };
    s.unbonding.push(u);
  }
  for (const raw of arr(root.consKeyOwners, 'consKeyOwners')) {
    const o = obj(raw, 'consKeyOwner');
    const key = hexKey(o.key, 'consKeyOwner.key', 48);
    if (s.consKeyOwners.has(key)) throw new TypeError('consKeyOwner: duplicate key');
    s.consKeyOwners.set(key, { operator: hexKey(o.operator, 'consKeyOwner.operator', 48), address: hexKey(o.address, 'consKeyOwner.address', 20) });
  }
  const g = obj(root.globals, 'globals');
  s.globals = {
    genesisSupply: big(g.genesisSupply, 'globals.genesisSupply', U128_MAX),
    reserve: big(g.reserve, 'globals.reserve', U128_MAX),
    feePool: big(g.feePool, 'globals.feePool', U128_MAX),
    minted: big(g.minted, 'globals.minted', U128_MAX),
    burned: big(g.burned, 'globals.burned', U128_MAX),
  };
  s.lastHeight = big(root.lastHeight, 'lastHeight', U64_MAX);
  s.lastBlockTimeMs = big(root.lastBlockTimeMs, 'lastBlockTimeMs', U64_MAX);
  return s;
}
