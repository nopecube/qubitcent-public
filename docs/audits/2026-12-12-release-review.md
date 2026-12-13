# Release review · 12 December 2026

**Decision: local testing only.** Prepare an open-source release, then a resettable public testnet. Real-value operation remains on hold. This is a maintainer review of changes from `1b70ec43a397f0955d56017fbaa9ed85df4e82ec`. It does not certify the protocol, the platform or a production deployment.

## Scope and remaining risks

The review covered startup, the existing genesis and consensus safeguards, public read boundaries, wallet network selection, signing, proof verification, client data handling, localization, front-end delivery and release procedures. The evidence is from local synthetic tests and the [previous one-host load and recovery runs](../../apps/web/public/research.json). No production keys, funds or public infrastructure were used. The [earlier audit](2026-12-10-technical-audit.md), [mainnet assessment](2026-12-11-mainnet-readiness.md) and [two-host report](2026-12-11-two-host-network.md) retain their original scope and dates.

| Priority | Required evidence | Decision owner |
| --- | --- | --- |
| Before publication | Full history and privacy review, artifact provenance, signed release, confidential intake rehearsal, translation and real-device review | Release maintainer |
| Before public testnet | Approved test genesis and reset policy, independent operator identities and trusted endpoints, HTTPS gateway quotas, monitoring and incident coverage | Testnet coordinator and operators |
| Before real value | Signed production inputs, operator independence, correlated outage review, independently verified checkpoints and protected signing infrastructure | Genesis reviewers and operators |
| Before real value | Independent protocol, implementation, custody and supply-chain reviews, resolution of open decisions, sustained WAN load and recovery evidence | Independent reviewers and security lead |

Named owners, thresholds and operating budgets need approval. **T0 not approved.** The durations and acceptance targets in the [release plan](../launch.md) are proposals. A local run on one machine cannot prove independence. Loss of one host in a 32 + 32 topology leaves 32 votes, below the required 43. Giving a founder special weight would concentrate control. The consensus lock, signer journal, message format, voting denominator and strict threshold remain unchanged.

## Defensive changes

| ID | Impact and action | Verification |
| --- | --- | --- |
| R01 · high | A default full RPC accepts submissions. Added an explicit loopback-only observer on a non-signing node without a faucet. Restricted reads, sanitized fields, bounded concurrent requests and response size, blocked writes before body handling. External traffic controls remain a gateway requirement. | [Configuration](../../packages/node/src/config.ts), [server](../../packages/node/src/rpc/server.ts), [node tests](../../packages/node/test/node.test.ts), [deployment](../observer.md) |
| R02 · high | A stale network, changed policy or conflicting witness must not authorize signing. The research UI checks both sources, rejects mismatched genesis, requires a mainnet checkpoint, keeps mainnet and observer connections read-only, remembers witness conflicts for the session and rechecks transfer state before broadcast. | [Session guards](../../apps/web/src/lib/wallet-session.ts), [wallet flow](../../apps/web/src/pages/WalletApp.tsx), [client tests](../../packages/wallet/test/client.test.ts) |
| R03 · high | Key handling and ambiguous submission outcomes can lead to lost access or repeated payments. Require a two-file recovery check, cancel stale work, lock on page exit, clear live key buffers and retain the calculated transaction ID. Confirm successful execution through the signed successor. No automatic resubmission. | [Wallet tests](../../apps/web/test/wallet.test.ts), [receipt checks](../../packages/wallet/src/finality.ts), [pending lookup tests](../../packages/wallet/test/inclusion.test.ts) |
| R04 · medium | An immediate receipt check could finish before mempool inclusion. Retry only the matching pending lookup and unavailable numbered headers. Bound reads by the same timeout and size budget. Reject mismatched IDs, stale proofs and unverified results. | Browser transfer and observer replay, plus [send-flow tests](../../packages/wallet/test/send-flow.test.ts) |
| R05 · medium | Keep public information separate from signing. Self-hosted assets, no third-party runtime scripts, explicit response policies and separate entry points reduce exposure. Verified the shared example discards unrelated URL state. | [Web checks](../../scripts/check-web.ts), [scenario tests](../../apps/web/test/site.test.ts), [deployment guide](../web.md) |
| R06 · medium | Amounts retain their original decimal convention through language changes. The CLI now distinguishes normal Ctrl+C shutdown from an unexpected validator exit. | [Amount and catalog tests](../../apps/web/test/wallet-locales.test.ts), [devnet shutdown](../../packages/cli/test/devnet.test.ts) |

ML-DSA and SLH-DSA are specified in [NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) and [NIST FIPS 205](https://csrc.nist.gov/pubs/fips/205/final). Qubitcent requires both signatures under QC-SUITE-1. Those standards do not validate this implementation, endpoint security, transport privacy, operator behavior or key custody. No blanket quantum or AI resistance is claimed.

## Evidence and limits

- In Chrome, a four-validator loopback network accepted a synthetic payment after the encrypted backup pair was verified. The browser issued one submission. It waited for the successor, checked execution and locked the session. A fresh non-signing observer caught up through H27, matched the application hash, independently served the same receipt and verified a 1.25 tQC recipient balance. All processes shared one Mac.
- Checked 13 languages across eight viewport widths from 320 through 1440 CSS pixels on both pages. No horizontal overflow remained. Automated axe checks on the initial home and wallet screens in each language reported no violations under the selected A and AA rules. This excludes complete assistive-technology, native-speaker and physical device review.
- Three local Chrome runs per profile used simulated slow 4G and 4× CPU slowdown on mobile. Median mobile largest contentful paint was 1,416 ms for the homepage and 1,392 ms for the wallet, with layout shift scores 0.01991 and 0.00126. The previous wallet measured 2,268 ms. Desktop medians were 72 ms and 100 ms. No field observations. Build limits cover initial JavaScript and hero image bytes. Other language bundles are requested on selection.
- A local npm audit returned zero known advisories. The registry signature check verified 79 installed packages and 47 attestations. The pre-change history scan checked 479 unique tracked blobs across 96 reachable commits for specific credential patterns and matched none. Pattern checks can miss sensitive data and do not review other refs or third-party infrastructure.
- Historical load data records two runs of 32 transactions each and 640 matched block copies per run. A separate 104-height archive with 17,612 transactions used 32.93% fewer measured recovery bytes. These figures do not establish public capacity or ongoing bandwidth savings.

Keep build, test, CI and deployment receipts with the exact candidate hash. Review open [protocol interpretations](../deviations.md) before any release involving real value.
