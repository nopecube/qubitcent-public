import { equal, hex } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { CTX } from '../constants.ts';
import { consVerify } from '../crypto/suite-ops.ts';
import type { CryptoBackend } from '../crypto/types.ts';
import { commitHash, encodeBlock, evidenceHash, headerHash, txRoot, voteSignBytes } from './codec.ts';
import { bftTime, verifyCommit } from './verify-commit.ts';
import type { Block, Commit, DuplicateVoteEvidence, Header, Vote } from './types.ts';
import type { ValidatorSet } from './validator-set.ts';

export interface BlockValidationContext {
  chainId: Bytes;
  height: bigint;
  lastBlockId: Bytes;
  lastValidators: ValidatorSet | null;
  validators: ValidatorSet;
  nextValidators: ValidatorSet;
  lastAppHash: Bytes;
  lastResultsHash: Bytes;
  expectedProposer: Bytes;
  prevTimeMs: bigint;
  genesisTimeMs: bigint;
  maxBlockBytes: number;
  evidenceMaxAgeMs: bigint;
  /** The validator set that was active at a past height, or null when unknown. */
  validatorsAtHeight: (h: bigint) => ValidatorSet | null;
  /** The committed block time at a past height, or null when unknown (evidence timestamps are proposer-chosen, so the age rule needs the real time). */
  blockTimeAtHeight: (h: bigint) => bigint | null;
}

export type BlockValidation = { ok: true } | { ok: false; reason: string };

const bad = (reason: string): BlockValidation => ({ ok: false, reason });

const sameBlockId = (a: Bytes | null, b: Bytes | null): boolean => (a === null || b === null ? a === b : equal(a, b));

/**
 * The first failing evidence check as its detail, or null when the evidence is valid. Exported so that a
 * node checks gossiped evidence by the same rules before its pool takes it (`header` is then the height and
 * time the evidence is judged at). A `CryptoBackendError` propagates.
 */
export async function checkEvidence(
  backend: CryptoBackend,
  ctx: BlockValidationContext,
  header: Pick<Header, 'height' | 'timeMs'>,
  ev: DuplicateVoteEvidence,
  seen: Set<string>,
): Promise<string | null> {
  const { voteA: a, voteB: b } = ev;
  if (a.type !== b.type || a.height !== b.height || a.round !== b.round) return 'vote mismatch';
  if (sameBlockId(a.blockId, b.blockId)) return 'same block';
  if (!equal(a.validatorAddress, b.validatorAddress)) return 'validator mismatch';
  if (a.height >= header.height) return 'future';
  const set = ctx.validatorsAtHeight(a.height);
  const idx = set === null ? -1 : set.indexOf(a.validatorAddress);
  if (set === null || idx < 0 || a.validatorIndex !== idx || b.validatorIndex !== idx) return 'unknown validator';
  const info = set.validators[idx]!;
  if (ev.validatorPower !== info.power || ev.totalVotingPower !== set.totalPower()) return 'power';
  const blockTime = ctx.blockTimeAtHeight(a.height);
  if (blockTime === null || blockTime !== ev.timestampMs || ev.timestampMs > header.timeMs) return 'time';
  if (header.timeMs - ev.timestampMs > ctx.evidenceMaxAgeMs) return 'expired';
  const key = `${hex(a.validatorAddress)}:${a.height}`;
  if (seen.has(key)) return 'duplicate';
  seen.add(key);
  for (const v of [a, b] as Vote[]) {
    if (!(await consVerify(backend, info.consKey, voteSignBytes(ctx.chainId, v), CTX.cons, v.signature))) return 'signature';
  }
  return null;
}

/**
 * Validates a proposed or received block against the chain state before any vote on it. The first failing
 * rule is the reason; cheap checks run first and signatures last. It does not decode or run transactions.
 * A `CryptoBackendError` propagates.
 */
export async function validateBlock(backend: CryptoBackend, block: Block, ctx: BlockValidationContext): Promise<BlockValidation> {
  const h = block.header;
  // No catch: a block that cannot be encoded is a local bug and must throw, not become a consensus verdict.
  const size = encodeBlock(block).length;
  if (size > ctx.maxBlockBytes) return bad('block size');
  if (!equal(h.chainId, ctx.chainId)) return bad('chain id');
  if (h.height !== ctx.height) return bad('height');
  if (!equal(h.lastBlockId, ctx.lastBlockId)) return bad('last block id');
  if (!equal(h.lastCommitHash, commitHash(block.lastCommit))) return bad('last commit hash');
  if (!equal(h.dataHash, txRoot(block.txs))) return bad('data hash');
  if (!equal(h.evidenceHash, evidenceHash(block.evidence))) return bad('evidence hash');
  if (!equal(h.validatorsHash, ctx.validators.hash())) return bad('validators hash');
  if (!equal(h.nextValidatorsHash, ctx.nextValidators.hash())) return bad('next validators hash');
  if (!equal(h.appHash, ctx.lastAppHash)) return bad('app hash');
  if (!equal(h.lastResultsHash, ctx.lastResultsHash)) return bad('last results hash');
  if (!equal(h.proposerAddress, ctx.expectedProposer)) return bad('proposer');

  if (ctx.height === 1n) {
    if (block.lastCommit !== null) return bad('last commit: not empty at height 1');
  } else {
    if (block.lastCommit === null || ctx.lastValidators === null) return bad('last commit: missing');
    const r = await verifyCommit(backend, ctx.chainId, ctx.lastValidators, ctx.lastBlockId, ctx.height - 1n, block.lastCommit);
    if (!r.ok) return bad(`last commit: ${r.reason ?? 'invalid'}`);
  }

  if (ctx.height === 1n) {
    if (h.timeMs !== ctx.genesisTimeMs) return bad('time: not the genesis time');
  } else {
    if (h.timeMs <= ctx.prevTimeMs) return bad('time: not after the previous block');
    if (h.timeMs !== bftTime(block.lastCommit!, ctx.lastValidators!)) return bad('time: not the BFT time');
  }

  const seen = new Set<string>();
  for (let i = 0; i < block.evidence.length; i++) {
    const detail = await checkEvidence(backend, ctx, h, block.evidence[i]!, seen);
    if (detail !== null) return bad(`evidence ${i}: ${detail}`);
  }
  return { ok: true };
}


export interface LightBlock {
  header: Header;
  commit: Commit;
  validators: ValidatorSet;
  nextValidators: ValidatorSet;
}

/** Pure consistency check of header, commit and sets; checks no signature. Returns the first mismatch or null. */
export function checkLightBlock(lb: LightBlock, chainId: Bytes): string | null {
  if (!equal(lb.header.chainId, chainId)) return 'chain id';
  if (lb.commit.height !== lb.header.height) return 'commit height';
  if (!equal(lb.commit.blockId, headerHash(lb.header))) return 'commit block id';
  if (!equal(lb.validators.hash(), lb.header.validatorsHash)) return 'validators hash';
  if (!equal(lb.nextValidators.hash(), lb.header.nextValidatorsHash)) return 'next validators hash';
  return null;
}
