# Qubitcent protocol specification v0.1

6 December 2026 · Qubitcent contributors

> This English edition preserves the original proposal at commit 1b70ec4. Status, research findings, targets and open decisions reflect the date of the proposal. Read [implementation decisions](docs/deviations.md) and the [current release description](README.md) before using it as an operator guide. In particular, the TypeScript reference implementation has its own consensus engine.

## Status and scope

This specification translates Qubitcent’s mining-free, dual-signature currency protocol into implementable rules. At the time of writing, every rule was a proposal and none had been implemented or tested. The research testnet carries no real value. This document is the first output of phase A2 of the v1.0 project document (WP04, WP05 and WP07).

**Conditional security claim.** Spending from an account protected by QC-SUITE-1 requires an attacker to produce both an ML-DSA-65 signature and an SLH-DSA-SHA2-192s signature for that account or obtain both keys. This assumes sound canonical encoding, verification code and hash functions, and honest control of more than two thirds of the voting power.

**Limits.** The proposal offers no unconditional protection against quantum computers or artificial intelligence. The claim excludes compromised devices, users approving unintended transactions, malicious control of at least one third of the voting power, bridges and transaction privacy.

**Labels.** [Proposed] marks a design proposal, [Test] a testnet-only parameter, [Open] an unresolved choice and [Source] a finding attributed to an external document in the original proposal.

### Findings added to the project document on 6 December 2026

1. CometBFT v0.40 and Cosmos SDK v0.55 document ML-DSA-65 as a standalone consensus and account key. The cited documents do not describe support for SLH-DSA or composite keys. The proposed integration requires a CometBFT fork for dual-signed votes. [Source]
2. SLH-DSA-SHA2-192s signing latency poses a feasibility risk for validator votes and hardware wallets. Measure this first.
3. A CometBFT commit carries each participating validator’s signature. If all 100 validators sign, signatures alone amount to 1.95 MB per block. The 67-signature estimate in v1.0 is a lower bound.

## Architecture

The original export referred to an embedded diagram of layers and trust boundaries. Its flow is as follows.

A wallet sends a dual-signed transaction to a node. The application verifies both A and B before changing state. Consensus uses the same pair of signatures on each vote. Bridges, smart contracts, privacy and social recovery are outside v0.1.

## QC-SUITE-1 cryptographic profile

Each authorization requires separate ML-DSA-65 and SLH-DSA-SHA2-192s signatures over identical bytes without prehashing. [Proposed]

| Parameter | Value | Status |
|---|---|---|
| `suite_id` | `0x0001` | Proposed |
| Signature A | ML-DSA-65 (FIPS 204), pure interface, hedged signing | Proposed |
| Signature B | SLH-DSA-SHA2-192s (FIPS 205), pure interface, randomized `opt_rand` | Proposed |
| Authorization | A AND B over the same `M` and `ctx` | Proposed |
| Public key | 1,952 + 48 = 2,000 bytes | Source |
| Signature | 3,309 + 16,224 = 19,533 bytes | Source |
| Application hash H | SHA3-384, 48 bytes | Proposed |
| Consensus hash | SHA-256, fixed in CometBFT | Residual risk |

**Pure interface.** The signed transaction envelope is a few hundred bytes, so signing the entire message is inexpensive. A common prehash would make both algorithms depend on the collision resistance of the same hash. The proposal cites RFC 10073 on how the common message representation affects composite security. In pure mode, each algorithm processes the message with its own internal hash.

**Context strings.** The FIPS 204 and 205 `ctx` field separates uses of the same key. Both signatures use the same ASCII value.

| Context | Purpose |
|---|---|
| `qubitcent/tx/1` | User transactions |
| `qubitcent/pop/1` | Proof of possession (PoP) of a new key |
| `qubitcent/cons/1` | Consensus votes and block proposals |
| `qubitcent/msg/1` | Off-chain messages and sign-in |
| `qubitcent/rel/1` | Software release signatures |

### Verification rules

