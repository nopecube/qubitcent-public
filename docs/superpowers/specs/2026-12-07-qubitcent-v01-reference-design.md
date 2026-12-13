# Qubitcent v0.1 reference implementation design

**7 December 2026 · Historical design.** The sources were the [protocol specification](../../../PROTOCOL.md) and the same document in Claude Docs, including two diagrams. The original record preserves the proposal. Use the [current README](../../../README.md) for delivery status and the [decision register](../../deviations.md) for unresolved approvals.

This design translates the specification into a research testnet with a core protocol, four-node local network, wallet, measurement tools and web interface. **[S]** denotes a specification rule, **[K]** a design decision left open by the specification and **[T]** a test-only parameter.

## 1. Purpose

At design time, the specification proposed a currency with dual signatures (ML-DSA-65 ∧ SLH-DSA-SHA2-192s), no mining and BFT consensus. Its rules had yet to be implemented or tested. This implementation has three purposes.

1. Demonstrate that 13-step validation, policy rotation, dual-signed votes and invariants I1–I10 work together.
2. Measure whether SLH-DSA signing is fast enough for votes and phones, as a precursor to WP06 and WP07.
3. Provide a tested reference and vectors (WP04) for a future CometBFT fork (WP07).

The interface lets people inspect and try the network and wallet, including measuring dual-signature latency in a phone browser.

## 2. Goals, exclusions and failure conditions

**Goals**

- Map every specification rule to code and at least one test.
- Start a local four-validator network with one command. Dual-sign every proposal and vote with QC-SUITE-1.
- Obtain identical results on the same test vectors from two independent QCE-1 decoders.
- Measure the specification's threshold table on this machine. Clearly mark projections for anything that cannot be measured.
- Provide a web wallet with in-browser signing, explorer, live network view, validators and benchmarks.

**Outside scope**

- Production quality, mainnet and real value.
- The actual CometBFT v0.40 fork. A test engine stands in for it.
- Hardware wallets, bridges, smart contracts, privacy and social recovery. The v0.1 specification covers software wallets only.

**Failure conditions even if the software runs**

- Any path permits spending or policy changes with a single signature.
- A verification error falls back to a weaker path (I6).
- Finality appears without a trust root (I10).
- An unmeasured value appears as a measurement.

## 3. Constraints

- The original machine had Node 24.18 and OpenSSL 3.5.7, with no Go, Rust or C compiler. OpenSSL ran pure ML-DSA-65 and SLH-DSA-SHA2-192s/192f with context support. Measured signature lengths were 3,309 + 16,224 bytes and public keys were 1,952 + 48 bytes, matching the specification.
- SLH-DSA-SHA2-192s signing took about 0.57 s on this i7-13700HX. A proposer signs three times per height (proposal, prevote, precommit), about 1.7 s. Other validators sign twice, about 1.14 s. The proposer's three signatures set a lower bound for block time.
- The v1.0 master document was unavailable, including §15 acceptance tests and §19 record format. Derive acceptance tests from numbers in the invariant table.

## 4. Approaches

| Approach | Benefit | Cost | Decision at design time |
| --- | --- | --- | --- |
| A. TypeScript/Node 24 reference with custom BFT engine | No extra installation, native OpenSSL performance, same language in browsers, ABCI++-style application portable to a later fork | Custom engine. The CometBFT fork still requires separate work. | **Selected** (user approval recorded on 7 December 2026, D3 still pending in the register) |
| B. Go and a CometBFT v0.40 fork | Target architecture in the specification | Requires Go installation and weeks of additional work | Retain as WP07 |
| C. Go application and custom engine | Same language as the fork | Requires Go with no additional benefit over A | Rejected |

## 5. Components

| Path | Planned responsibility |
| --- | --- |
| `packages/core` | Node and browser protocol code for bytes, hashes, QCE-1, suites, policies and accounts, Bech32m, transaction types, fees, 13 steps, state, blocks and votes, Merkle, invariants, genesis and light client |
| `packages/node` | Full node, mempool, BFT engine, privval, storage, P2P, RPC, trust root, snapshots, devnet launcher and faucet |
| `packages/wallet` | Key generation, separate backups, transaction builder and confirmation decoding |
| `packages/qce-b` | Independent second QCE-1 decoder with no imports from core |
| `packages/bench` | WP06 measurements and §19 records |
| `packages/cli` | `qc` commands for devnet, node, wallet, bench and vectors |
| `apps/web` | Vite and React wallet, explorer, network, validators and benchmarks |
| `test-vectors/` | JSON vectors for QCE-1 |

Keep dependencies small with `@noble/hashes`, `@noble/post-quantum`, React and Vite for the web, and built-in `node:test` for tests.

## 6. QC-SUITE-1 cryptographic profile [S]

