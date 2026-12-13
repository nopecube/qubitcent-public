import { ADDRESS_BYTES, CONS_SIG_BYTES, HASH_BYTES, VOTE_TYPE, equal } from '@qubitcent/core';
import type { Vote } from '@qubitcent/core';

/** Pending work is already capped at 512 queued messages plus one in-flight item. */
const MAX_TRACKED_VOTES = 513;
/** Bound comparisons for one validator/round even if it sends many conflicting votes. */
const MAX_PER_SLOT = 4;

type AddResult = 'duplicate' | 'tracked' | 'untracked';

/** Exact, bounded index of detached votes admitted but not yet processed. */
export class PendingVotes {
  readonly #slots = new Map<string, Vote[]>();
  #size = 0;

  has(vote: Vote): boolean {
    const slot = this.#slot(vote);
    if (slot === null) return false;
    const candidates = this.#slots.get(slot);
    return candidates?.some((candidate) => sameVote(candidate, vote)) === true;
  }

  add(vote: Vote): AddResult {
    const slot = this.#slot(vote);
    if (slot === null) return 'untracked';
    const candidates = this.#slots.get(slot);
    if (candidates?.some((candidate) => sameVote(candidate, vote)) === true) return 'duplicate';
    if (this.#size >= MAX_TRACKED_VOTES || (candidates?.length ?? 0) >= MAX_PER_SLOT) return 'untracked';
    if (candidates === undefined) this.#slots.set(slot, [vote]);
    else candidates.push(vote);
    this.#size++;
    return 'tracked';
  }

  delete(vote: Vote): void {
    const slot = this.#slot(vote);
    if (slot === null) return;
    const candidates = this.#slots.get(slot);
    const at = candidates?.indexOf(vote) ?? -1;
    if (at < 0 || candidates === undefined) return;
    candidates.splice(at, 1);
    this.#size--;
    if (candidates.length === 0) this.#slots.delete(slot);
  }

  clear(): void {
    this.#slots.clear();
    this.#size = 0;
  }

  async process(vote: Vote | null, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } finally {
      if (vote !== null) this.delete(vote);
    }
  }

  #slot(vote: Vote): string | null {
    // Wire-canonical dimensions keep comparison CPU bounded for direct/in-memory transports too.
    if ((vote.type !== VOTE_TYPE.PREVOTE && vote.type !== VOTE_TYPE.PRECOMMIT)
      || typeof vote.height !== 'bigint' || !Number.isSafeInteger(vote.round) || vote.round < 0
      || !Number.isSafeInteger(vote.validatorIndex) || vote.validatorIndex < 0
      || typeof vote.timestampMs !== 'bigint'
      || vote.validatorAddress.length !== ADDRESS_BYTES || vote.signature.length !== CONS_SIG_BYTES
      || (vote.blockId !== null && vote.blockId.length !== HASH_BYTES)) return null;
    return `${vote.height}/${vote.round}/${vote.type}/${vote.validatorIndex}`;
  }
}

/** Detach all byte arrays before a transport-owned vote enters the asynchronous queue. */
export function snapshotVote(vote: Vote): Vote {
  return {
    ...vote,
    validatorAddress: Uint8Array.from(vote.validatorAddress),
    blockId: vote.blockId === null ? null : Uint8Array.from(vote.blockId),
    signature: Uint8Array.from(vote.signature),
  };
}

function sameVote(a: Vote, b: Vote): boolean {
  return a.type === b.type && a.height === b.height && a.round === b.round
    && a.validatorIndex === b.validatorIndex && a.timestampMs === b.timestampMs
    && ((a.blockId === null && b.blockId === null)
      || (a.blockId !== null && b.blockId !== null && equal(a.blockId, b.blockId)))
    && equal(a.validatorAddress, b.validatorAddress) && Buffer.compare(asBuffer(a.signature), asBuffer(b.signature)) === 0;
}

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