1. Parse a fixed-length package of `suite_id` (2), `sigA` (3,309) and `sigB` (16,224) bytes. Reject other lengths.
2. Perform inexpensive checks first, then verify ML-DSA and finally SLH-DSA. Reject the transaction if either signature fails.
3. Reject an unknown `suite_id`. Never fall back to weaker verification after an error.
4. Generate the two keys from separate entropy and back them up separately. Wallets enforce this rule because the protocol cannot verify it.

### Hash family dependencies

Failure of one hash family affects one signature and one commitment layer. Since each signature covers the full message bytes, the other signature continues to protect spending authorization under the stated assumptions.

| Component | Hash family |
|---|---|
| ML-DSA-65 internals | SHAKE (Keccak) |
| SLH-DSA-SHA2-192s | SHA-256 and SHA-512 (SHA-2) |
| Account identifier, policy hash, AppHash, `tx_id` | SHA3-384 (Keccak) |
| CometBFT block header, BlockID, transaction root | SHA-256 (SHA-2) |

**Residual risk.** The proposal rates SHA-256 collision resistance at NIST category 2, below the category 3 target. Moving to a 384-bit hash requires a deeper CometBFT fork. This decision remains open.

## Account model and authorization policy

Each account’s permanent identifier derives from the SHA3-384 hash of its initial authorization policy, bound to the chain. Rotating keys leaves the address unchanged. [Proposed]

**Policy.** `P = (suite_id, pkA, pkB)`. Its canonical encoding `enc(P)` occupies 2,002 bytes. `policy_hash = SHA3-384("qubitcent/policy/1" ‖ enc(P))`.

**Account identifier.** `account_id = SHA3-384("qubitcent/acct/1" ‖ chain_id ‖ enc(P0))`. The same keys yield different addresses on testnet and mainnet because the chain IDs differ.

**Text address.** Bech32m (BIP-350) with prefix `qc` on mainnet and `tqc` on testnet. A 48-byte identifier produces an address of at most 88 characters. The checksum detects transcription errors. The exact format remains open. [Open]

| State field | Type | Meaning |
|---|---|---|
| `account_id` | 48 bytes | Permanent identifier |
| `balance` | u128 | Balance in the smallest unit |
| `sequence` | u64 | Next valid transaction number |
| `policy_epoch` | u32 | Increments by one at each rotation |
| `policy` | Absent or P | Absent until first spend |
| `created_height` | u64 | Account creation height |

### Lifecycle

1. **Creation.** A transfer to an unknown address creates an account without a policy. The sender pays extra weight for persistent state growth.
2. **First spend.** The owner reveals P0 with the transaction. The node checks that the derived identifier matches `account_id` and records the policy.
3. **Rotation.** `POLICY_ROTATE` replaces the policy and increments `policy_epoch`. The balance and `account_id` stay unchanged.
4. **No deletion.** Accounts cannot close in v0.1. Deleting and recreating an account could reset its sequence and permit replay of old signatures.

**Before first spend.** Only the 48-byte identifier appears on-chain for such a newly created account. An attacker cannot target its public keys directly from this record.

**Excluded features.** v0.1 offers no spending limits, hot-key profile, social recovery or administrator reset. Losing either key and its backup permanently locks the account. This is an explicit risk of the model.

## Transaction envelope and canonical encoding

Each transaction has a fixed 192-byte header and a type-specific body, encoded unambiguously using QCE-1. Both signatures cover those bytes in full. [Proposed]

### QCE-1 encoding rules

- Integers are unsigned, fixed-width and big-endian.
- Fixed-length fields carry no length prefix. Variable-length fields have a u32 length prefix and a type-specific maximum.
- Field order is fixed. No field may be silently omitted. Encode absence with an explicit `0x00` tag.
- Reject extra, missing or out-of-range bytes. v0.1 has no free-text memo field.

### Signed message M (TxBody)

| # | Field | Type and meaning | Bytes |
|---:|---|---|---:|
| 1 | `magic` | `"QCT1"` | 4 |
| 2 | `format_version` | u16 = 1 | 2 |
| 3 | `chain_id` | SHA3-384 digest of genesis | 48 |
| 4 | `tx_type` | u16 | 2 |
| 5 | `account_id` | Sender | 48 |
| 6 | `policy_epoch` | u32 | 4 |
| 7 | `policy_hash` | Policy known to the signer | 48 |
| 8 | `sequence` | u64 | 8 |
| 9 | `expiry_height` | u64, invalid after this height | 8 |
| 10 | `max_fee` | u128, smallest unit | 16 |
| 11 | `body_len + body` | u32 + type-specific body | 4 + n |