| Field | Value |
| --- | --- |
| suite_id | 0x0001 |
| A | ML-DSA-65, pure, hedged signing |
| B | SLH-DSA-SHA2-192s, pure, random opt_rand |
| Authorization | A ∧ B over the same M and ctx |
| Signature bundle | suite_id (2) ‖ sigA (3,309) ‖ sigB (16,224) |
| Consensus key (qc_suite1) | pkA ‖ pkB = 2,000 bytes. Signature sigA ‖ sigB = 19,533 bytes. |

- [S] Contexts are `qubitcent/tx/1`, `qubitcent/pop/1`, `qubitcent/cons/1`, `qubitcent/msg/1` and `qubitcent/rel/1`. The [community design](2026-12-07-qubitcent-community-platform-design.md) §8 uses `msg/1` for QCM-1 sign-in. The [register](../../deviations.md) records `rel/1` as unused and outside v0.1 reference scope.
- [S] Parse fixed lengths, perform cheap checks, verify ML-DSA, then verify SLH-DSA. Reject unknown suites. Never fall back on error.
- [K] Two backends share an interface. The node and CLI use `openssl` with libuv worker threads for signing and verification to avoid blocking the event loop. Browsers and cross-checks use `noble`. The node uses only OpenSSL.
- [K, audit 1 F7] Check lengths first. A length mismatch or negative verifier result returns `false`. Every later exception is a `CryptoBackendError`. CheckTx gives a retryable local rejection (`M_BACKEND`), ProcessProposal returns REJECT and the node votes nil, and FinalizeBlock halts the node. For 1,000 malformed ML-DSA-65 and 200 malformed SLH-DSA-192s signatures of correct length, plus random keys of correct length, both backends returned `false` without exceptions or disagreement.
- [K] Portable secret material is a 32-byte seed ξ for ML-DSA-65 and 96 bytes SK.seed ‖ SK.prf ‖ PK.seed ‖ PK.root for SLH-DSA. Both backends import these formats. Test that the same seed yields the same public key.
- [S] Embed the suite registry in software, selected by network profile. Change status only through a software update at an announced height. States are ACTIVE and DEPRECATED. [K] Treat a suite as unknown before activation.
- [K][T] Devnet includes a second suite for migration tests, `0xF002 QC-SUITE-T2` = ML-DSA-87 ∧ SLH-DSA-SHA2-192s. Transfers are 21,110 bytes, within 24 KiB. Policy size is 2,642 bytes, the signature bundle 20,853 bytes and verification weight 220,000. The testnet profile includes only QC-SUITE-1.

## 7. Hashes and identifiers

| Value | Definition | Source |
| --- | --- | --- |
| enc(P) | suite_id ‖ pkA ‖ pkB (2,002 bytes in QC-SUITE-1) | S |
| policy_hash | SHA3-384("qubitcent/policy/1" ‖ enc(P)) | S |
| account_id | SHA3-384("qubitcent/acct/1" ‖ chain_id ‖ enc(P0)) | S |
| tx_id | SHA3-384("qubitcent/txid/1" ‖ M) | S |
| wtx_id | SHA3-384("qubitcent/wtxid/1" ‖ M ‖ W) | K |
| chain_id | SHA3-384(RFC 8785 canonical JSON bytes of genesis) | S + K (canonical form) |
| Address | Bech32m (BIP-350), prefix `tqc` / `qc`, data = 48-byte account_id → 87 / 86 characters | S + K (exact form) |
| AppHash | SHA3-384 Merkle root (RFC 6962 layout, 0x00 leaf prefix, 0x01 internal node prefix) | S + K |
| Block hash, transaction root, validator set hash and commit hash | SHA-256 | S (CometBFT constant, residual risk) |
| Validator address | First 20 bytes of SHA-256(consensus key) | K (CometBFT convention) |
| Consensus key hash | SHA3-384("qubitcent/conskey/1" ‖ key) | K |

## 8. QCE-1 and transaction envelope [S]

- Integers are unsigned, fixed-width and big-endian. Fixed fields have no length prefix. Variable fields carry a u32 prefix and a type-specific cap. Field order is fixed. Omission is forbidden and absence uses a 0x00 tag. Reject excess, missing or out-of-range bytes. No memo.
- Signed message M = magic "QCT1" ‖ format_version u16 ‖ chain_id 48 ‖ tx_type u16 ‖ account_id 48 ‖ policy_epoch u32 ‖ policy_hash 48 ‖ sequence u64 ‖ expiry_height u64 ‖ max_fee u128 ‖ body_len u32 ‖ body. The fixed part is 192 bytes.
- Witness W = suite_id ‖ sigA ‖ sigB ‖ reveal_flag (0x00 or 0x01) ‖ [enc(P0)].
- [K] Wire format is M ‖ W without additional framing. A transfer is 192 + 64 + 19,536 = 19,792 bytes, or 21,794 with reveal, matching the specification.

