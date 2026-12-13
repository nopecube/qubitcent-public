import { hex } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import type { ChainParams } from '../params.ts';
import type { Policy } from '../policy.ts';

export interface Account {
  id: Bytes;
  balance: bigint;
  sequence: bigint;
  policyEpoch: number;
  policy: Policy | null;
  createdHeight: bigint;
}

export interface Validator {
  operator: Bytes;
  consKey: Bytes;
  keyEpoch: number;
  pendingKey: { key: Bytes; effectiveHeight: bigint } | null;
  bond: bigint;
  jailedUntilMs: bigint;
  tombstoned: boolean;
  createdHeight: bigint;
  /** Ascending heights at which the validator missed a commit. */
  missedHeights: bigint[];
}

/** Potential voting power before the ranking and size limit are applied. */
export function validatorPower(v: Validator, params: ChainParams, bond = v.bond): bigint {
  if (v.tombstoned || v.jailedUntilMs !== 0n || bond < params.minSelfBond) return 0n;
  return bond / params.powerReduction;
}

export interface UnbondingEntry {
  operator: Bytes;
  amount: bigint;
  creationHeight: bigint;
  completionTimeMs: bigint;
  /** 0, 1, 2... for entries with the same operator and completion time; keeps the leaf key unique. */
  seq: number;
}

/** The order of the unb/ leaves: operator, completion time, sequence number. */
export const unbondingOrder = (a: UnbondingEntry, b: UnbondingEntry): number => {
  const [x, y] = [hex(a.operator), hex(b.operator)];
  if (x !== y) return x < y ? -1 : 1;
  if (a.completionTimeMs !== b.completionTimeMs) return a.completionTimeMs < b.completionTimeMs ? -1 : 1;
  return a.seq - b.seq;
};

export interface Globals {
  genesisSupply: bigint;
  reserve: bigint;
  feePool: bigint;
  minted: bigint;
  burned: bigint;
}

/**
 * The ledger state. `accounts` and `validators` are keyed by lowercase hex of the 48-byte id;
 * `consKeyOwners` by lowercase hex of consKeyHash. Map insertion order carries no meaning: every
 * consumer iterates in key-byte order (see stateLeaves).
 */
export class LedgerState {
  accounts: Map<string, Account> = new Map();
  validators: Map<string, Validator> = new Map();
  unbonding: UnbondingEntry[] = [];
  /** consKeyHash hex -> operator hex and validator address hex; old addresses stay mapped after rotation. */
  consKeyOwners: Map<string, { operator: string; address: string }> = new Map();
  globals: Globals = { genesisSupply: 0n, reserve: 0n, feePool: 0n, minted: 0n, burned: 0n };
  lastHeight: bigint = 0n;
  lastBlockTimeMs: bigint = 0n;

  /**
   * Deep copy of every map, record, array and nested object. Byte arrays (ids, keys, policy keys)
   * are treated as immutable values and are shared with the original.
   */
  clone(): LedgerState {
    const c = new LedgerState();
    for (const [k, a] of this.accounts) {
      c.accounts.set(k, { ...a, policy: a.policy === null ? null : { ...a.policy } });
    }
    for (const [k, v] of this.validators) {
      c.validators.set(k, {
        ...v,
        pendingKey: v.pendingKey === null ? null : { ...v.pendingKey },
        missedHeights: [...v.missedHeights],
      });
    }
    c.unbonding = this.unbonding.map((u) => ({ ...u }));
    for (const [k, o] of this.consKeyOwners) c.consKeyOwners.set(k, { ...o });
    c.globals = { ...this.globals };
    c.lastHeight = this.lastHeight;
    c.lastBlockTimeMs = this.lastBlockTimeMs;
    return c;
  }

  account(id: Bytes): Account | undefined {
    return this.accounts.get(hex(id));
  }

  validator(op: Bytes): Validator | undefined {
    return this.validators.get(hex(op));
  }

  /** Sum of balances, bonds, unbonding amounts, reserve and fee pool (invariant I4, left side). */
  supplyLeft(): bigint {
    let sum = this.globals.reserve + this.globals.feePool;
    for (const a of this.accounts.values()) sum += a.balance;
    for (const v of this.validators.values()) sum += v.bond;
    for (const u of this.unbonding) sum += u.amount;
    return sum;
  }

  /** genesis supply + minted - burned (invariant I4, right side). */
  supplyRight(): bigint {
    return this.globals.genesisSupply + this.globals.minted - this.globals.burned;
  }
}
