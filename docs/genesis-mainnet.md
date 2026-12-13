# Preparing a mainnet genesis candidate

**Real-value launch is pending.** The [genesis template](genesis-mainnet.template.json) deliberately omits approved allocations, operator identities, public keys and launch time. Operators must supply and review those inputs. The template generates neither production keys nor financial allocations.

## v0.1 profile

Set `networkProfile` to `mainnet`, `addressHrp` to `qc` and `chainName` to a nonempty name. Mainnet enables QC-SUITE-1 only. It rejects QC-SUITE-T2 as unknown. The parser enforces exact field sets for the top level, each account, each validator and `params`, rejecting extra fields such as private keys. The devnet and testnet profiles retain their own rules.

The canonical JSON digest includes `networkProfile`. Changing the profile, HRP, time, parameters, account policies, bonds or reserve changes the chain ID. Obtain independent approval for each input, then distribute identical final files and the same `chainId` to every operator.

### Required inputs

- Obtain approved values for `chainName`, `genesisTimeMs`, the complete `params` object, `genesisSupply` and `reserve`. The software supplies no economic defaults.
- Add each initial account’s v0.1 encoded `policy` and approved balance to `accounts`. In `validators` include an existing operator account policy, a hex-encoded 2,000-byte public consensus key and the approved `selfBond` for each validator.
- Set `maxValidators` to at most 100. The real QCE-1 encoder must fit the header and a fully signed commit certificate within `maxBlockBytes`. With 100 validators, the minimum empty successor block takes 1,956,613 bytes. Transactions and evidence must fit in the remaining space.
- Include only public inputs. Never put private policy or consensus keys, P2P TLS certificates or TLS private keys in genesis.
- Check `sum(account balances) + sum(selfBond) + reserve = genesisSupply`. Use integer base units throughout. Do not assume whole QC units.

## Review the candidate

Use Node.js 24 from the repository root.

```sh
node scripts/genesis-review.ts path/to/mainnet-genesis.json
node scripts/genesis-review.ts path/to/mainnet-genesis.json --roster path/to/operator-roster.csv
```

This read-only command uses the native genesis parser and the node’s `initChain` path. It neither generates keys nor starts a network. It checks the supply equation, mainnet profile, QC-SUITE-1 policies, operator accounts, duplicate accounts, operator or consensus keys, validator count, minimum self-bond, nonzero voting power and the aggregate u64 limit.

It also checks whether `genesisTimeMs + unbondingMs` fits a u64 maturity timestamp. This prevents an unrepresentable first maturity without changing the genesis format. Node startup also enforces mainnet allocation, certificate size and initial maturity checks.

Voting power equals `floor(selfBond / powerReduction)`. The report shows each validator’s share in basis points for information only. The protocol sets no target allocation or minimum share. The report derives the smallest power and the fewest strongest keys required to commit with strictly more than two thirds of the total. It also reports the minimum power needed to block a commit, `ceil(total / 3)`, and the fewest keys holding that much. One person can control many keys.

A result of `candidate-valid-review-required` still requires separate approval of the allocation and release. Each operator should compare the file bytes and the reported `chainId`.

### Review the roster

Use the [operator roster template](genesis-mainnet-operators.template.csv). Every validator needs exactly one row matching its consensus address, public key and operator policy. `--roster` rejects duplicate, missing, unregistered or mismatched rows. It aggregates key counts, actual genesis voting power and shares by declared control group and failure domain.

Check common ownership, hosting, identity management, key backup and network dependencies using external evidence. A label cannot prove identity or independence. Keep the roster off-chain and free of private keys. Store evidence and approvals securely outside the chain.

## Optional genesis-only endorsements

An operator can sign the final genesis candidate offline with the validator’s existing QC-SUITE-1 consensus key. Use ASCII context `qubitcent/genesis-endorsement/1` over `ASCII("QCG1") || chainId[48] || consensusAddress[20]`. The chain ID is the canonical digest of the completed genesis. This optional review uses a separate file outside genesis and consensus messages.

