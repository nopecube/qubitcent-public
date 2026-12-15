# Storage format 3, restart checkpoints and pruning

**Status: implemented 15 December 2026.** This note records the design and the points where the implementation differs from the first proposal of the same day.

## Problem

| Measurement | Before | Target ([PROTOCOL](../PROTOCOL.md)) |
| --- | ---: | ---: |
| Bytes per day, 64 validators, 43 signers, one block per minute | about 3.2 GB of signatures in Base64 JSON, plus about 0.76 GB of hex validator keys | ≤ 2 GB |
| Blocks kept by a non-archive node | all (`BlockStore.prune()` had no caller) | ≥ 21 days |
| Startup work | verified replay of every height from 1, then a second full read for the transaction index | independent of history length |

Each height stored its own commit and, inside the block, the previous height's commit. Both carry 19,533-byte signatures from more than two thirds of voting power. Each height also stored two validator sets as JSON, with 2,000-byte consensus keys in hex: about 525 KB per height at 64 validators.

## Format 3 records

[`record-v3.ts`](../packages/node/src/store/record-v3.ts), file `block-<h>.qcb`, big-endian:

```
"QCB3" | u32 metaLength | meta (JSON) | u32 crc32(meta)
       | u32 blockLength | block | u32 commitLength | commit | u32 crc32(everything before)
```

- **Previous commit stored once.** When `block.lastCommit` is byte-identical to the commit stored for h-1, the record stores the block without it and keeps its SHA-256. A reader rebuilds the block and checks the SHA-256 of the full QCE-1 block against the meta. A certificate that differs from the stored one is kept in full.
- **Validator membership stored once.** Keys and powers go to `sets/<sha256>.bin`, checked against the file name on every read. A record keeps the set hash and the per-height proposer priorities.
- **Meta readable alone.** Results, events and block time can be read without the block and commit, under their own checksum. The transaction index uses this at startup.
- **Compatibility.** Format 1 and 2 files (`block-<h>.json`) stay readable and are never rewritten. A height stored in both formats is `CORRUPT`. Software from before this change ignores `.qcb` files, sees a shorter store and refuses to start with `STATE_AHEAD`. A downgrade therefore fails safely. It does not misread data.

Measured on the four-validator test fixture: a format 3 record is 33% of the format 2 file for the same height. Estimated signature and set bytes per day at 64 validators:

| Signers of 64 | Before | Format 3 |
| ---: | ---: | ---: |
| 43 | 3.23 + 0.76 GB/day | **1.21 GB/day** |
| 64 | 4.80 + 0.76 GB/day | **1.80 GB/day** |

## Restart from a checkpoint

An archive (`archive: true`) still verifies its whole history from genesis on every start.

Other nodes use the newest snapshot H below the newest stored height:

1. Blocks H and H+1 must be stored, and header H+1 must carry the configured chain ID.
2. The snapshot's AppHash must equal `appHash` in stored header H+1. The application recomputes the hash on import and separately compares the saved clock with the block time at H. Reading metadata also reconstructs the replay byte counts used for snapshot selection.
3. The validator sets for H+1 come from stored record H, as the consensus engine derives them when it resumes. Replay then verifies every height from H+1 to the top: commit signatures, block validity, execution and the stored results.
4. Any mismatch stops the start with `APPHASH_MISMATCH`, `CORRUPT` or `MISSING_BLOCKS`. The node does not fall back silently to an older checkpoint, because a mismatch means the store is damaged.

**Trust model.** Heights below H are no longer re-verified at each start. They were verified when committed, and record checksums detect accidental damage. Neither design protects against someone who can write to the node's disk, because that person can also replace the node software.

## Pruning

After each snapshot, a non-archive node deletes the heights a restart cannot need ([`retention.ts`](../packages/node/src/retention.ts)). Let C be the second-newest snapshot. A restart right after this snapshot starts from C, because the newest snapshot is at the top and has no stored successor yet. It then replays every block after C. The node keeps:

