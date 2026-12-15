# Observe 30 consecutive testnet days

**Preparation only. No public observation has started.** The measured window starts at the first agreed UTC midnight after [opening checks](launch.md#2-open-a-resettable-testnet), a staffed reset and independent confirmation of the candidate. Every balance is synthetic. A rehearsal cannot qualify. Every report keeps `launchAuthorized` false.

## Freeze a plan before measuring

1. Assign a coordinator, separate daily reviewers and incident coverage for every UTC day. Publish shifts and a contact route. Collect the [64-validator roster](testnet-operators.md), test-only genesis, signed checkpoint and externally confirmed chain ID. Use a new evidence directory outside the checkout. It must contain only public evidence.
2. Agree on the exact commit, equipment, network topology, peak load, latency budgets and workload before collecting data. In `profile.md` publish the 32-transfer recipe, account preparation, message sizes, retry rules, clock synchronization, observation points, hardware, resource sampling and outage/recovery procedures. Define a minimum accepted payment count for **every** UTC minute of peak load and maximum submission-to-commit and submission-to-verified-receipt milliseconds. The project has no approved default performance targets.
3. Copy [the blank plan](testnet-window.plan.json) to `plan.json`. Use `rehearsal` for practice. Start a separate `public-testnet` packet only after authorization. Set `startUtc` to YYYY-MM-DD, `commit` to the deployed 40-digit Git SHA and `chainId` to the reviewed 96-digit ID. Fill all numeric budgets with positive integers. Enter two separately controlled HTTPS [observer](observer.md) origins without trailing slashes. Each needs a distinct operator ID, failure domain ID and hostname. Use canonical lowercase identifiers. Confirm actual independence outside the checker.
4. Hash exact bytes, including line endings. Run the following with Node.js 24 and OpenSSL 3.5 from the repository root. Replace the example directory. Copy the three digests printed by the Node command into the corresponding plan fields.

```sh
D=../testnet-evidence
git rev-parse HEAD
node scripts/testnet-roster.ts "$D/genesis.json" "$D/testnet-operators.json" --campaign
node --input-type=module -e 'import {readFileSync} from "node:fs"
import {createHash} from "node:crypto"
for (const file of process.argv.slice(1)) console.log(file, createHash("sha256").update(readFileSync(file)).digest("hex"))' \
  "$D/genesis.json" "$D/testnet-operators.json" "$D/profile.md"
node scripts/testnet-window.ts "$D" --plan
```

Publish the calendar, plan digest and signed evidence manifest through separate operator channels. Compare them independently each day. Preserve the originals. Changes to the plan require a fresh packet. Keep software revisions and validator membership fixed for this campaign. At each measured height the exporter checks both active and upcoming validator membership against the plan. Only successful single-recipient `TRANSFER` transactions can appear in measured blocks. Empty blocks are allowed. Run governance, batch and failed execution exercises outside the measured window.

Drain the previous workload before opening the window. Wait for a signed block dated on or after the start boundary before submitting the first payment. Stop new submissions early enough on day 30 to commit the last payments in measured blocks. Keep observing through the first signed successor dated after the window and verify every receipt. Do not carry unfinished work into another window.

## Every day, including weekends

- **Continuously** log every submission and outcome, including rejected IDs. Use a synchronized clock. Record both actual commit observation and receipt verification against the signed successor. Retain time-series resource counters per machine, traffic by peer, failures and raw workload traces. Keep keys, journals, secrets and personal data outside the public packet.
- **At UTC rollover** wait for the next signed height across midnight. Each operator independently exports their own complete read-only archive from height 1. Run the command below once per observer on that operator's host. Each uses an identical frozen plan and their own operator ID. Never relabel a copy as a second observation.
- **Before daily sign-off** exchange the two file digests independently. Review each error, resource trend, accepted ID, prior finding and current or upcoming voting-power change. Publish the dated report, its supporting traces and a signed manifest. Have another reviewer reproduce the reconciliation.

```sh
node scripts/testnet-export.ts "$OBSERVER_HOME" "$D" "$DAY" "$OPERATOR"
node scripts/testnet-window.ts "$D"
```

Set `OBSERVER_HOME` to the node home containing `genesis.json`. Configure both [observers](observer.md) with `"archive": true` from the start. The exporter reads the validated active snapshot generation when present and otherwise uses `data/blocks`. Conflicting original archive or state data stops the export. Preserve both copies for review.

Set DAY to a **closed** calendar date from the plan and OPERATOR to its registered label. Copy each exported DAY.OPERATOR.ndjson into the coordinator's packet. The archive includes previous and next boundary times, all heights and linked hashes, ordered transaction IDs and an H+1 hash for every block. The checker compares both complete sequences.

Prepare **DAY.submissions.ndjson** as UTF-8 with LF after every JSON object. Use a single row per distinct ID after resolving retries against the raw attempt log. Use 96 lowercase hex digits for txId, a decimal string for height and integer Unix milliseconds. With an accepted payment record txId, submittedMs, accepted=true, height, committedMs and receiptMs. For a rejected payment use accepted=false and null for the last three fields. Keep an empty file on days without submissions. Resolve unknown outcomes before closing a day. File each submission under its actual submission date. A block header derives its timestamp from the previous commit. The last block dated Monday may contain a payment submitted just after midnight on Tuesday. An unmatched ID in that last block leaves reconciliation pending until Tuesday's submission file confirms the accepted ID and exact height. In the other direction, an accepted payment may wait for a subsequent archive to reach its recorded height. Review either case at rollover. Every accepted ID and every observed payment must reconcile by the final measured height.

Write **DAY.md** with reviewer findings, measured resource growth, daily errors and their explanations, references and digests for raw evidence, any drills, incident decisions and unresolved questions. Copy [the daily template](testnet-day.template.json) to **DAY.json** last. Replace DAY with the actual date everywhere. Enter SHA-256 digests for the two archives in plan order, submissions and daily review. Use `incident: "none"` only after review. Set CPU peak in basis points of machine capacity, maximum resident bytes, signed disk growth in bytes and bytesPerPeer as an object mapping all 64 consensus addresses to nonnegative byte totals. Include the aggregation convention in the profile.

## Required measured exercises

Schedule exercises inside the 30 days with a staffed recovery margin. Retain failures and rerun affected trials after fixes.

| Suggested days | Exercise and evidence |
| --- | --- |
| 1–3 | Verify IDs, clock alignment, signed checkpoints, independent read paths, resource baselines and receipt reconciliation. |
| 4–9 | Run three separate total-isolation and reconnect exercises. Repeat the same 32-transfer profile with fresh IDs. Capture every validator's height and hash. |
| 10–14 | Sustain the agreed load for at least 1,440 consecutive UTC minutes. Report p50, p95, p99 and maximum latencies, including raw timings. |
| 15–21 | Restore from populated archives into two empty observers. Verify snapshot and peer traffic separately. Exercise power loss and fenced recovery on a second machine. |
| 22–30 | Repeat necessary drills, reconcile open records and publish a final independent review with exceptions and dissent. |

For each **reconnects** entry record isolatedMs, healthyMs and convergedMs within one day, the recovered height and blockHash, validators keyed by every consensus address with its observed hash, and txIds containing the 32 distinct payments in that block. A trial must converge within 120,000 ms after confirmed connectivity. Use disjoint trials at strictly increasing heights. For each of the 32 payments the observed `committedMs` must fall between `healthyMs` and `convergedMs`, inclusive. The block header time may precede reconnection. Attach raw operator timestamps and the signed successor to the review.

For each **recoveries** entry record height, blockHash, sourceMachine and targetMachine IDs. Include booleans archiveRestored, signerFenced, powerLossRecovered, boundaryRollback and concurrentSigning. The first three must be true and the last two false. The observers object must contain both operator IDs. Each entry records emptyStart, snapshotBytes, p2pBytes and blockHash. Preserve the non-secret proof of fencing, pre/post signing boundaries and independent state comparison.

## Interpret the result

The checker uses nearest-rank quantiles over accepted submissions. It recomputes the longest run of minutes at peak and checks each latency against the frozen maximum. Archive rows stream from disk. Allow memory for transaction IDs and latency samples over the full window.

- Exit 3 means pending evidence or rehearsal. Use the missing list to plan the next shift.
- Exit 1 rejects inconsistent evidence. Exit 2 indicates incorrect arguments. Do not edit measurements to obtain a passing report.
- Exit 0 returns a plan with `--plan`, or `review-required` for a structurally complete public packet. Neither authorizes a launch. The checker cannot independently establish operator identity, integrity of clocks, real public reachability, signed provenance or resource declarations. Reviewers must verify these and reproduce exports from independent histories.

On conflicting finality, double signing, an invalid certificate, missing accepted payments or unexplained data loss, follow the [stop conditions](launch.md#stop-conditions). Preserve evidence and publish the incident. After an integrity incident, protocol change or reset, restart at day one with a new plan. A reset also requires a new chain ID. Never combine disjoint periods.
