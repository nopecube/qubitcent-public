// Tendermint consensus (Buchman, Kwon, Milosevic 2018, "The latest gossip on BFT consensus", Algorithm 1).
// Comments of the form "L22" name the line of Algorithm 1 that a rule implements (F4).
import {
  BLOCK_ID_FLAG,
  CHAIN_ID_BYTES,
  CTX,
  CryptoBackendError,
  DecodeError,
  EVIDENCE_BYTES,
  HASH_BYTES,
  Reader,
  VOTE_TYPE,
  ValidatorSet,
  bftTime,
  checkEvidence,
  commitHash,
  consVerify,
  decodeBlock,
  decodeEvidence,
  encodeBlock,
  encodeEvidence,
  equal,
  evidenceHash,
  headerHash,
  hex,
  proposalSignBytes,
  resultsHash,
  txRoot,
  validateBlock,
  validatorAddress,
  verifyCommit,
  voteSignBytes,
} from '@qubitcent/core';
import type {
  Block,
  BlockValidationContext,
  Bytes,
  ChainParams,
  Commit,
  CommitInfoEntry,
  CryptoBackend,
  DuplicateVoteEvidence,
  Genesis,
  Header,
  Misbehavior,
  Proposal,
  ValidatorInfo,
  ValidatorUpdate,
  Vote,
  VoteType,
} from '@qubitcent/core';
import { HaltError } from '../app/app.ts';
import type { FinalizeRequest, QubitcentApp } from '../app/app.ts';
import type { Mempool } from '../mempool/mempool.ts';
import type { Metrics } from '../metrics.ts';
import { VOTE_PAGE_SIZE } from '../p2p/messages.ts';
import type { CertifiedHeader, CommitConflictProof, P2PMessage, RoundRequest } from '../p2p/messages.ts';
import type { Transport } from '../p2p/transport.ts';
import { PrivValError } from '../privval/privval.ts';
import type { FilePrivVal } from '../privval/privval.ts';
import { StoreError } from '../store/block-store.ts';
import type { BlockStore, StoredBlock } from '../store/block-store.ts';
import { systemClock } from './clock.ts';
import type { Clock } from './clock.ts';
import { EvidencePool } from './evidence-pool.ts';
import { PrecommitVerifier } from './precommit-verifier.ts';
import { initialVotePageStart, rotatingProbePeers } from './round-exchange.ts';
import { PendingVotes, snapshotVote } from './pending-votes.ts';
import { readRestartJournal, writeRestartJournal } from './restart-journal.ts';
import type { RestartJournal } from './restart-journal.ts';
import { precommitTimeout, prevoteTimeout, proposeTimeout } from './timeouts.ts';
import type { EngineConfig } from './timeouts.ts';
import { VoteSet } from './vote-set.ts';

export type EngineStep = 'NEW_HEIGHT' | 'PROPOSE' | 'PREVOTE' | 'PRECOMMIT' | 'COMMIT';

/** The step as STATUS carries it; (round, step code) order says which of two nodes at one height is behind. */
export const STEP_CODE: Readonly<Record<EngineStep, number>> = Object.freeze({ NEW_HEIGHT: 0, PROPOSE: 1, PREVOTE: 2, PRECOMMIT: 3, COMMIT: 4 });

export interface EngineState {
  height: bigint;
  round: number;
  step: EngineStep;
  lockedRound: number;
  validRound: number;
  /** The unresolved height recorded by the signer at startup, through which this engine abstains. */
  signingPausedUntil: bigint | null;
  /** Address (hex) of the proposer of the current height and round. */
  proposer: string;
  /** One character per validator in set order for the current round: 'x' block vote, 'n' nil, '_' none. */
  votes: { prevote: string; precommit: string };
}

export type HaltReason = 'BACKEND' | 'INVARIANT' | 'STORE' | 'CONFLICT' | 'INTERNAL';

export type SyncResult = 'APPLIED' | 'IGNORED' | 'CONFLICT' | { rejected: string };

/** A quorum on each of two block IDs at the same height is a safety failure at any pair of rounds. */
export class ConflictingCommitError extends Error {
  readonly proof: CommitConflictProof;

  constructor(proof: CommitConflictProof) {
    super(`verified conflicting commits at height ${proof.height}`);
    this.name = 'ConflictingCommitError';
    this.proof = proof;
  }
}

export interface EngineHalt {
  reason: HaltReason;
  error: unknown;
}

export interface EngineEvents {
  block: StoredBlock;
  step: { height: bigint; round: number; step: EngineStep };
  evidence: DuplicateVoteEvidence;
  halt: EngineHalt;
}

export interface EngineDeps {
  chainId: Bytes;
  genesis: Genesis;
  app: QubitcentApp;
  mempool: Mempool;
  /** null: an observer that never signs. */
  privval: FilePrivVal | null;
  /** Durable local lock/POL journal. A signer with an unresolved HRS and no journal can only follow. */
  consensusJournalPath?: string;
  transport: Transport;
  store: BlockStore;
  backend: CryptoBackend;
  config: EngineConfig;
  metrics?: Metrics;
  clock?: Clock;
  /** The initChain validators: vals(1) when the block store is empty. */
  genesisValidators?: ValidatorUpdate[];
  /** Runs inside the commit step after the block is saved, before the mempool's recheck (R67). */
  afterCommit?: (stored: StoredBlock) => Promise<void>;
}

// ---------------------------------------------------------------- pure helpers (reused by replay and block sync)

/** Who signed the previous block, from `block.lastCommit` and vals(h-1); [] at height 1 (ruling 14). */
export function commitInfoOf(block: Block, valsPrev: ValidatorSet | null): CommitInfoEntry[] {
  if (block.lastCommit === null || valsPrev === null) return [];
  return block.lastCommit.signatures.map((s, i) => {
    const v = valsPrev.validators[i];
    if (v === undefined) throw new RangeError('lastCommit has more entries than the previous validator set');
    return { validatorAddress: v.address, power: v.power, signed: s.flag === BLOCK_ID_FLAG.COMMIT };
  });
}

/** The misbehavior the application punishes for a block's evidence (ruling 13). */
export function misbehaviorOf(block: Block): Misbehavior[] {
  return block.evidence.map((ev) => ({ kind: 'DUPLICATE_VOTE', validatorAddress: ev.voteA.validatorAddress, height: ev.voteA.height, timeMs: ev.timestampMs }));
}

export function finalizeRequestOf(block: Block, valsPrev: ValidatorSet | null): FinalizeRequest {
  return { height: block.header.height, timeMs: block.header.timeMs, txs: block.txs, lastCommit: commitInfoOf(block, valsPrev), misbehavior: misbehaviorOf(block) };
}

/**
 * R70: a re-proposed block retains its original proposer address, so the address must belong to a
 * proposer through the commit round. Live validation can reuse its cached proposer walk.
 */
export function expectedBlockProposer(vals: ValidatorSet, round: number, address: Bytes, cachedProposerAt?: (round: number) => Bytes): Bytes {
  if (!Number.isSafeInteger(round) || round < 0) throw new RangeError('invalid block round');
  let roundVals = vals;
  for (let r = 0; ; r++) {
    const proposer = cachedProposerAt?.(r) ?? roundVals.proposer().address;
    if (equal(proposer, address) || r === round) return proposer;
    if (cachedProposerAt === undefined) roundVals = roundVals.advance(1);
  }
}

// ---------------------------------------------------------------- internals

/** STATUS goes out this often while running, and a lagging peer gets our messages again at most this often. */
const STATUS_INTERVAL_MS = 2000;
const RESEND_INTERVAL_MS = 2000;
const DENSE_LEGACY_REPLAY_MIN_INTERVAL_MS = RESEND_INTERVAL_MS * 2;
const DENSE_ROUND_DATA_RESPONSE_MS = RESEND_INTERVAL_MS * 2;
const PROPOSAL_PULL_RETRY_MS = STATUS_INTERVAL_MS;
const PROPOSAL_PULL_MAX_SILENCE_MS = PROPOSAL_PULL_RETRY_MS * 2;
const CURRENT_PAGE_PULL_RETRY_MS = STATUS_INTERVAL_MS / 2;
const CURRENT_PAGE_PULL_STALL_MS = STATUS_INTERVAL_MS;
const CURRENT_PAGE_PULL_MAX_SILENCE_MS = CURRENT_PAGE_PULL_STALL_MS * 2;
const MAX_TRACKED_CURRENT_PULL_PAGES = 64;
const MAX_TRACKED_PROPOSAL_ACKS = 64;
const COMMIT_RECHECK_MS = 1000;
// In dense meshes, ordinary vote pages can queue faster than signatures are verified. Keep
// probing while stalled, but briefly avoid asking several peers for the same live round data.
const DENSE_PULL_MIN_PEERS = 8;
/** Rounds above the current one whose votes and proposals are kept: bounds what a faulty validator can make us store. */
const MAX_ROUND_AHEAD = 64;
// Legacy peers expect a fixed-size STATUS and only emit steps 0–4. These reserved steps invite
// a ROUND_REQUEST without ever sending the new frame to a peer that hasn't advertised support.
const PROPOSAL_AVAILABLE = 0xfe;
const ROUND_REQUEST_PROBE = 0xff;
const MAX_PEER_MESSAGES = 128;
const MAX_PEER_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_MESSAGES = 512;
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
const ZERO_ID: Bytes = new Uint8Array(32);

