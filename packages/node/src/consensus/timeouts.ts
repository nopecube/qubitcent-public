/** Engine timing (node configuration, not chain parameters). A step's timeout in round r is base + r × delta. */
export interface EngineConfig {
  proposeMs: number;
  proposeDeltaMs: number;
  prevoteMs: number;
  prevoteDeltaMs: number;
  precommitMs: number;
  precommitDeltaMs: number;
  /** Wait after +2/3 precommits before the next height starts; the commit gathers late precommits meanwhile. */
  commitMs: number;
  /** false: without transactions a new height waits (rule 10 of the engine) instead of proposing an empty block. */
  createEmptyBlocks: boolean;
  /** With createEmptyBlocks false: the longest time between block times before an empty block is made anyway. */
  emptyBlockIntervalMs: number;
}

export const DEVNET_ENGINE_CONFIG: Readonly<EngineConfig> = Object.freeze({
  proposeMs: 3000,
  proposeDeltaMs: 500,
  prevoteMs: 1000,
  prevoteDeltaMs: 500,
  precommitMs: 1000,
  precommitDeltaMs: 500,
  commitMs: 4000,
  createEmptyBlocks: false,
  emptyBlockIntervalMs: 60000,
});

export const proposeTimeout = (c: EngineConfig, round: number): number => c.proposeMs + round * c.proposeDeltaMs;
export const prevoteTimeout = (c: EngineConfig, round: number): number => c.prevoteMs + round * c.prevoteDeltaMs;
export const precommitTimeout = (c: EngineConfig, round: number): number => c.precommitMs + round * c.precommitDeltaMs;
