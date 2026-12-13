import { VOTE_PAGE_SIZE } from '../p2p/messages.ts';

const MAX_STATUS_PROBES_PER_TICK = 4;

/** Select the next bounded probe batch from the transport's sorted peer IDs. */
export function rotatingProbePeers(peers: readonly string[], ownId: string, tick: number): string[] {
  if (!Number.isSafeInteger(tick) || tick < 0) throw new RangeError('invalid round probe tick');
  const count = Math.min(MAX_STATUS_PROBES_PER_TICK, peers.length);
  if (count === 0) return [];
  let start = peers.findIndex((peer) => peer > ownId);
  if (start < 0) start = 0;
  start = (start + tick * count) % peers.length;
  return Array.from({ length: count }, (_, i) => peers[(start + i) % peers.length]!);
}

/** Stagger a peer's first pull page across the current neighbor ranks. */
export function initialVotePageStart(peerRank: number, validatorCount: number): number {
  if (!Number.isSafeInteger(peerRank) || peerRank < 0 || !Number.isSafeInteger(validatorCount) || validatorCount < 1) {
    throw new RangeError('invalid round recovery page dimensions');
  }
  const pageCount = Math.max(1, Math.ceil(validatorCount / VOTE_PAGE_SIZE));
  return (peerRank % pageCount) * VOTE_PAGE_SIZE;
}
