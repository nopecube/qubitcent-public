import { U64_MAX } from './bytes.ts';
import type { GenesisValidatorAllocation } from './genesis.ts';

export interface GenesisValidatorQuorum {
  totalVotingPower: bigint;
  minimumCommitPower: bigint;
  minimumBlockingPower: bigint;
  minimumCommitKeys: number;
  minimumBlockingKeys: number;
}

/** Derives strict-2/3 commit and blocking thresholds for genesis allocations or a live validator set. */
export function genesisValidatorQuorum(allocations: readonly GenesisValidatorAllocation[] | readonly { power: bigint }[]): GenesisValidatorQuorum {
  if (allocations.length === 0) throw new RangeError('genesis: the active set is empty');
  const byPower = allocations.map((v) => 'votingPower' in v ? v.votingPower : v.power);
  const totalVotingPower = byPower.reduce((sum, power) => sum + power, 0n);
  if (totalVotingPower <= 0n || totalVotingPower > U64_MAX) throw new RangeError('genesis: total active voting power is outside u64');
  const minimumCommitPower = (2n * totalVotingPower) / 3n + 1n;
  const minimumBlockingPower = (totalVotingPower + 2n) / 3n;
  // Both canonical sets are already descending. Equal powers are interchangeable for key counts.
  if (byPower.some((power, i) => i > 0 && power > byPower[i - 1]!)) {
    byPower.sort((a, b) => a === b ? 0 : a > b ? -1 : 1);
  }
  const keysFor = (target: bigint): number => {
    let sum = 0n;
    for (let i = 0; i < byPower.length; i++) {
      sum += byPower[i]!;
      if (sum >= target) return i + 1;
    }
    return byPower.length;
  };
  return {
    totalVotingPower,
    minimumCommitPower,
    minimumBlockingPower,
    minimumCommitKeys: keysFor(minimumCommitPower),
    minimumBlockingKeys: keysFor(minimumBlockingPower),
  };
}