**Witness.** `suite_id` (2) ‖ `sigA` (3,309) ‖ `sigB` (16,224) ‖ `reveal_flag` (1) ‖ `enc(P0)` (2,002 bytes, only on first spend).

**Signing.** `sigA = ML-DSA-65.Sign(skA, M, ctx="qubitcent/tx/1")` and `sigB = SLH-DSA-SHA2-192s.Sign(skB, M, ctx="qubitcent/tx/1")`.

**Identifiers.** `tx_id = SHA3-384("qubitcent/txid/1" ‖ M)` tracks the transaction independently of its signatures. The mempool caches by `wtx_id`, which covers all bytes.

**Lifetime.** `expiry_height` must be between the current height and 14,400 blocks ahead, inclusive. [Test] This bounds the lifetime of signed but unsubmitted transactions.

**Size example.** A transfer occupies 19,792 bytes, or 21,794 bytes on first spend because of the policy reveal. Signatures account for 98.7% of a regular transfer.

**Confirmation screen.** The wallet decodes the actual bytes of M again before signing and displays the network name, transaction type, recipient address, amount, maximum fee and expiry. In the vault profile a second device decodes M independently and displays the same summary.

## Transaction types and validation order

v0.1 defines six transaction types. A block may include only transactions that pass every check. Invalid transactions incur no fee. [Proposed]

| Code | Type | Body | Authorization | Effect |
|---|---|---|---|---|
| `0x0001` | `TRANSFER` | Recipient (48) + amount (u128) | Current A and B | Moves balance, creating recipient if needed |
| `0x0002` | `POLICY_ROTATE` | `enc(P_new)` + PoP signatures by new keys | Old A and B + new PoP | Replaces policy and increments epoch by one |
| `0x0010` | `VALIDATOR_CREATE` | Consensus key (2,000) + PoP + self-bond | A and B + PoP | Registers validator |
| `0x0011` | `VALIDATOR_BOND` | Amount | A and B | Increases bond |
| `0x0012` | `VALIDATOR_UNBOND` | Amount | A and B | Enters 21-day unbonding queue |
| `0x0013` | `VALIDATOR_ROTATE_KEY` | New consensus key + PoP | A and B + PoP | Activates new key two blocks later |

CometBFT passes double-vote evidence to the application separately from transactions. The application applies the penalty.

### Deterministic validation order

Every correct client performs these checks in order and returns the error code of the first failure.

1. Size fits the type-specific maximum (`E_SIZE`).
2. QCE-1 parses the complete transaction (`E_DECODE`).
3. `magic`, `format_version` and `chain_id` match (`E_CHAIN`).
4. `tx_type` is known (`E_TYPE`).
5. `expiry_height` is within range (`E_EXPIRED`).
6. The sending account exists (`E_NOACCT`).
7. For an absent policy, the revealed P0 must derive the correct `account_id`. For a known policy there must be no reveal. The policy epoch and hash must match state (`E_POLICY`).
8. The sequence matches state (`E_SEQ`).
9. Compute the fee from weight. The fee cap and balance must suffice (`E_FEE`, `E_BALANCE`).
10. The suite ID matches the policy and its status permits this use (`E_SUITE`).
11. The ML-DSA signature verifies (`E_SIG_A`).
12. The SLH-DSA signature verifies (`E_SIG_B`).
13. Type-specific conditions hold, including positive amounts, no overflow and a valid PoP where required (`E_BODY`, `E_OVERFLOW`, `E_POP`).

**Block inclusion.** The proposer includes only transactions that pass all 13 steps in `PrepareProposal`. Other validators reject a block with any invalid transaction in `ProcessProposal`. Only valid transactions incur a fee and advance the sequence.

