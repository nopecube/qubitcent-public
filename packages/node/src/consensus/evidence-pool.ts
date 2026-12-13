import { hex } from '@qubitcent/core';
import type { Bytes, DuplicateVoteEvidence, ValidatorSet, Vote } from '@qubitcent/core';

/** (validator address, height) as a string whose order is the byte order of the address, then the height. */
const keyOf = (address: Bytes, height: bigint): string => `${hex(address)}:${height.toString(10).padStart(20, '0')}`;
const evKey = (e: DuplicateVoteEvidence): string => keyOf(e.voteA.validatorAddress, e.voteA.height);

const compareBytes = (a: Bytes, b: Bytes): number => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
};

/** Canonical order of a conflicting pair: the nil vote first, else the smaller block id. */
const ordered = (a: Vote, b: Vote): [Vote, Vote] => {
  if (a.blockId === null) return [a, b];
  if (b.blockId === null) return [b, a];
  return compareBytes(a.blockId, b.blockId) <= 0 ? [a, b] : [b, a];
};

/**
 * Duplicate-vote evidence of the node. Conflicts the vote sets report are kept per (address, height)
 * and become evidence once that height commits, with the powers of its validator set and its block
 * time. Evidence from peers joins only after the engine has checked it. Pending evidence is walked in key
 * order; evidence that was committed is remembered and never joins again.
 */
export class EvidencePool {
  readonly #conflicts = new Map<string, [Vote, Vote]>();
  readonly #pending = new Map<string, DuplicateVoteEvidence>();
  readonly #committed = new Set<string>();

  /** Records a conflicting pair of verified votes; false when this validator and height already have one. */
  addConflict(a: Vote, b: Vote): boolean {
    const key = keyOf(a.validatorAddress, a.height);
    if (this.#conflicts.has(key) || this.#pending.has(key) || this.#committed.has(key)) return false;
    this.#conflicts.set(key, ordered(a, b));
    return true;
  }

  /** Turns the conflicts of a committed height into evidence; returns the new evidence. */
  materialize(height: bigint, vals: ValidatorSet, blockTimeMs: bigint): DuplicateVoteEvidence[] {
    const out: DuplicateVoteEvidence[] = [];
    for (const key of [...this.#conflicts.keys()].sort()) {
      const [voteA, voteB] = this.#conflicts.get(key)!;
      if (voteA.height !== height) continue;
      this.#conflicts.delete(key);
      const val = vals.validators[voteA.validatorIndex];
      if (val === undefined || this.#pending.has(key) || this.#committed.has(key)) continue;
      const ev: DuplicateVoteEvidence = { voteA, voteB, validatorPower: val.power, totalVotingPower: vals.totalPower(), timestampMs: blockTimeMs };
      this.#pending.set(key, ev);
      out.push(ev);
    }
    return out;
  }

  /** Adds evidence that was already checked; false when it is pending, committed or already known as a conflict. */
  add(ev: DuplicateVoteEvidence): boolean {
    const key = evKey(ev);
    if (this.#pending.has(key) || this.#committed.has(key)) return false;
    this.#conflicts.delete(key);
    this.#pending.set(key, ev);
    return true;
  }

  /** Whether evidence for this validator and height is pending or committed. */
  knows(ev: DuplicateVoteEvidence): boolean {
    const key = evKey(ev);
    return this.#pending.has(key) || this.#committed.has(key);
  }

  pending(): DuplicateVoteEvidence[] {
    return [...this.#pending.keys()].sort().map((k) => this.#pending.get(k)!);
  }

  markCommitted(evs: DuplicateVoteEvidence[]): void {
    for (const ev of evs) {
      const key = evKey(ev);
      this.#pending.delete(key);
      this.#conflicts.delete(key);
      this.#committed.add(key);
    }
  }

  /** Drops pending evidence older than `maxAgeMs` at time `nowMs`: no block may include it any more. */
  prune(nowMs: bigint, maxAgeMs: bigint): void {
    for (const key of [...this.#pending.keys()].sort()) {
      if (nowMs - this.#pending.get(key)!.timestampMs > maxAgeMs) this.#pending.delete(key);
    }
  }
}
