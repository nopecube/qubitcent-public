# Qubitcent v0.1 glossary

This glossary connects the [protocol specification](../PROTOCOL.md) to the identifiers used by the reference implementation.

## Terms with more than one meaning

- **Transaction body.** The specification calls the entire signed message (M) the transaction body. In code, `TxBody` holds only the fields specific to the transaction type. Use *signed message* for the header and body together.
- **Witness.** A transaction witness (W) contains `suite_id ‖ sigA ‖ sigB ‖ reveal_flag ‖ [enc(P0)]`. A witness node provides a second source for comparison in `LightClient.witnesses`.
- **Task number.** A number in the text of the original implementation plan refers to the same numbered task in its English headings.

## Protocol and implementation terms

| Term | Identifier | Meaning |
| --- | --- | --- |
| Transaction | `DecodedTx` | M ‖ W encoded with QCE-1. |
| Signed message (M) | `m`, `encodeM` | A 192-byte header and a type-specific body. The specification calls this TxBody. |
| Type-specific body | `TxBody` | Fields specific to transfers, rotations and validator operations. |
| Transaction witness (W) | `Witness` | A signature bundle with an optional revealed policy. |
| Transaction ID | `txId`, `tx_id` | SHA3-384("qubitcent/txid/1" ‖ M). Independent of the witness. |
| Witness transaction ID | `wtxId`, `wtx_id` | SHA3-384("qubitcent/wtxid/1" ‖ M ‖ W). The key for the signature cache. |
| Suite | `Suite`, `suite_id` | A pair of signature algorithms. QC-SUITE-1 combines ML-DSA-65 ∧ SLH-DSA-SHA2-192s. |
| Dual signature | `suiteSign`, `suiteVerify` | A and B sign the same M and context. Spending requires both signatures. |
| Policy (P) | `Policy` | suite_id ‖ pkA ‖ pkB, totaling 2,002 bytes in QC-SUITE-1. |
| Policy hash | `policyHash` | SHA3-384("qubitcent/policy/1" ‖ enc(P)). |
| Policy epoch | `policyEpoch` | Increases by one at each rotation. |
| Account ID | `accountId`, `account_id` | SHA3-384("qubitcent/acct/1" ‖ chain_id ‖ enc(P0)). |
| Address | `encodeAddress` | An account ID encoded with Bech32m (`tqc1…` or `qc1…`). |
| Proof of possession (PoP) | `policyPopMessage`, `consKeyPopMessage` | A signature demonstrating control of the new key. |
| Consensus key | `consKey` | For QC-SUITE-1, pkA ‖ pkB is 2,000 bytes and a signature is 19,533 bytes. |
| Key epoch | `keyEpoch` | Number of key rotations by a validator. |
| Sequence | `sequence` | An account's next transaction number. It prevents replay. |
| Expiry height | `expiryHeight` | Last height at which the transaction can be valid. |
| Maximum fee | `maxFee` | Upper limit the sender agrees to pay. |
| Weight | `weight`, `txWeight` | The fee equals weight × base price. |
| Base price | `basePrice` | A consensus parameter. |
| Bond / self-bond | `bond`, `selfBond` | Amount locked by a validator. v0.1 has no delegation. |
| Unbonding | `UnbondingEntry` | A 21-day waiting period for withdrawing a bond. |
| Jailing | `jailedUntilMs` | Temporary removal from the validator set for downtime. |
| Tombstone | `tombstoned` | Permanent removal after double-signing. |
| Slashing | `slashDoubleSignBps` | A penalty deducted from a bond and burned. |
| Evidence | `DuplicateVoteEvidence` | Two conflicting votes for the same height, round and step. |
| Proposal / proposer | `Proposal` | A proposed block and the validator proposing it in a round. |
| Vote (prevote, precommit) | `Vote` | The two voting steps in Tendermint. |
| Round | `round` | Attempt number at a given height. |
| Lock / valid round | `lockedRound`, `validRound` | Part of Tendermint's safety rules. |
| Commit | `Commit` | Precommits for a block with strictly more than two-thirds of voting power. |
| BFT time | `bftTime` | Power-weighted median of eligible timestamps in the previous commit. |
| State root | `appHash`, AppHash | SHA3-384 Merkle root of the state leaves. |
| Leaf | `stateLeaves` | A record under `acct/`, `val/`, `unb/`, `glob/` or `ckey/`. |
| Proof block | — | Block carrying the new AppHash after a block changes state. |
| Trust root | `TrustRoot` | A height and header hash agreed on by at least two sources. |
| Trust period | `trustPeriodMs` | 14 days. |
| Light client | `LightClient` | Verifies headers using commit signatures. |
| Finality | `FinalityStatus` | `final`, `unverified` or `halted`. |
| Invariant | I1–I10, `checkInvariants` | Rule enforced on every block or by the relevant layer. |
| Execution trace | `ExecTrace` | Input to invariant checks. |
| Backend | `CryptoBackend` | `openssl` for the node, `noble` for the browser. |
| Backend error | `CryptoBackendError` | An operational failure. It does not establish that a signature is invalid. |
| Ledger error code | `ErrorCode` (`E_…`) | Identifies a failed validation step. |
| Local rejection code | `MempoolCode` (`M_…`) | Local node policy. These codes stay off-chain. |
| Faucet | `faucet.ts` | Service issuing devnet test funds. |
| Backup A / backup B | `backupFileA`, `backupFileB` | Separate backup files for the two signing keys. |
| Vault profile | — | Experimental two-device signing. |
| Sign-in message (QCM-1) | `SignInMessage` | Off-chain message signed to access the community site. |
