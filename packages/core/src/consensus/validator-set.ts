import { U64_MAX, Writer, concat, equal, hex } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import type { ValidatorUpdate } from '../execute.ts';
import { sha256 } from '../hash.ts';
import { merkleRoot } from '../merkle.ts';
import { validatorAddress } from '../policy.ts';
import { ADDRESS_BYTES } from './types.ts';

const CONS_KEY_BYTES = 2000;

export interface ValidatorInfo {
  address: Bytes; // 20
  consKey: Bytes; // 2000
  power: bigint;
  priority: bigint;
}

const compareBytes = (a: Bytes, b: Bytes): number => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
};

/** Canonical order: power descending, then address ascending. */
const canonical = (a: ValidatorInfo, b: ValidatorInfo): number =>
  a.power > b.power ? -1 : a.power < b.power ? 1 : compareBytes(a.address, b.address);

/** Division rounding toward negative infinity. */
const floorDiv = (a: bigint, b: bigint): bigint => {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
};

/** Step (a): when max - min exceeds twice the total power, divide every priority by the smallest sufficient ratio. */
const rescale = (priorities: bigint[], total: bigint): void => {
  if (priorities.length === 0) return;
  let min = priorities[0]!;
  let max = priorities[0]!;
  for (const p of priorities) {
    if (p < min) min = p;
    if (p > max) max = p;
  }
  const diffMax = 2n * total;
  const diff = max - min;
  if (diff > diffMax) {
    const ratio = (diff + diffMax - 1n) / diffMax;
    for (let i = 0; i < priorities.length; i++) priorities[i] = priorities[i]! / ratio;
  }
};

/** Step (b): subtract the floored average so the priorities center on zero. */
const center = (priorities: bigint[]): void => {
  let sum = 0n;
  for (const p of priorities) sum += p;
  const avg = floorDiv(sum, BigInt(priorities.length));
  for (let i = 0; i < priorities.length; i++) priorities[i] = priorities[i]! - avg;
};

/** One full priority step (a)-(e) in place; returns the index of the picked validator. */
const stepInPlace = (vals: readonly ValidatorInfo[], priorities: bigint[], total: bigint): number => {
  rescale(priorities, total);
  center(priorities);
  let best = 0;
  for (let i = 0; i < vals.length; i++) {
    priorities[i] = priorities[i]! + vals[i]!.power;
    // Ties go to the smallest address (the canonical order does not sort by address alone).
    if (
      i > 0 &&
      (priorities[i]! > priorities[best]! || (priorities[i] === priorities[best] && compareBytes(vals[i]!.address, vals[best]!.address) < 0))
    ) {
      best = i;
    }
  }
  priorities[best] = priorities[best]! - total;
  return best;
};

const DEC = /^(0|[1-9][0-9]*)$/;
const SIGNED_DEC = /^(0|-?[1-9][0-9]*)$/;
const HEX = /^([0-9a-f]{2})*$/;

const fromHexStrict = (s: unknown, what: string): Bytes => {
  if (typeof s !== 'string' || !HEX.test(s)) throw new TypeError(`${what} must be lowercase hex`);
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
};

export interface ValidatorSetJson {
  validators: { address: string; consKey: string; power: string; priority: string }[];
}

export class ValidatorSet {
  readonly validators: readonly ValidatorInfo[];
  #total: bigint;

  constructor(vals: ValidatorInfo[]) {
    if (vals.length === 0) throw new RangeError('empty validator set');
    const seen = new Set<string>();
    const copy: ValidatorInfo[] = [];
    let total = 0n;
    for (const v of vals) {
      if (v.consKey.length !== CONS_KEY_BYTES) throw new RangeError('consensus key must be 2000 bytes');
      if (!equal(v.address, validatorAddress(v.consKey))) throw new RangeError('address does not match the consensus key');
      if (typeof v.power !== 'bigint' || v.power <= 0n || v.power > U64_MAX) throw new RangeError('power out of range');
      const key = hex(v.address);
      if (seen.has(key)) throw new RangeError('duplicate validator address');
      seen.add(key);
      total += v.power;
      copy.push({ address: v.address, consKey: v.consKey, power: v.power, priority: v.priority });
    }
    if (total > U64_MAX) throw new RangeError('total power exceeds u64');
    copy.sort(canonical);
    this.validators = copy;
    this.#total = total;
  }

  totalPower(): bigint {
    return this.#total;
  }

  /** Merkle root over consKey || u64 power in canonical order; priorities are not hashed. */
  hash(): Bytes {
    return merkleRoot(
      sha256,
      this.validators.map((v) => concat(v.consKey, new Writer().u64(v.power).finish())),
    );
  }

