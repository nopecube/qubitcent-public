# Mainnet readiness review

**11 December 2026 · Historical record.** This review began at `5880cd1a3b5c52431a1a2c2521c1e96de60660ce`. See the [current project status](../../README.md).

**Decision pending.** No approved record defined supply, beneficiaries, start time or voting power distribution. The independent validator set and operator-approved performance thresholds had yet to be defined.

A subsequent [Mac and Windows test](2026-12-11-two-host-network.md) spread 64 validators across two physical machines. That record includes repeated loads, disconnections and finalized block IDs.

| Area | What the review verified | Outstanding for mainnet at review time |
| --- | --- | --- |
| Genesis and distribution | Node startup checks candidate supply, operator accounts, bonds, voting power, timestamp limits and whether a certificate fits in a block. The review command computes minimum power and key counts to finalize or block finality. It requires a one-to-one match between operator roster and candidate, reports concentration by declared control group and failure domain, and separately verifies signatures bound to the candidate. | Real public keys, beneficiaries, bonds, independent operators and approval signatures for the final candidate. |
| Windows signer | A temporary key was backed up on NTFS with DPAPI CurrentUser. A damaged backup failed. The old signer stayed closed after handover. At H=17 the previous vote was readable byte for byte. Conflicting and older votes failed. A new signature verified and the reopened destination retained H=18. | Recovery of keys and the last signing boundary on another device, physical power loss and real operator custody arrangements. |
| Restart with a lock | In a four-engine integration test, a validator kept its first-round lock. A nil precommit signed in a later round reached a lagging peer with the original signature bytes. The third vote moved that peer into the next round. The peer missed this vote before the fix. | Simultaneous connection loss on separate machines, rolling restart and sustained operation. |
| 64 validators | A single Apple M4 hosted 64 separate consensus engines, signers, application states and block stores. All 64 agreed on the block ID at each height for four signed synthetic transfers and an empty successor block. | TCP/TLS across machines, partition and rejoin, sustained load with persistent disks and snapshot joins at H=100 and H≥600 on transaction-filled history. |
| Snapshot join | Two local RPC processes served real signed empty-block history from one validator. The observer verified a snapshot at H=100 and successor H=101. On a separate chain it advanced from a snapshot at H=500 to H=501 and then to H=601 over P2P. Both offline restarts matched the source AppHash. | Time, transfer volume and resource use with 64 validators, transaction-filled history, independent infrastructure and production disks. |
| Wallet | A four-node local devnet verified the account proof, dual signature, transaction inclusion and execution hash in the next header. The wallet rejected an RPC-modified fee. | A production checkpoint delivered by independent operators, real key custody and independent security review of the distributed wallet. |

## Recorded experiments

The last 64-engine run took 35.19 seconds including setup. Certificates contained 45–64 signatures at H=1 and 44–62 at H=2. Both required 43. The H=1 execution hash matched the H=2 header. Process peak RSS was 1.99 GB. Round timers were five seconds. No acceptance target had been set for sustained throughput. See [reproduction steps and limits](../load-64.md).

In the browser test, the sender checked recipient, amount and maximum fee before signing a synthetic transfer of 17 base units. The execution result at H=22 remained pending until the H=23 certificate arrived. After refreshing the page, the recipient verified the same receipt by transaction ID without loading a wallet. A separate creation and recovery exercise restored the same account address from two encrypted backups.

Four nodes started through the actual node entry point with the `mainnet` profile, temporary keys and synthetic allocations. They connected over loopback TCP. Each saw three peers, all four agreed on the block ID at H=1 and the wallet verified this checkpoint.

The mainnet draft uses the `qc` address prefix and permits QC-SUITE-1 at genesis. Browser acceptance relies on the chain ID and trust root users obtain from their own operators. Incomplete candidate files prevent startup. See the [genesis and distribution guide](../genesis-mainnet.md).

## Scope of security and release evidence

NIST defines ML-DSA-65 and SLH-DSA-SHA2-192s in [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) and [FIPS 205](https://csrc.nist.gov/pubs/fips/205/final). Matching algorithm test vectors cannot establish security of wallet distribution, key custody or network operations. The team had no defined threat model or acceptance measurement supporting a system-wide “AI-proof” claim.

The repository included the MIT license, [contribution guide](../../CONTRIBUTING.md) and [security reporting instructions](../../SECURITY.md) for an initial public release. Release permissions, signed distribution and correspondence between source and shipped packages still needed verification. See the [first technical review](2026-12-10-technical-audit.md).
