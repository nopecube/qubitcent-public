// Which heights a node that is not an archive may delete after it writes a checkpoint.

export interface RetentionInput {
  /** The lowest stored height. */
  base: bigint;
  /** Snapshot heights at or below the newest block, highest first. */
  checkpoints: readonly bigint[];
  /** max(unbondingMs, evidenceMaxAgeMs). */
  retentionMs: bigint;
  /** Block time of a stored height, undefined when it is not known. */
  timeAt: (height: bigint) => bigint | undefined;
}

/**
 * The lowest height to keep, or null when nothing may be deleted.
 *
 * A restart starts from the newest checkpoint below the top, which is never older than the second-newest
 * checkpoint C. It then replays every block after C. A replayed block may carry evidence up to
 * evidenceMaxAgeMs older than its own time, and needs the validator set and time of that evidence height.
 * So the window is measured from the time of C, not from the newest block: every height whose time is
 * within retentionMs of C stays. This also keeps the unbonding window of the newest block (PROTOCOL.md).
 * Heights from C up always stay. A height whose time is unknown counts as inside the window.
 */
export function retainFrom(o: RetentionInput): bigint | null {
  if (o.checkpoints.length < 2) return null;
  const oldestReplayed = o.checkpoints[1]!;
  const from = o.timeAt(oldestReplayed);
  if (from === undefined) return null;
  const cutoff = from - o.retentionMs;
  let keep = o.base;
  while (keep < oldestReplayed && (o.timeAt(keep) ?? cutoff) < cutoff) keep++;
  return keep > o.base ? keep : null;
}
