# How safe is a small network?

**Real-value launch is pending.** Anyone can observe and verify public data without a voting key once read-only services are available. Validators participate in consensus with the voting power assigned to their active keys. Adding hundreds of observers cannot offset one party controlling the votes. Releasing source under MIT and starting a network with real value are separate decisions.

## Concentration and voting power

[Bitcoin](https://developer.bitcoin.org/devguide/block_chain.html) uses accumulated work to select among valid chains. Qubitcent v0.1 uses voting power derived from bonds. The assumptions in the [Tendermint safety argument](https://docs.tendermint.com/master/spec/consensus/consensus.html) inform this design. Qubitcent still needs its own independent assessment.

- A commit requires **more than two thirds** of total voting power for the same block. Disconnects never reduce the denominator.
- Withholding **at least one third** can stop progress. Malicious control at that threshold also invalidates the safety assumption. It does not by itself demonstrate conflicting commits.
- A party controlling more than two thirds can finalize valid blocks alone and choose which transactions to include. Full nodes still enforce transaction signatures, balances and other validity rules.

| Equal-power active keys | Needed to commit | Enough to block | After two independent losses |
|---:|---:|---:|---|
| 3 | 3 | 1 | Stalled |
| 4 | 3 | 2 | Stalled |
| 6 | 5 | 2 | Stalled |
| 7 | 5 | 3 | Five votes suffice |
| 64 | 43 | 22 | 62 votes remain |

If two computers run 32 equal-power keys each, losing either leaves only 32 votes. A founder node with 34 of 100 votes could halt the chain even with every other node online. Bootstrap peers help nodes connect. Different nodes see different peers, so live connection counts never determine voting power.

## Launch and operations

1. Begin with synthetic balances. Observers can verify data without signing keys. External P2P connections still require TLS and peer authorization.
2. Review each operator’s ultimate owner, signing and backup administration, cloud account, region and network dependencies. Put shared administrators in one control group and shared outage risks in one failure domain. Verify the labels independently. If one label cannot describe overlapping dependencies, test additional combinations separately and defer launch until the review is complete.
3. Run the [signed launch check](genesis-mainnet.md#signed-launch-check). After losing any two control groups, two failure domains or one of each, **signed** surviving power must exceed two thirds of **total** power. A key affected twice counts only once. Seven equal, separate groups are the smallest balanced example that meets this rule. Seven names alone establish nothing about independence.
4. Confirm the same chain ID and header hash with two independent sources at each height. In `GET /status`, `votingPower.current` and `votingPower.next` describe the height the engine is voting on and the next one. Read the last committed height separately. External TypeScript implementations of `RpcSource` must provide this field and return `null` when the engine is unavailable. Voting power values are decimal strings to preserve precision.
5. When `twoKeysCanBlock` is true, at most two keys can stop progress. Pause payment acceptance, confirm the last trusted height and review the distribution. A false result cannot exclude one administrator controlling multiple keys. Treat missing status or a lagging node as insufficient evidence to proceed.

| Fields | Interpretation |
|---|---|
| `height`, `validatorKeys`, `totalVotingPower` | Voting height, key count and aggregate power |
| `minimumCommitPower`, `minimumCommitKeys` | Minimum power to commit and fewest keys needed, strongest first |
| `minimumBlockingPower`, `minimumBlockingKeys` | Minimum power and fewest keys that can halt progress by withholding votes |

The startup check assesses the initial set only. Bonds, penalties, rotations and changes in control can alter concentration. The status report neither changes weights nor halts the chain. Update ownership and failure domain records whenever circumstances change. Modified software can bypass a local startup check. New protocol-wide admission rules require a separate protocol decision and compatibility tests.

## Evidence required before accepting real value

- Obtain approved supply, reserve, recipients, launch time and network ID. Independent operators must compare and sign the same genesis digest and distribution.
- Test sustained load, partitions, two simultaneous group losses, rejoining, full disks and recovery from expired checkpoints on independently managed machines. Confirm that different observer endpoints do not lead back to one operator.
- Arrange independent reviews of consensus, cryptography and wallet behavior. Every operator should rehearse key recovery, last-signature continuity, prevention of concurrent signers and incident response.
- Before public source release, review history, third-party rights and the private reporting channel. Establish signed releases, independent build verification, updates and a compatible rollback process.

Report single-host measurements, multi-host networking and independent operator tests separately. A pass in one category covers only that category.