- every height from C up;
- every height whose block time is within `max(unbondingMs, evidenceMaxAgeMs)` (21 days by default) of block C. A replayed block may carry evidence up to the evidence age older than its own time, and replay needs that height's validator set and time. Measured from the newest block instead, a restart could reject evidence that was valid when the block was committed.

A height whose time is unknown is kept. Before deleting, the store makes the new lowest record self-contained, then atomically records the range and a digest bound to that record in `prune.pending`. Once this marker is in place, only the retained range is visible. An interrupted cleanup can leave files below it. On restart, the store validates the marker and retained record without modifying the directory. The next prune retries pending deletions. An invalid marker stops startup. Preserve the entire store, including the marker, when copying an offline node for recovery. Directory sync after deletion is available on POSIX. The Windows implementation cannot make the same directory sync guarantee.

Validator set files that no remaining height uses are then removed. The store tracks the highest height that uses each set as it saves and reads, so this cleanup reads no records. After a restart, it waits until the startup replay has read every remaining height. The same cleanup removes set files left by a stop between writing a set and its record. A failed prune is logged; consensus continues.

Evidence for a pruned height is invalid on every node. A pruning node reports `unknown validator`, an archive reports `expired`, because the evidence is older than the evidence window on both.

**Difference from the first proposal.** The proposal kept heights 1 to 512 so that pruned nodes could still serve state sync. The implementation prunes contiguously instead. The block store keeps its invariant of one contiguous range of heights, and every reader of `base()` stays correct. State sync needs two sources that hold the replayed prefix and can confirm H+1. After the first 21 days, these sources must be archives. New nodes need archive peers in any case to catch up past the snapshot.

## Transaction index

Startup builds the index from record meta for heights below the checkpoint, and during replay for the heights above it. No height is read in full twice. The first proposal called for an append-only index file. With meta readable alone, that file is not needed.

## Consensus engine

`engine.ts` went from 2,057 to 1,655 lines. Its public types (`engine-types.ts`), the helpers shared with replay and block sync (`finalize.ts`) and the per-height state with its timing constants (`height-state.ts`) are now separate modules. The moved code is unchanged apart from `export` keywords. This was checked line by line against the previous file. `engine.ts` re-exports every public name, so importers are unchanged.

**Not done:** turning the engine into a state machine that returns effects (send, persist, schedule) instead of performing them. That change rewrites how the engine's private state is reached. It needs its own design and review, so it was kept out of a storage change.

## Tests

- [`block-store-v3.test.ts`](../packages/node/test/block-store-v3.test.ts): previous-commit integrity, set files and their hashes, pruning that keeps the lowest record readable, set cleanup that reads no records and waits after a restart, meta reads under their own checksum, reads that overlap a prune, and size against format 2.
- [`retention.test.ts`](../packages/node/test/retention.test.ts): the window is measured from the oldest checkpoint a restart replays from, so evidence in replayed blocks still finds its height.
- [`engine.test.ts`](../packages/node/test/engine.test.ts): legacy and mixed directories, holes and duplicate heights.
- [`node.test.ts`](../packages/node/test/node.test.ts) "a pruning node keeps the retention window…": a real node prunes with a 4-second window, restarts from its checkpoint without reading older blocks in full, and refuses a damaged checkpoint, a pruned archive and pruned history without a checkpoint.
- [`scripts/soak.ts`](../scripts/soak.ts): two archives and two pruning validators under network faults; the pruning validator 2 is restarted from a checkpoint, and headers must agree at every height that any node holds.

## Upgrading a node

1. Stop the node and back up `data/`.
2. Decide the role. Keep `archive: true` for public observers, state-sync sources and evidence archives. Leave the default for validators that do not serve history.
3. Start the new version. Existing `.json` heights are read as before; new heights are written as `.qcb`. Pruning begins only for heights older than the unbonding window.
4. To roll back, restore the backup. The older version refuses the upgraded store instead of misreading it.
