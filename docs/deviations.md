# Deviations and interpretations in the Qubitcent v0.1 reference implementation

This register records departures from the specification and decisions on points it leaves open. Each entry awaits the project owner's approval. A revision to a pending decision requires corresponding code and test changes.

## Reading the register

- **S** refers to the [protocol specification](../PROTOCOL.md).
- **T** refers to the [reference design](superpowers/specs/2026-12-07-qubitcent-v01-reference-design.md).
- **P** refers to the [implementation plan](superpowers/plans/2026-12-07-qubitcent-v01-reference.md).
- **R<n>** identifies a decision in T §20.
- **F<n>** identifies a finding from the first audit.

The approval column uses ☐ for pending and ☑ for approved.

## 1. Deviations

These decisions change behavior described in the specification.

| ID | Topic | Specification | Implementation | Rationale | Cost | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | Genesis account ID | account_id = H(tag ‖ chain_id ‖ enc(P0)). The chain ID is the hash of the genesis document. | Genesis accounts carry enc(P0). InitChain derives their IDs after computing chain_id (R2, T §10). | Putting account_id in genesis creates a cycle. The ID depends on chain_id, which depends on genesis. | Genesis public keys appear before the first spend. Accepted here only for a test network. | ☐ |
| D2 | Unknown suite error | Reject unknown suites. Step 10 checks the suite (E_SUITE). | An unknown witness suite_id fails at step 2 with E_DECODE (P Task 8). | The suite determines the witness length. A fixed-length parse needs a known suite. | Two implementations can reject the same transaction with different error codes. Both reject it. | ☐ |
| D3 | Implementation base | Open choice 1 in S. Option B proposes a CometBFT v0.40 fork (WP07). | A custom TypeScript test engine following CometBFT rules with an ABCI++-style application (T §4, §11). | The original machine lacked a Go compiler. The reference implementation connects rules to code and tests. | Its block times apply only to this engine. WP07 still requires measurement on a CometBFT fork. | ☐ |
| D4 | `qubitcent/rel/1` context | Listed as a context. | Unused and outside the v0.1 reference scope. Only the community site's QCM-1 sign-in message uses `qubitcent/msg/1` (F19). | The specification leaves the message for this context undefined. | Defining it later requires a new task. | ☐ |
| D5 | [Batch transfers](signature-efficiency.md) | No multi-output payment in v0.1. | New research chains may explicitly enable type 0x0003. | One sender signs all outputs atomically. | Requires a distinct chain ID and compatible nodes. | ☐ |
| D6 | [Compact proposals](signature-efficiency.md) | Full proposals. | Research peers can negotiate a connection-local relay and reconstruct identical bytes before validation. | Avoid sending known witnesses twice. | Cache memory and extra traffic on a cold connection. | ☐ |

## 2. Interpretations

The reference design marks implementation decisions with [K]. This table lists those that affect protocol behavior.

