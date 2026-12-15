# Signature costs and batch payments

One QC-SUITE-1 authorization still requires both [ML-DSA-65](https://csrc.nist.gov/pubs/fips/204/final) (3,309 bytes) and [SLH-DSA-SHA2-192s](https://csrc.nist.gov/pubs/fips/205/final) (16,224 bytes). The full pair occupies **19,533 bytes**. A sender can now authorize several payments together on a new research chain. Separately, nodes can avoid transmitting known transactions and precommits again when broadcasting a proposal.

## Reproduce the measurements

Use Node.js 24 with OpenSSL 3.5 and run these commands at the repository root after `npm ci`.

```sh
node scripts/signature-cost.ts
node --test packages/node/test/compact*.test.ts packages/cli/test/devnet.test.ts
node packages/cli/src/main.ts devnet init --dir ../batch-lab --batch-transfers 1
node packages/cli/src/main.ts devnet start --dir ../batch-lab
```

Use an unused directory for the last two commands. The CLI creates disposable keys and synthetic balances. Keep that directory private. The integration test creates its own isolated four-node network, submits a single payment and a batch, checks the execution commitment in the signed successor and verifies the sender and 32 recipient balances. See the [working wallet example](../packages/wallet/test/devnet-receipt.ts).

## Same sender, 32 distinct recipients

The [measurement script](../scripts/signature-cost.ts) signs and verifies real messages and checks that both algorithms reject a changed message. It uses default prices. Each row measures a separate cost. The rows overlap and should never be added together.

| Cost | 32 individual transfers | One batch | Reduction |
| --- | ---: | ---: | ---: |
| Signature bytes | 625,056 | 19,533 | 96.875% |
| Encoded transaction bytes, policy already known | 633,344 | 21,778 | 96.561% |
| Encoded transaction bytes, first spend | 635,346 | 23,780 | 96.257% |
| Fees in base units, existing recipients | 16,253,440 | 2,077,780 | 87.216% |
| Fees in base units, all recipients new | 32,253,440 | 18,077,780 | 43.951% |
| First height on disk, four signers | 737,064 | 120,632 | 83.633% |

The last three rows use a known sender policy. The file comparison uses two synthetic first blocks with equal validator powers, 32 existing recipients, fresh signers, no previous commit and no evidence. Each block includes a real four-signature commit, results, events and validator sets. The script reopens the files and checks the stored data and commits. Each [format 3](storage-checkpoint-proposal.md) store contains one binary block record (729,024 or 112,592 bytes) and one 8,040-byte membership file shared by the current and next validator sets. The table counts both files once in a fresh store. Later heights can reuse that membership. The totals exclude snapshots, journals and filesystem allocation. They cannot predict daily growth.

The [downloadable sample](../apps/web/public/batch-cost.json) separates record, membership and total bytes. The test reruns the measurement with fresh keys and compares all fixed results. It checks the compression round trips separately because the compressed lengths vary.

At 32 outputs the signature cost averages 610.41 bytes per payment. Ordinary compression provides little benefit. In one sample of 625,056 signature bytes, gzip at level 9 produced 624,995 bytes and Zstandard at level 9 produced 625,080. Fresh signatures change the compressed lengths.

A **byte-only model** reserves 1,252,381 bytes in a 4 MiB block for framing and a previous commit with 64 signers. With no evidence and four bytes of framing per transaction, 148 ordinary transfers or 135 full batches (4,320 payments) fit. This arithmetic excludes execution time, account writes, proposal deadlines, network latency and other limits. Throughput requires a separate sustained load test.

### How to interpret these numbers

The [2026 IEEE study of post-quantum signature migration](https://ieeexplore.ieee.org/abstract/document/11645370) examines how block size, propagation and verification interact. The [Mikhaiel and Ghadafi preprint](https://arxiv.org/abs/2611.34229) distinguishes measured signing costs from projections of ledger growth. Both use different systems and configurations. We measure Qubitcent directly and report byte capacity separately from verified transfers, network delay and retained disk usage.

## Batch rules and wallet review

- Only a new `devnet` or `testnet` genesis with `addressHrp` set to `tqc` and numeric `params.batchTransfers` set to `1` enables execution. The flag enters the chain ID. Omit it for a v0.1 chain. Earlier chains keep the original unknown-type handling, including size and decode precedence. Mainnet rejects the flag.
- The QCE-1 type is `0x0003`. The signed body contains a big-endian u16 count from 2 to 32 followed by that many pairs of a 48-byte recipient ID and a big-endian u128 amount. IDs must increase strictly in raw byte order. Self-payments, zero amounts, duplicate IDs, overflow and extra bytes are rejected. The entire transaction must fit 24 KiB, even with a policy reveal.
- The complete list, sender, policy, sequence, chain ID, expiry and fee cap are bound to one signed message. Both signatures must verify. The sender pays once and consumes one sequence number. Either all outputs execute or none do. Every transfer and new account remains visible in the events. Observers can link all recipients of a batch.
- For N recipients of which K are new, weight is `wBase + wByte * encodedBytes + verifyWeight + (N + 1) * wWrite + K * wNew`. The fee is weight times base price. A sender may set a lower ceiling than the all-new estimate and risk rejection if additional accounts need creation.
- The wallet SDK uses `prepareBatchTransfer` or `reviewBatchTransfer` with a pinned genesis, authenticated sender state and QC-SUITE-1. It sorts address and amount pairs together. The independent QCE-B decoder checks every output. Review all recipients, total, fee bounds, cap and expiry before `confirmAndBroadcast`. The returned signed bytes and both signatures are checked before broadcast. The browser payment form remains single-recipient.

To roll back, return to a separate compatible chain and its original software and data. Never edit the genesis of an existing chain or reuse validator signing state across chains. The extension is pending protocol review.

## Compact receipts

The research wallet asks for `GET /tx/ID?prove=1` on devnet and testnet. A committed reply contains the existing transaction location and result plus a version 1 `proof` with `total`, `txHex`, `txPath` and `resultPath`. The two paths contain 32-byte sibling hashes in lowercase hex, from the leaf upward. The server shares the proof index for one height across reads. The original block stays intact.

1. Check the signed header at height H using the pinned chain, primary source and independent witness. Check the signed transaction bytes against the header's `dataHash` with the transaction path. Match the chain and requested ID.
2. Verify the signed successor at H+1 and its reference to H. Use the same index and count to check the encoded execution result against `lastResultsHash`. The index and count describe how to walk the paths. The wallet does not certify them as standalone facts.
3. Require a matching successful result, a charge consistent with the pinned base price and a fee within the signed cap. A pending transaction or missing successor cannot complete this check.

An older observer may return HTTP 404 for the query. The wallet can then ask for the plain location. If a node returns a location without a proof, the wallet follows the full-block verification path. A supplied proof must verify. A malformed proof or a mismatch stops verification. Mainnet uses the original full-block method. The signature suite, validator locks, voting thresholds and consensus encoding are unchanged.

### Local receipt measurements

Four local validators processed ordinary first-spend transfers from separate accounts. A wallet pinned two full RPC sources at height 1. The full-block and compact paths checked the same selected transaction in each block, including the same signed light blocks from both sources. Both returned identical receipts.

| Transactions in block | Full path, bytes | Compact path, bytes | Reduction |
| ---: | ---: | ---: | ---: |
| 1 | 1,344,877 | 1,185,293 | 11.87% |
| 32 | 2,734,878 | 1,185,923 | 56.64% |

These counts cover uncompressed JSON response bodies for one receipt. The 32-transaction example includes 1,141,414 bytes of light blocks on each path. The initial pin cost 753,646 bytes separately. HTTP headers, requests, polling, transport, consensus traffic and disk usage are outside the measurement. Results depend on the validator set, block contents and checkpoint. Do not combine these figures with the batch savings above.

Run `node --test packages/wallet/test/receipt-proof.test.ts packages/cli/test/devnet.test.ts` to check the paths, legacy behavior and receipt verification with signed payments. For a comparison on another setup, count each response body in the wallet's `fetchImpl`, use the plain transaction location for the full-block run, and require identical receipts for the same payment at the same checkpoint.

## Compact proposal relay

This optional transport optimization follows the missing-data recovery idea of [BIP 152](https://bips.dev/152/). The encoding is specific to Qubitcent. New CLI devnets set `compactProposals` to true. Existing configurations default to off. A restart with the option disabled restores ordinary relay. Mainnet ignores the option.

1. Each enabled TCP connection announces support with a reserved STATUS at height 0, round `0x51434231`, step `0xfd`. Both peers must opt in. Reconnection resets negotiation. Targeted catch-up, larger offers and unsupported peers receive complete proposals.
2. Frame 10 carries the original signed proposal and a compact block. It retains the header, evidence and commit metadata. Each transaction carries its u16 length and full 48-byte witness-inclusive ID. Each non-absent vote carries a SHA3-384 digest of the exact encoded precommit prefixed by `qubitcent/compact/precommit/1`. The decoder checks height, round, position and block target, including nil votes.
3. Frame 11 identifies the advertised frame by SHA3-384 over `qubitcent/compact/offer/1` followed by the exact frame payload. A u16 count and strictly increasing u16 indexes select missing transactions followed by non-absent votes. Zero requests the full proposal. Frame 12 returns the same ID and ordered u16-length-prefixed values. The peer can request one parts response and one full fallback per offer. Mismatches never reach consensus as partial blocks.
4. The cache holds at most 1,024 entries or 16 MiB. There are two shared outbound offers and at most two pending repairs per connection. Limits include a 64 KiB manifest, 512 transaction and validator slots combined, the existing 8 MiB frame limit, and per-connection and global expansion budgets. Explicit proposal pulls always use the original full frame.
5. Successful reconstruction feeds the ordinary validation path. Hashes only locate bytes. The verifier still checks roots, signatures, voting power and all state transitions. Locks, quorum rules and double-sign protection are unchanged. Disk storage, full sync and light-client verification retain the complete witnesses.

The [loopback TCP test](../packages/node/test/compact-relay.test.ts) uses four transactions and 64 precommits with exact-length synthetic signatures. It counts bytes in both directions including frame prefixes, excluding the handshake and initial gossip. It measures one proposal exchange, separate from the real-signature integration test.

| Receiver state | Bytes exchanged | Change from full |
| --- | ---: | ---: |
| Ordinary delivery | 1,351,159 | baseline |
| All references present | 23,343 | −98.27% |
| One transaction and one precommit missing | 62,862 | −95.35% |
| Empty cache with full fallback | 1,374,557 | +1.73% |

## Further work

Measure hit rates, CPU, memory and tail latency on independent machines under sustained load and reconnection before enabling this on a public testnet. Review fees, privacy and wallet displays with operators. For independent senders, keep proof aggregation in a separate experiment. A candidate must bind the ordered messages, chain, policies, both signature checks and state transition. Publish negative vectors, proof sizes, prover resources, verifier costs and a data availability and recovery plan. Require independent cryptographic review and a versioned upgrade before considering adoption. No proof size or security claim for that experiment is assumed here.