### Bodies

| Code | Type | Body | Bytes (QC-SUITE-1) |
| --- | --- | --- | --- |
| 0x0001 | TRANSFER | recipient 48 ‖ amount u128 | 64 [S] |
| 0x0002 | POLICY_ROTATE | enc(P_new) ‖ popSigA ‖ popSigB | 21,535 [S + K, PoP omits suite_id because P_new specifies the suite] |
| 0x0010 | VALIDATOR_CREATE | consensus key 2,000 ‖ popSigA ‖ popSigB ‖ self-bond u128 | 21,549 [S + K] |
| 0x0011 | VALIDATOR_BOND | amount u128 | 16 [S] |
| 0x0012 | VALIDATOR_UNBOND | amount u128 | 16 [S] |
| 0x0013 | VALIDATOR_ROTATE_KEY | new key 2,000 ‖ popSigA ‖ popSigB | 21,533 [S + K] |

### PoP messages in context `qubitcent/pop/1`

- [S] Policy PoP = chain_id ‖ account_id ‖ old policy_hash ‖ new policy_hash ‖ new epoch (u32) = 196 bytes. For rotation on first spend, the old hash is the hash of the revealed P0.
- [K] Consensus key PoP = "QCVK" ‖ chain_id ‖ operator account_id ‖ key hash ‖ key_epoch (u32) = 152 bytes. The prefix and length distinguish this from a policy PoP. The key_epoch prevents reuse.

**Encoding edge cases [K].** Read unknown tx_type bodies as opaque bytes at step 2 and return E_TYPE at step 4. An unknown suite_id makes witness length unknowable, causing E_DECODE at step 2. The size check at step 1 reads the type from bytes 54–55 and uses the general 48 KiB cap for unknown types.

## 9. Validation order [S] and interpretations [K]

1. E_SIZE. Transfers ≤ 24 KiB, rotations and validator transactions ≤ 48 KiB.
2. E_DECODE. Parse exact QCE-1 lengths, including the specified body size, reveal_flag 0 or 1 and no trailing bytes.
3. E_CHAIN. Check magic, format_version = 1 and chain_id.
4. E_TYPE. Require a known type.
5. E_EXPIRED. Require h ≤ expiry_height ≤ h + 14,400 where h is the proposed inclusion height (last height + 1 in the mempool).
6. E_NOACCT. Require a sender account.
7. E_POLICY. For an account without a policy require reveal_flag = 1, a matching account_id(P0), epoch 0 and policy_hash = H(P0). Otherwise require reveal_flag = 0 and epoch and policy_hash matching state.
8. E_SEQ. Require sequence equal to the value in state.
9. E_FEE, E_BALANCE. Fee = weight × base_price. Require max_fee ≥ fee and balance ≥ fee + body debit (transfer amount or bond). [K] Sufficient balance covers the total debit.
10. E_SUITE. Require the witness suite_id to match the policy and the suite status to allow spending. For POLICY_ROTATE the target must be ACTIVE. [K] Check this cheap condition before signatures.
11. E_SIG_A. Verify ML-DSA-65.
12. E_SIG_B. Verify SLH-DSA.
13. E_BODY, E_OVERFLOW, E_POP. Require amount > 0, recipient balance and bond ≤ 2^128−1, a valid PoP where required and validator rules below.

[S] Invalid transactions never enter a block or pay fees. PrepareProposal includes only transactions passing all 13 steps. ProcessProposal rejects blocks containing invalid transactions. [K] Validate sequentially against the state updated by preceding transactions in the block.

**Type-specific rules [K].** Reject rotation to the same policy, registration by an existing validator, consensus keys previously used by any validator, self-bonds below the minimum, bond increases for tombstoned validators and unbonding beyond available bond. See binding rule (d) in §10 for ordering and codes.

## 10. State, fees and economics

**Account [S].** Fields are account_id, balance u128, sequence u64, policy_epoch u32, policy (absent or P) and created_height u64. Create without a policy, reveal P0 at first spend and increment the epoch on POLICY_ROTATE. No deletion.

**Fee [S].** w = w_base + w_byte·bytes + w_verify(suite) + w_new·[new recipient] + w_write·accounts written. Charge exactly w × base_price. [T] w_base = 10,000, w_byte = 10, w_verify(QC-SUITE-1) = 200,000, w_verify(QC-SUITE-T2, devnet only) = 220,000, w_new = 500,000, w_write = 50,000 and base_price = 1. A transfer costs 507,920 units (0.0051 QC) to an existing recipient or 1,007,920 units (0.0101 QC) to a new recipient. A self-transfer costs 457,920 units with one account write.

**Unit [K][T].** 1 QC = 10^8 base units. The testnet symbol is `tQC`. Voting power = bond / 10^8.

