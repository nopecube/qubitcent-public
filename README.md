# Qubitcent

**Digital cash research with two post-quantum signatures.** Qubitcent is a TypeScript reference implementation. Each payment needs ML-DSA-65 and SLH-DSA-SHA2-192s. You can run a local network, test a transfer and verify its execution with a second source.

[English](README.md) · [Español](docs/i18n/es.md) · [Français](docs/i18n/fr.md) · [Deutsch](docs/i18n/de.md) · [Português](docs/i18n/pt.md) · [Русский](docs/i18n/ru.md) · [العربية](docs/i18n/ar.md) · [हिन्दी](docs/i18n/hi.md) · [简体中文](docs/i18n/zh-Hans.md) · [日本語](docs/i18n/ja.md) · [한국어](docs/i18n/ko.md) · [Bahasa Indonesia](docs/i18n/id.md) · [Türkçe](docs/i18n/tr.md)

| Stage | Availability | What you can do |
| --- | --- | --- |
| Local devnet | Available | Use four loopback validators, synthetic balances and disposable keys. |
| Public testnet | Applications open · connections closed | [Offer to validate, observe or review](https://github.com/nopecube/qubitcent-public/issues/new?template=testnet-operator.yml). No public endpoints have been announced. |
| Mainnet | On hold | Review a candidate genesis offline. The browser wallet is read-only on mainnet. |

**No sale, deposits or real funds.** Test units have no monetary value. The project has no approved production allocation, signed genesis or independently verified operator roster. See the [payment accounting review](docs/audits/2026-12-13-accounting.md), [release review](docs/audits/2026-12-12-release-review.md), [decision register](docs/deviations.md) and [mainnet requirements](docs/genesis-mainnet.md).

Nopecube LLC started Qubitcent and will transfer full stewardship to the community. The [reference source](https://github.com/nopecube/qubitcent-public) uses the [MIT license](LICENSE). The [community handover plan](docs/community-handover.md) explains how contributors will choose maintainers and verify the transfer of release and infrastructure control.

**Private trials · 29 December 2026.** After three attempts ended early, run 43 completed 24 hours with 99,008 simulated load transfers and a verified receipt for each. All 64 validators agreed on the original block after each of three network cuts. The slowest Windows receipt took 278.917 seconds. These one-operator tests used synthetic payments and count for zero public test days. [See the recovery charts](https://qubitcent.org/network-performance/), [read the methods and limitations](docs/network-performance.md) or [inspect the aggregate data](docs/network-performance.json).

## Join the public testnet effort

**Applications are open. Public connections are closed.** Start at [qubitcent.org/testnet](https://qubitcent.org/testnet/) or read the [participation guide](docs/testnet-join.md) for the roles, a sample application and what happens next.

- **Share an idea.** [Join the Qubitcent discussion on Bitcointalk](https://bitcointalk.org/index.php?topic=5602770.0). How would you verify operator independence? Which bandwidth or storage figures would help you decide whether to run a node at home? Replies are public. Keep private data and [security concerns](SECURITY.md) off the forum.
- **Offer infrastructure or independent review.** [Apply on GitHub](https://github.com/nopecube/qubitcent-public/issues/new?template=testnet-operator.yml) with a public project handle, shared dependencies and availability in UTC. The issue is public. Keep personal details, keys, registration files and logs out of it.
- **Explore without a server.** [Test the payment simulation](#try-the-wallet-without-setup), [run a local network](#run-it-locally) or [contribute a test or translation review](CONTRIBUTING.md).
- **Check progress.** The [readiness record](docs/testnet-status.md) shows what still needs independent confirmation. A staffed rehearsal and signed decision must precede public access. The [30-day study](docs/testnet-window.md) has **0 of 30 days verified**. Applications grant no voting power or rewards.

English is the reference for this research release. All 12 [translations](docs/i18n/README.md) await independent review of payment terminology. Historical commit identifiers refer to earlier development records. Public source starts with a clean snapshot.

## Try the wallet without setup

Open the [payment simulation](https://qubitcent.org/wallet.html). Imagine Alex covered the café bill and your share is **2 tQC**. Leave the network settings blank. No real money changes hands.

1. Choose **2 tQC** and select **Review the simulation**. Your **10 tQC** test balance stays unchanged. The protocol fee for this example is **0.0050792 tQC**, leaving a maximum share of **9.9949208 tQC**.
2. Select **Simulate the transfer**. Your browser creates temporary test keys, signs the transfer twice using different post-quantum algorithms and checks both signatures. It applies the transfer to an isolated ledger and verifies that a duplicate would be rejected. Your keys are never used and nothing is broadcast.
3. Try the **simulated votes**. Take two of the four equally weighted validators offline before they vote. Two votes leave the model paused. Reconnect one to reach the three votes needed for the same block. Your remaining test balance is **7.9949208 tQC**.
4. Choose **Replay animation** to watch the same proof again without another deduction. Reload to reset the exercise.

See [how the local checks and fee work](docs/web.md#payment-simulation) or [verify a payment on a connected test network](#verify-a-chain-and-test-a-wallet).

## Run it locally

Use Git and Node.js 24 with bundled OpenSSL 3.5. The reference Mac build uses Node.js 24.22.2 and OpenSSL 3.5.9. The examples below follow the current research code on `main`. Record the printed commit with your results so others can repeat your run.

To reproduce the [first research release](https://github.com/nopecube/qubitcent-public/releases/tag/v0.1.0-research.1), substitute `--branch v0.1.0-research.1` for `--branch main` in a separate checkout. Compare its commit with the [release record](docs/testnet-status.md#research-release) before installing. Follow the instructions in that checkout. Later changes on `main` are outside the tagged release.

```sh
git clone --branch main https://github.com/nopecube/qubitcent-public.git
cd qubitcent-public
git rev-parse HEAD
node --version
node -p "process.versions.openssl"
```

Run the checks in the checkout and start the four local validators with an empty devnet directory. The public-files check reads the Git index.

```sh
npm ci
npm run check:public-files
npm run typecheck
npm run vectors
npm run web:build
npm test
npm run devnet:init
npm run devnet:start
```

In a second terminal in the same checkout, run `npm run web:dev` and open the printed loopback URL. Choose **Test wallet** → **Use my local network** after the first block. Compare the two local nodes and choose **Check and pin** if the details match. Keep these services on your own computer. Local blocks do not count toward public test days.

The [language menu](docs/i18n/README.md) defaults to English. For translated CLI help, try `node packages/cli/src/main.ts --lang es --help`.

The first command for the devnet generates genesis, validators and synthetic test accounts under `devnet/`. Its plaintext JSON files under `devnet/wallets/` are for local tests only. The browser restore form accepts encrypted pairs. Never publish keys, node data or password material. Stop the launcher with Ctrl+C.

The four default RPC ports are 26657, 26667, 26677 and 26687. For a different range use a separate directory outside your repository. On PowerShell, run

```powershell
$devnetDir = Join-Path ([System.IO.Path]::GetTempPath()) ("qubitcent-devnet-" + (New-Guid))
node packages/cli/src/main.ts devnet init --dir $devnetDir --base-port 28656
node packages/cli/src/main.ts devnet start --dir $devnetDir
```

See [signature costs and batch payments](docs/signature-efficiency.md) to reproduce the byte measurements, enable a separate research chain and check each recipient. The browser wallet still sends one payment at a time.

## Verify a chain and test a wallet

From the **local** site, open Test wallet and choose **Use my local network** after block 1. The wallet compares the two local nodes and fills in Advanced network settings. Check the details against your own network, then select **Check and pin**. It still verifies the chain and checkpoint. The public site never searches for local nodes. Operators with independently confirmed endpoints can expand the manual settings. Never enter credentials, secrets or unverified values. If the local check fails, confirm that all four validators started and are still advancing.

1. For the default devnet, use `http://127.0.0.1:26657` and `http://127.0.0.1:26667`. Compare `chainName`, `chainIdHex`, the height and the application hash at the same height in `GET /status`. Once both have committed block 1, compare `height` and `headerHashHex` from `GET /trust-root/1`. Use the test prefix `tqc`. These processes share a host. A public test requires independent operators and a fresh checkpoint verified out of band.
2. Pin both sources. Check a public balance or transaction ID without entering a key. In a full test RPC session you can create a disposable wallet, download two encrypted files, store them separately and reopen both with your password. Rehearse recovery before funding any account. A newly created address starts unfunded. The local development network has no public faucet.
3. From a funded test wallet, review the network, recipient, amount and maximum fee. A blank fee allows for a new account. A manual cap is never increased automatically. Confirmation signs locally and submits once. If the result is uncertain, save the transaction ID and check its receipt before considering another submission.
4. The verifier checks inclusion, the certified block and execution in the next signed header. A pending response or missing successor cannot establish payment. Lock the session when finished. Conflicting headers halt checks and signing for that session. Investigate with independent operators before pinning again.

On devnet and testnet, compatible nodes can send the signed payment and two [compact receipt proofs](docs/signature-efficiency.md#compact-receipts). The wallet still checks both certified headers and the execution charge. Older nodes can serve the complete block. See the [web deployment guide](docs/web.md) for build files, client boundaries and privacy.

## Who controls the network?

A block needs **more than two thirds of total voting power**. In a set of 64 equally weighted validators, 43 votes can finalize a valid block and 22 withheld votes can halt progress. A founder has no special vote. Observers have no vote. Running 32 keys on each of two hosts leaves only 32 online after either fails.

The signed launch check tests loss of any pair of control groups, outage domains or one of each. Check both active and upcoming power in `GET /status`. Verify actual ownership separately. Read [network security](docs/network-security.md), [signed launch check](docs/genesis-mainnet.md#signed-launch-check) and [two-host results](docs/audits/2026-12-11-two-host-network.md).

## Operate and recover

- **Transport.** External peers require TLS 1.3, a dedicated peer CA, a certificate per node and `p2pTls`. RPC binds to loopback by default. On a loopback address, full RPC answers only requests whose Host is a loopback name, which blocks DNS rebinding from web pages. Keep full RPC private. Use a [dedicated observer](docs/observer.md) with a controlled HTTPS gateway for public reads. Dual transaction and consensus signatures provide no guarantee of end-to-end channel secrecy.
- **Reconnection.** Peers request missing votes even at the same round and step. A restarted, unlocked signer can retransmit journal-bound signed bytes. New signatures start above the recorded round. Stop on damaged signer state and verify the last signing boundary before recovery. Never enable two copies of a signer.
- **State sync.** Use two current, independent RPCs. The bootstrap ceiling is H=511, H=106 at 64 validators and H=67 at 100. Servers honor a replay byte hint when supported. H=10 can replace an oversized H=100. Retention includes the latest two snapshots and the highest snapshot at or below each of 10 and 100. Startup can backfill H=10 after validating history. The client verifies history from genesis through the successor with a 16 MiB per-response limit, 256 MiB overall and a 120-second budget. Older servers may ignore the hint.
- **Observer fallback.** An old snapshot, exhausted budget or unavailable sources may leave a node observing via P2P. Conflicting witnesses, invalid certificates or mismatched AppHash halt startup. On a configured validator, `data/state/snapshot-sync-observer-only.json` persists across restarts and `signingDisabledReason` reports `SNAPSHOT_OBSERVER_ONLY`. Before resuming, compare chain ID and the header hash at a common height using local status and trust-root with two current independent operators. Verify the local history covers the signing boundary and no other copy is active. Stop the process, remove only the observer marker, then restart. Preserve signing state and the consensus journal.
- **Storage.** New heights are stored as binary format 3 records with checksums. The previous commit and validator keys are stored once, not at every height. The reader also handles v2 Base64 and legacy hex records. Back up `data/` before upgrading. An older release refuses the upgraded store with `STATE_AHEAD` instead of misreading it; to roll back, restore the backup. The block ID, signature encoding and wire protocol are unchanged.
- **Archive and pruning.** With `archive: true` a node keeps every block and verifies its whole history on each start. The default starts from the newest verified checkpoint and deletes heights older than the unbonding window (21 days). Public observers, state-sync sources and evidence archives should set `archive: true`. See [storage and checkpoints](docs/storage-checkpoint-proposal.md).
- **Preflight and monitoring.** `node packages/node/src/main.ts --check --home <dir>` checks a home without starting it: runtime, configuration, chain ID, key permissions, peer certificate, ports and disk. Full RPC serves Prometheus metrics at `GET /metrics?format=prometheus` on loopback. The [operator guide](docs/testnet-operators.md) lists alerts, a firewall rule and an [example systemd unit](docs/operations/qubitcent-node.service).
- **Retry.** During mempool rechecks after transient crypto failures, accounts may return HTTP 503 and `M_BACKEND`. Back off and obtain a fresh successful `nextSequence` before composing a new transaction. Never blindly resubmit.
- **Windows.** On NTFS, `npm run drill:windows-recovery` uses an ephemeral validator, restores a same-user DPAPI backup, checks fencing before handoff and verifies the last vote across two reopens. Lost handoff records, physical power cuts and separate-device recovery require independent exercises. See [Windows protection scopes](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope).

## Inspect and contribute

- [Protocol](PROTOCOL.md) · [Glossary](docs/glossary.md) · [Implementation decisions awaiting review](docs/deviations.md) · [Earlier technical audit](docs/audits/2026-12-10-technical-audit.md)
- [64-validator method](docs/load-64.md) · [Machine-readable historical results](apps/web/public/research.json) · [Original plan](docs/superpowers/plans/2026-12-07-qubitcent-v01-reference.md). An explorer, public faucet and community platform remain proposed.
- `npm run bench -- --iterations 3` prints local OpenSSL and noble key generation, signing and verification timings as JSON. Use `--out` for a new file. Synthetic runs do not establish mobile, server or WAN performance. `npm run vectors` reads both tracked QCE-1 vector files. Review any regeneration with `npm run vectors:gen`.
- [Contributing](CONTRIBUTING.md) · [Confidential reports](SECURITY.md) · [MIT license](LICENSE). Third-party components retain their own terms.
