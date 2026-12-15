// Per-height consensus state, its pull and request bookkeeping, and the timing constants of the engine.
import { CHAIN_ID_BYTES, HASH_BYTES, Reader, VOTE_TYPE, commitHash, equal, evidenceHash, headerHash, hex, resultsHash, txRoot } from '@qubitcent/core';
import type { Block, Bytes, Proposal, ValidatorInfo, ValidatorSet, Vote, VoteType } from '@qubitcent/core';
import { VOTE_PAGE_SIZE } from '../p2p/messages.ts';
import type { P2PMessage } from '../p2p/messages.ts';
import type { StoredBlock } from '../store/block-store.ts';
import type { EngineStep } from './engine-types.ts';
import { VoteSet } from './vote-set.ts';
/** STATUS goes out this often while running, and a lagging peer gets our messages again at most this often. */
export const STATUS_INTERVAL_MS = 2000;
export const RESEND_INTERVAL_MS = 2000;
export const DENSE_LEGACY_REPLAY_MIN_INTERVAL_MS = RESEND_INTERVAL_MS * 2;
export const DENSE_ROUND_DATA_RESPONSE_MS = RESEND_INTERVAL_MS * 2;
export const PROPOSAL_PULL_RETRY_MS = STATUS_INTERVAL_MS;
export const PROPOSAL_PULL_MAX_SILENCE_MS = PROPOSAL_PULL_RETRY_MS * 2;
export const CURRENT_PAGE_PULL_RETRY_MS = STATUS_INTERVAL_MS / 2;
export const CURRENT_PAGE_PULL_STALL_MS = STATUS_INTERVAL_MS;
export const CURRENT_PAGE_PULL_MAX_SILENCE_MS = CURRENT_PAGE_PULL_STALL_MS * 2;
export const MAX_TRACKED_CURRENT_PULL_PAGES = 64;
export const MAX_TRACKED_PROPOSAL_ACKS = 64;
export const COMMIT_RECHECK_MS = 1000;
// In dense meshes, ordinary vote pages can queue faster than signatures are verified. Keep
// probing while stalled, but briefly avoid asking several peers for the same live round data.
export const DENSE_PULL_MIN_PEERS = 8;
/** Rounds above the current one whose votes and proposals are kept: bounds what a faulty validator can make us store. */
export const MAX_ROUND_AHEAD = 64;
// Legacy peers expect a fixed-size STATUS and only emit steps 0–4. These reserved steps invite
// a ROUND_REQUEST without ever sending the new frame to a peer that hasn't advertised support.
export const PROPOSAL_AVAILABLE = 0xfe;
export const ROUND_REQUEST_PROBE = 0xff;
export const MAX_PEER_MESSAGES = 128;
export const MAX_PEER_BYTES = 8 * 1024 * 1024;
export const MAX_PENDING_MESSAGES = 512;
export const MAX_PENDING_BYTES = 32 * 1024 * 1024;
export const ZERO_ID: Bytes = new Uint8Array(32);

/** Reconstruct only the public vote fields encoded in a signer's already-persisted vote sign bytes. */
export function recoveredVote(signBytes: Bytes, signature: Bytes, own: Own): Vote | null {
  try {
    const reader = new Reader(signBytes);
    const type = reader.u8();
    if (type !== VOTE_TYPE.PREVOTE && type !== VOTE_TYPE.PRECOMMIT) return null;
    reader.fixed(CHAIN_ID_BYTES); // checked against the recovery floor and engine chain by the caller
    const height = reader.u64();
    const round = reader.u32();
    const nilFlag = reader.u8();
    const rawId = reader.fixed(HASH_BYTES);
    const timestampMs = reader.u64();
    reader.end();
    if (nilFlag !== 0 && nilFlag !== 1) return null;
    if (nilFlag === 1 && rawId.some((byte) => byte !== 0)) return null;
    return {
      type, height, round,
      blockId: nilFlag === 1 ? null : rawId,
      timestampMs,
      validatorAddress: own.address.slice(),
      validatorIndex: own.index,
      signature: signature.slice(),
    };
  } catch {
    return null;
  }
}

export interface RoundExchange {
  nextValidator: number | null;
  lastProbeAt: number;
  lastRequestAt: number;
  /** Set only by an incoming round-data probe or request, never by a request we sent. */
  supportsRoundData: boolean;
  lastDenseInviteAt: number;
  lastRoundDataRequestAt: number;
  lastDenseFallbackAt: number;
  /** Rounds this peer confirmed by accepting a proposal; only stale proposal-body resends are suppressed. */
  knownProposalRounds: Set<number>;
}

export interface CurrentPagePull {
  prevotes: number;
  precommits: number;
  peer: string;
  sentAtMs: number;
  progressAtMs: number;
}