  indexOf(address: Bytes): number {
    if (address.length !== ADDRESS_BYTES) return -1;
    return this.validators.findIndex((v) => equal(v.address, address));
  }

  byAddress(address: Bytes): ValidatorInfo | null {
    const i = this.indexOf(address);
    return i < 0 ? null : this.validators[i]!;
  }

  /** The validator one more priority step would pick; the set is not changed. */
  proposer(): ValidatorInfo {
    const priorities = this.validators.map((v) => v.priority);
    return this.validators[stepInPlace(this.validators, priorities, this.#total)]!;
  }

  /** A copy with `times` priority steps applied. */
  advance(times = 1): ValidatorSet {
    if (!Number.isSafeInteger(times) || times < 0) throw new RangeError(`invalid step count ${times}`);
    const priorities = this.validators.map((v) => v.priority);
    for (let i = 0; i < times; i++) stepInPlace(this.validators, priorities, this.#total);
    return new ValidatorSet(this.validators.map((v, i) => ({ ...v, priority: priorities[i]! })));
  }

  /** The set after a block's validator updates (power 0 removes). Throws RangeError for a duplicate, an unknown removal or an empty result. */
  withUpdates(updates: ValidatorUpdate[]): ValidatorSet {
    const byAddr = new Map<string, ValidatorInfo>(this.validators.map((v) => [hex(v.address), { ...v }]));
    const touched = new Set<string>();
    const removals: string[] = [];
    const additions: string[] = [];
    for (const u of updates) {
      if (typeof u.power !== 'bigint' || u.power < 0n || u.power > U64_MAX) throw new RangeError('power out of range');
      if (u.consKey.length !== CONS_KEY_BYTES) throw new RangeError('consensus key must be 2000 bytes');
      const address = validatorAddress(u.consKey);
      const key = hex(address);
      if (touched.has(key)) throw new RangeError('duplicate validator update');
      touched.add(key);
      const existing = byAddr.get(key);
      if (u.power === 0n) {
        if (existing === undefined) throw new RangeError('removal of an unknown validator');
        removals.push(key);
      } else if (existing !== undefined) {
        existing.power = u.power;
      } else {
        byAddr.set(key, { address, consKey: u.consKey, power: u.power, priority: 0n });
        additions.push(key);
      }
    }
    // Total after additions and power changes, before removals: new validators start at -1.125 x that total.
    let preTotal = 0n;
    for (const v of byAddr.values()) preTotal += v.power;
    const entry = -(preTotal + (preTotal >> 3n));
    for (const k of additions) byAddr.get(k)!.priority = entry;
    for (const k of removals) byAddr.delete(k);
    if (byAddr.size === 0) throw new RangeError('update would empty the validator set');
    const rest = [...byAddr.values()];
    const priorities = rest.map((v) => v.priority);
    let total = 0n;
    for (const v of rest) total += v.power;
    rescale(priorities, total);
    center(priorities);
    return new ValidatorSet(rest.map((v, i) => ({ ...v, priority: priorities[i]! })));
  }

  toJSON(): ValidatorSetJson {
    return {
      validators: this.validators.map((v) => ({
        address: hex(v.address),
        consKey: hex(v.consKey),
        power: v.power.toString(),
        priority: v.priority.toString(),
      })),
    };
  }

  /** Strict inverse of toJSON: TypeError for any shape, hex or decimal violation, RangeError from the constructor checks. */
  static fromJSON(j: unknown): ValidatorSet {
    if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new TypeError('validator set must be an object');
    const keys = Object.keys(j);
    if (keys.length !== 1 || keys[0] !== 'validators') throw new TypeError('validator set must have exactly the key "validators"');
    const list = (j as { validators: unknown }).validators;
    if (!Array.isArray(list)) throw new TypeError('validators must be an array');
    const vals: ValidatorInfo[] = list.map((e: unknown) => {
      if (typeof e !== 'object' || e === null || Array.isArray(e)) throw new TypeError('validator must be an object');
      const ks = Object.keys(e).sort();
      if (ks.join(',') !== 'address,consKey,power,priority') throw new TypeError('validator has missing or extra keys');
      const o = e as Record<string, unknown>;
      if (typeof o.power !== 'string' || !DEC.test(o.power)) throw new TypeError('power must be a decimal string');
      if (typeof o.priority !== 'string' || !SIGNED_DEC.test(o.priority)) throw new TypeError('priority must be a signed decimal string');
      return {
        address: fromHexStrict(o.address, 'address'),
        consKey: fromHexStrict(o.consKey, 'consKey'),
        power: BigInt(o.power),
        priority: BigInt(o.priority),
      };
    });
    return new ValidatorSet(vals);
  }
}
