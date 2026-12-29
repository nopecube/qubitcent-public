# Testnet review worksheet

Use one copy for each [public proposal](testnet-join.md). A coordinator and an unaffiliated reviewer should be able to tell which checks remain open. A proposal grants no access, funds or votes.

## Public summary

| Field | Record |
| --- | --- |
| Proposal | Public issue URL, role and project handle |
| Review | UTC date, independent reviewer handle, affiliations and any recusals |
| Availability | Service uptime and staffed UTC windows for the reset and recovery drill, listed separately |
| Dependencies | Shared control, hosting, network and power categories. State what is unknown. |
| Decision | Awaiting information, review pending, deferred, withdrawn or invited to rehearse |
| Follow-up | Reason, missing evidence, responsible role and next check |

Keep personal data, private messages, server details, addresses, challenge values, keys and logs out of the public summary. Follow the [security policy](../SECURITY.md) for confidential reports.

## Before inviting an operator

1. **Check conflicts.** Compare the operator and reviewer's affiliations. A second account under the same control cannot confirm independence. Replace a conflicted reviewer.
2. **Verify control.** Check the public project profile, issue a fresh time-limited challenge through an established organizational channel and confirm it through a second independently verified channel. Record the outcome and expiry. If control is unclear, defer.
3. **Map shared risks.** Compare signing and recovery administrators, ownership, hosting accounts, network and power across applicants. Mark unknown links as unresolved. A second virtual machine rarely establishes independence by itself.
4. **Schedule people.** Find overlapping UTC windows for an operator, a coordinator and an independent reviewer. Agree who can pause the rehearsal, how to reach the backup and how to report a failed reset. Machine uptime alone cannot cover a shift.
5. **Record the decision.** Return the public summary to the proposal after review. An invitation covers a rehearsal only. Recheck any change of control, reviewer, hosting or scope.

## Role-specific handoff

- **Validator** — Wait for an invitation and a verified intake route. Follow the [test-only registration guide](testnet-operators.md#2-prepare-a-test-only-registration). Independently confirm each public registration digest. Never send the node home or signer material.
- **Read-only observer** — Agree on freshness and request limits. Demonstrate public reads without an account, refused writes, matching receipts, archive recovery and a safe stop on disagreement. Record the team and outage domain for each service. A second hostname on the same host is insufficient.
- **Evidence reviewer** — Declare conflicts for each assignment. Reproduce a submitted result from the frozen inputs and record any disagreement. A reviewer needs no validator key.

## Before opening public access

Use the [opening decisions](testnet-status.md#opening-decisions) in order. Check the voting power lost to each shared dependency. Compare test allocations, chain ID and signed checkpoint independently. Rehearse a reset using a fresh chain ID and record restoration, provider loss and observer catch-up. Publish the signed decision only after review. Start the [30-day clock](testnet-window.md) separately at the agreed UTC midnight.