export interface Own {
  index: number;
  address: Bytes;
  consKey: Bytes;
}

export interface BlockEntry {
  block: Block;
  id: Bytes;
  idHex: string;
  /** Highest round of a proposal that carried this block. */
  maxRound: number;
}

export interface RoundData {
  height: bigint;
  round: number;
  validatorCount: number;
  proposal: AcceptedProposal | undefined;
  prevotes: VoteSet | undefined;
  precommits: VoteSet | undefined;
}

export interface AcceptedProposal {
  proposal: Proposal;
  entry: BlockEntry;
}

/** Everything the engine knows about the height it is deciding. */
export class HeightState {
  readonly height: bigint;
  readonly vals: ValidatorSet;
  readonly lastVals: ValidatorSet | null;
  readonly nextVals: ValidatorSet;
  readonly last: StoredBlock | null;
  readonly lastBlockId: Bytes;
  readonly lastBlockTimeMs: bigint;
  readonly lastResultsHash: Bytes;
  own: Own | null;
  readonly #rounds: ValidatorSet[];

  round = 0;
  step: EngineStep = 'NEW_HEIGHT';
  lockedRound = -1;
  lockedValue: BlockEntry | null = null;
  validRound = -1;
  validValue: BlockEntry | null = null;
  journalHash: Bytes | null = null;
  readonly proposals = new Map<number, AcceptedProposal>();
  readonly blocks = new Map<string, BlockEntry>();
  readonly prevotes = new Map<number, VoteSet>();
  readonly precommits = new Map<number, VoteSet>();
  /** "For the first time" guards of L34, L36 and L47, per round. */
  readonly prevoteWait = new Set<number>();
  readonly polka = new Set<number>();
  readonly precommitWait = new Set<number>();
  /** validateBlock verdicts by block id and expected proposer; I9 verdicts by block id and round. */
  readonly structural = new Map<string, boolean>();
  readonly verdicts = new Map<string, boolean>();
  decided: { entry: BlockEntry; round: number; atMs: number } | null = null;
  /** The commit wait before round 0 is over (ruling 10). */
  waitOver = false;
  /** A valid proposal or vote of this height arrived (ruling 10). */
  heard = false;
  intervalTimer = false;
  /** Local proposals, votes and restored POL prevotes to resend to lagging peers (ruling 25). */
  readonly resendMessages: P2PMessage[] = [];
  // Request cursors and rate limits are per peer and per height.
  readonly exchanges = new Map<string, RoundExchange>();
  /** One announcement-triggered proposal pull per current round; periodic probes remain the fallback. */
  proposalPullRound: number | null = null;
  proposalRequestRound: number | null = null;
  proposalRequestPeer: string | null = null;
  proposalRequestAtMs = -Infinity;
  #currentPagePullRound: number | null = null;
  #currentPagePulls = new Map<number, CurrentPagePull>();
  // Only a route for requesting a proposal once its height is current.
  nextProposalPeer: string | null = null;
  nextProposalFallbackPeer: string | null = null;
  /** One bounded, untrusted next-height candidate; it never occupies a proposal/lock slot before normal validation. */
  nextProposalCandidate: { peer: string; proposal: Proposal; block: Bytes } | null = null;
  conflictRetryScheduled = false;

  constructor(o: { height: bigint; vals: ValidatorSet; lastVals: ValidatorSet | null; nextVals: ValidatorSet; last: StoredBlock | null; genesisTimeMs: bigint; own: Own | null }) {
    this.height = o.height;
    this.vals = o.vals;
    this.lastVals = o.lastVals;
    this.nextVals = o.nextVals;
    this.last = o.last;
    this.lastBlockId = o.last === null ? ZERO_ID : headerHash(o.last.block.header);
    this.lastBlockTimeMs = o.last === null ? o.genesisTimeMs : o.last.block.header.timeMs;
    this.lastResultsHash = resultsHash(o.last?.results ?? []);
    this.own = o.own;
    this.#rounds = [o.vals];
  }

  exchange(peer: string): RoundExchange {
    let exchange = this.exchanges.get(peer);
    if (exchange === undefined) {
      exchange = {
        nextValidator: null, lastProbeAt: -Infinity, lastRequestAt: -Infinity,
        supportsRoundData: false, lastDenseInviteAt: -Infinity, lastRoundDataRequestAt: -Infinity,
        lastDenseFallbackAt: -Infinity, knownProposalRounds: new Set(),
      };
      this.exchanges.set(peer, exchange);
    }
    return exchange;
  }

  shouldRequestProposal(round: number, peer: string, now: number, connected: readonly string[]): boolean {
    if (this.proposalRequestRound !== round) return true;
    if (this.proposalRequestPeer !== null && !connected.includes(this.proposalRequestPeer)) return true;
    if (now - this.proposalRequestAtMs < PROPOSAL_PULL_RETRY_MS) return false;
    return peer !== this.proposalRequestPeer || connected.length <= 1
      || now - this.proposalRequestAtMs >= PROPOSAL_PULL_MAX_SILENCE_MS;
  }