/** Reconstruct only the public vote fields encoded in a signer's already-persisted vote sign bytes. */
function recoveredVote(signBytes: Bytes, signature: Bytes, own: Own): Vote | null {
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

type ConsensusMessage = Exclude<P2PMessage, { t: 'BLOCK_REQUEST' | 'BLOCK_RESPONSE' }>;

interface RoundExchange {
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

interface CurrentPagePull {
  prevotes: number;
  precommits: number;
  peer: string;
  sentAtMs: number;
  progressAtMs: number;
}

interface PeerWork {
  peer: string;
  message: ConsensusMessage;
  size: number;
  statusKey: string | null;
  pendingVote: Vote | null;
}

interface Own {
  index: number;
  address: Bytes;
  consKey: Bytes;
}

interface BlockEntry {
  block: Block;
  id: Bytes;
  idHex: string;
  /** Highest round of a proposal that carried this block. */
  maxRound: number;
}

interface RoundData {
  height: bigint;
  round: number;
  validatorCount: number;
  proposal: AcceptedProposal | undefined;
  prevotes: VoteSet | undefined;
  precommits: VoteSet | undefined;
}

interface AcceptedProposal {
  proposal: Proposal;
  entry: BlockEntry;
}

/** A failure of the block store or of afterCommit inside the commit step (ruling 28). */
class StoreFailure extends Error {
  readonly original: unknown;
  constructor(original: unknown) {
    super('block store or afterCommit failed');
    this.name = 'StoreFailure';
    this.original = original;
  }
}

/** Everything the engine knows about the height it is deciding. */
class HeightState {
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

const sortedRounds = (...maps: Map<number, unknown>[]): number[] => {
  const all = new Set<number>();
  for (const m of maps) for (const r of m.keys()) all.add(r);
  return [...all].sort((a, b) => a - b);
};

/**
 * Whether a block's body is the one its header commits to: transactions, evidence and last commit. With this
 * checked wherever a body enters the engine, a block id has exactly one possible body.
 */
const bodyMatchesHeader = (b: Block): boolean =>
  equal(txRoot(b.txs), b.header.dataHash) &&
  equal(evidenceHash(b.evidence), b.header.evidenceHash) &&
  equal(commitHash(b.lastCommit), b.header.lastCommitHash);

const entryOf = (block: Block, round: number): BlockEntry => {
  const id = headerHash(block.header);
  return { block, id, idHex: hex(id), maxRound: round };
};

/**
 * The consensus engine of one node. State changes run on one internal queue. Bounded network work is
 * fed into that queue one message at a time so local timers and control work can enter between messages.
 * Proposals and votes are checked before use (F1);
 * a vote or proposal for a block needs the block in hand and valid (I9). A halt is fail-stop: no further
 * votes, and 'halt' is emitted once.
 */
export class ConsensusEngine {
  readonly #d: EngineDeps;
  readonly #clock: Clock;
  readonly #pool = new EvidencePool();
  readonly #timers = new Set<unknown>();
  readonly #listeners: { [K in keyof EngineEvents]: ((p: EngineEvents[K]) => void)[] } = { block: [], step: [], evidence: [], halt: [] };
  readonly #lastResend = new Map<string, number>();
  readonly #genesisTimeMs: bigint;
  readonly #peerWork: PeerWork[] = [];
  #currentProposalQueued = false;
  readonly #peerUsage = new Map<string, { messages: number; bytes: number }>();
  readonly #pendingStatuses = new Set<string>();
  readonly #pendingVotes = new PendingVotes();
  // A neighbor can still be waiting for our final votes when we enter the next height.
  #lastCommittedRound: RoundData | null = null;
  #params: ChainParams | null = null;
  #h: HeightState | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #started = false;
  #stopped = false;
  #statusTimer: unknown = null;
  #lastCommitAtMs: number | null = null;
  #signingPausedUntil: bigint | null = null;
  #statusProbeTick = 0;
  readonly #precommitVerifier = new PrecommitVerifier();
  #peerWorkScheduled = false;
  #peerBytes = 0;

  constructor(d: EngineDeps) {
    this.#d = d;
    this.#clock = d.clock ?? systemClock;
    this.#genesisTimeMs = BigInt(d.genesis.genesisTimeMs);
  }

  // ------------------------------------------------------------ public

  /**
   * Resumes from the block store (ruling 21): with blocks up to H the app must be at H, and the engine
   * enters H + 1 with vals from the stored block; with an empty store it enters height 1 with the
   * genesis validators. With an unresolved signing floor, continue only after authenticating its
   * matching restart journal. Otherwise follow commits through the last signed height without signing.
   */
  async start(): Promise<void> {
    if (this.#started) throw new Error('the engine was already started');
    this.#started = true;
    const { app, store } = this.#d;
    const chain = app.chain();
    if (!equal(chain.chainId, this.#d.chainId)) throw new Error('engine start: the chain id differs from the application');
    this.#params = chain.params;
    const top = store.height();
    const appHeight = app.info().lastHeight;
    if (appHeight !== top) throw new Error(`engine start: the application is at height ${appHeight}, the block store at ${top}`);
    const lastSignedHeight = this.#d.privval?.lastSignedHeight() ?? null;
    if (lastSignedHeight !== null && lastSignedHeight > top) this.#signingPausedUntil = lastSignedHeight;
    if (top > 0n) {
      const last = await store.load(top);
      if (last === null) throw new Error(`engine start: block ${top} is missing from the store`);
      this.#enterHeight(top + 1n, { vals: last.nextValidators, lastVals: last.validators, nextVals: last.nextValidators.withUpdates(last.validatorUpdates).advance(1), last }, null);
    } else {
      const gv = this.#d.genesisValidators;
      if (gv === undefined || gv.length === 0) throw new Error('engine start: genesisValidators are needed with an empty block store');
      const vals = new ValidatorSet(gv.map((u) => ({ address: validatorAddress(u.consKey), consKey: u.consKey, power: u.power, priority: 0n })));
      this.#enterHeight(1n, { vals, lastVals: null, nextVals: vals.advance(1), last: null }, null);
    }
    await this.#restoreSigningJournal();
    this.#d.transport.onMessage((peer, m, size) => this.#onMessage(peer, m, size));
    const started = this.#height();
    if (started.journalHash !== null) this.#broadcastStatus();
    for (const m of started.resendMessages) this.#d.transport.broadcast(m);
    this.#d.mempool.on('tx', () => {
      if (!this.#stopped && this.#h?.step === 'NEW_HEIGHT') void this.#enqueue(() => this.#progress());
    });
    this.#scheduleStatus();
    void this.#enqueue(() => this.#progress());
  }

  /** Stops after the job in progress: no further votes, timers cleared. Idempotent. */
  stop(): Promise<void> {
    const run = this.#queue.then(() => this.#shutdown());
    this.#queue = run;
    return run;
  }

  state(): EngineState {
    const h = this.#height();
    const chars = (m: Map<number, VoteSet>): string => {
      const set = m.get(h.round);
      return h.vals.validators.map((_, i) => {
        const v = set?.get(i);
        return v === undefined ? '_' : v.blockId === null ? 'n' : 'x';
      }).join('');
    };
    return {
      height: h.height,
      round: h.round,
      step: h.step,
      lockedRound: h.lockedRound,
      validRound: h.validRound,
      signingPausedUntil: this.#signingPausedUntil,
      proposer: hex(h.proposerAt(h.round).address),
      votes: { prevote: chars(h.prevotes), precommit: chars(h.precommits) },
    };
  }

  /** vals(h) for the heights the engine holds: the current one, the one before and the next. */
  validatorsAt(height: bigint): ValidatorSet {
    const h = this.#height();
    if (height === h.height) return h.vals;
    if (height === h.height + 1n) return h.nextVals;
    if (height === h.height - 1n && h.lastVals !== null) return h.lastVals;
    throw new RangeError(`the engine does not hold the validator set of height ${height}`);
  }

  on<K extends keyof EngineEvents>(ev: K, cb: (p: EngineEvents[K]) => void): void {
    const list = this.#listeners[ev];
    if (list === undefined) throw new RangeError(`unknown engine event ${String(ev)}`);
    list.push(cb);
  }

  /**
   * A block with its commit from block sync (ruling 23). Only the current height applies. For an
   * already decided height, check whether a competing block also has a quorum of the trusted set.
   */
  async applySyncedBlock(block: Block, commit: Commit): Promise<SyncResult> {
    const r = await this.#enqueue(async (): Promise<SyncResult> => {
      const h = this.#height();
      if (block.header.height < 1n || block.header.height > h.height) return 'IGNORED';
      const entry = entryOf(block, commit.round);
      try {
        if (block.header.height < h.height || h.decided !== null) return await this.#checkCompetingCertificate(h, entry, commit);
        if (!bodyMatchesHeader(block)) return { rejected: 'body does not match the header' };
        // First: only a +2/3 commit gets further, so its round (which sizes the proposer walk below) is a real one.
        const currentVerifier = this.#precommitVerifier.forHeight(this.#d.backend, h.height);
        const c = await verifyCommit(currentVerifier, this.#d.chainId, h.vals, entry.id, h.height, commit);
        if (!c.ok) return { rejected: `commit: ${c.reason ?? 'invalid'}` };
        const previousVerifier = this.#precommitVerifier.forHeight(this.#d.backend, h.height - 1n);
        const v = await validateBlock(previousVerifier, block, await this.#context(block.evidence, this.#expectedProposer(block, commit.round)));
        if (!v.ok) return { rejected: v.reason };
        if (!(await this.#preview(block, h))) return { rejected: 'invalid application or validator-set transition' };
      } catch (e) {
        // A local backend failure says nothing about the block: no verdict, nobody blamed.
        if (e instanceof CryptoBackendError) return 'IGNORED';
        throw e;
      }
      await this.#commit(entry, commit, this.#clock.now());
      return 'APPLIED';
    });
    return r ?? 'IGNORED';
  }

  async #checkCompetingCertificate(h: HeightState, entry: BlockEntry, commit: Commit): Promise<SyncResult> {
    const competing = entry.block.header;
    const height = competing.height;
    const { backend, chainId, store } = this.#d;
    let local: CertifiedHeader;
    let validators: ValidatorSet;
    if (height === h.height) {
      const decided = h.decided!;
      local = { header: decided.entry.block.header, commit: h.precommits.get(decided.round)!.toCommit() };
      validators = h.vals;
    } else {
      const stored = height === h.height - 1n ? h.last : await store.load(height);
      if (stored === null) return 'IGNORED';
      local = { header: stored.block.header, commit: stored.commit };
      validators = stored.validators;
    }

    const localId = headerHash(local.header);
    if (equal(localId, entry.id)) return 'IGNORED';
    if (!equal(competing.chainId, chainId)) return { rejected: 'chain id' };
    if (!bodyMatchesHeader(entry.block)) return { rejected: 'body does not match the header' };
    const validatorsHash = validators.hash();
    if (!equal(competing.validatorsHash, validatorsHash)) return { rejected: 'validators hash' };
    const verifier = this.#precommitVerifier.forHeight(backend, height);
    const result = await verifyCommit(verifier, chainId, validators, entry.id, height, commit);
    if (!result.ok) return { rejected: `commit: ${result.reason ?? 'invalid'}` };
    if (!equal(local.header.chainId, chainId) || !equal(local.header.validatorsHash, validatorsHash)
      || !(await verifyCommit(verifier, chainId, validators, localId, height, local.commit)).ok) {
      throw new StoreError('CORRUPT', `invalid local certificate at height ${height}`);
    }
    if (height < h.height - 1n && !(await this.#anchorsStoredHeader(h, height, localId))) return 'IGNORED';

    this.#recordConflict({ height, local, competing: { header: competing, commit } });
    return 'CONFLICT';
  }

  #recordConflict(proof: CommitConflictProof): void {
    try {
      this.#d.transport.broadcast({ t: 'COMMIT_CONFLICT', proof });
    } catch {
      this.#count('conflict_relay_failed');
    } finally {
      this.#halt(new ConflictingCommitError(proof));
    }
  }

  /** A relayed proof carries headers, so a node needs only its own authenticated validator set. */
  async #onCommitConflict(proof: CommitConflictProof): Promise<void> {
    const h = this.#height();
    const { chainId, backend, store } = this.#d;
    const { height, local, competing } = proof;
    if (height < 1n || height > h.height || local.header.height !== height || competing.header.height !== height ||
        !equal(local.header.chainId, chainId) || !equal(competing.header.chainId, chainId)) return;
    const localId = headerHash(local.header);
    const competingId = headerHash(competing.header);
    if (equal(localId, competingId)) return;

    const stored = height === h.height ? null : height === h.height - 1n ? h.last : await store.load(height);
    if (height < h.height && stored === null) return;
    const vals = stored?.validators ?? h.vals;
    const valsHash = vals.hash();
    if (!equal(local.header.validatorsHash, valsHash) || !equal(competing.header.validatorsHash, valsHash)) return;
    try {
      const verifier = this.#precommitVerifier.forHeight(backend, height);
      if (!(await verifyCommit(verifier, chainId, vals, localId, height, local.commit)).ok ||
          !(await verifyCommit(verifier, chainId, vals, competingId, height, competing.commit)).ok) return;
    } catch (e) {
      if (!(e instanceof CryptoBackendError)) throw e;
      return;
    }
    if (stored !== null) {
      if (!equal(stored.block.header.validatorsHash, valsHash)) throw new StoreError('CORRUPT', `bad local set at height ${height}`);
      if (height < h.height - 1n && !(await this.#anchorsStoredHeader(h, height, headerHash(stored.block.header)))) return;
    }
    this.#recordConflict(proof);
  }

  /** Only a pair of verified certificates needs an older header's ancestry checked against our in-memory tip. */
  async #anchorsStoredHeader(h: HeightState, height: bigint, id: Bytes): Promise<boolean> {
    const store = this.#d.store;
    let expected = h.last!.block.header.lastBlockId;
    for (let at = h.height - 2n; at > height; at--) {
      const stored = await store.load(at);
      if (stored === null) return false;
      if (!equal(headerHash(stored.block.header), expected)) throw new StoreError('CORRUPT', `broken local block link at height ${at}`);
      expected = stored.block.header.lastBlockId;
    }
    if (!equal(id, expected)) throw new StoreError('CORRUPT', `broken local block link at height ${height}`);
    return true;
  }

  // ------------------------------------------------------------ queue, timers, events

  #height(): HeightState {
    if (this.#h === null) throw new Error('the engine is not started');
    return this.#h;
  }

  #enqueue<T>(job: () => Promise<T>): Promise<T | undefined> {
    const run = this.#queue.then(async () => {
      if (this.#stopped) return undefined;
      try {
        return await job();
      } catch (e) {
        this.#halt(e);
        return undefined;
      }
    });
    this.#queue = run;
    return run;
  }

  #schedule(ms: number, job: () => Promise<void>): void {
    const handle = this.#clock.setTimeout(() => {
      this.#timers.delete(handle);
      void this.#enqueue(job);
    }, ms);
    this.#timers.add(handle);
  }

  #clearTimers(): void {
    for (const t of this.#timers) this.#clock.clearTimeout(t);
    this.#timers.clear();
  }

  #scheduleStatus(): void {
    this.#statusTimer = this.#clock.setTimeout(() => {
      if (this.#stopped) return;
      const connected = new Set(this.#d.transport.peers());
      for (const peer of this.#lastResend.keys()) if (!connected.has(peer)) this.#lastResend.delete(peer);
      const h = this.#height();
      const exchanges = h.exchanges;
      for (const peer of exchanges.keys()) if (!connected.has(peer)) exchanges.delete(peer);
      if (connected.size >= DENSE_PULL_MIN_PEERS) {
        const now = this.#clock.now();
        for (const [peer, exchange] of exchanges) {
          const waitingForResponse = exchange.lastDenseInviteAt > exchange.lastRoundDataRequestAt;
          const fallbackReady = exchange.lastDenseFallbackAt === -Infinity
            || now - exchange.lastDenseFallbackAt >= DENSE_LEGACY_REPLAY_MIN_INTERVAL_MS;
          if (!exchange.supportsRoundData || !waitingForResponse || !fallbackReady ||
              now - exchange.lastDenseInviteAt < DENSE_ROUND_DATA_RESPONSE_MS) continue;
          this.#resendLegacyMessages(peer, h, exchange, now);
        }
      }
      this.#broadcastStatus(true);
      this.#scheduleStatus();
    }, STATUS_INTERVAL_MS);
  }

  async #shutdown(): Promise<void> {
    this.#stopped = true;
    this.#clearTimers();
    if (this.#statusTimer !== null) this.#clock.clearTimeout(this.#statusTimer);
    this.#statusTimer = null;
    this.#peerWork.length = 0;
    this.#currentProposalQueued = false;
    this.#peerUsage.clear();
    this.#pendingStatuses.clear();
    this.#pendingVotes.clear();
    this.#peerBytes = 0;
  }

  #halt(e: unknown): void {
    if (this.#stopped) return;
    void this.#shutdown();
    const reason: HaltReason = e instanceof ConflictingCommitError ? 'CONFLICT'
      : e instanceof HaltError ? e.reason
      : e instanceof StoreFailure || e instanceof StoreError ? 'STORE' : 'INTERNAL';
    this.#emit('halt', { reason, error: e instanceof StoreFailure ? e.original : e });
  }

  #emit<K extends keyof EngineEvents>(ev: K, payload: EngineEvents[K]): void {
    for (const cb of this.#listeners[ev]) {
      try {
        cb(payload);
      } catch (err) {
        // A failing listener must not hide the event from the others, nor vanish.
        queueMicrotask(() => {
          throw err;
        });
      }
    }
  }

  #count(name: string): void {
    this.#d.metrics?.count(name);
  }

  #broadcastStatus(periodic = false): void {
    const h = this.#h;
    if (h === null || this.#stopped) return;
    this.#d.transport.broadcast({ t: 'STATUS', height: h.height, round: h.round, step: STEP_CODE[h.step] });
    if (periodic) {
      const peers = this.#d.transport.peers();
      // Start immediately after our stable position in the sorted full-mesh view, then rotate by one
      // bounded batch each tick. For sparse/small networks, every connected peer is still invited.
      const probe: P2PMessage = { t: 'STATUS', height: h.height, round: h.round, step: ROUND_REQUEST_PROBE };
      const targets = rotatingProbePeers(peers, this.#d.transport.id, this.#statusProbeTick);
      if (targets.length > 0) this.#statusProbeTick++;
      for (const peer of targets) this.#d.transport.send(peer, probe);
    }
  }

  #setStep(step: EngineStep): void {
    const h = this.#height();
    h.step = step;
    this.#emit('step', { height: h.height, round: h.round, step });
    this.#broadcastStatus();
  }

  // ------------------------------------------------------------ heights

  #ownAt(vals: ValidatorSet): Own | null {
    const pv = this.#d.privval;
    if (pv === null) return null;
    let keys: Set<string>;
    try {
      keys = new Set(pv.consKeys().map(hex));
    } catch (e) {
      if (e instanceof PrivValError) return null; // closed: nothing can be signed any more
      throw e;
    }
    // F14: the key vals(h) expects of us, so a rotated validator signs H and H+1 with the old key, H+2 on with the new one.
    const index = vals.validators.findIndex((v) => keys.has(hex(v.consKey)));
    if (index < 0) return null;
    const v = vals.validators[index]!;
    return { index, address: v.address, consKey: v.consKey };
  }

  /** Enters a new height in NEW_HEIGHT; after a commit, round 0 waits until commitMs has passed since the decision. */
  #enterHeight(
    height: bigint,
    s: { vals: ValidatorSet; lastVals: ValidatorSet | null; nextVals: ValidatorSet; last: StoredBlock | null },
    decidedAtMs: number | null,
    supportedPeers: readonly string[] = [],
  ): void {
    this.#clearTimers();
    if (this.#signingPausedUntil !== null && height > this.#signingPausedUntil) this.#signingPausedUntil = null;
    const own = this.#signingPausedUntil === null ? this.#ownAt(s.vals) : null;
    this.#precommitVerifier.enterHeight(height, s.vals.validators.length);
    const h = new HeightState({ height, ...s, genesisTimeMs: this.#genesisTimeMs, own });
    const connected = new Set(this.#d.transport.peers());
    for (const peer of supportedPeers) {
      if (connected.has(peer)) h.exchange(peer).supportsRoundData = true;
    }
    const prior = this.#h;
    this.#h = h;
    this.#setStep('NEW_HEIGHT');
    if (prior !== null && prior.height + 1n === height) {
      const candidate = prior.nextProposalCandidate;
      prior.nextProposalCandidate = null;
      if (candidate !== null) {
        void this.#enqueue(async () => {
          if (this.#h !== h) return;
          await this.#onProposal(candidate.proposal, candidate.block, candidate.peer);
          if (this.#h !== h || h.proposals.has(0)) return;
          // A stale or invalid early body must not eclipse another peer's route. Ask a distinct,
          // already-advertising source when one is known; otherwise ordinary current-height STATUS
          // probes remain free to select a fresh source.
          const connected = new Set(this.#d.transport.peers());
          const fallback = [prior.nextProposalFallbackPeer, prior.nextProposalPeer]
            .find((peer): peer is string => peer !== null && peer !== candidate.peer && connected.has(peer));
          if (fallback !== undefined) {
            this.#pullProposal(fallback, height, 0);
            h.noteProposalRequest(0, fallback, this.#clock.now());
          }
        });
      } else if (prior.nextProposalPeer !== null) {
        this.#pullProposal(prior.nextProposalPeer, height, 0);
      }
    }
    const wait = decidedAtMs === null ? 0 : decidedAtMs + this.#d.config.commitMs - this.#clock.now();
    if (wait <= 0) h.waitOver = true;
    else {
      this.#schedule(wait, async () => {
        if (this.#h !== h) return;
        h.waitOver = true;
        await this.#progress();
      });
    }
  }

  async #restoreSigningJournal(): Promise<void> {
    const path = this.#d.consensusJournalPath;
    const h = this.#height();
    if (path === undefined || this.#signingPausedUntil !== h.height) return;
    const floor = this.#d.privval?.lastSigningRecovery();
    if (floor === undefined || floor === null || floor.height !== h.height || floor.round === 0xffff_ffff) return;
    const own = this.#ownAt(h.vals);
    if (own === null) return;
    try {
      const journal = await readRestartJournal(path, floor.journalHash, this.#params!.maxBlockBytes, h.vals.validators.length);
      if (journal.height !== h.height || !equal(journal.parentId, h.lastBlockId) || !equal(journal.chainId, this.#d.chainId)) {
        throw new Error('journal belongs to another height, parent or chain');
      }
      if (journal.lock !== null) {
        const { round, block, prevotes } = journal.lock;
        if (round > floor.round || (round === floor.round && floor.step !== 3)) throw new Error('journal lock is above the signing floor');
        const entry = entryOf(block, round);
        const pol = await this.#verifyJournalPol(h, round, entry.id, prevotes);
        if (!(await this.#proposalVerdict(entry, round))) throw new Error('journal block failed proposal validation');
        h.lockedRound = h.validRound = round;
        h.lockedValue = h.validValue = entry;
        h.prevotes.set(round, pol);
        h.blocks.set(entry.idHex, entry);
        for (const vote of prevotes) h.resendMessages.push({ t: 'VOTE', vote });
      }
      // The journal preserves the lock/POL; signer state preserves the last exact signature.
      // Restore a vote only when it is later than the lock (or no lock exists), so lagging peers
      // can receive later-round votes without changing same-round lock recovery. A proposal floor has no vote.
      const recoverSignedVote = journal.lock === null || floor.round > journal.lock.round;
      const signed = recoverSignedVote ? this.#d.privval?.lastSignedMessage() : null;
      if (recoverSignedVote && (floor.step === 2 || floor.step === 3) && signed == null) {
        throw new Error('the signing floor requires a persisted vote for recovery');
      }
      if (signed !== undefined && signed !== null) {
        if (signed.height !== floor.height || signed.round !== floor.round || signed.step !== floor.step ||
            !equal(signed.chainId, this.#d.chainId) || !equal(signed.journalHash, floor.journalHash)) {
          throw new Error('signed recovery message does not match the signing floor');
        }
        const vote = recoveredVote(signed.signBytes, signed.signature, own);
        if (vote === null || vote.height !== h.height || vote.round !== floor.round ||
            (vote.type === VOTE_TYPE.PREVOTE ? 2 : 3) !== floor.step ||
            !equal(signed.signBytes, voteSignBytes(this.#d.chainId, vote)) ||
            !(await this.#verify(own.consKey, signed.signBytes, signed.signature))) {
          throw new Error('signed recovery vote is invalid');
        }
        this.#addVote(h.voteSet(vote.type, vote.round), vote);
        h.resendMessages.push({ t: 'VOTE', vote });
      }
      h.round = floor.round + 1;
      h.own = own;
      h.heard = true;
      h.journalHash = floor.journalHash;
      this.#signingPausedUntil = null;
      this.#count('restart_journal_restored');
    } catch {
      this.#count('restart_journal_unusable');
    }
  }

  async #verifyJournalPol(h: HeightState, round: number, id: Bytes, prevotes: Vote[]): Promise<VoteSet> {
    const { backend, chainId } = this.#d;
    const pol = new VoteSet(h.height, round, VOTE_TYPE.PREVOTE, h.vals);
    for (const v of prevotes) {
      const val = h.vals.validators[v.validatorIndex];
      if (v.type !== VOTE_TYPE.PREVOTE || v.height !== h.height || v.round !== round || v.blockId === null || !equal(v.blockId, id) ||
          val === undefined || !equal(v.validatorAddress, val.address) || pol.get(v.validatorIndex) !== undefined ||
          !(await consVerify(backend, val.consKey, voteSignBytes(chainId, v), CTX.cons, v.signature))) {
        throw new Error('invalid journal prevote');
      }
      pol.add(v);
    }
    const idWithQuorum = pol.twoThirdsMajority();
    if (!(idWithQuorum instanceof Uint8Array) || !equal(idWithQuorum, id)) throw new Error('journal has no prevote quorum');
    return pol;
  }

  /** Rule 10: whether a new height has a reason to start round 0 when empty blocks are not wanted. */
  #roundZeroDue(h: HeightState): boolean {
    if (this.#d.config.createEmptyBlocks || h.heard || h.height === 1n) return true;
    if (this.#d.mempool.size().txs > 0 || this.#pool.pending().length > 0) return true;
    // F2: the previous block changed the state, so the next block must carry the new AppHash now.
    if (h.last !== null && !equal(this.#d.app.info().lastAppHash, h.last.block.header.appHash)) return true;
    return this.#clock.now() - Number(h.lastBlockTimeMs) >= this.#d.config.emptyBlockIntervalMs;
  }

  async #maybeStartHeight(): Promise<boolean> {
    const h = this.#height();
    if (!h.waitOver) return false;
    if (this.#roundZeroDue(h)) {
      await this.#startRound(h.round);
      return true;
    }
    if (!h.intervalTimer) {
      h.intervalTimer = true;
      const due = Number(h.lastBlockTimeMs) + this.#d.config.emptyBlockIntervalMs - this.#clock.now();
      this.#schedule(Math.max(0, due) + 1, async () => {
        if (this.#h !== h) return;
        h.intervalTimer = false;
        await this.#progress();
      });
    }
    return false;
  }

  // ------------------------------------------------------------ messages

  #onMessage(peer: string, m: P2PMessage, size: number): void {
    if (this.#stopped || m.t === 'BLOCK_REQUEST' || m.t === 'BLOCK_RESPONSE') return;
    const h = this.#h;
    if (m.t === 'VOTE') {
      if (h !== null && m.vote.height < h.height) return;
      if (h !== null && this.#hasExactVote(h, m.vote)) {
        this.#count('peer_known_votes');
        return;
      }
      if (this.#pendingVotes.has(m.vote)) {
        this.#count('peer_pending_vote_duplicates');
        return;
      }
    }
    if (h !== null && m.t === 'PROPOSAL' && (m.proposal.height < h.height
      || (m.proposal.height === h.height && h.proposals.has(m.proposal.round)))) return;
    const statusKey = m.t === 'STATUS' ? `${peer}/${m.height}/${m.round}/${m.step}` : null;
    if (statusKey !== null && this.#pendingStatuses.has(statusKey)) {
      this.#count('peer_status_duplicates');
      return;
    }
    const usage = this.#peerUsage.get(peer) ?? { messages: 0, bytes: 0 };
    const pendingCount = this.#peerWork.length + Number(this.#currentProposalQueued);
    if (usage.messages >= MAX_PEER_MESSAGES || usage.bytes + size > MAX_PEER_BYTES
      || pendingCount >= MAX_PENDING_MESSAGES || this.#peerBytes + size > MAX_PENDING_BYTES) {
      this.#count('peer_queue_dropped');
      return;
    }
    let message: ConsensusMessage = m;
    let pendingVote: Vote | null = null;
    if (m.t === 'VOTE') {
      // Own the exact bytes queued for work; transport objects may be shared or mutated by callers.
      const queuedVote = snapshotVote(m.vote);
      const result = this.#pendingVotes.add(queuedVote);
      if (result === 'duplicate') {
        this.#count('peer_pending_vote_duplicates');
        return;
      }
      if (result === 'tracked') pendingVote = queuedVote;
      message = { ...m, vote: queuedVote };
    }
    usage.messages++;
    usage.bytes += size;
    this.#peerUsage.set(peer, usage);
    this.#peerBytes += size;
    if (statusKey !== null) this.#pendingStatuses.add(statusKey);
    const work = { peer, message, size, statusKey, pendingVote };
    // A proposal received in PROPOSE competes with the local timer. Put one such frame directly
    // on the same serial queue as the timer, in arrival order. The ordinary peer queue yields
    // between messages and could otherwise let the timeout sign nil ahead of an admitted frame.
    if (!this.#currentProposalQueued && m.t === 'PROPOSAL' && h?.step === 'PROPOSE' &&
        m.proposal.height === h.height && m.proposal.round === h.round) {
      this.#currentProposalQueued = true;
      void this.#enqueue(async () => {
        try {
          await this.#processPeerWork(work);
        } finally {
          this.#currentProposalQueued = false;
        }
      });
      return;
    }
    this.#peerWork.push(work);
    this.#schedulePeerWork();
  }

  #schedulePeerWork(): void {
    if (this.#stopped || this.#peerWorkScheduled || this.#peerWork.length === 0) return;
    this.#peerWorkScheduled = true;
    void this.#enqueue(() => this.#processPeerWork(this.#peerWork.shift()!)).then(() => {
      this.#peerWorkScheduled = false;
      this.#schedulePeerWork();
    });
  }

  async #processPeerWork(work: PeerWork): Promise<void> {
    const usage = this.#peerUsage.get(work.peer)!;
    usage.messages--;
    usage.bytes -= work.size;
    if (usage.messages === 0) this.#peerUsage.delete(work.peer);
    this.#peerBytes -= work.size;
    if (work.statusKey !== null) this.#pendingStatuses.delete(work.statusKey);
    if (work.pendingVote === null) await this.#handlePeerMessage(work.peer, work.message);
    else await this.#pendingVotes.process(work.pendingVote, () => this.#handlePeerMessage(work.peer, work.message));
  }

  async #handlePeerMessage(peer: string, m: ConsensusMessage): Promise<void> {
    const announcement = m.t === 'PROPOSAL' ? m.proposal : m.t === 'STATUS' && m.step === PROPOSAL_AVAILABLE ? m : null;
    if (announcement !== null) {
      const h = this.#height();
      if (announcement.height === h.height + 1n && announcement.round === 0) {
        if (h.nextProposalPeer === null) h.nextProposalPeer = peer;
        else if (h.nextProposalPeer !== peer) h.nextProposalFallbackPeer ??= peer;
        if (m.t === 'PROPOSAL' && h.nextProposalCandidate === null && m.block.length <= MAX_PEER_BYTES) {
          // The peer queue holds transport-owned messages by reference. Own this sole candidate so
          // it stays bounded and immutable across the height transition.
          h.nextProposalCandidate = {
            peer,
            proposal: { ...m.proposal, blockId: new Uint8Array(m.proposal.blockId), signature: new Uint8Array(m.proposal.signature) },
            block: new Uint8Array(m.block),
          };
        }
        return;
      }
    }
    switch (m.t) {
      case 'TX':
        // Handed to the mempool in arrival order; its own queue runs the check. Peer transactions are not relayed.
        // add() reports every verdict as a result, so a rejection is a local bug: fail-stop like a failed job.
        this.#d.mempool.add(m.tx, peer).catch((e: unknown) => this.#halt(e));
        break;
      case 'PROPOSAL':
        await this.#onProposal(m.proposal, m.block, peer);
        break;
      case 'VOTE':
        await this.#onVote(m.vote);
        break;
      case 'STATUS':
        this.#onStatus(peer, m.height, m.round, m.step);
        break;
      case 'ROUND_REQUEST':
        this.#onRoundRequest(peer, m);
        break;
      case 'EVIDENCE':
        await this.#onEvidence(m.evidence);
        break;
      case 'COMMIT_CONFLICT':
        await this.#onCommitConflict(m.proof);
        break;
    }
  }

  async #verify(consKey: Bytes, msg: Bytes, sig: Bytes): Promise<boolean> {
    const t0 = performance.now();
    try {
      return await consVerify(this.#d.backend, consKey, msg, CTX.cons, sig);
    } catch (e) {
      // No weaker path: a backend failure means "not verified".
      if (e instanceof CryptoBackendError) {
        this.#count('verify_backend_errors');
        return false;
      }
      throw e;
    } finally {
      this.#d.metrics?.observe('verify_ms', performance.now() - t0);
    }
  }

  /** F1: a proposal counts only when the expected proposer of its round signed it and its block hashes to its id. */
  async #onProposal(p: Proposal, blockBytes: Bytes, peer: string): Promise<void> {
    const h = this.#height();
    if (p.height !== h.height) return;
    if (p.round > h.round + MAX_ROUND_AHEAD || p.polRound >= p.round) return;
    // Ruling 26: the same proposal again is dropped unverified; another one for the round (an equivocating
    // proposer) is ignored too, the first stays.
    if (h.proposals.has(p.round)) return;
    if (blockBytes.length > this.#params!.maxBlockBytes) {
      this.#count('proposals_ignored');
      return;
    }
    let block: Block;
    try {
      block = decodeBlock(blockBytes);
    } catch (e) {
      if (e instanceof DecodeError) {
        this.#count('proposals_ignored');
        return;
      }
      throw e;
    }
    // The signature covers the header only: a body that is not the one the header commits to (a genuine proposal
    // resent with another body) must not take the round slot or become the block of this id.
    if (block.header.height !== h.height || !equal(headerHash(block.header), p.blockId)) {
      this.#count('proposals_ignored');
      return;
    }
    const proposer = h.proposerAt(p.round);
    if (!(await this.#verify(proposer.consKey, proposalSignBytes(this.#d.chainId, p), p.signature))) {
      this.#count('proposals_ignored');
      return;
    }
    const maker = p.polRound === -1 ? proposer.address : this.#expectedProposer(block, p.polRound);
    if (!equal(maker, block.header.proposerAddress) || !bodyMatchesHeader(block)) {
      this.#count('proposals_ignored');
      return;
    }
    this.#acceptProposal(h, p, block);
    if (h.decided !== null) return; // The body is available for certificate comparison before the decision is stored.
    if (p.round === h.round && h.step === 'PROPOSE' && p.polRound >= 0
      && h.prevotes.get(p.polRound)?.twoThirdsMajority() === undefined) {
      this.#requestMissingPolPages(h, peer, p.polRound);
    }
    // Announce the stored proposal to indirect neighbors without flooding its block body.
    this.#d.transport.broadcast({ t: 'STATUS', height: h.height, round: p.round, step: PROPOSAL_AVAILABLE });
    h.heard = true;
    await this.#progress();
  }

  #acceptProposal(h: HeightState, p: Proposal, block: Block): void {
    let entry = h.blocks.get(hex(p.blockId));
    if (entry === undefined) {
      entry = entryOf(block, p.round);
      h.blocks.set(entry.idHex, entry);
    } else if (p.round > entry.maxRound) entry.maxRound = p.round;
    h.proposals.set(p.round, { proposal: p, entry });
  }

  #hasExactVote(h: HeightState, v: Vote): boolean {
    const rounds = v.type === VOTE_TYPE.PREVOTE ? h.prevotes : h.precommits;
    return rounds.get(v.round)?.containsExact(v) === true;
  }

  /** F1: height, round window, index and address against vals(h), then the dual signature. */
  async #onVote(v: Vote): Promise<void> {
    const h = this.#height();
    if (v.height !== h.height || v.round > h.round + MAX_ROUND_AHEAD) return;
    const val = h.vals.validators[v.validatorIndex];
    if (val === undefined || !equal(val.address, v.validatorAddress)) {
      this.#count('votes_ignored');
      return;
    }
    if (this.#hasExactVote(h, v)) return; // A queued vote may have been accepted since admission.

    // Peer admission detached these transport-owned bytes before queuing; keep this same vote for
    // verification, VoteSet admission and any verification receipt.
    const vote = v;
    const consKey = Uint8Array.from(val.consKey);
    const signBytes = voteSignBytes(this.#d.chainId, vote);
    if (!(await this.#verify(consKey, signBytes, vote.signature))) {
      this.#count('votes_ignored');
      return;
    }
    if (vote.type === VOTE_TYPE.PRECOMMIT) {
      this.#precommitVerifier.rememberVerified(vote, consKey, signBytes, vote.signature);
    }
    const set = h.voteSet(vote.type, vote.round);
    const newCurrentRoundVote = vote.round === h.round && set.get(vote.validatorIndex) === undefined;
    this.#addVote(set, vote);
    if (newCurrentRoundVote) h.noteCurrentRoundVote(vote.round, vote.validatorIndex, this.#clock.now());
    h.heard = true;
    await this.#progress();
  }

  #addVote(set: VoteSet, v: Vote): void {
    const r = set.add(v);
    if (typeof r === 'object') this.#pool.addConflict(r.conflict, v);
  }

  /** Handle compact round-data requests and retain the legacy catch-up path (ruling 25). */
  #onStatus(peer: string, height: bigint, round: number, step: number): void {
    const h = this.#height();
    const exchange = h.exchange(peer);
    const phaseStatus = step <= STEP_CODE.COMMIT;
    const caughtUp = round > h.round || (round === h.round && step >= STEP_CODE[h.step]);
    if (phaseStatus && (height > h.height || (height === h.height && caughtUp))) {
      // A real phase report supersedes an unanswered invitation. Reserved probe and
      // availability statuses carry no phase evidence and must not clear it.
      exchange.lastDenseInviteAt = -Infinity;
    }
    if (height !== h.height && !(step === ROUND_REQUEST_PROBE && height === h.height + 1n)) return;
    if (step === ROUND_REQUEST_PROBE) exchange.supportsRoundData = true;
    if (step === PROPOSAL_AVAILABLE || step === ROUND_REQUEST_PROBE) {
      const proposalOnly = step === PROPOSAL_AVAILABLE;
      if (proposalOnly && h.resendMessages.some((m) => m.t === 'PROPOSAL' && m.proposal.round === round)) {
        const known = h.exchange(peer).knownProposalRounds;
        known.add(round);
        if (known.size > MAX_TRACKED_PROPOSAL_ACKS) {
          const oldest = Math.min(...known);
          known.delete(oldest);
        }
      }
      if (!proposalOnly || (round === h.round && h.decided === null && !h.proposals.has(round))) {
        this.#requestRoundData(h, peer, proposalOnly, height);
      }
      return;
    }
    this.#resendLaggingPeer(peer, h, round, step);
  }

  #resendLaggingPeer(peer: string, h: HeightState, round: number, step: number): void {
    const behind = round < h.round || (round === h.round && step < STEP_CODE[h.step]);
    if (!behind || h.resendMessages.length === 0) return;
    const now = this.#clock.now();
    const exchange = h.exchange(peer);
    if (this.#d.transport.peers().length >= DENSE_PULL_MIN_PEERS && exchange.supportsRoundData) {
      const waitingForResponse = exchange.lastDenseInviteAt > exchange.lastRoundDataRequestAt;
      const missingResponse = waitingForResponse
        && now - exchange.lastDenseInviteAt >= DENSE_ROUND_DATA_RESPONSE_MS;
      const fallbackReady = exchange.lastDenseFallbackAt === -Infinity
        || now - exchange.lastDenseFallbackAt >= DENSE_LEGACY_REPLAY_MIN_INTERVAL_MS;
      if (fallbackReady && missingResponse) {
        this.#resendLegacyMessages(peer, h, exchange, now);
        return;
      }
      if (!waitingForResponse && now - exchange.lastDenseInviteAt >= RESEND_INTERVAL_MS) {
        this.#d.transport.send(peer, { t: 'STATUS', height: h.height, round: h.round, step: ROUND_REQUEST_PROBE });
        exchange.lastDenseInviteAt = now;
        if (exchange.lastDenseFallbackAt === -Infinity) exchange.lastDenseFallbackAt = now;
      }
      return;
    }
    const last = this.#lastResend.get(peer);
    if (last !== undefined && now - last < RESEND_INTERVAL_MS) return;
    this.#lastResend.set(peer, now);
    this.#resendLegacyMessages(peer, h, exchange, now);
  }

  #resendLegacyMessages(peer: string, h: HeightState, exchange: RoundExchange, now: number): void {
    if (exchange.supportsRoundData && this.#d.transport.peers().length >= DENSE_PULL_MIN_PEERS) {
      exchange.lastDenseFallbackAt = now;
    }
    // After a missing-response fallback, the next lag report gets a fresh targeted invitation.
    exchange.lastDenseInviteAt = -Infinity;
    this.#lastResend.set(peer, now);
    const knownProposals = h.exchange(peer).knownProposalRounds;
    for (const m of h.resendMessages) {
      if (m.t === 'PROPOSAL' && knownProposals.has(m.proposal.round)) continue;
      this.#d.transport.send(peer, m);
      if (m.t === 'VOTE') this.#count('legacy_vote_resends');
    }
  }

  /** Rotate fixed-size pages so large validator sets can request every index without large frames. */
  #requestRoundData(h: HeightState, peer: string, proposalOnly: boolean, statusHeight: bigint): void {
    const exchange = h.exchange(peer);
    if (proposalOnly) {
      if (h.proposalPullRound === h.round) return;
      h.proposalPullRound = h.round;
      const connected = this.#d.transport.peers();
      const now = this.#clock.now();
      if (h.shouldRequestProposal(h.round, peer, now, connected)) {
        this.#pullProposal(peer, h.height, h.round);
        h.noteProposalRequest(h.round, peer, now);
      }
      return;
    }
    const now = this.#clock.now();
    if (now - exchange.lastProbeAt < STATUS_INTERVAL_MS / 2) return;
    exchange.lastProbeAt = now;
    let firstValidator = exchange.nextValidator;
    if (firstValidator === null) {
      const peerRank = Math.max(0, this.#d.transport.peers().indexOf(peer));
      firstValidator = initialVotePageStart(peerRank, h.vals.validators.length);
    }
    const end = Math.min(firstValidator + VOTE_PAGE_SIZE, h.vals.validators.length);
    exchange.nextValidator = end === h.vals.validators.length ? 0 : end;
    const proposal = h.proposals.get(h.round);
    // A re-proposal cannot be prevoted before its earlier proof of lock is available.
    const polRound = proposal?.proposal.polRound ?? -1;
    const needsPol = h.step === 'PROPOSE' && polRound >= 0 && h.prevotes.get(polRound)?.twoThirdsMajority() === undefined;
    const round = h.decided?.round ?? (needsPol ? polRound : h.round);
    const prevotes = h.prevotes.get(round);
    const precommits = h.precommits.get(round);
    const hasCurrentRoundPolka = round === h.round && !needsPol
      && (h.polka.has(round) || (h.lockedRound === round && h.lockedValue !== null));
    let missingPrevotes = 0;
    let missingPrecommits = 0;
    for (let i = firstValidator; i < end; i++) {
      const bit = 1 << (i - firstValidator);
      if (h.decided === null && !hasCurrentRoundPolka && prevotes?.get(i) === undefined) missingPrevotes |= bit;
      if (!needsPol && precommits?.get(i) === undefined) missingPrecommits |= bit;
    }
    const needProposal = h.decided === null && proposal === undefined;
    const connected = this.#d.transport.peers();
    const requestProposal = needProposal && h.shouldRequestProposal(round, peer, now, connected);
    if (missingPrevotes || missingPrecommits || requestProposal) {
      const currentVotePull = (statusHeight === h.height || statusHeight === h.height + 1n)
        && connected.length >= DENSE_PULL_MIN_PEERS
        && h.decided === null && round === h.round && !needsPol
        && (missingPrevotes !== 0 || missingPrecommits !== 0);
      const suppressVotePage = currentVotePull && h.shouldSuppressCurrentRoundPull(
        round, firstValidator, missingPrevotes, missingPrecommits, peer, now, connected,
      );
      const requestPrevotes = suppressVotePage ? 0 : missingPrevotes;
      const requestPrecommits = suppressVotePage ? 0 : missingPrecommits;
      if (requestPrevotes || requestPrecommits || requestProposal) {
        this.#d.transport.send(peer, {
          t: 'ROUND_REQUEST', height: h.height, round, firstValidator,
          missingPrevotes: requestPrevotes, missingPrecommits: requestPrecommits, needProposal: requestProposal,
        });
        if (currentVotePull && !suppressVotePage) {
          h.noteCurrentRoundPull(round, firstValidator, requestPrevotes, requestPrecommits, peer, now);
        }
        if (requestProposal) h.noteProposalRequest(round, peer, now);
      }
    }
  }

  /** Quickly fetch missing pages for the just-accepted proposal's earlier proof of lock. */
  #requestMissingPolPages(h: HeightState, source: string, round: number): void {
    if (this.#h !== h || h.step !== 'PROPOSE' || h.decided !== null || round >= h.round) return;
    const votes = h.prevotes.get(round);
    if (votes?.twoThirdsMajority() !== undefined) return;
    const validatorCount = h.vals.validators.length;
    const pageCount = Math.ceil(validatorCount / VOTE_PAGE_SIZE);
    const maxPages = Math.min(4, pageCount);
    const missingByPage = new Map<number, number>();
    for (let page = 0; page < pageCount; page++) {
      const firstValidator = page * VOTE_PAGE_SIZE;
      const end = Math.min(firstValidator + VOTE_PAGE_SIZE, validatorCount);
      let missing = 0;
      for (let i = firstValidator; i < end; i++) {
        if (votes?.get(i) === undefined) missing |= 1 << (i - firstValidator);
      }
      if (missing !== 0) missingByPage.set(page, missing);
    }
    if (missingByPage.size === 0) return;

    const connected = [...this.#d.transport.peers()].sort();
    const connectedSet = new Set(connected);
    const peers = connectedSet.has(source) ? [source, ...connected.filter((peer) => peer !== source)] : connected;
    const now = this.#clock.now();
    const eligible = peers.filter((peer) => now - (h.exchanges.get(peer)?.lastProbeAt ?? -Infinity) >= STATUS_INTERVAL_MS / 2)
      .slice(0, maxPages);
    const missingPages = [...missingByPage.entries()].slice(0, eligible.length);
    for (let i = 0; i < missingPages.length; i++) {
      const peer = eligible[i]!;
      const [page, missingPrevotes] = missingPages[i]!;
      const firstValidator = page * VOTE_PAGE_SIZE;
      this.#d.transport.send(peer, {
        t: 'ROUND_REQUEST', height: h.height, round, firstValidator,
        missingPrevotes, missingPrecommits: 0, needProposal: false,
      });
      h.exchange(peer).lastProbeAt = now;
    }
  }

  #pullProposal(peer: string, height: bigint, round: number): void {
    this.#d.transport.send(peer, { t: 'ROUND_REQUEST', height, round, firstValidator: 0,
      missingPrevotes: 0, missingPrecommits: 0, needProposal: true });
  }

  /** Reply only with stored, signed messages. Keep the just-committed round available across
   * the height transition so the last neighbor can finish the same round. */
  #onRoundRequest(peer: string, request: RoundRequest): void {
    const h = this.#height();
    const exchange = h.exchange(peer);
    exchange.supportsRoundData = true;
    exchange.lastRoundDataRequestAt = this.#clock.now();
    const { height, round, firstValidator, needProposal, missingPrevotes, missingPrecommits } = request;
    const data = height === h.height ? h.roundData(round) : this.#lastCommittedRound;
    if (data === null || data.height !== height || data.round !== round || firstValidator >= data.validatorCount) return;
    const now = this.#clock.now();
    if (now - exchange.lastRequestAt < RESEND_INTERVAL_MS / 2) return;
    exchange.lastRequestAt = now;
    const p = data.proposal;
    if (needProposal && p) this.#d.transport.send(peer, { t: 'PROPOSAL', proposal: p.proposal, block: encodeBlock(p.entry.block) });
    const end = Math.min(firstValidator + VOTE_PAGE_SIZE, data.validatorCount);
    for (let i = firstValidator; i < end; i++) {
      const bit = 1 << (i - firstValidator);
      const prevote = data.prevotes?.get(i);
      const precommit = data.precommits?.get(i);
      if ((missingPrevotes & bit) !== 0 && prevote) {
        this.#d.transport.send(peer, { t: 'VOTE', vote: prevote });
        this.#count('round_request_prevotes_sent');
      }
      if ((missingPrecommits & bit) !== 0 && precommit) {
        this.#d.transport.send(peer, { t: 'VOTE', vote: precommit });
        this.#count('round_request_precommits_sent');
      }
    }
  }

  /** Ruling 13: gossiped evidence passes validateBlock's evidence rules, judged at this height, before it joins the pool. */
  async #onEvidence(bytes: Bytes): Promise<void> {
    const h = this.#height();
    let ev: DuplicateVoteEvidence;
    try {
      ev = decodeEvidence(bytes);
    } catch (e) {
      if (e instanceof DecodeError) return;
      throw e;
    }
    if (this.#pool.knows(ev)) return;
    let detail: string | null;
    try {
      detail = await checkEvidence(this.#d.backend, await this.#context([ev], ZERO_ID), { height: h.height, timeMs: h.lastBlockTimeMs }, ev, new Set());
    } catch (e) {
      if (e instanceof CryptoBackendError) return;
      throw e;
    }
    if (detail !== null) {
      this.#count('evidence_ignored');
      return;
    }
    if (this.#pool.add(ev)) {
      this.#emit('evidence', ev);
      await this.#progress();
    }
  }

  // ------------------------------------------------------------ validity (I9)

  /** The validation context of the current height (ruling 11); past sets and times only for the evidence heights. */
  async #context(evidence: DuplicateVoteEvidence[], expectedProposer: Bytes): Promise<BlockValidationContext> {
    const h = this.#height();
    const sets = new Map<bigint, ValidatorSet>();
    const times = new Map<bigint, bigint>();
    for (const ev of evidence) {
      const eh = ev.voteA.height;
      if (sets.has(eh) || eh < 1n || eh >= h.height) continue;
      const s = h.last !== null && eh === h.height - 1n ? h.last : await this.#d.store.load(eh);
      if (s === null) continue;
      sets.set(eh, s.validators);
      times.set(eh, s.block.header.timeMs);
    }
    const params = this.#params!;
    return {
      chainId: this.#d.chainId,
      height: h.height,
      lastBlockId: h.lastBlockId,
      lastValidators: h.lastVals,
      validators: h.vals,
      nextValidators: h.nextVals,
      lastAppHash: this.#d.app.info().lastAppHash,
      lastResultsHash: h.lastResultsHash,
      expectedProposer,
      prevTimeMs: h.lastBlockTimeMs,
      genesisTimeMs: this.#genesisTimeMs,
      maxBlockBytes: params.maxBlockBytes,
      evidenceMaxAgeMs: params.evidenceMaxAgeMs,
      validatorsAtHeight: (x) => sets.get(x) ?? null,
      blockTimeAtHeight: (x) => times.get(x) ?? null,
    };
  }

  #expectedProposer(block: Block, round: number): Bytes {
    const h = this.#height();
    return expectedBlockProposer(h.vals, round, block.header.proposerAddress, (r) => h.proposerAt(r).address);
  }

  /** validateBlock alone, cached. A CryptoBackendError propagates (and is not cached). */
  async #validates(entry: BlockEntry, round: number): Promise<boolean> {
    const h = this.#height();
    const expected = this.#expectedProposer(entry.block, round);
    const key = `${entry.idHex}:${hex(expected)}`;
    const cached = h.structural.get(key);
    if (cached !== undefined) return cached;
    const backend = this.#precommitVerifier.forHeight(this.#d.backend, h.height - 1n);
    const r = await validateBlock(backend, entry.block, await this.#context(entry.block.evidence, expected));
    if (!r.ok) this.#count('blocks_invalid');
    h.structural.set(key, r.ok);
    return r.ok;
  }

  async #preview(block: Block, h: HeightState): Promise<boolean> {
    const t0 = performance.now();
    try {
      return (await this.#d.app.previewProposal(finalizeRequestOf(block, h.lastVals), h.nextVals)) === 'ACCEPT';
    } finally {
      this.#d.metrics?.observe('process_proposal_ms', performance.now() - t0);
    }
  }

  /** I9: structural validation and the application preview agree before a proposal or vote. */
  async #proposalVerdict(entry: BlockEntry, round: number): Promise<boolean> {
    const h = this.#height();
    const key = `${entry.idHex}:${round}`;
    const cached = h.verdicts.get(key);
    if (cached !== undefined) return cached;
    const ok = (await this.#validates(entry, round)) && (await this.#preview(entry.block, h));
    h.verdicts.set(key, ok);
    return ok;
  }

  async #valid(entry: BlockEntry, round: number): Promise<boolean> {
    try {
      return await this.#proposalVerdict(entry, round);
    } catch (e) {
      if (e instanceof CryptoBackendError) {
        this.#count('validate_backend_errors');
        return false;
      }
      throw e;
    }
  }

  // ------------------------------------------------------------ signing

  /** Own vote timestamp max(now, lastBlockTimeMs + 1); a block vote is also after its block's time, so the next BFT time increases. */
  #voteTime(blockTimeMs: bigint | null): bigint {
    const h = this.#height();
    let t = h.lastBlockTimeMs + 1n;
    if (blockTimeMs !== null && blockTimeMs + 1n > t) t = blockTimeMs + 1n;
    const now = BigInt(Math.floor(this.#clock.now()));
    return now > t ? now : t;
  }

  async #journalBeforeSigning(h: HeightState): Promise<Bytes | undefined> {
    const path = this.#d.consensusJournalPath;
    if (path === undefined) return undefined;
    if (h.journalHash !== null) return h.journalHash;
    const journal: RestartJournal = { chainId: this.#d.chainId, height: h.height, parentId: h.lastBlockId, lock: null };
    if (h.lockedValue !== null) {
      const locked = h.lockedValue;
      const pol = h.prevotes.get(h.lockedRound)!;
      const prevotes: Vote[] = [];
      for (let i = 0; i < h.vals.validators.length; i++) {
        const v = pol.get(i);
        if (v !== undefined && v.blockId !== null && equal(v.blockId, locked.id)) prevotes.push(v);
      }
      journal.lock = { round: h.lockedRound, block: locked.block, prevotes };
    }
    try {
      h.journalHash = await writeRestartJournal(path, journal);
      return h.journalHash;
    } catch (e) {
      throw new StoreError('CORRUPT', `could not persist the consensus restart journal: ${(e as Error).message}`);
    }
  }

  /** A privval refusal (REGRESSION, CONFLICT, ...) or a backend failure skips this signature. */
  async #sign(h: HeightState, fn: (journalHash?: Bytes) => Promise<Bytes>): Promise<Bytes | null> {
    if (this.#stopped) return null;
    const journalHash = await this.#journalBeforeSigning(h);
    if (this.#stopped) return null;
    const t0 = performance.now();
    try {
      return await fn(journalHash);
    } catch (e) {
      if (e instanceof PrivValError) {
        this.#count(`privval_${e.code}`);
        return null;
      }
      if (e instanceof CryptoBackendError) {
        this.#count('sign_backend_errors');
        return null;
      }
      throw e;
    } finally {
      this.#d.metrics?.observe('sign_ms', performance.now() - t0);
    }
  }

  async #castVote(type: VoteType, entry: BlockEntry | null): Promise<void> {
    const h = this.#height();
    const pv = this.#d.privval;
    if (h.own === null || pv === null) return;
    const own = h.own;
    const unsigned: Omit<Vote, 'signature'> = {
      type,
      height: h.height,
      round: h.round,
      blockId: entry?.id ?? null,
      timestampMs: this.#voteTime(entry?.block.header.timeMs ?? null),
      validatorAddress: own.address,
      validatorIndex: own.index,
    };
    const signature = await this.#sign(h, (digest) => pv.signVote(this.#d.chainId, unsigned, own.consKey, digest));
    if (signature === null || this.#stopped) return;
    const vote: Vote = { ...unsigned, signature };
    const m: P2PMessage = { t: 'VOTE', vote };
    this.#d.transport.broadcast(m);
    h.resendMessages.push(m);
    this.#addVote(h.voteSet(type, h.round), vote);
  }

  async #prevote(entry: BlockEntry | null): Promise<void> {
    this.#setStep('PREVOTE');
    await this.#castVote(VOTE_TYPE.PREVOTE, entry);
  }

  async #precommit(entry: BlockEntry | null): Promise<void> {
    this.#setStep('PRECOMMIT');
    await this.#castVote(VOTE_TYPE.PRECOMMIT, entry);
  }

  /** Pending evidence a block at `timeMs` may carry: older heights, not expired, within the block size. */
  #evidenceFor(h: HeightState, timeMs: bigint, base: number): DuplicateVoteEvidence[] {
    const maxAge = this.#params!.evidenceMaxAgeMs;
    const out: DuplicateVoteEvidence[] = [];
    let size = base;
    for (const ev of this.#pool.pending()) {
      if (ev.voteA.height >= h.height || ev.timestampMs > timeMs || timeMs - ev.timestampMs > maxAge) continue;
      if (size + EVIDENCE_BYTES > this.#params!.maxBlockBytes) break;
      size += EVIDENCE_BYTES;
      out.push(ev);
    }
    return out;
  }

  /** Ruling 9: a new block for this height; null when the backend failed (no proposal then). */
  async #buildBlock(h: HeightState, own: Own): Promise<Block | null> {
    const { app, mempool } = this.#d;
    const timeMs = h.last === null ? this.#genesisTimeMs : bftTime(h.last.commit, h.lastVals!);
    const lastCommit = h.last?.commit ?? null;
    const header: Header = {
      chainId: this.#d.chainId,
      height: h.height,
      timeMs,
      lastBlockId: h.lastBlockId,
      lastCommitHash: commitHash(lastCommit),
      dataHash: txRoot([]),
      validatorsHash: h.vals.hash(),
      nextValidatorsHash: h.nextVals.hash(),
      appHash: app.info().lastAppHash,
      lastResultsHash: h.lastResultsHash,
      evidenceHash: evidenceHash([]),
      proposerAddress: own.address,
    };
    const evidence = this.#evidenceFor(h, timeMs, encodeBlock({ header, txs: [], evidence: [], lastCommit }).length);
    const empty: Block = { header: { ...header, evidenceHash: evidenceHash(evidence) }, txs: [], evidence, lastCommit };
    const budget = this.#params!.maxBlockBytes - encodeBlock(empty).length;
    let txs: Bytes[];
    try {
      txs = await app.prepareProposal({
        height: h.height,
        timeMs,
        txs: mempool.reap(budget),
        maxBytes: budget,
        lastCommit: commitInfoOf(empty, h.lastVals),
        misbehavior: misbehaviorOf(empty),
      });
    } catch (e) {
      if (e instanceof CryptoBackendError) {
        this.#count('prepare_backend_errors');
        return null;
      }
      throw e;
    }
    return { ...empty, header: { ...empty.header, dataHash: txRoot(txs) }, txs };
  }

  /** L14-L19: the proposer sends validValue when it has one (L15-L16), else a new block (L18). */
  async #propose(h: HeightState): Promise<void> {
    const pv = this.#d.privval;
    const own = h.own;
    if (own === null || pv === null) return;
    let entry: BlockEntry;
    if (h.validValue !== null) entry = h.validValue; // L15-L16
    else {
      const block = await this.#buildBlock(h, own); // L18
      if (block === null) return;
      entry = entryOf(block, h.round);
      try {
        if (!(await this.#proposalVerdict(entry, h.round))) {
          if (block.txs.length === 0) return;
          // Evidence and previous commit accounting apply to the empty candidate as well.
          entry = entryOf({ ...block, header: { ...block.header, dataHash: txRoot([]) }, txs: [] }, h.round);
          if (!(await this.#proposalVerdict(entry, h.round))) return;
        }
      } catch (e) {
        if (!(e instanceof CryptoBackendError)) throw e;
        this.#count('validate_backend_errors');
        return;
      }
    }
    const unsigned: Omit<Proposal, 'signature'> = { height: h.height, round: h.round, polRound: h.validRound, blockId: entry.id, timestampMs: this.#voteTime(null) };
    const signature = await this.#sign(h, (digest) => pv.signProposal(this.#d.chainId, unsigned, own.consKey, digest));
    if (signature === null || this.#stopped) return;
    const proposal: Proposal = { ...unsigned, signature };
    const m: P2PMessage = { t: 'PROPOSAL', proposal, block: encodeBlock(entry.block) };
    this.#d.transport.broadcast(m); // L19
    h.resendMessages.push(m);
    this.#acceptProposal(h, proposal, entry.block);
  }

  // ------------------------------------------------------------ the algorithm

  /**
   * L11-L21 StartRound. L20-L21 schedule the propose timeout for the other validators only; here the proposer
   * gets it too (as in CometBFT), so a proposal that fails to build or sign cannot stall it.
   */
  async #startRound(round: number): Promise<void> {
    const h = this.#height();
    if (round > 0) this.#count('rounds');
    h.round = round; // L12
    h.waitOver = true;
    this.#setStep('PROPOSE'); // L13
    this.#schedule(proposeTimeout(this.#d.config, round), () => this.#onTimeoutPropose(h, round)); // L21
    if (h.own !== null && equal(h.proposerAt(round).address, h.own.address)) await this.#propose(h); // L14-L19
  }

  /** Applies every rule whose condition holds until none does. */
  async #progress(): Promise<void> {
    for (;;) {
      if (this.#stopped) return;
      const h = this.#height();
      if (h.decided !== null) {
        await this.#maybeFinalize(h);
        return;
      }
      if (h.step === 'NEW_HEIGHT') {
        if (!(await this.#maybeStartHeight())) return;
        continue;
      }
      if (await this.#tryDecide(h)) continue; // L49
      if (await this.#trySkipRound(h)) continue; // L55
      if (await this.#tryPrevote(h)) continue; // L22, L28
      this.#schedulePrevoteWait(h); // L34
      if (await this.#tryLock(h)) continue; // L36
      if (await this.#tryNilPrecommit(h)) continue; // L44
      this.#schedulePrecommitWait(h); // L47
      return;
    }
  }

  /** L22-L33. */
  async #tryPrevote(h: HeightState): Promise<boolean> {
    if (h.step !== 'PROPOSE') return false;
    const p = h.proposals.get(h.round);
    if (p === undefined) return false;
    const vr = p.proposal.polRound;
    if (vr === -1) {
      // L22-L27: prevote v when valid and we are unlocked or locked on v.
      const ok = (await this.#valid(p.entry, h.round)) && (h.lockedRound === -1 || h.lockedValue?.idHex === p.entry.idHex);
      await this.#prevote(ok ? p.entry : null);
      return true;
    }
    // L28-L33: a re-proposal counts once we hold 2f+1 prevotes for v from its valid round vr < round.
    const pol = h.prevotes.get(vr)?.twoThirdsMajority();
    if (vr >= h.round || !(pol instanceof Uint8Array) || !equal(pol, p.entry.id)) return false;
    const ok = (await this.#valid(p.entry, h.round)) && (h.lockedRound <= vr || h.lockedValue?.idHex === p.entry.idHex);
    await this.#prevote(ok ? p.entry : null);
    return true;
  }

  /** L34-L35: 2f+1 prevotes of any kind start the prevote timeout, once per round. */
  #schedulePrevoteWait(h: HeightState): void {
    if (h.step !== 'PREVOTE' || h.prevoteWait.has(h.round) || h.prevotes.get(h.round)?.hasTwoThirdsAny() !== true) return;
    h.prevoteWait.add(h.round);
    const round = h.round;
    this.#schedule(prevoteTimeout(this.#d.config, round), () => this.#onTimeoutPrevote(h, round));
  }

  /** L36-L43: the proposal of this round with 2f+1 prevotes for it, valid, in prevote or later, the first time. */
  async #tryLock(h: HeightState): Promise<boolean> {
    if ((h.step !== 'PREVOTE' && h.step !== 'PRECOMMIT') || h.polka.has(h.round)) return false;
    const p = h.proposals.get(h.round);
    const pol = h.prevotes.get(h.round)?.twoThirdsMajority();
    if (p === undefined || !(pol instanceof Uint8Array) || !equal(pol, p.entry.id)) return false;
    if (!(await this.#valid(p.entry, h.round))) return false;
    h.polka.add(h.round);
    if (h.step === 'PREVOTE') {
      h.lockedValue = p.entry; // L38
      h.lockedRound = h.round; // L39
      h.journalHash = null;
      await this.#precommit(p.entry); // L40-L41
    }
    h.validValue = p.entry; // L42
    h.validRound = h.round; // L43
    return true;
  }

  /** L44-L46: 2f+1 nil prevotes. */
  async #tryNilPrecommit(h: HeightState): Promise<boolean> {
    if (h.step !== 'PREVOTE' || h.prevotes.get(h.round)?.twoThirdsMajority() !== null) return false;
    await this.#precommit(null);
    return true;
  }

  /** L47-L48: 2f+1 precommits of any kind start the precommit timeout, once per round. */
  #schedulePrecommitWait(h: HeightState): void {
    if (h.precommitWait.has(h.round) || h.precommits.get(h.round)?.hasTwoThirdsAny() !== true) return;
    h.precommitWait.add(h.round);
    const round = h.round;
    this.#schedule(precommitTimeout(this.#d.config, round), () => this.#onTimeoutPrecommit(h, round));
  }

  /** L49-L54: 2f+1 precommits for v in any round r, with v in hand and valid, decide. A missing block waits for block sync. */
  async #tryDecide(h: HeightState): Promise<boolean> {
    for (const r of sortedRounds(h.precommits)) {
      const id = h.precommits.get(r)!.twoThirdsMajority();
      if (!(id instanceof Uint8Array)) continue;
      const entry = h.blocks.get(hex(id));
      if (entry === undefined) continue;
      if (!(await this.#valid(entry, Math.max(r, entry.maxRound)))) continue; // L50
      h.decided = { entry, round: r, atMs: this.#clock.now() }; // L51
      this.#setStep('COMMIT');
      this.#schedule(this.#d.config.commitMs, () => this.#finalizePendingDecision(h));
      return true;
    }
    return false;
  }

  /** L55-L56: f+1 of the power sent messages of a higher round: move to the highest such round. */
  async #trySkipRound(h: HeightState): Promise<boolean> {
    const total = h.vals.totalPower();
    const rounds = sortedRounds(h.prevotes, h.precommits, h.proposals).filter((r) => r > h.round).reverse();
    for (const r of rounds) {
      const pv = h.prevotes.get(r);
      const pc = h.precommits.get(r);
      const proposer = h.proposals.has(r) ? h.proposerAt(r).address : null;
      let power = 0n;
      h.vals.validators.forEach((v, i) => {
        if (pv?.get(i) !== undefined || pc?.get(i) !== undefined || (proposer !== null && equal(proposer, v.address))) power += v.power;
      });
      if (power * 3n > total) {
        await this.#startRound(r);
        return true;
      }
    }
    return false;
  }

  /** L57-L60. */
  async #onTimeoutPropose(h: HeightState, round: number): Promise<void> {
    if (this.#h !== h || h.round !== round || h.step !== 'PROPOSE' || h.decided !== null) return;
    await this.#prevote(null);
    await this.#progress();
  }

  /** L61-L64. */
  async #onTimeoutPrevote(h: HeightState, round: number): Promise<void> {
    if (this.#h !== h || h.round !== round || h.step !== 'PREVOTE' || h.decided !== null) return;
    await this.#precommit(null);
    await this.#progress();
  }

  /** L65-L67. */
  async #onTimeoutPrecommit(h: HeightState, round: number): Promise<void> {
    if (this.#h !== h || h.round !== round || h.decided !== null) return;
    await this.#startRound(round + 1);
    await this.#progress();
  }

  // ------------------------------------------------------------ commit

  /** The decided round's precommits are gathered until every validator's is in or commitMs has passed. */
  async #maybeFinalize(h: HeightState): Promise<void> {
    const d = h.decided!;
    const set = h.precommits.get(d.round)!;
    if (h.vals.validators.every((_, i) => set.get(i) !== undefined)) await this.#finalizePendingDecision(h);
  }

  /** Both local commit paths consult every precommit quorum observed at this height before writing it. */
  async #finalizePendingDecision(h: HeightState): Promise<void> {
    const decided = h.decided;
    if (this.#h !== h || decided === null || h.conflictRetryScheduled) return;
    let incomplete = false;
    for (const [round, set] of h.precommits) {
      if (round === decided.round) continue;
      const id = set.twoThirdsMajority();
      if (!(id instanceof Uint8Array) || equal(id, decided.entry.id)) continue;
      const entry = h.blocks.get(hex(id));
      if (entry === undefined) {
        // Advancing the height would discard a competing quorum whose header has yet to arrive.
        this.#count('conflict_body_waits');
        incomplete = true;
        continue;
      }
      if (entry.block.header.height !== h.height) continue;
      try {
        if (await this.#checkCompetingCertificate(h, entry, set.toCommit()) === 'CONFLICT') return;
      } catch (e) {
        if (!(e instanceof CryptoBackendError)) throw e;
        this.#count('verify_backend_errors');
        incomplete = true;
      }
    }
    if (incomplete) {
      h.conflictRetryScheduled = true;
      this.#schedule(COMMIT_RECHECK_MS, async () => {
        h.conflictRetryScheduled = false;
        await this.#finalizePendingDecision(h);
      });
      return;
    }
    await this.#commit(decided.entry, h.precommits.get(decided.round)!.toCommit(), decided.atMs);
  }

  /**
   * Ruling 12: finalizeBlock, then mempool.update with the commit step (app.commit, block store save,
   * afterCommit; R67), then the evidence pool, 'block', and the next height. Errors halt the engine.
   */
  async #commit(entry: { block: Block; id: Bytes }, commit: Commit, decidedAtMs: number): Promise<void> {
    const h = this.#height();
    const { app, mempool, store, transport } = this.#d;
    const block = entry.block;
    const out = await app.finalizeBlock(finalizeRequestOf(block, h.lastVals));
    // vals(h+2) = vals(h+1) with the updates of h, then one priority step (ruling 7).
    const valsAfterNext = h.nextVals.withUpdates(out.validatorUpdates).advance(1);
    const stored: StoredBlock = {
      block,
      commit,
      validators: h.vals,
      nextValidators: h.nextVals,
      results: out.txResults,
      validatorUpdates: out.validatorUpdates,
      events: out.events,
    };
    const afterCommit = this.#d.afterCommit;
    await mempool.update(h.height, block.txs, async () => {
      await app.commit();
      try {
        await store.save(stored);
        if (afterCommit !== undefined) await afterCommit(stored);
      } catch (e) {
        throw new StoreFailure(e);
      }
    });

    this.#pool.markCommitted(block.evidence);
    const fresh = this.#pool.materialize(h.height, h.vals, block.header.timeMs);
    this.#pool.prune(block.header.timeMs, this.#params!.evidenceMaxAgeMs);
    for (const ev of fresh) {
      transport.broadcast({ t: 'EVIDENCE', evidence: encodeEvidence(ev) });
      this.#emit('evidence', ev);
    }

    const now = this.#clock.now();
    const intervalMs = this.#lastCommitAtMs === null ? 0 : now - this.#lastCommitAtMs;
    if (this.#lastCommitAtMs !== null) this.#d.metrics?.observe('block_interval_ms', intervalMs);
    this.#lastCommitAtMs = now;
    let commitSigBytes = 0;
    for (const s of block.lastCommit?.signatures ?? []) commitSigBytes += s.signature?.length ?? 0;
    this.#d.metrics?.recordBlock({ height: h.height, txs: block.txs.length, bytes: encodeBlock(block).length, commitSigBytes, intervalMs });

    this.#emit('block', stored);
    this.#lastCommittedRound = h.roundData(commit.round);
    const connected = new Set(transport.peers());
    const supportedPeers = [...h.exchanges]
      .filter(([peer, exchange]) => exchange.supportsRoundData && connected.has(peer))
      .map(([peer]) => peer);
    this.#enterHeight(h.height + 1n,
      { vals: h.nextVals, lastVals: h.vals, nextVals: valsAfterNext, last: stored }, decidedAtMs, supportedPeers);
    await this.#progress();
  }
}
