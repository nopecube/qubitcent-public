# Public testnet readiness

**30 December 2026 (UTC) · Applications open · Public connections closed · 0 of 30 UTC days verified.** There is no public chain ID, launch date, faucet, trusted endpoint or live balance. Test units have no value. There is no sale, deposit address or conversion to production funds.

[Choose a role](testnet-join.md) · [Apply on GitHub](https://github.com/nopecube/qubitcent-public/issues/new?template=testnet-operator.yml) · [Testnet page](https://qubitcent.org/testnet/)

## Applications under review

| Role | Pending applications | Next step |
| --- | ---: | --- |
| Validator | 1 | [Application #15](https://github.com/nopecube/qubitcent-public/issues/15) is awaiting staffed UTC windows and clarification of shared dependencies. |
| Read-only observer | 0 | Two unrelated teams must demonstrate read-only HTTPS service and compare the same receipts. |
| Evidence reviewer | 0 | An unaffiliated reviewer can start without a server by checking declarations and conflicts. |

This dated count covers public GitHub proposals awaiting review. It grants no voting power. The [review worksheet](testnet-review.md) describes what to confirm before anyone sets up a signer. Applications remain open for all three roles.

## Research release

The [research prerelease v0.1.0-research.1](https://github.com/nopecube/qubitcent-public/releases/tag/v0.1.0-research.1) identifies public source commit [`785ae03ac4e97a254a30cbe395c176e3dcc58be5`](https://github.com/nopecube/qubitcent-public/commit/785ae03ac4e97a254a30cbe395c176e3dcc58be5). [Public CI](https://github.com/nopecube/qubitcent-public/actions/runs/49104806344) recorded 677 passing tests on each of Windows and macOS. Compare the full commit, signed tag object and artifact hashes with the [release record](https://qubitcent.org/releases/v0.1.0-research.1.json). English is authoritative. The 12 [translations](i18n/README.md) await independent payment terminology review.

The [operator planning kit](https://github.com/nopecube/qubitcent-public/releases/download/v0.1.0-research.1/Qubitcent-operator-kit.zip) contains blank planning forms and an unscheduled calendar. Check its SHA-256 against `planningKitSha256` in the release record. A local rehearsal or a signed software release cannot start the observation clock.

## Release exception

The original research release recorded a failed GitHub private reporting attempt on 13 December 2026. The historical release and its checksums remain unchanged.

**Private reporting drill completed · 14 December 2026 (Istanbul, 13 December UTC).** A harmless practice report arrived in the maintainer inbox. The owner acknowledged it and handed it to the backup account. The backup confirmed receipt, and both accounts saw the private closure. No advisory was published. This exercised the two accounts under common control. It does not establish independent staffing, external reporter access for every account or round-the-clock coverage. See [SECURITY.md](../SECURITY.md).

The next step is to [apply for an operator or reviewer role](testnet-join.md). A reviewer must confirm operator identity and shared dependencies before any allocation. Do not generate or submit signing material in a public application.

## Opening decisions

**Confirmed for public use so far** — 0 independent operators, 0 approved validator keys and 0 of 2 verified read-only HTTPS services. These numbers count reviewed evidence. Applications are open. No public connection has been approved.

| Order | Owner and next action | Evidence and status |
| --- | --- | --- |
| 1 | Maintainers verify confidential reporting | **Completed.** Receipt, acknowledgment, handoff and closure were confirmed in the [private reporting drill](#release-exception). |
| 2 | Coordinator and unaffiliated reviewers [qualify operators](testnet-operators.md) | Public profiles, second-channel confirmations, at least four independent control groups and four outage domains. Losing any one group or domain must leave strictly more than two thirds of total voting power. |
| 3 | Operators approve an allocation and rehearse a reset | Test-only supply, allocations, votes and genesis, unique chain ID, signed checkpoint, independently compared digests and a second chain ID after the reset. No founder override. |
| 4 | Two unrelated observer teams demonstrate access | Separately hosted read-only HTTPS origins, limits, measured freshness, verified receipts and public status. Keep signing and unrestricted RPC private. |
| 5 | Operations team and reviewers decide whether to open public access | Complete a staffed rehearsal. Publish the incident rota, recovery and restoration results, observer catch-up and response to source disagreements. Require a signed opening decision before inviting connections. |
| 6 | Independent reviewers freeze the [30-day plan](testnet-window.md) | Confirm 64 active validator keys for measurement. Publish the signed start decision, UTC calendar, equipment, peak payments per minute, latency budgets and evidence hashes. Start at the agreed UTC midnight. Review three 32-transfer disconnect drills, 64 matching validators within 120 seconds each and 24 continuous hours at the agreed peak. |
| 7 | Reviewers publish a decision | Reconcile all accepted payments with signed execution, report incidents, dissent and remaining issues. Repeat affected trials. Mainnet requires a separate [decision](launch.md#4-make-a-separate-decision-on-real-value). |

## Local rehearsal results

### What the wallet checked after a restart

On 29 December, a separate local exercise used four validators and two read-only observers on one computer. The verifier checked 132 consecutive signed headers, including the old and new checkpoints. Each carried all four signatures. Three equal votes were required. The wallet verified the new checkpoint after an application restart. The test did not include a computer reboot.

On 30 December (UTC), the same local network completed its first scheduled six-hour renewal, from height 3,028 to 3,737. All 710 consecutive headers, including both checkpoints, carried four signatures. The two local observers agreed on the new checkpoint. This single-operator rehearsal adds zero public days.

In a separate browser test, we replayed the earlier checkpoint. The wallet kept it until we locked the wallet and reconnected. It then verified the new checkpoint against both local observers. We tested that transition in English and Turkish. The browser did not stay open for six hours.

In a separate offline reset, a second test chain rejected the previous chain’s transaction, checkpoint and receipt. Each original receipt still verified against its own history. These checks used one operator and synthetic data. Independent teams must still rehearse reset and recovery together. No local checkpoint is a public trust source.

### Four processes and three active keys

On 30 December (UTC), we ran three 20-minute drills on one Mac with synthetic balances. We isolated one process, split all four into two pairs, then reconnected them. In each run, one key was temporarily suspended before the split. The active keys split 2+1. With three equal keys, a commit needed all three votes. The larger side had exactly two thirds of the voting power and could not finalize alone.

| Private drill | Gap at reconnection (blocks) | Within one block | First equal height | Four active keys again |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 90 | 44.094 s | 170 | 319 |
| Intermediate | 87 | 12.018 s | 143 | 307 |
| Revised | 84 | 14.040 s | 144 | 301 |

We sampled about once per second. The timer stopped once all four processes had advanced beyond the split and the highest and lowest were at most one block apart. In the revised run, all four reported height 144 about 20 seconds after the first reconnection sample. We checked matching headers directly on all four at height 170 with three active keys and at height 302 with four. A node can catch up before its key can vote again.

The gaps and machine load varied. In two separate four-minute drills with all four keys active, the time to get within one block increased from 5.022 s to 6.017 s. These measurements describe individual runs on private builds. They do not establish a speedup for the public research release or count toward the public study.

### Load and reconnection

The [report on the 28–29 December trial](https://qubitcent.org/network-performance/) covers a private 24-hour trial with two computers under one operator. All 64 validators agreed on the original block after three interruptions. Each host recorded six UTC minutes without load transfers. This does not demonstrate the required 1,440 consecutive minutes at a pre-agreed peak. The private trial contributes zero public days.

On 14 December 2026 (Istanbul), the [research source](https://github.com/nopecube/qubitcent-public/commit/81cc3b991e471b4e52f8770f0704188f769b5e56) passed a single-host rehearsal with 64 temporary registrations and 32 signed synthetic transfers. Two local archives processed the same signed blocks. The export required a signed successor. A single archive could not close a day. One simulated day reconciled locally. No public day was counted.

The allocation check also distinguished the loss of 21 equal votes from the loss of 22, both for shared control and shared outage domains. These were offline checks. The [public study](testnet-window.md) still requires independent operators and live recovery, load and reconnection evidence.

## How to read the evidence

The [machine-readable snapshot](https://qubitcent.org/testnet-status.json) and its [source](../apps/web/public/testnet-status.json) record the last review. They carry no authority to configure a wallet or approve access. These are dated preparation records. A reviewer updates this page and the website together, linking the signed plan, immutable daily reports, resets and incident records when they exist. Count only consecutive, closed UTC days from a single approved plan. Use the accepted public source commit, never a private development ID. Mark a missing or disputed day as pending. Start a new window after an integrity incident, reset, membership change or protocol change.

The software checks declared dependencies and reconciles records. Reviewers must still establish real independence, signature provenance, clock quality, archive completeness and the fidelity of submitted traces. A clean automated report queues human review. It cannot activate a network or authorize funds.