**Supply equation (I4) [S].** Σbalances + Σbonds + Σunbonding + reserve + fee pool = genesis supply + Σminted − Σburned. [K][T] No block rewards (minted = 0). Fees accumulate in the pool without distribution. Slashed amounts burn. These test choices correspond to open economic decisions D09–D13.

**Validator [S + T].** Self-bond only, no delegation, 21-day unbonding queue. Double-signing costs 5% of the bond plus permanent removal. [K] Slash outstanding unbonding entries started after the offense too. Downtime causes temporary jailing without slashing. [K][T] Require signatures on at least 50% of the last 100 blocks (H−100..H−1, R50). Jail below this threshold for 600 s, then return automatically. v0.1 has no UNJAIL transaction. [T] Minimum self-bond 10,000 QC and maximum 100 active validators. [S] Set updates and key rotation take effect at H+2. [K, CometBFT, audit 1 F14] ROTATE_KEY at H updates the set by assigning zero power to the old key and power to the new key. Sign H and H+1 with the old key and use the new one from H+2. Change the key in state at the start of H+2. The privval holds both keys and the engine requests the key expected by the set at that height.

**AppHash leaves [K].** Sort records under `acct/`, `val/`, `unb/`, `glob/` and `ckey/` by key and encode per rule (f). Account queries can include Merkle proofs. The browser wallet checks the balance by verifying a proof of state H against the AppHash in header H+1 (§13).

**Determinism [K, audit 1 F7].** Iterate all accounts, validators, unbonding entries and consensus keys in key-byte order, independent of map insertion order.

### Binding details [K, audit 1 F8]

| Rule | Topic | Decision |
| --- | --- | --- |
| a | Accounts written | Count distinct `acct/` leaves. TRANSFER writes two (sender and recipient), a self-transfer one and every other type one. Derive the count inside the weight function. |
| b | Verification weight | Count the witness suite once. Do not add PoP signatures or the target suite of a rotation. |
| c | Self-transfer | Allowed. The recipient already exists, only the fee reduces the balance and supply is conserved. |
| d | Step 13 order | Run type-specific E_BODY checks, then E_OVERFLOW and finally E_POP. Return the first failure. TRANSFER requires amount > 0 → no recipient balance overflow (skip for self-transfer). POLICY_ROTATE requires a different policy → PoP. VALIDATOR_CREATE requires sender not already an operator → never-used consensus key (no `ckey/` record) → self-bond ≥ minimum → PoP. VALIDATOR_BOND requires operator → no tombstone → amount > 0 → no bond overflow. VALIDATOR_UNBOND requires operator → amount > 0 → amount ≤ bond. VALIDATOR_ROTATE_KEY requires operator → no pending key → never-used new key → PoP. Epoch exhaustion (R48) returns E_OVERFLOW after E_BODY and before PoP if account `policyEpoch` on POLICY_ROTATE or validator `keyEpoch` on VALIDATOR_ROTATE_KEY equals 2^32−1. |
| e | Key epoch | `keyEpoch` counts key rotations, starting at 0. Reject a second ROTATE_KEY with E_BODY while a key is pending. |
| f | Leaf encoding | Leaf data = u16 key length ‖ key ‖ u32 value length ‖ value (QCE-1, big-endian). Keys are `acct/` ‖ account_id, `val/` ‖ operator, `unb/` ‖ operator ‖ u64 completion time (ms) ‖ u32 index, `glob/` and `ckey/` ‖ key hash. The index distinguishes entries for one operator with the same completion time. See [plan](../plans/2026-12-07-qubitcent-v01-reference.md) Task 10 for value order. |
| g | Scope of 4 MiB | Count the entire encoded block with header, transactions, evidence and LastCommit. With four validators, exactly 207 transfers fit with no evidence and four LastCommit signatures (Task 16 test). With 100 validators, about 113 fit. The specification's estimate of about 210 counts only transactions. |
| h | Jailing and power | Reset the missed-block record on jailing. Power = ⌊bond / 10^8⌋. Exclude zero-power validators. |

**Genesis [K, R2, audit 1 F18].** Genesis accounts carry enc(P0). Derive account_id after computing chain_id, breaking the circular dependency since chain_id hashes genesis. This exposes genesis public keys from the start, as recorded in the [deviations](../../deviations.md). Devnet allocates 100,000 QC in bonds to each of four validators, 1,000,000 QC balance per operator, 100,000,000 QC to the faucet and 895,600,000 QC to the reserve. The total is 1,000,000,000 QC and supply balances at genesis.

## 11. Consensus engine

Implement Tendermint with propose, prevote and precommit, locks, valid-value rules and round timeouts. [K] The engine calls an ABCI++-style application through `checkTx`, `prepareProposal`, `processProposal`, `finalizeBlock`, `commit`, `query` and snapshot methods.