**Proof of possession.** The new keys use the new suite’s algorithms and `ctx="qubitcent/pop/1"` to sign `chain_id ‖ account_id ‖ old policy_hash ‖ new policy_hash ‖ new epoch`. A PoP cannot be transferred to a different account, network or transition.

## Key rotation and algorithm migration

If an algorithm weakens, the owner can migrate to a new suite using the existing A and B signatures. The network never allows a single-signature spend or automatic migration. [Proposed]

The original export referred to a policy state diagram with three states and one forbidden path. The owner reveals the initial policy on first spend. Each rotation requires old A and B authorization and a PoP for the new keys, then increments the epoch by one. Even if ML-DSA fails, spending and rotation still require B.

| Suite status | Spend | Rotate out | Rotation target |
|---|---|---|---|
| `ACTIVE` | Yes | Yes | Yes |
| `DEPRECATED` | Yes | Yes | No |

Only a software update at an announced height can change suite status. No status permits single-signature spending. If an implementation fault prevents all signing with A, v0.1 has no automatic recovery. A reviewed protocol update is required.

## Consensus profile

The proposal uses a fork of CometBFT v0.40. Every vote and proposal carries a QC-SUITE-1 dual signature. There is no mining or computational race. [Proposed]

**Infrastructure limits at the proposal date.** CometBFT v0.40.0 and Cosmos SDK v0.55.0 added ML-DSA-65 consensus and account keys. [Source] The cited documentation mentions neither SLH-DSA nor composite keys. An ML-DSA-only vote would reduce the dual protection used on transactions to one algorithm in consensus. Measure it only as a performance comparison.

### Proposed fork changes

1. Introduce `qc_suite1` with a 2,000-byte public key and a 19,533-byte signature. Verification requires both signatures.
2. Set signature and commit size limits to accommodate those signatures.
3. The private validator (privval) durably records the last signed height, round and step. Run one active signer per key and switch to a backup only through a locked handover.
4. The light client, evidence processor and RPC layer verify the new type.
5. Disable vote extensions.

**Why every vote uses both signatures.** Prevote majorities that release locks from earlier rounds are part of consensus safety. A forged majority under a compromised single algorithm could cause honest validators to support conflicting blocks in different rounds.

### Test parameters [Test]

| Parameter | Value | Notes |
|---|---|---|
| Validator count | Profiles of 32, 64 and 100 | Select after measurement |
| Empty blocks | Disabled except for a block every 60 seconds while idle | Reduces idle traffic |
| Block byte limit | 4 MiB | Roughly 210 transfers before overhead |
| Unbonding period | 21 days | |
| Maximum evidence age | 21 days | Cannot exceed unbonding period |
| Light client trust period | 14 days | Two thirds of unbonding period |
| Double-sign penalty | 5% of bond and permanent removal | |
| Downtime | Temporary suspension without slashing | |
| Bond model | Self-bond only, no delegation | Open decision |

### Data cost estimates

A commit contains a 19,533-byte signature for each participating validator. With everyone signing, commit signatures alone give these estimates.

| Validators | Signature data per block | 6-second blocks, GB/day | Idle at 60 seconds, GB/day |
|---:|---:|---:|---:|
| 32 | 0.63 MB | 9.00 | 0.90 |
| 64 | 1.25 MB | 18.00 | 1.80 |
| 100 | 1.95 MB | 28.13 | 2.81 |

The proposal cites Cosmos documentation estimating roughly 331 KB of signatures per block for 100 validators using ML-DSA-65 alone at six-second intervals. For the dual-signed dissemination scenario, each node receives at least 2 × N votes per height. With 100 validators and six-second blocks, estimated inbound traffic is 5.2 Mbit/s before duplicates.

**Signing latency risk.** Each validator signs at least two votes per height. The proposal cites a NIST estimate of 0.2 seconds for SLH-DSA-SHA2-128s on a 3.1 GHz Haswell CPU. A separate comparison on common hardware found 192s took twice as long as 128s. This delay applies at each voting step and is the first measurement for WP07.

## Initial trust and synchronization

A new or long-offline node must obtain a trust root no more than 14 days old from at least two independent sources before displaying any block as final. [Proposed]