| ID | Topic | Decision | Source | Approval |
| --- | --- | --- | --- | --- |
| K1 | Sufficient balance (step 9) | The balance must cover the fee plus the amount debited by the body. | T §9 | ☐ |
| K2 | Rotation target suite | The target suite of POLICY_ROTATE must be ACTIVE. Check it at step 10, before expensive signature checks. | T §9 | ☐ |
| K3 | Type-specific rules and step 13 order | Reject rotation to the same policy, duplicate validator registration, consensus key reuse, inadequate self-bond, bonding to a tombstoned validator and unbonding more than the bond. Apply E_BODY first, E_OVERFLOW next and E_POP last. | T §9, §10(d), F8 | ☐ |
| K4 | Accounts written for weight | Count distinct `acct/` leaves written by a transaction. A transfer writes two, a self-transfer one, and other types one. Count verification weight once for the witness suite. | T §10(a, b), F8 | ☐ |
| K5 | Self-transfer | Allowed. Only the fee is deducted and supply is conserved. | T §10(c), F8 | ☐ |
| K6 | Key rotation activation | A validator key rotation processed at H takes effect for signing from H+2. Reject a second rotation while a key is pending. | T §10(e), F14 | ☐ |
| K7 | Scope of 4 MiB block limit | Count the entire encoded block including the header, transactions, evidence and LastCommit. The specification's estimate of about 210 transfers counts only transactions. About 208 fit with 4 validators and 113 with 100. | T §10(g), F8 | ☐ |
| K8 | Downtime penalty | A validator signing under 50% of the last 100 blocks is jailed for 600 seconds. Its record resets and it returns automatically at expiry. v0.1 has no UNJAIL transaction. Power = ⌊bond / 10^8⌋. | T §10(h) | ☐ |
| K9 | Economics (S choice 5, D09–D13) | No block reward or delegation. Fees accumulate in the fee pool without distribution. Slashed amounts burn. Fee coefficients are test values pending WP06. | T §10 | ☐ |
| K10 | Backend error | Treat cryptographic exceptions after length checks as operational failures. CheckTx returns a retryable local rejection, ProcessProposal returns REJECT and FinalizeBlock halts the node. The node uses OpenSSL only. | T §6, F7 | ☐ |
| K11 | Mempool limits | Configure 16 pending per account, 5,000 transactions and 64 MiB per node. These settings stay outside chain parameters and chain_id. Local rejections use `M_` codes. | T §12, F6 | ☐ |
| K12 | Block and message validation | Check every header field, proposer, votes and evidence before voting, equivalent to CometBFT ValidateBlock. | T §11, F1 | ☐ |
| K13 | Light client | Require at least one witness. A client without one is untrusted. Check account proofs against the AppHash in header H+1. Display an account absence response as unverified. | T §13, F2 | ☐ |
| K14 | ID and hash formats | wtx_id = SHA3-384("qubitcent/wtxid/1" ‖ M ‖ W). The chain ID hashes RFC 8785 canonical genesis JSON. The validator address is the first 20 bytes of SHA-256(consensus key). The consensus key hash is SHA3-384("qubitcent/conskey/1" ‖ key). | T §7 | ☐ |
| K15 | Vote and proposal sign bytes | Type tag ‖ chain_id ‖ height ‖ round ‖ (pol_round) ‖ block ID ‖ timestamp, with context `qubitcent/cons/1`. | T §11 | ☐ |
| K16 | Devnet test suite | The devnet profile includes `0xF002 QC-SUITE-T2` (ML-DSA-87 ∧ SLH-DSA-SHA2-192s) for migration tests. The testnet profile excludes it. | T §6 | ☐ |
| K17 | [Accounting limits](audits/2026-12-13-accounting.md) | Step 8 rejects sequence 2^64−1 with E_SEQ because it cannot advance. Step 9 rejects a fee pool above u128 after charging. Step 13 rejects an activation height H+2 above u64. Both range failures use E_OVERFLOW. | S steps 8, 9, 13 and I2–I4 | ☐ |

## 3. Environment and measurement limits

| ID | Topic | Status | Approval |
| --- | --- | --- | --- |
| O1 | Devnet trust sources | Both devnet trust sources are nodes on one machine. They meet the two-source requirement only in form (U8). A real testnet needs different operators. | ☐ |
| O2 | Phone measurement | Dual-signature time on a phone uses browser JavaScript (noble). A native wallet could be faster. Label the record `environment: 'browser'`. | ☐ |
| O3 | Acceptance tests and record format | The team lacked sections 15 and 19 of the v1.0 master document covering acceptance tests and record format. Test numbers came from the invariant table and the record schema came from the specification's measurement table (U1). | ☐ |
| O4 | Threshold approval (T0) | The owner must approve measurement thresholds before measurement. Without approval, mark each decision in a measurement record “T0 not approved” (U3). | ☐ |
| O5 | Hardware wallet | v0.1 provides a software wallet only. The hardware wallet row stays NOT_MEASURED. | ☐ |

## 4. Consensus and operational decisions after the 8 December 2026 review