- [S] Every proposal and vote has a qc_suite1 dual signature with context `qubitcent/cons/1`. [K] Sign type tag ‖ chain_id ‖ height ‖ round ‖ (pol_round) ‖ block ID ‖ timestamp.
- [K] Block time is the power-weighted median of precommit timestamps from the previous commit (CometBFT BFT time). [S] Local time never determines transaction validity.
- [K] Select proposers by weighted round robin using CometBFT priorities.
- [S] I9 requires full receipt, successful block validation below and ProcessProposal acceptance before prevoting for a block. A block precommit also requires holding the verified block.
- [S][T] Disable continuous empty blocks. With no transactions, produce one block every 60 seconds. [K, CometBFT] Immediately produce a proof block carrying the new AppHash after any state-changing block, including changes due to time such as unbonding or jailing. [T] Initial timeouts are propose 3 s, prevote 1 s and precommit 1 s, increasing by 0.5 s per round. Commit timeout is 4 s. Expected block time under load is about 6 s.
- [S][T] Limit the entire encoded block to 4 MiB (§10g). [S] Disable vote extensions.
- [S] privval persists the last signed height, round and step before releasing a signature. Reject conflicts and return the stored signature for identical content. [K] A lock file enforces one active signer. Transfer to a backup via locked `qc privval handover` / `takeover`. Recover locks left by dead local processes on startup, serialized by a mutex (R68). The original design specified manual `qc privval unlock --force` (audit 1 F11).
- [S] Deliver double-vote evidence to the application for slashing. Evidence older than 21 days is invalid.
- [K] P2P uses TCP with length-prefixed binary frames capped at 8 MiB. Close before reading an oversized body. Messages are TX, PROPOSAL (including the block, no separate BLOCK), VOTE, STATUS, BLOCK_REQUEST, BLOCK_RESPONSE and EVIDENCE. Deduplicate by hash. [S + T] Apply an invalid-signature threshold of 3 in 10 minutes, disconnecting and banning offending peers for 10 minutes.
- [K] Encode messages in binary for realistic bandwidth measurement. Keep JSON off this path.

### Block and message validation [K, audit 1 F1]

These checks correspond to CometBFT ValidateBlock.

- Before voting, require the expected chain_id and height, correct previous block ID, LastCommit hash matching the header and a valid LastCommit with strictly more than two-thirds power of the previous set (empty at height 1). Require matching transaction root, evidence hash, current and next validator set hashes, latest application AppHash, previous block results hash and expected proposer for the round. Require BFT time (genesis time at height 1), strictly increasing time and encoded size ≤ 4 MiB. See R70 for reproposals.
- Evidence must contain two validly signed votes for different block IDs at the same height, round and type. The validator must belong to that height's set and age must be ≤ 21 days.
- Verify a proposal with the expected proposer's key. Its block ID must equal the header hash.
- Before counting a vote verify height, round, type, validator address at the given index and dual signature. Count each validator's power once in a commit.
- Local vote timestamps use max(local clock, last block time + 1 ms) to advance BFT time. See R70 for block votes.
- Reuse block validation in synchronization and header/set/commit consistency checks in the light client.
- Follow Buchman, Kwon and Milosevic (2018), Algorithm 1, for locks and proof-of-lock (POL) rules. Test with message filters and a controllable clock on an in-memory network (audit 1 F4).

## 12. Mempool [S + T]

Limit transfers to 24 KiB and other types to 48 KiB. Allow up to 16 pending transactions per account with consecutive sequences. Cache verification by wtx_id. Apply cheap checks 1–10 before signatures. [T] Cap at 5,000 transactions and 64 MiB. [K, audit 1 F6] These limits, including the per-account limit, are local node configuration, excluded from chain parameters and chain_id. Local rejections use `M_FULL`, `M_ACCOUNT_LIMIT`, `M_DUPLICATE`, `M_PEER_BANNED` and `M_BACKEND`. Resubmitting the same M returns its original tx_id. Recheck remaining entries after every block and discard expired ones.

## 13. Bootstrap trust, light client and synchronization [S]