1. Bootstrap by full replay from genesis or by snapshot with light client verification.
2. The trust root is a pair of height and header hash. Obtain matching values from at least two independent operators and check the 14-day age limit.
3. With an absent or stale root, the node synchronizes without reporting finality. The wallet locks payment acceptance and explains why.
4. The snapshot’s AppHash must equal the AppHash of a light-client-verified header. A snapshot authenticates state but cannot establish the validity of its history.
5. Replay from genesis checks state transition rules. The trust root identifies the canonical history.
6. If two conflicting valid commits appear at the same height, halt the node, propagate evidence and await an operator decision.
7. Validators retain blocks and commits for at least the unbonding window (21 days). Archive nodes retain all history.
8. Signatures older than 21 days cannot support a penalty. This limits spurious double-sign accusations after a later compromise of old keys.

## Resource accounting and denial-of-service limits

The fee derives from a calibrated, deterministic transaction weight. Local CPU time, clocks, external RPC responses and AI assessments cannot influence validity. [Proposed]

```text
w = w_base + w_byte × bytes + w_verify(suite)
    + w_new × [recipient is new] + w_write × accounts written
```

`fee = w × base_price`. The base price is a consensus parameter. The signed `max_fee` must cover the calculated fee. The unused difference is never charged. Set the coefficients after WP06 measurements. [Open] v0.1 has no fee market.

### Mempool limits [Test]

| Limit | Value |
|---|---|
| Maximum transfer size | 24 KiB |
| Rotation and validator transactions | 48 KiB |
| Pending transactions per account | 16 with consecutive sequences |
| Invalid signatures per peer | Disconnect above threshold |
| Verification cache key | `wtx_id` |

The inexpensive checks in steps 1–10 filter invalid input before the expensive signature checks. Local priority and quota rules do not change ledger validity. Since an account with revealed keys holds at least 2 KB of public keys, persistent state growth deserves its own charge through `w_new`.

## Invariants and acceptance tests

Every block must preserve these ten invariants. In test builds a violation halts the node. The final column maps each invariant to acceptance tests in §15 of the v1.0 project document. [Proposed]

| Invariant | Enforcement | Acceptance tests |
|---|---|---|
| I1. A spend cannot decrease a balance or change policy without valid A and B | Steps 10–13 | 1, 4 |
| I2. The same account cannot reuse a sequence | Step 8 | 2 |
| I3. Amounts are integers without overflow or negative balances | Step 13 | 13 |
| I4. Supply balances at the end of each block | End-of-block check | 7, 13 |
| I5. The signature binds the network, account, type and policy | Transaction envelope | 2, 3 |
| I6. Unknown suites and invalid signatures never trigger weaker checks | Steps 10–12 | 15 |
| I7. Every correct client produces the same result for identical input | QCE-1 and validation order | 3 |
| I8. Migration requires both old authorization and the new PoP | `POLICY_ROTATE` | 4 |
| I9. No vote for a block before receipt and validation of its data | `ProcessProposal` | 6 |
| I10. No displayed finality without a valid trust root | Initial trust | 8 |

### Supply equation (I4)

```text
sum(balances) + sum(bonds) + sum(unbonding) + reserve + fee pool
  = genesis supply + sum(minted) − sum(burned)
```

## Measurement plan and acceptance thresholds

First determine whether SLH-DSA signing is practical for validator votes and phones. Freeze thresholds before measuring and never adjust them in response to results. The values below require project owner approval at T0. [Open]

| Measurement | Environment | Proposed threshold | Action if missed |
|---|---|---|---|
| Dual-signature time, p95 | Midrange Android phone and iPhone | ≤ 3 s | Two-device signing or narrower scope |
| Vote signing, p99 | Reference validator server | ≤ 10% of block interval | Extend interval and measure 192f |
| Verify 100 commit signatures | Same server, one core | ≤ 1 s | Parallel verification or fewer validators |
| Inbound bandwidth | 64 validators, 6-second blocks | ≤ 25 Mbit/s | Adjust validator count or interval |
| Idle disk growth | 64 validators | ≤ 2 GB/day | Review commit pruning |
| Light client data | Phone, 14-day skip | ≤ 50 MB | Shorten checkpoint interval |
| Hardware wallet signing | Candidate devices | Fits in memory, ≤ 60 s | Software wallets only for v0.1 |

