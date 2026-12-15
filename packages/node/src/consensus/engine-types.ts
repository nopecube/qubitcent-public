// Public types of the consensus engine.
import type { Bytes, CryptoBackend, DuplicateVoteEvidence, Genesis, ValidatorUpdate } from '@qubitcent/core';
import type { QubitcentApp } from '../app/app.ts';
import type { Mempool } from '../mempool/mempool.ts';
import type { Metrics } from '../metrics.ts';
import type { CommitConflictProof } from '../p2p/messages.ts';
import type { Transport } from '../p2p/transport.ts';
import type { FilePrivVal } from '../privval/privval.ts';
import type { BlockStore, StoredBlock } from '../store/block-store.ts';
import type { Clock } from './clock.ts';
import type { EngineConfig } from './timeouts.ts';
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