  noteProposalRequest(round: number, peer: string, now: number): void {
    this.proposalRequestRound = round;
    this.proposalRequestPeer = peer;
    this.proposalRequestAtMs = now;
  }

  noteCurrentRoundVote(round: number, validatorIndex: number, now: number): void {
    if (this.#currentPagePullRound !== round) return;
    const firstValidator = Math.floor(validatorIndex / VOTE_PAGE_SIZE) * VOTE_PAGE_SIZE;
    const pull = this.#currentPagePulls.get(firstValidator);
    if (pull !== undefined) pull.progressAtMs = now;
  }

  shouldSuppressCurrentRoundPull(
    round: number,
    firstValidator: number,
    missingPrevotes: number,
    missingPrecommits: number,
    peer: string,
    now: number,
    connected: readonly string[],
  ): boolean {
    if (this.#currentPagePullRound !== round) {
      this.#currentPagePullRound = round;
      this.#currentPagePulls.clear();
    }
    const pull = this.#currentPagePulls.get(firstValidator);
    if (pull === undefined) return false;
    // A request carrying newly missing indexes is never coalesced with an older page request.
    if ((missingPrevotes & ~pull.prevotes) !== 0 || (missingPrecommits & ~pull.precommits) !== 0) return false;
    if (now - pull.sentAtMs < CURRENT_PAGE_PULL_RETRY_MS) return true;
    const hardRetryDue = now - pull.sentAtMs >= CURRENT_PAGE_PULL_MAX_SILENCE_MS;
    if (!hardRetryDue && now - pull.progressAtMs < CURRENT_PAGE_PULL_STALL_MS) return true;
    // After a silent page response, rotate to another live peer. A lone peer may be retried.
    return !hardRetryDue && peer === pull.peer && connected.length > 1;
  }

  noteCurrentRoundPull(round: number, firstValidator: number, prevotes: number, precommits: number, peer: string, now: number): void {
    if (this.#currentPagePullRound !== round) {
      this.#currentPagePullRound = round;
      this.#currentPagePulls.clear();
    }
    const prior = this.#currentPagePulls.get(firstValidator);
    if (prior !== undefined) this.#currentPagePulls.delete(firstValidator);
    else if (this.#currentPagePulls.size >= MAX_TRACKED_CURRENT_PULL_PAGES) {
      const oldest = this.#currentPagePulls.keys().next().value as number | undefined;
      if (oldest !== undefined) this.#currentPagePulls.delete(oldest);
    }
    this.#currentPagePulls.set(firstValidator, {
      prevotes: (prior?.prevotes ?? 0) | prevotes,
      precommits: (prior?.precommits ?? 0) | precommits,
      peer,
      sentAtMs: now,
      progressAtMs: prior?.progressAtMs ?? -Infinity,
    });
  }

  roundData(round: number): RoundData {
    return {
      height: this.height, round, validatorCount: this.vals.validators.length,
      proposal: this.proposals.get(round), prevotes: this.prevotes.get(round), precommits: this.precommits.get(round),
    };
  }

  /** The proposer of (height, round): vals(h).advance(round).proposer() (ruling 7), built step by step and kept. */
  proposerAt(round: number): ValidatorInfo {
    while (this.#rounds.length <= round) this.#rounds.push(this.#rounds[this.#rounds.length - 1]!.advance(1));
    return this.#rounds[round]!.proposer();
  }

  voteSet(type: VoteType, round: number): VoteSet {
    const m = type === VOTE_TYPE.PREVOTE ? this.prevotes : this.precommits;
    let s = m.get(round);
    if (s === undefined) {
      s = new VoteSet(this.height, round, type, this.vals);
      m.set(round, s);
    }
    return s;
  }
}

export const sortedRounds = (...maps: Map<number, unknown>[]): number[] => {
  const all = new Set<number>();
  for (const m of maps) for (const r of m.keys()) all.add(r);
  return [...all].sort((a, b) => a - b);
};

/**
 * Whether a block's body is the one its header commits to: transactions, evidence and last commit. With this
 * checked wherever a body enters the engine, a block id has exactly one possible body.
 */
export const bodyMatchesHeader = (b: Block): boolean =>
  equal(txRoot(b.txs), b.header.dataHash) &&
  equal(evidenceHash(b.evidence), b.header.evidenceHash) &&
  equal(commitHash(b.lastCommit), b.header.lastCommitHash);

export const entryOf = (block: Block, round: number): BlockEntry => {
  const id = headerHash(block.header);
  return { block, id, idHex: hex(id), maxRound: round };
};