- **Block time.** Include only voters who cast `COMMIT` for the block in the weighted median. Use the timestamp at which cumulative power strictly exceeds half of the eligible power. Verify `NIL` signatures when checking a commit.
- **Validator transition.** Voluntary unbonding cannot remove the last active validator. Proposal and synchronization paths construct the actual `H+2` set before voting or storing a block. If a mandatory penalty or jailing makes construction impossible, reject the transition. The network may need operator intervention.
- **Bond maturity.** Power from a bond entering unbonding at height `H` may remain effective through `H+1`. Accordingly, `UNBOND_STARTED.completionTimeMs` carries the initial earliest estimate. Processing `H+1` anchors the period to that block's time. Query `/unbonding` for the final maturity time. If maturity and valid evidence coincide in a block, process evidence first.
- **Restart.** The node verifies local block history from its configured genesis. The signer records the consensus journal hash with its last signature. If chain, height and previous block match, the engine revalidates the lock and the quorum of dual-signed prevotes, then resumes above the last signed round. A validator with a missing, mismatched or legacy journal remains an observer until it receives a verified commit. Verify two conflicting commits against the local validator set before forwarding them to peers. A successfully persisted `data/state/consensus-conflict.json` stops the next startup.
- **Signer handover.** Generate a single-use request on the destination with `FilePrivVal.prepareTakeover(dir, chainId)`. The source calls `handover(outFile, request)` to close its signing state and issue a record bound to the request. Using the same keys, the destination calls `FilePrivVal.open(dir, backend, { chainId, takeover: outFile })`. Complete an interrupted write at the source with `resumeHandover(dir, outFile)`. Reject attempts to open existing keys without on-disk state. Recover locks only for processes confirmed dead on the same host. The local guard cannot cover disk snapshot rollback or running the same private key independently on separate storage.
- **Network identity.** TCP without certificates accepts numeric loopback addresses only. Other connections require `p2pTls.keyPath`, `certPath` and `caPath`. At most 16 inbound connections from one source (an IPv4 address or an IPv6 /64) may wait for their TLS handshake at once; further ones close immediately. Loopback is exempt for local networks. A dedicated peer CA issues a unique certificate per node. Its CN must match `moniker`. The SAN must cover the DNS name or IP used by outbound connections. RPC listens on `127.0.0.1` by default with a separate `rpcHost` setting. On a loopback address, full RPC answers only requests whose `Host` is a loopback name (`localhost`, `*.localhost`, `127.x.y.z`, `[::1]`) and returns 403 `HOST_NOT_ALLOWED` otherwise. This blocks DNS rebinding from web pages. An observer behind a TLS gateway and a full RPC bound to another address are not affected.
- **Finality and history.** The node reports finality when two distinct configured sources agree with the same verified local header. The operator checks whether the sources have different operators. With an empty local store and `stateSync` enabled, use two to eight RPC sources. The node compares the header following the snapshot across sources, replays at most 512 blocks from genesis and verifies snapshot state against that header's AppHash. Downloads are limited to 256 MiB total and 120 seconds. Activate only fully verified data. This bootstrap path retains full history.
- **Storage, restart and pruning.** Blocks are stored as format 3 records (`block-<h>.qcb`): binary, with a checksum, the previous commit stored once and validator membership stored once per distinct set. Format 1 and 2 files stay readable. Software from before this change sees a shorter store and refuses to start with `STATE_AHEAD`. An archive (`archive: true`) verifies its full history from genesis on every start. Other nodes start from the newest snapshot H below the top: its AppHash must equal the one in stored header H+1, and every height after H is verified as before. A mismatch stops the start. A non-archive node keeps every height from the second-newest snapshot C up and every height whose block time is within `max(unbondingMs, evidenceMaxAgeMs)` of block C, so evidence in the blocks a restart replays still finds its height. It deletes older heights after each snapshot. Pruned heights return 404. A pruned node cannot serve state sync, which replays from genesis; use archives as state-sync sources and for public receipts. See [the storage design](storage-checkpoint-proposal.md).

Block time and state transition rules changed. History generated under earlier rules may fail the new checks. Distributed research networks need a coordinated migration or new genesis. Nodes never erase or rewrite old data automatically.