- Obtain an identical trust root (height, header hash) from at least two independent sources. It must be at most 14 days old. [K] Configure source addresses or two manual records.
- Without a trust root the node syncs but reports `finality: unverified`. The wallet locks the payment acceptance screen and explains why (I10).
- [S + K, audit 1 F2] The core light client also runs in browsers. For every light block check chain_id, a commit for the header hash and both set hashes against the header. For adjacent verification require the new set hash to match the trusted header's next set hash, and a commit with > 2/3 power. For skipping verification require ≥ 1/3 of trusted power and > 2/3 of new power, a trusted header within the 14-day trust period, increasing time and at most 10 s clock drift. Compare the header hash with at least one witness. Stop on conflict. A client without a witness is untrusted (`NO_WITNESS`). Browser wallet and community site use at least two RPC addresses.
- A proof for state H verifies against AppHash in header H+1. If H left state unchanged, its own header carries the same root. An immediate proof block follows a state change so H+1 should arrive soon. Require a proof for the requested account's `acct/` leaf. Show an absence response as unverified because it lacks proof.
- On two conflicting valid commits at one height, halt, propagate evidence and wait for an operator decision.
- [K][T] Take snapshots every 100 blocks. A joining node accepts a snapshot if it matches AppHash in the light-client-verified H+1 header.
- Validators retain at least 21 days of blocks and commits. Archive mode retains all.
- [K, audit 1 F12] Write block and state files atomically via temporary files, fsync and rename, block first. On load, halt with a clear error if state height exceeds block height. If block H+1 exists its AppHash must match the loaded state.

## 14. Invariants and acceptance tests

[S] Enforce I1–I8 at block end, halting and writing a report on testnet violations, with structural and consensus checks as specified below. [K, audit 1 F10] Use an execution trace capturing A, B and PoP results, before/after sequence and policy epoch, balance and policy changes per transaction, plus minting, burning, slashing, fees and accounts opened per block. For PoP types the trace requires both validation success and verified PoP (R52). On I3 failure skip AppHash and return INVARIANT (R51). I5 is structural because M includes network, account, type and policy. Pin it with tests. Check I7 through agreement on AppHash and save/load/replay tests outside the runtime checker. Enforce I9 in the engine and I10 in RPC and wallet. Map tests to known v1.0 §15 numbers only. The other texts were unavailable.

| Test | Scope |
| --- | --- |
| AT-1 | Reject spends signed only by A, only by B, with swapped signatures or a different key. |
| AT-2 | Reject replay, stale sequence and transactions from another network. |
| AT-3 | Require decoder agreement across all vectors and rejection of noncanonical encoding. |
| AT-4 | Reject rotation without PoP, with only old A or with invalid PoP. Old keys cannot spend after rotation. |
| AT-6 | A validator never prevotes for unavailable or invalid block data. |
| AT-7 | Supply balances after every block of a long randomized transaction sequence. |
| AT-8 | Withhold finality when a trust root is missing, stale or disputed. |
| AT-13 | Reject overflow and negative balances. |
| AT-15 | Reject unknown suites, malformed signatures and wrong lengths without weaker fallback. |

## 15. Measurement tool (WP06) [S]

Measure key generation, signing and verification for ML-DSA-65, SLH-DSA-SHA2-192s and 192f, dual signing and verification of 100 commit signatures on one core. Collect p50/p95/p99 for OpenSSL and noble. Record commit, dependency versions, hardware, raw results, p95/p99 and interpretation limits. Mark unmeasured rows such as 64-validator bandwidth, disk growth and light client data as projections from measured sizes. Measure phone signing on the web benchmark page and note that browser JavaScript may be slower than a native wallet.

[K, audit 1 F16] Use a shared schema with §19 fields, `t0Approval`, environment and deviations. Without approval label every decision “T0 not approved”. Download browser results as JSON in that schema. Measure row 3 on one thread using synchronous verification in a child process with `UV_THREADPOOL_SIZE=1`. MB = 10^6 bytes. Include formulas for rows 4–6 in code and report.

## 16. Wallet [S + K]

- [S] Generate A and B from independent entropy and download two separate backup files. Prevent wallet use until both downloads.
- [S] **Independently decode** the confirmation fields with qce-b from M bytes to be signed, including network name, type, recipient, amount, maximum fee and expiry. [K] Stop signing if decoded fields differ from the form.
- [S, experimental] In the vault profile, device A exports M and a short digest. Device B decodes M independently, displays the same digest and returns sigB.
- Sign in a browser Web Worker. Measure and show elapsed time.
- Show balance as final only with a Merkle proof against a header verified from a trust root. Otherwise show unverified.
- [K, audit 1 F3] Each backup carries account ID, address, chain_id, network name and policy epoch. Restore derives the public key from the secret key and compares it to the file, finds the account by the saved ID (new keys cannot derive that ID after rotation), checks the on-chain policy hash and warns clearly on another chain.
- [K] Generate new keys and require both new backups to be downloaded and confirmed before signing ROTATE. Mark old backups invalid on finality.
- [K] Self-verify each signature with the same backend before broadcast. Corrupt SLH-DSA secret keys may produce signatures that fail verification.
- [K, audit 1 F13] Serialize sending per account with `navigator.locks` in browsers and account lock files in the CLI. Query by transaction ID before signing again after a timeout.
- Store chain_id and show a network reset warning when a node reports a different one. Show expired pending transactions and offer signing again with the same sequence. Unless `--yes` is present, CLI `send` shows a summary decoded from M and asks for confirmation. CLI `balance` prints the finality label (audit 1 F22).

