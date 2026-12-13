import { BLOCK_ID_FLAG, VOTE_TYPE, equal, hex } from '@qubitcent/core';
import type { Bytes, Commit, CommitSig, ValidatorSet, Vote, VoteType } from '@qubitcent/core';

const NIL_KEY = 'nil';
const keyOf = (blockId: Bytes | null): string => (blockId === null ? NIL_KEY : hex(blockId));
const sameId = (a: Bytes | null, b: Bytes | null): boolean => (a === null || b === null ? a === b : equal(a, b));

/**
 * The votes of one type, height and round, at most one per validator. The engine verifies a vote's
 * signature before `add`; a vote that does not fit the set (height, round, type, index, address) is a
 * programming error (RangeError). Thresholds are by power and strict: more than 2/3 or more than 1/3.
 */
export class VoteSet {
  readonly height: bigint;
  readonly round: number;
  readonly type: VoteType;
  readonly vals: ValidatorSet;
  readonly #votes: (Vote | undefined)[];
  readonly #powerById = new Map<string, bigint>();
  readonly #idByKey = new Map<string, Bytes | null>();
  #anyPower = 0n;

  constructor(height: bigint, round: number, type: VoteType, vals: ValidatorSet) {
    this.height = height;
    this.round = round;
    this.type = type;
    this.vals = vals;
    this.#votes = new Array<Vote | undefined>(vals.validators.length).fill(undefined);
  }

  /** The first vote of a validator is kept; a later one for another block is returned as the conflict (and not stored). */
  add(v: Vote): 'ADDED' | 'DUPLICATE' | { conflict: Vote } {
    if (v.height !== this.height || v.round !== this.round || v.type !== this.type) throw new RangeError('vote does not belong to this set');
    const val = this.vals.validators[v.validatorIndex];
    if (val === undefined || !equal(val.address, v.validatorAddress)) throw new RangeError('vote index and address do not match the validator set');
    const existing = this.#votes[v.validatorIndex];
    if (existing !== undefined) return sameId(existing.blockId, v.blockId) ? 'DUPLICATE' : { conflict: existing };
    this.#votes[v.validatorIndex] = v;
    const key = keyOf(v.blockId);
    this.#powerById.set(key, (this.#powerById.get(key) ?? 0n) + val.power);
    this.#idByKey.set(key, v.blockId);
    this.#anyPower += val.power;
    return 'ADDED';
  }

  get(validatorIndex: number): Vote | undefined {
    return this.#votes[validatorIndex];
  }

  /** An exact wire duplicate can be dropped before it competes for a peer queue slot. */
  containsExact(v: Vote): boolean {
    const prior = this.#votes[v.validatorIndex];
    return prior !== undefined && v.height === this.height && v.round === this.round && v.type === this.type
      && v.timestampMs === prior.timestampMs && sameId(v.blockId, prior.blockId)
      && equal(v.validatorAddress, prior.validatorAddress) && Buffer.compare(v.signature, prior.signature) === 0;
  }

  /** The block id with more than 2/3 of the power, null for a nil majority, undefined for none. */
  twoThirdsMajority(): Bytes | null | undefined {
    const total = this.vals.totalPower();
    // At most one entry can pass 2/3; the walk is in key order all the same.
    for (const key of [...this.#powerById.keys()].sort()) {
      if (this.#powerById.get(key)! * 3n > total * 2n) return this.#idByKey.get(key)!;
    }
    return undefined;
  }

  hasTwoThirdsAny(): boolean {
    return this.#anyPower * 3n > this.vals.totalPower() * 2n;
  }

  hasOneThirdAny(): boolean {
    return this.#anyPower * 3n > this.vals.totalPower();
  }

  /**
   * The commit of a precommit set with a block majority, one entry per validator in set order: COMMIT for
   * a vote for that block, NIL for a nil vote, ABSENT for no vote or a vote for another block (CometBFT MakeCommit).
   */
  toCommit(): Commit {
    if (this.type !== VOTE_TYPE.PRECOMMIT) throw new RangeError('only a precommit set makes a commit');
    const blockId = this.twoThirdsMajority();
    if (blockId === undefined || blockId === null) throw new RangeError('no block has more than 2/3 of the precommits');
    const signatures: CommitSig[] = this.vals.validators.map((val, i) => {
      const v = this.#votes[i];
      if (v === undefined || (v.blockId !== null && !equal(v.blockId, blockId))) {
        return { flag: BLOCK_ID_FLAG.ABSENT, validatorAddress: new Uint8Array(20), timestampMs: 0n, signature: null };
      }
      return { flag: v.blockId === null ? BLOCK_ID_FLAG.NIL : BLOCK_ID_FLAG.COMMIT, validatorAddress: val.address, timestampMs: v.timestampMs, signature: v.signature };
    });
    return { height: this.height, round: this.round, blockId, signatures };
  }
}
