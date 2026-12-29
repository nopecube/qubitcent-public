# Qubitcent release criteria

**13 December 2026 · research only.** The public testnet is in preparation. Mainnet is on hold. No deposits, sales or claims on future assets. A successful build does not authorize a network launch.

## 1. Publish the research release

The release maintainer records the exact commit, locked dependency tree, the outcome of each required CI job at that revision, including cancellations, reproducible test instructions, artifact hashes, third-party notices and a signed tag. Before publishing research source, review the full history and the distribution archives for private data, rotate any exposed secrets, enable and test a confidential reporting path and assign a backup maintainer. English governs the research release. Label the 12 translations as pending until speakers familiar with payments validate them. Record sign-off per locale before treating a translation as reviewed. Keep a public list of known limitations.

The initial English research snapshot has a documented [reporting exception](testnet-status.md#release-exception). A later private reporting drill passed. Operator qualification and the remaining opening decisions are still pending. The public testnet remains closed.

Serve the static site from a controlled HTTPS origin with the restrictive response headers in the deployment guide. Verify downloaded text and measurement files and test a clean profile on phone and desktop. Distribute the research wallet only from a reviewed build. Use synthetic keys, including for backup rehearsals.

Public development starts with participation documents and a clean source snapshot. Keep the earlier private history separate. Verify the public tag, tree and release checksums from a fresh checkout. See [current limits and outstanding evidence](testnet-status.md).

## 2. Open a resettable testnet

Follow the [operator intake and rehearsal guide](testnet-operators.md). Public issue forms collect declarations only. A second account under the same control cannot satisfy an independence requirement.

The testnet coordinator publishes a distinct network name, test address prefix, test-only genesis, chain ID, public keys, controlling organizations, outage dependencies, voting powers and a signed checkpoint. Obtain confirmation from independent operators through separate channels. Exercise a reset with a new chain ID. Test balances cannot convert into mainnet balances.

Operators provide at least two independent read-only HTTPS services, documented limits and a status page with freshness timestamps. Isolate validators, private signing services and full RPC. Verify public read access without accounts and denial of writes. Keep any test faucet or relay separate and rate limited. Rehearse loss of a provider, exhausted storage, restoration and a conflicting witness. Publish instructions for running an observer and independently checking a receipt. Run an announced, staffed rehearsal before inviting public use.

## 3. Measure the public testnet

Freeze the [measurement plan](testnet-window.md) and publish its digest before the first UTC day. These are proposed minimum acceptance targets. They remain unproven until operators publish raw evidence with the tested commit, topology, traffic, node resources and failure logs.

- Operate for 30 consecutive days across independent networks. Record every height and all submitted transaction IDs. No conflicting finality, double signing, invalid certificates or unexplained missing accepted payments. Review errors and resource growth every day.
- Use 64 validators with documented control and failure domains. Repeat three runs of the same 32-transfer workload plus full isolation and reconnection. Once links are healthy, all 64 must match a committed hash within 120 seconds. Verify the transaction set and execution against the next signed header. Also run sustained traffic at the published peak profile for at least 24 hours. Publish p50, p95, p99 and worst-case commit and receipt latency, bytes per peer, CPU, RAM and disk growth. Agree on load, hardware and latency budgets before measuring.
- Independently catch up empty observers from a populated archive, verify the final state and measure snapshot and P2P bytes separately. Exercise archive restoration, signer fencing, power loss and recovery on different machines. No rollback of the signing boundary or concurrent key use.
- Publish incident reports, reset history and open findings. Repeat affected trials after fixes. Restart the observation window after an integrity incident or protocol change.

## 4. Make a separate decision on real value

The security lead obtains independent reviews of consensus, cryptography, networking, wallet, supply chain and custody. Publish scope, limitations, disclosure dates and retest outcomes. Resolve open critical and high findings. Operators demonstrate protected keys, rotation, durable signing history and tested disaster recovery. Require independent technical, operational and applicable legal reviews.

Publish the approved production network identity, time, supply, allocations and owner authorizations. Check every public key and independently document shared control, administrators and failure domains. Review the full genesis and validator distribution. Verify the signed launch check and repeat after every change. The surviving signed power must exceed two thirds of total power after losing any pair of control groups, outage domains or one of each. Track both active and upcoming sets. A count of observers or a large founding vote cannot meet this requirement.

Publish a dated decision with named reviewers, dissent, hashes, signatures and trusted endpoints. A separate audited payment client and explicit authorization are required for real transfers. This research wallet keeps mainnet read-only.

## Stop conditions

The on-call operator pauses new submissions through affected services on conflicting evidence, unknown checkpoints, suspected key compromise, stale independent sources, lost voting margin or unexplained data loss. Announce affected heights and timestamps. Preserve logs without secrets. Isolate affected signers, compare independently verified histories and reconcile pending receipts before reopening. Never restore a stale signing journal, reduce the threshold or silently rewrite history. A site rollback can restore a known compatible signed build. A testnet reset requires a public notice and fresh genesis. Mainnet recovery needs independent approval under a published incident procedure.
