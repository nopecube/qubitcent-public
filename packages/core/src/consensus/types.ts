import type { Bytes } from '../bytes.ts';

/** Vote types: the numeric tag that opens the signed bytes of a vote. */
export const VOTE_TYPE = { PREVOTE: 1, PRECOMMIT: 2 } as const;
/** Commit entry flags. */
export const BLOCK_ID_FLAG = { ABSENT: 1, COMMIT: 2, NIL: 3 } as const;
/** Tag byte that opens the signed bytes of a proposal (distinct from both vote types). */
export const PROPOSAL_TAG = 0x20;

export const CHAIN_ID_BYTES = 48;
export const APP_HASH_BYTES = 48;
export const HASH_BYTES = 32;
export const ADDRESS_BYTES = 20;
export const CONS_SIG_BYTES = 19533;

/** Encoded sizes (fixed layouts). */
export const BLOCK_HEADER_BYTES = 356;
export const VOTE_BYTES = 19611;
export const PROPOSAL_BYTES = 19589;
export const EVIDENCE_BYTES = 39246;
/** Length of the signed bytes of a vote and of a proposal. */
export const VOTE_SIGN_BYTES = 102;
export const PROPOSAL_SIGN_BYTES = 105;

export interface Header {
  chainId: Bytes; // 48
  height: bigint;
  timeMs: bigint;
  lastBlockId: Bytes; // 32, zero at height 1
  lastCommitHash: Bytes; // 32
  dataHash: Bytes; // 32
  validatorsHash: Bytes; // 32
  nextValidatorsHash: Bytes; // 32
  appHash: Bytes; // 48
  lastResultsHash: Bytes; // 32
  evidenceHash: Bytes; // 32
  proposerAddress: Bytes; // 20
}

export type VoteType = (typeof VOTE_TYPE)[keyof typeof VOTE_TYPE];
export type BlockIdFlag = (typeof BLOCK_ID_FLAG)[keyof typeof BLOCK_ID_FLAG];

export interface CommitSig {
  flag: BlockIdFlag;
  validatorAddress: Bytes; // 20; zeros when ABSENT
  timestampMs: bigint; // 0 when ABSENT
  signature: Bytes | null; // 19533 when COMMIT or NIL, null when ABSENT
}

/** Entry i belongs to validator i of the set, in the set's canonical order. */
export interface Commit {
  height: bigint;
  round: number;
  blockId: Bytes; // 32
  signatures: CommitSig[];
}

export interface Vote {
  type: VoteType;
  height: bigint;
  round: number;
  blockId: Bytes | null; // 32; null is a nil vote
  timestampMs: bigint;
  validatorAddress: Bytes; // 20
  validatorIndex: number;
  signature: Bytes; // 19533
}

export interface Proposal {
  height: bigint;
  round: number;
  polRound: number; // -1 means none
  blockId: Bytes; // 32
  timestampMs: bigint;
  signature: Bytes; // 19533
}

export interface DuplicateVoteEvidence {
  voteA: Vote;
  voteB: Vote;
  validatorPower: bigint;
  totalVotingPower: bigint;
  timestampMs: bigint;
}

export interface Block {
  header: Header;
  txs: Bytes[];
  evidence: DuplicateVoteEvidence[];
  lastCommit: Commit | null;
}
