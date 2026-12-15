// Pure helpers shared by the engine, startup replay and block sync.
import { BLOCK_ID_FLAG, equal } from '@qubitcent/core';
import type { Block, Bytes, CommitInfoEntry, Misbehavior, ValidatorSet } from '@qubitcent/core';
import type { FinalizeRequest } from '../app/app.ts';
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