Enter signatures using the [endorsement template](genesis-mainnet-endorsements.template.json) and the combined 19,533-byte QC-SUITE-1 encoding. Run the read-only verifier.

```sh
node scripts/genesis-endorsements.ts path/to/mainnet-genesis.json path/to/endorsements.json
```

The verifier checks the exact chain ID and each unique address signature. `endorsements-verified` reports represented and total voting power. The command sets no approval threshold. Signatures cannot establish operator identity, independence, governance approval or launch authority. Keep production keys inside each operator’s own offline signing process.

### Single-loss preflight

To check a candidate, roster and genesis-only endorsements together, run the following command.

```sh
node scripts/genesis-review.ts path/to/mainnet-genesis.json --preflight --roster path/to/operator-roster.csv --endorsements path/to/endorsements.json
```

Each row must contain `review_status` equal to `reviewed` and a nonempty `identity_evidence_reference`. The report omits the references. The tool validates endorsements against the candidate’s `chainId` and tests whether signed power still exceeds two thirds of the total after loss of each individual control group or failure domain.

For example, if all 64,000 units sign and a group with 32,000 units becomes unavailable, only 32,000 remain. The minimum is 42,667. This produces `technicalReadiness: false` and exit code 3. Invalid input returns 1 and incorrect usage returns 2. A pass covers the declared single-loss scenarios only. Independently verify operator independence, ownership and authorization. The test leaves voting and locking rules unchanged.

## Signed launch check

Before opening a signer on **every** startup with `mainnet` and `validator: true`, this release applies a local [two-loss check](network-security.md). Earlier genesis-only endorsements cannot authorize this check because they omit the roster.

1. Place `genesis.json` and a [properly formatted](genesis-mainnet-operators.template.csv) `genesis-operators.csv` in the node home. Require `reviewed` and an evidence reference on each row. Exclude personal documents and secrets. Assign each public identity to one control group. Group and domain IDs must match `[a-z0-9][a-z0-9._-]{0,63}`.
2. Run `npm run genesis:launch-check -- ./node-home --plan`. It reports the canonical chain ID, CSV digest and projected outcome assuming everyone signs. It never signs anything and always returns `accepted: false`. Its `unsignedTemplate` fills the [empty template](genesis-mainnet-launch.template.json) with the candidate values.
3. Every operator independently reviews genesis and **identical UTF-8 roster bytes**. `rosterHash` is the SHA3-384 digest of the exact CSV. A line ending, byte order mark or single space change requires new signatures. Use QC-SUITE-1 offline in the dedicated `qubitcent/genesis-launch/1` context. Sign the raw concatenation `ASCII("QCL1") || chainId[48] || rosterHash[48] || consensusAddress[20]`. Never sign the hex text or share private keys.
4. Store unique entries of the form `{"consensusAddress":"…","signature":"…"}` in the `endorsements` array of `genesis-launch.json`. Encode bytes as lowercase hex. Chain ID and roster digest are 96 characters each, the address is 40 characters and the combined signature is 39,066 characters.
5. Run `npm run genesis:launch-check -- ./node-home`. The tool subtracts the union of each pair of losses from the power represented by valid signatures. The lowest remaining value, `worstRemainingSignedPower`, must reach `minimumCommitPower` calculated from **all** voting power. Exit codes are 1 for invalid input, 2 for incorrect usage and 3 for insufficient power. Success satisfies local admission only. Production requires separate authorization.

Missing files, a failed check or an empty signer key set prevents signer startup. Verify separately that a local key matches the intended active validator. For observers use `validator: false`. A persistent observer-only marker remains effective. Preserve the original signed files unchanged across restarts even when the active set changes. These files do not alter the genesis format, voting power, locks or double-sign protection.

## Transport and peer configuration

Keep P2P TLS certificates out of genesis. Configure each node’s certificate, private key and dedicated CA as separate files. The P2P layer checks the peer identity against the certificate common name. Operators must distribute and verify peer addresses, mutual TLS files and expected certificate identities for each node’s `config.json`. Genesis supplies no peer list, automatic discovery or certificate provisioning. Verify connectivity and TLS distribution separately.
