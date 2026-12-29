# Join the Qubitcent testnet effort

**Applications are open. Public connections are closed.** You can help today without a server, wallet or deposit. All test balances are synthetic and may reset. There is no sale, reward or conversion to real funds.

[Apply on GitHub](https://github.com/nopecube/qubitcent-public/issues/new?template=testnet-operator.yml) · [Check readiness](testnet-status.md) · [Visit the testnet page](https://qubitcent.org/testnet/)

## Choose how to help

| I want to… | Start here | What I would do |
| --- | --- | --- |
| Share an idea | [Qubitcent on Bitcointalk](https://bitcointalk.org/index.php?topic=5602770.0) | Suggest how to assess operator independence or what to measure on a home node. Replies are public. Leave out private information and [security reports](../SECURITY.md). |
| Test the payment simulation | [Open the practice wallet](https://qubitcent.org/wallet.html) | Split a café bill with Alex. From 10 tQC, a 2 tQC share plus the 0.0050792 tQC fee leaves 7.9949208 tQC. Your browser signs locally with temporary test keys. Validator votes are simulated. No payment is broadcast. [Walk through the example](../README.md#try-the-wallet-without-setup). |
| Run a local network | [Local setup](../README.md#run-it-locally) | Run four validators on one computer and compare two local sources in the wallet. |
| Operate a validator | Apply as **Validator** | Document who controls signing and recovery. Join a staffed reset, monitor the node and report outages. |
| Host a public data source | Apply as **Independent read-only observer** | Serve read-only HTTPS data, document limits and freshness, and compare blocks and receipts with another team. This role has no vote. |
| Review evidence independently | Apply as **Evidence reviewer** | Declare affiliations, check operator claims or reproduce daily results. State your available UTC shifts. You can help without a server. |
| Improve code or instructions | [Contribution guide](../CONTRIBUTING.md) | Reproduce a local step, add a test or propose a documentation fix in a pull request. |
| Review payment language | [Translation guide](i18n/README.md) | Compare a locale with English. Check the fee, amount, confirmation and reset warnings. Cite the string key, commit and proposed wording. |

Once the approved network data is published, anyone can follow the [observer guide](observer.md) to check it independently. You only need to apply if you are offering a service or review for the coordinated test.

## Submit a public proposal

1. Sign in to GitHub and [open the form](https://github.com/nopecube/qubitcent-public/issues/new?template=testnet-operator.yml). Put your role and public project handle in the title.
2. Choose a role. List shared control, recovery, hosting, network and power risks. Mark unknowns. State expected machine uptime and the UTC windows when a person can attend a reset or recovery drill in separate fields. You can apply before renting a machine or creating keys.
3. Read the conditions, review the entire issue for private details and submit. Follow the issue for questions. To update or withdraw, comment on the same issue.

**Everything in an issue is public.** Use a project handle. Leave out personal names and contact details, credentials, keys, wallet or server addresses, registration files, logs and attachments. For a sensitive concern, follow [SECURITY.md](../SECURITY.md). The [private reporting drill](testnet-status.md#release-exception) passed. Do not post sensitive details if private submission fails.

### Example application

This fictional example shows the level of detail needed.

| Field | Example |
| --- | --- |
| Title | [Testnet] Evidence reviewer — Example Lab |
| Role | Evidence reviewer |
| Public profile or handle | Example Lab |
| Shared control and outage dependencies | We have no signing role. We share an employer with one observer applicant and would recuse ourselves from that team's review. Other dependencies are unknown. |
| Resources and expected uptime | No server. We can compare receipt proofs with both archives during the study. |
| Staffed reset and recovery windows (UTC) | Saturdays 08:00–12:00 UTC. We can cover one staffed reset and the recovery check. Weekdays are unavailable. |

### Example validator application

A fictional team might offer a continuously monitored test VM for 30 days while a person can only attend on Tuesdays 17:00–19:00 UTC. The team controls signing and recovery. Its hosting provider also supplies its backup network. The power dependency is unknown. The coordinator would request the missing information before scheduling a drill. Existing applicants can update their original issue. No second application is needed.

## What happens after applying

1. **Triage.** A coordinator replies on the issue with the next step, an outstanding question or a reason to defer. A proposal alone grants no vote, test balance or access. No action on GitHub starts a node.
2. **Independent confirmation.** For an operator, the coordinator and an unrelated reviewer verify a public organization profile. The operator publishes a fresh challenge through a verified organization channel and confirms it through a second channel. Reviewers record the expiry, outcome and conflicts. Defer if control cannot be confirmed.
3. **Dependency review.** Map common owners, signer and recovery administrators, hosting accounts, power and network dependencies. Record overlapping risks. Reviewers must step aside where they have a conflict. Recheck any change to ownership or hosting.
4. **Invited setup.** Only after an agreed handoff, validator operators follow the [enrollment instructions](testnet-operators.md#2-prepare-a-test-only-registration) to create fresh test keys in a protected directory outside the checkout. Send only the public `registration.json` through the agreed intake. Verify its address and digest separately. Never send the node directory or signing material. Observer hosts and evidence reviewers skip signer enrollment.
5. **Public evidence.** The coordinator links the reviewed public decision and its evidence from the proposal and [readiness record](testnet-status.md). Keep private correspondence out. Publish the candidate roster, synthetic allocation, voting power, chain ID and signed checkpoint for independent comparison before the staffed rehearsal.

### What a reviewer records

For each proposal, link the public profile, role, review date, independent reviewer and decision. Use the [review worksheet](testnet-review.md) to separate the public summary from private verification. A different account managed by the same group cannot review that group. Record a reason for any deferral and the next evidence needed. Keep private contact information and infrastructure details out of the public issue.

Before assigning votes, compare the **combined voting power** of all keys that share a dependency. Two teams with separate names can still share a recovery administrator or a hosting provider. Check each overlapping dependency separately. For example, with 64 equal votes, two groups of 12 and 10 keys sharing one provider would both be lost in a single outage. That leaves only 42 votes when 43 are required. Defer the allocation until the dependency or weight distribution changes.

## How many independent operators are needed?

The [roster check](testnet-operators.md#4-run-the-offline-checks) starts with all enrolled validators online. After losing **any one control group** or **any one outage domain**, more than two thirds of the original voting power must remain. This requires **at least four independent control groups and four distinct outage domains**. Each must hold less than one third of the total. Four applicants alone cannot establish that. Four validators run by one team still share one controlling operator.

The proposed [30-day study](testnet-window.md) specifically requires **64 active validator keys**. With equal voting power, 43 votes are needed. Losing 21 leaves 43. Losing 22 stops finalization. Actual checks use the reviewed voting power of each key. Neither a signup count nor a successful software check opens the network.

## When can I connect?

Wait for the [published opening decision](testnet-status.md). It requires confirmed confidential reporting, independent operators, a reviewed test-only genesis, two separately controlled read-only HTTPS services and a staffed reset and recovery rehearsal. Check the chain ID and checkpoint through independent channels. If the sources disagree, stop and ask for a review. Leave manual wallet settings blank until trusted connection information exists.

Local startup reports describe your own rehearsal. `commonHeight` is the shared block height at the time of the check. `minimumVotes` is the required vote count in that equal-vote setup. `public: false` and `publicDays: 0` mean no public observation day has been recorded. A completed startup check alone cannot establish continued operation. Compare a later height and matching block hashes across your sources to confirm progress.