## 17. Web interface

The original design called for ten languages with English as default, following [community design](2026-12-07-qubitcent-community-platform-design.md) §11. Pages include Overview (live height, round and step, recent blocks, block time and signature charts, finality and invariant status), Wallet, Explorer (block, transaction, account), Validators and Benchmarks. Use the `formsemble` skill during visual implementation and verify with screenshots.

## 18. Planned commands

- `npm run devnet:init` and `npm run devnet:start` for four validators, faucet and web UI.
- `npm test`, `npm run typecheck`, `npm run bench`, `npm run vectors` (check committed vectors only) and `npm run vectors:gen` (regenerate).
- `qc wallet ...` for keys, addresses, balances, sending, rotation, validator operations and decoding.

## 19. Implementation choices

Implementers may decide internal module organization, error text, RPC paths, P2P message IDs, chart details and test file layout, subject to the [K] decisions.

**Binding after audit 1.** Observe the backend error rule in §6, determinism, binding details and genesis distribution in §10, block and message checks in §11, light client, proof height and persistence rules in §13, traces and predicates in §14, and the `Metrics`, `NodeStatus` and `/light` formats in plan Tasks 19–21.

## 20. Decision appendix

These implementation decisions bind the original design. The original SDD log recorded rationale and tradeoffs under `.superpowers/sdd/2026-12-07-qubitcent-v01-referans/progress.md`.