**Hardware wallets.** In one cited measurement, an unnamed small device apparently equipped with 64 kB of memory took 150 seconds to sign with SLH-DSA-SHA2-192s. ML-DSA-65 did not fit in memory. This single measurement cannot be generalized. Hardware wallet support needs testing.

**Alternative variant.** SLH-DSA-SHA2-192f signs faster but requires a 35,664-byte signature, or 38,973 bytes combined. Compare it with 192s on the same hardware before choosing.

For every experiment, record the commit, dependencies, hardware, raw results, p95 and p99 values and interpretation limits under §19 of the project document.

## Open decisions and next steps

At the proposal date, no technical choice was final. WP06 and WP07 measurements inform six outstanding decisions.

1. **Application base.** Option A uses Cosmos SDK v0.55 with a custom key type and transaction validator. Option B pairs a CometBFT v0.40 fork with a minimal ABCI++ application. The proposal favors B for a custom account model and smaller attack surface. It requires implementing bonding and penalties.
2. **Vote signatures.** Compare 192s (16,224 bytes, slower signing) and 192f (35,664 bytes, faster signing).
3. **Consensus hash.** Retain SHA-256 or deepen the fork for a 384-bit hash.
4. **Wallet suite.** If finalized, the SLH-DSA sets limited to 2^24 signatures per key in the NIST SP 800-230 draft are candidates for QC-SUITE-2. The original proposal dates the draft to April 2026. Check its status before use.
5. **Economics.** Total supply, initial distribution, fee burning or distribution and delegation remain open under D09–D13 of the project document.
6. **Devices.** Decide hardware wallet support and two-device approval for the vault profile.

### Original first 30-day sprint

- [ ] WP06. Measure ML-DSA-65, SLH-DSA-SHA2-192s and 192f signing and verification on phones, laptops and servers.
- [ ] WP07. Prototype a `qc_suite1` key type in a CometBFT v0.40 fork and measure block times on a four-node local network.
- [ ] WP04. Write QCE-1 test vectors and two independent decoders.
- [ ] Update the specification to v0.2 with measurements and the selected base.

## Original references

The references concern standards and existing infrastructure. Architecture choices, test parameters and thresholds are design proposals.

- Qubitcent project document v1.0, 6 December 2026
- [NIST FIPS 205 — SLH-DSA](https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.205.pdf)
- [IETF — Composite ML-DSA draft cited as RFC 10073](https://datatracker.ietf.org/doc/draft-ietf-lamps-pq-composite-sigs/17/)
- [Cosmos SDK v0.55 and CometBFT v0.40 release notes](https://docs.cosmos.network/sdk/next/upgrade/v0.55-release)
- [Cosmos SDK v0.55 upgrade guide](https://docs.cosmos.network/sdk/latest/upgrade/v0.55.md)
- [Cosmos — Post-quantum keys](https://docs.cosmos.network/sdk/next/keys/post-quantum-keys)
- [Cosmos — Enable ML-DSA keys](https://docs.cosmos.network/sdk/next/keys/enable-ml-dsa-keys)
- [NIST — SPHINCS+ smaller parameter sets presentation by Q. Dang](https://csrc.nist.gov/csrc/media/presentations/2025/sphincs-smaller-parameter-sets/sphincs-dang_2.2.pdf)
- [NIST — FIPS 205 status update by J. Kelsey](https://csrc.nist.gov/csrc/media/Presentations/2024/fips-205/images-media/kelsey-fips-205-pqc2024.pdf)
- [Post-quantum signature benchmark](https://gist.github.com/onvej-sl/3851bdae7ae5aa1f2624ca769737ea2e)
- [NIST SP 800-230 initial draft](https://csrc.nist.gov/pubs/sp/800/230/ipd)
- [NIST pqc-forum — Prehash options for SLH-DSA](https://groups.google.com/a/list.nist.gov/g/pqc-forum/c/HmSNaPpX214/m/53Zbf7CVBQAJ)
