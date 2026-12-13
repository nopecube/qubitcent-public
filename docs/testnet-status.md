# Public testnet readiness

**13 December 2026 · Applications open · Public connections closed · 0 of 30 UTC days verified.** There is no public chain ID, launch date, faucet, trusted endpoint or live balance. Test units have no value. There is no sale, deposit address or conversion to production funds.

[Choose a role](testnet-join.md) · [Apply on GitHub](https://github.com/nopecube/qubitcent-public/issues/new?template=testnet-operator.yml) · [Testnet page](https://qubitcent.org/testnet/)

## Research release

The [research prerelease v0.1.0-research.1](https://github.com/nopecube/qubitcent-public/releases/tag/v0.1.0-research.1) identifies public source commit [`785ae03ac4e97a254a30cbe395c176e3dcc58be5`](https://github.com/nopecube/qubitcent-public/commit/785ae03ac4e97a254a30cbe395c176e3dcc58be5). [Public CI](https://github.com/nopecube/qubitcent-public/actions/runs/49104806344) recorded 677 passing tests on each of Windows and macOS. Compare the full commit, signed tag object and artifact hashes with the [release record](https://qubitcent.org/releases/v0.1.0-research.1.json). English is authoritative. The 12 [translations](i18n/README.md) await independent payment terminology review.

The [operator planning kit](https://github.com/nopecube/qubitcent-public/releases/download/v0.1.0-research.1/Qubitcent-operator-kit.zip) contains blank planning forms and an unscheduled calendar. Check its SHA-256 against `planningKitSha256` in the release record. A local rehearsal or a signed software release cannot start the observation clock.

## Release exception

A backup account accepted access. GitHub private reporting is enabled, but GitHub rejected the rehearsal and no practice report reached the maintainer inbox. The exception covers publication of research code only. **Public access remains blocked until maintainers confirm confidential delivery and escalation.** Follow [SECURITY.md](../SECURITY.md). If delivery fails, request confidential contact without describing the concern.

## Opening decisions

**Confirmed for public use so far** — 0 independent operators, 0 approved validator keys and 0 of 2 verified read-only HTTPS services. These numbers count reviewed evidence. Applications are welcome while the first step remains open.

| Order | Owner and next action | Acceptance evidence still required |
| --- | --- | --- |
| 1 | Maintainers verify confidential reporting | Confirm a harmless practice report arrived, was acknowledged, escalated and closed. Publish the dated outcome without private details. |
| 2 | Coordinator and unaffiliated reviewers [qualify operators](testnet-operators.md) | Public profiles, second-channel confirmations, at least four independent control groups and four outage domains. Losing any one group or domain must leave strictly more than two thirds of total voting power. |
| 3 | Operators approve an allocation and rehearse a reset | Test-only supply, allocations, votes and genesis, unique chain ID, signed checkpoint, independently compared digests and a second chain ID after the reset. No founder override. |
| 4 | Two unrelated observer teams demonstrate access | Separately hosted read-only HTTPS origins, limits, measured freshness, verified receipts and public status. Keep signing and unrestricted RPC private. |
| 5 | Operations team and reviewers decide whether to open public access | Complete a staffed rehearsal. Publish the incident rota, recovery and restoration results, observer catch-up and response to source disagreements. Require a signed opening decision before inviting connections. |
| 6 | Independent reviewers freeze the [30-day plan](testnet-window.md) | Confirm 64 active validator keys for measurement. Publish the signed start decision, UTC calendar, equipment, peak payments per minute, latency budgets and evidence hashes. Start at the agreed UTC midnight. Review three 32-transfer disconnect drills, 64 matching validators within 120 seconds each and 24 continuous hours at the agreed peak. |
| 7 | Reviewers publish a decision | Reconcile all accepted payments with signed execution, report incidents, dissent and remaining issues. Repeat affected trials. Mainnet requires a separate [decision](launch.md#4-make-a-separate-decision-on-real-value). |

## How to read the evidence

The [machine-readable snapshot](https://qubitcent.org/testnet-status.json) and its [source](../apps/web/public/testnet-status.json) record the last review. They carry no authority to configure a wallet or approve access. These are dated preparation records. A reviewer updates this page and the website together, linking the signed plan, immutable daily reports, resets and incident records when they exist. Count only consecutive, closed UTC days from a single approved plan. Use the accepted public source commit, never a private development ID. Mark a missing or disputed day as pending. Start a new window after an integrity incident, reset, membership change or protocol change.

The software checks declared dependencies and reconciles records. Reviewers must still establish real independence, signature provenance, clock quality, archive completeness and the fidelity of submitted traces. A clean automated report queues human review. It cannot activate a network or authorize funds.