| ID | Decision |
| --- | --- |
| R0 | Work in place on the original `feat/v01-referans` branch without a separate worktree. |
| R1 | Root `test` also runs `apps/web/test`. |
| R2 | Genesis accounts carry enc(P0). Derive account_id in InitChain. |
| R3 | `consKeyOwners` values are `{ operator, address }`. |
| R4 | Name the transaction result field `weight`. |
| R5 | Store the validator set for each height in the block store (extended by R28). |
| R6 | Include pending transactions in `nextSequence` on `/account`. |
| R7 | Pass input to `generateVectors` as an argument, independent of the test fixture. |
| R8 | When `openssl.ts` loads, default `UV_THREADPOOL_SIZE` to 16 if undefined. |
| R9 | Test that browser packages exclude `node:` imports. |
| R10 | Cache the test fixture by version string outside Git. |
| R11 | The wallet library must run in browsers. |
| R12 | Use LF line endings via `.gitattributes`. |
| R13 | `Writer.bytes` appends raw bytes. Callers write variable-field lengths. |
| R14 | Context and tag constants are strings. Errors use `QcError(code, step, message?)`. |
| R15 | Re-export new core modules from the package entry point. |
| R16 | Merkle proofs do not establish `total`. Obtain it from a verified source. |
| R17 | Import ML-DSA secrets in OpenSSL as seed-only PKCS#8. Test fixed DER prefixes. |
| R18 | 192s is the slow SLH-DSA variant. Generate keys and signatures once in tests. |
| R19 | Read the SLH-DSA public key from the last 48 secret-key bytes. Keep the ML-DSA seed in noble. |
| R20 | Tasks 5–7 proceeded before audit 1 triage. |
| R21 | Treat backend failure as `CryptoBackendError`, separate from invalid signatures (F7). |
| R22 | Define block and message validation in core as `validateBlock` (F1). |
| R23 | Require at least one light client witness and verify account proofs against header H+1 (F2). |
| R24 | `npm run vectors` checks only. Use `vectors:gen` for regeneration. Keep vector signatures randomized (F5, F17). |
| R25 | Mempool limits are node configuration. Use `M_` for local rejections (F6). |
| R26 | The §10 table is binding (F8). |
| R27 | Rotate keys through updates at H with signing from H+2. The privval supports multiple keys (F14). |
| R28 | Store sets and transaction results in `StoredBlock` too. |
| R29 | Carry proposed blocks in PROPOSAL without a separate BLOCK message. |
| R30 | Keep the [decision register](../../deviations.md) and [glossary](../../glossary.md) in docs. |
| R31 | The original plan called for English user documents with Turkish counterparts (Task 36, F15). This records the historical language choice. |
| R32 | Wallet requirements include v2 backup fields, restore by ID, self-verification, sending lock, chain_id change warning and faucet queue (F3, F13, F22). |
| R33 | The plan incorporated corrections F4, F10, F11, F12, F16, F17 and F21. |
| R34 | Use a versioned fixture with OpenSSL-signed sample transactions. Extend and bump the version in later tasks. |
| R35 | `decodeTx` and `decodeWitness` map all structural errors to step 2 `E_DECODE`. Check magic, version and chain_id at step 3 (`E_CHAIN`). `maxTxBytes` = 24576 for TRANSFER and 49152 otherwise. |
| R36 | Use bigint for amounts and durations in `ChainParams`. Express `DEFAULT_PARAMS` in base units. |
| R37 | Strict `paramsFromJson` and `canonicalJson` throw `TypeError` on missing or unknown keys and malformed values. Genesis validators never create operator accounts. |
| R38 | Keep `TxBody` beside its encoder in `tx/bodies.ts`. |
| R39 | Check and write vector files in `packages/cli`. Core only performs pure generation and has no dependency on `qce-b`. Separate files by profile. |
| R40 | State lookups accept bytes. Key maps by lowercase hex. Sort leaves in unsigned lexicographic order. Return `null` on invalid `verifyAccountProof` input. |
| R41 | Fixed consensus sizes in bytes are header 356, vote 19611, proposal 19589 and evidence 39246. `verifyCommit` matches by index with all-or-nothing results. `verifyCommitTrusting` matches by address, counting each once. |
| R42 | Unused. |
| R43 | Include the signed epoch in the PoP cache key (`<wtxId>:pop:<epoch>`). |
| R44 | Build `executeBlock` from public `beginBlock`, `applyTx` and `endBlock`. |
| R45 | Include `lastCommit` and `misbehavior` in `prepareProposal` and `processProposal` requests. Select transactions individually in proposal preparation. |
| R46 | Preserve mempool insertion order. Count only invalid peer signatures as strikes. Exclude backend failures. |
| R47 | For the same height, round and step, privval replays only identical sign bytes. Any difference, including timestamp, is CONFLICT. |
| R48 | Epoch exhaustion gives step 13 `E_OVERFLOW` (rule d). |
| R49 | Include `step` in `CheckTxResult` and expose `hasTxId` on mempool. Reconstruct sets on restart from `StoredBlock.validatorUpdates`. |
| R50 | The 100-height downtime window spans H−100..H−1. |
| R51 | On I3 violation skip AppHash in end-of-block processing and return INVARIANT. |
| R52 | Expose `recordTx` and test the production path. For PoP types trace `ok && verified.pop`. |
| R53 | Both decoders combine PoP signatures into one body field, `popSigs`. |
| R54 | Expose the `unbonding` query and `StoredBlock.events` on the web validator page. |
| R55 | Show amounts for bond, unbond and create in `confirmationView`. Check M in the second decoder's order. |
| R56 | Parse QCM-1 at two layers. `parseSignInMessage` checks structure only and `decodeSignInMessage` checks every field. Share verification steps in the wallet library. |
| R57 | `isValidOrigin` accepts only canonical browser origins. |
| R58 | Web wallet and community site share the RPC light client in `packages/wallet/src/light.ts`. |
| R59 | Encode empty txId for undecodable transactions as 48 zero bytes in the result leaf. Throw `RangeError` on lengths other than 0 or 48. |
| R60 | Removed by R62. |
| R61 | The light client test chain carries real state roots at every height. |
| R62 | `validateBlock` propagates `encodeBlock` errors for unencodable in-memory blocks. |
| R63 | `verifyCommitTrusting` marks an address on its first COMMIT entry. Skip verification and marking for NIL and ABSENT. |
| R64 | Treat a witness returning another height as nonresponsive. This alone is no conflict. At least one witness must still confirm. |
| R65 | `maxLightBlocks` counts primary fetches only. Bound witness fetches by that amount times the witness count. |
| R66 | In forward light client steps, check expiry, time and clock drift before signatures. |
| R67 | Call `app.commit()` only inside `mempool.update(h, committed, commitStep)`. Commit, block storage and `afterCommit` run as one serialized mempool job. Remove committed transactions, then recheck remaining ones before any new `checkTx` can see reset check state. CometBFT holds its mempool lock across Commit and Update. If `commitStep` fails, rethrow the same error without changing the pending list. |
| R68 | Serialize recovery of dead local signer locks with `privval.lock.reclaim` (`wx`). Reread the lock and delete only identical stale content. On mismatch return `LOCKED`. Remove the mutex in `finally`. A leftover mutex causes `LOCKED` on open. The original `qc privval unlock --force` design removes both. This prevents simultaneous reclaim. |
| R69 | Decide immediately on > 2/3 precommits. Run `finalizeBlock` and commit when all validators in vals(h) have precommitted in that round or `commitMs` expires, whichever comes first. Before the next height wait the remaining part of `commitMs` measured from decision. The stored commit becomes the next `lastCommit`. Cutting off at quorum would count slightly late signers as missing and change AppHash each block. CometBFT also collects late precommits during `timeout_commit`. |
| R70 | A reproposed block retains its original proposer address. For `validateBlock`, use `header.proposerAddress` if it matches a proposer for rounds 0..r at this height, otherwise use the proposer for r (proposal round or `commit.round` on sync). Still verify the proposal signature against its own round's proposer. Set vote time to max(now, last block time + 1, block time + 1 for a block vote). Drop a second proposal in a round before verification once one has been accepted. |
