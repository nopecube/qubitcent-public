# Technical audit of Qubitcent v0.1

**10 December 2026 · Windows working tree · TypeScript reference implementation**

This is a historical record of the code and measurements at handoff. The linked source files have changed since the review. The archived report preserves the original line references.

**Subsequent changes.** The implementation later added requests for missing votes in the same round, resending the last signed vote after an unlocked restart and reading earlier certificates from successor blocks in snapshot history. The [operating guide](../../README.md) covers reconnecting and reactivating validators. At the time of that update, outstanding checks for real value included power loss on Windows, finality with independent operators and joining under 64-validator load.

**Decision at handoff.** A four-node local research network worked for dual-signature and transaction encoding experiments. A resilient multi-operator research network required fixes to vote retransmission, validator recovery and snapshot join. The clearest measurable blocker was that signatures alone exceeded the client's entire download budget on the first default snapshot with 64 equal-power validators. The [specification](../../PROTOCOL.md) targets a research network carrying no real value. See the [reference objectives](../superpowers/specs/2026-12-07-qubitcent-v01-reference-design.md).

## Checks run

| Check | Result and scope |
| --- | --- |
| Full suite | `npm test` passed 467/467 in 297.35 seconds. Zero skipped, cancelled or pending. |
| Multi-process devnet | The CLI test started four separate validator processes, checked agreement on height and AppHash, and confirmed that signer locks cleared on shutdown. |
| Types and clean install | Windows ran Node 24.18.0, OpenSSL 3.5.7 and npm 11.16.0. Type checks passed in the existing tree. A temporary copy of the same 122 files without dependencies passed `npm ci --ignore-scripts --no-audit --no-fund` from the lockfile, type checks and vector checks. The full suite ran in the original working tree. |
| QCE-1 interoperability | 39 records each for devnet and testnet, 78 vectors total. Core and the independent `qce-b` agreed on expected fields, IDs or error/step pairs. The `qce-b` sources contained no core imports. |
| Real cryptography | Seven valid QC-SUITE-1 samples per profile were independently checked with OpenSSL and noble. Verification covered 28 dual transaction signatures and 12 dual proofs of key possession. Tests also covered signature context separation and agreement between implementations on modified signatures. |
| Network and recovery | TCP/mTLS peer identity, snapshot activation with bounded history and offline restart, signer handover and four-node commit tests passed. These excluded the interruption and 64-validator conditions below. |
| Dependency records | The [npm bulk advisory endpoint](https://docs.npmjs.com/cli/v11/commands/npm-audit/#bulk-advisory-endpoint) returned an empty response for 28 distinct package/version pairs across 27 public npm packages in the lockfile. This result is limited to records in that service on the query date. |
| User entry points | Importing `@qubitcent/wallet` returned `ERR_MODULE_NOT_FOUND`. Running `npm run web:build` failed because the `@qubitcent/web` workspace was missing. The README listed the wallet, explorer, HTTP faucet and community app as planned work. |

See the [devnet test](../../packages/cli/test/devnet.test.ts), [cryptographic comparison](../../packages/core/test/crypto-backends.test.ts), [snapshot test](../../packages/node/test/node.test.ts) and [project scope](../../README.md).

## High-priority findings

### 1. Validators waiting at the same step could miss votes after reconnection

Retransmission required a peer to lag by round or step. Two nodes at the same step in the same round could have different votes. Vote timers started only after observing messages from more than two-thirds of voting power. If everyone waited at the same step below quorum after connectivity returned, periodic status messages could leave the chain stalled. The normal path also failed to relay incoming proposals and votes to the next peer. A fully connected local network concealed this difference from a partial mesh. The audit did not run a temporary partition. See [retransmission, waits and message handling](../../packages/node/src/consensus/engine.ts).

**Fix and acceptance.** Compare bounded summaries of available votes and request missing ones. Deliver valid proposals and votes even to validators without direct connections. Verify that peers rejoining at the same step and nodes in a partial mesh reach the same next block without operator intervention. Compare [Tendermint gossip](https://docs.tendermint.com/master/spec/consensus/consensus.html#background-gossip) for proposals, votes and lock evidence.

### 2. Restart without a lock could split available power across two rounds

With a valid recovery journal, the engine advanced one round beyond the last signed round. It restored prevotes for a lock when present. Without a lock, no equivalent path redelivered the last signed message for the old round. If that round lost quorum and the advanced group held at most a third of power, the network could stall with sufficient total online power. [Engine tests](../../packages/node/test/engine.test.ts) covered a majority returning with a lock and a signer advancing without one. See [journal recovery and round changes](../../packages/node/src/consensus/engine.ts).

**Fix and acceptance.** Persist enough information to resend the last signed message and step safely. Show a restarting minority reaching a common commit with lagging peers while preserving the signing boundary. Never allow a new signature at an earlier height, round or step.

### 3. The live vote path could miss a second valid commit

The engine could halt after checking two certificates against the same validator set when received through a sync response or explicit conflict notification. Once a live decision existed, the vote path completed a commit only for the chosen round. It lacked a comparison if enough verified votes were also present for a different block and round at the same height. This could delay or miss detection of an existing conflict. The review found no instance of two honest quorums forking in the path examined. See the [halt rule](../../PROTOCOL.md) and [decision and conflict paths](../../packages/node/src/consensus/engine.ts).

**Fix and acceptance.** Route a second valid certificate assembled from live votes through the same verification and persistent halt path. Verify consistent halt, stored evidence and restart behavior regardless of certificate delivery channel.

### 4. The first default snapshot exceeded the target network's download budget

The [default snapshot interval](../../packages/node/src/config.ts) was 100 blocks. Verifying state at H=100 replayed from genesis through H=101. The [client](../../packages/node/src/trust/snapshot-sync.ts) downloaded 101 current commits plus 100 previous commits inside blocks. [RPC](../../packages/node/src/rpc/server.ts) returned both in hex. With at least 43 signatures from 64 equal-power validators and the [specified signature length](../../PROTOCOL.md), **signatures alone required 201 × 43 × 19,533 × 2 = 337,647,438 bytes**. The total budget was **268,435,456 bytes**. Even before headers, transactions and snapshot data, the first download could never finish. This calculation uses file and wire formats. The default four-node devnet differs in size.

A separate limit required snapshot height below 512. With the default 100-block interval, when sources offered H=600 as the newest snapshot, the only snapshot requested exceeded this limit. An empty node explicitly configured for `stateSync` surfaced the error on [startup](../../packages/node/src/node.ts) before normal P2P synchronization.

**Fix and acceptance.** Design a checkpoint anchored to a trusted successor header and transfer proofs in binary. With a missing or unsupported snapshot, allow bootstrap from genesis and P2P without activating unverified state. Withhold finality until a two-source trust root exists. Record actual bytes downloaded and join outcomes at H=100 and H≥600.

## Other correctness and operational findings

| Priority | Observation and impact | Fix and acceptance |
| --- | --- | --- |
| High · light client library | While `verifyTo('latest')` awaited the provider, another call could halt the client or trust could expire. On a cache hit the pending request returned a verified block without checking the latest status. Full-node `/status` used a separate finality path. See [async and conflict checks](../../packages/core/src/light/light-client.ts). | Recheck halt, expiry and trust root generation immediately before returning. Test expiry while awaiting a response and concurrent halt. |
| Medium · light client library | A [verified cached header](../../packages/core/src/light/light-client.ts) could be the same mutable object received from the provider and returned to the caller. Changing a byte field could change later verified results. | Isolate headers, commits and validator sets from internal state on input and output. Verify that modifying a result leaves later results intact. |
| Medium · node finality | The [tracker](../../packages/node/src/trust/finality.ts) chose the lowest responding height. Even when two current independent sources agreed with the local node, one stale source could pull them back to a header older than [14 days](../../packages/core/src/light/trust-root.ts), causing `TOO_OLD`. | Evaluate the highest common height supported by two sources. Preserve actual same-height conflict checks. Test two current sources plus one lagging source. |
| Medium · Windows signer | [Windows persistence](../../packages/node/src/store/atomic.ts) overwrote, truncated and flushed the last signature file. Interruption between steps could destroy the previous complete record. The [signer](../../packages/node/src/privval/privval.ts) refused startup with damaged state, preventing return to service. | Use interruption-resistant storage that never rolls back the last published signing boundary. After interruption, read a safe last state or require safe operator recovery. |
| Medium · pending transactions | During [post-commit recheck](../../packages/node/src/mempool/mempool.ts), if the signature cache had been cleared and the [backend failed temporarily](../../packages/node/src/app/app.ts), the first transaction stayed queued without being applied to check state. A valid next transaction from the same account could fail sequence validation. [RPC](../../packages/node/src/rpc/server.ts) could report a temporarily unacceptable `nextSequence`. Impact was local to the pool. | Avoid reclassifying later transactions against incomplete state. Publish results only after consistent queue replay. Test retention of two consecutive transactions through a temporary error. |
| Medium · custom genesis | [Parameter checks](../../packages/core/src/params.ts) accepted block budget and validator count independently as positive u32 values. If [header and previous commit](../../packages/node/src/consensus/engine.ts) could not fit, an accepted network could fail to produce even its second empty block. Unbonding and jailing durations fit u64 individually but [adding block time](../../packages/core/src/execute.ts) could exceed [u64 storage](../../packages/core/src/state/apphash.ts). Defaults avoided both cases. | Check block, certificate and transport limits together. Define deterministic timestamp overflow behavior. Run consecutive blocks and maturity processing with an accepted boundary genesis. |

## Storage, startup and measurements

**Disk growth.** Each [block file](../../packages/node/src/store/block-store.ts) held its own commit plus the [previous commit](../../packages/core/src/consensus/codec.ts) inside the block, in hex with two characters per byte. For 64 equal-power validators producing an empty block every 60 seconds with constant signer count, the signature fields alone had the following long-term daily cost. The certificate can differ byte for byte from the one in the previous file. Content-hash deduplication preserves this distinction.

| Signers per certificate | Logical size of signature fields | [Proposed target](../../PROTOCOL.md) |
| --- | ---: | ---: |
| 43/64 | 4.84 GB/day | ≤ 2 GB/day |
| 64/64 | 7.20 GB/day | ≤ 2 GB/day |

The calculation used 1,440 blocks/day, two certificates and 19,533 bytes per signature. Physical disk usage, filesystem compression and actual operational load remained unmeasured. Headers, validator sets, state and snapshot files were excluded. T0 threshold approval was pending.

**Restart.** The [node](../../packages/node/src/node.ts) verified every block and commit from genesis, then reread the same history from disk to build an in-memory transaction index. Both RPC startup time and memory needs grew with history. Automatic pruning for `archive: false` was inactive. The [specification](../../PROTOCOL.md) sets a minimum 21-day retention period. The recommended order was a verifiable checkpoint followed by measurements of startup time, peak memory and physical disk with real history.

**Local signing measurements.** After the full test suite, `bench --iterations 3` ran on an Intel Core i7-13700HX. Values below are milliseconds in execution order.

| Backend | QC-SUITE-1 dual signing | Dual verification |
| --- | --- | --- |
| OpenSSL | 754.44 / 724.01 / 708.07 | 1.75 / 1.56 / 1.38 |
| noble, Node.js | 3,776.74 / 3,817.95 / 3,744.08 | 6.55 / 6.29 / 6.55 |

Backend choice made a large difference on this machine. Three samples cannot decide phone p95 or reference server p99. Open measurements included device testing, 100 commits on one core, 64-node traffic and 14-day light client data usage. Timings for the TypeScript engine cannot establish WP07 results for a CometBFT fork. See [benchmark limitations](../../packages/bench/src/index.ts), [engine choice](../deviations.md) and [measurement plan](../../PROTOCOL.md).

## Source integrity and delivery at audit time

- The audited branch `feat/v01-referans` was based on `743cea002b24a6e2f0b274dc07143cc73a97818b` with 44 modified and 14 untracked files including the README, devnet runner, benchmark, trust and snapshot code. Local `main` at `4a1604baa0bd291ca10b856f7708c3c10678db0b` was 49 commits behind. Git had no remote configured. The machine could not demonstrate a verified copy of GitHub `main`.
- The 122 reviewed files had aggregate SHA-256 `78a60daf819f84b22a7583670574a58d7bcd55e114639f9d27dcdce545765e1d`. The calculation covered tracked and non-ignored untracked files. For each in sorted order, concatenate the UTF-8 relative path, a zero separator and SHA-256 of the file bytes. Hash the combined result.
- The [wallet manifest](../../packages/wallet/package.json) existed but its source target and the [web workspace](../../package.json) were missing. End-to-end evidence for wallet payment acceptance, explorer and browser signing remained unavailable. Activate package entry points alongside actual delivery and add import and web build checks to clean installation.
- The [design](../superpowers/specs/2026-12-07-qubitcent-v01-reference-design.md) attributed approval of the TypeScript engine to the user on 7 December. D3 remained unchecked in the [deviation register](../deviations.md). The discrepancy obscured WP07 and reference scope. Missing acceptance and experiment record sections of the v1.0 master document prevented confirmation of full compliance.

## Recommended work order at the time

1. **Consensus progress and conflict detection.** Add acceptance tests for reconnection, minority restart and a second certificate from live votes. Require either a common commit or persistent halt on proven conflict.
2. **Node recovery.** Address Windows signing records and snapshot join. Record the signing boundary, H=100 and H≥600 joins, number of independent sources and final AppHash together.
3. **Finality and transaction APIs.** Fix validity at return and object ownership in the light client, then trust source selection and mempool recheck. Connect the payment acceptance screen once these contracts have been verified.
4. **Measurement and reproducible delivery.** Measure binary storage in the target profile. Identify the correct remote and file set to review for safe integration of ready sources into GitHub `main`. Record completed core work and planned product features in one release record.

This review made no source edits or Git publication. Source findings came from defensive static review, sizes from encoding formats and execution results from the stated Windows environment.

The temporary clean-install copy remained in the Windows temporary directory. Automated command review blocked recursive removal of that directory.
