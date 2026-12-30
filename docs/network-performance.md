# Network performance and recovery

**29 December 2026 · Private engineering trials**

[Read the illustrated report](https://qubitcent.org/network-performance/) · [Download the aggregate measurements](network-performance.json) · [Review public testnet requirements](testnet-status.md)

**Run 43 completed 24 hours after three interrupted attempts.** All 99,008 simulated load transfers had a verified receipt. All 64 validators finalized the original block after each of three cuts. Windows recorded zero queue drops, but the slowest receipt took 278.917 seconds. **Repeatable 24-hour reliability remains an open question.**

## What we tested

One operator ran 32 validators on macOS and 32 on Windows, with one test process per machine. Each validator had equal weight. The threshold stayed at 43 of 64, strictly more than two thirds. Each isolated half had 32 votes. Locking and signature requirements remained in force.

- **Load.** Both machines staged the same batches of 32 signed synthetic transfers directly at the validators. We count each transfer once, exclude one warm-up transfer and use a final block to verify the last batch. The initial load batch was staged before the timed window. Submissions were tied to block progress, with some minutes without a new batch. This measures neither wallet traffic nor a fixed arrival rate.
- **Interruption.** At a signed precommit we interrupted all 1,024 peer connections between the machines for at least 3.5 seconds. Local links and the test controller stayed available. No validator finalized the target block during the hold. Recovery times are upper bounds from the first authenticated reconnection to observed agreement on the original block by all 64 validators. The limit was 120 seconds per cut.
- **Verification.** We compared both traces by height, block hash, application state, execution results and sorted transaction IDs. In completed runs the offline check also verified the initial signed block, the three cut blocks and their successors. The vote count in a saved certificate can be lower than the number of validators that eventually agree.
- **Receipts.** A payment in one block needs the next signed header to confirm its result. We time a batch from the first local admission attempt to the last local validator committing that next block. All 32 transfers in a batch share that timing. Percentiles use the nearest rank. These intervals include the cuts and exclude browser and RPC time. The two-minute recovery limit is separate from receipt timing.

## Full-day attempts

Dates use the UTC start date. H means block height. A cut counts only after verified recovery. The other scheduled cuts in an incomplete run were never reached.

| Run | Start | Last common height | Load transfers | Receipts | Cuts | Result |
|---|---|---:|---:|---:|---:|---|
| 30 | Dec 20 | 2,270 | 72,576 | 72,576 | 3/3 | Completed in 86,445.804 s |
| 31 | Dec 21 | 1,115 | 35,648 | 35,616 | 1/3 | Local block event timeout at H1,116 |
| 33 | Dec 21 | 185 | 5,888 | 5,856 | 0/3 | Evidence volume reached its free space limit |
| 38 | Dec 24 | 2,684 | 85,824 | 85,824 | 3/3 | Completed in 86,445.056 s |
| 40 | Dec 27 | 1,082 | 34,592 | 34,560 | 1/3 | Local block event timeout at H1,083 |
| 41 | Dec 28 | 102 | 3,232 | 3,200 | 0/3 | Peer heartbeat absent for two minutes |
| 42 | Dec 28 | 783 | 25,024 | 24,992 | 1/3 | Local block event timeout at H784 |
| 43 | Dec 28 | 3,096 | 99,008 | 99,008 | 3/3 | Completed in 86,448.667 s on Dec 29 |

This table includes full-day attempts with paired terminal reports from the run 30–43 series. Runs 32 and 37 lack paired final evidence. Other gaps include setup and short-only trials. A missing report is never a pass. In each incomplete row, 32 transfers in the last common block lack a verified successor. They are excluded from receipt statistics. We cannot infer that they were lost.

### Time under load

Run 43 finished its wall-clock target. Each host recorded six UTC minutes without load transfers. The longest sequences with at least one load transfer per minute were **487 minutes on macOS** and **488 minutes on Windows**. A minute with activity can still fall below the required rate. The [public study](testnet-window.md) requires 1,440 consecutive minutes at a pre-agreed peak. This trial supplies zero qualifying public days.

[Separate local checkpoint and reset exercises](testnet-status.md#local-rehearsal-results) used four signers per chain. Their results are excluded from every table of 64-validator trials here.

### Recovery under load

| Run | Height | Upper bound | Votes in saved certificate |
|---|---:|---:|---:|
| 30 | 241 | 19.504 s | 64 |
| 30 | 1,161 | 20.738 s | 64 |
| 30 | 2,073 | 34.623 s | 64 |
| 38 | 297 | 20.862 s | 64 |
| 38 | 1,367 | 26.301 s | 64 |
| 38 | 2,457 | 26.288 s | 47 |
| 43 | 280 | 22.419 s | 64 |
| 43 | 1,568 | 36.199 s | 63 |
| 43 | 2,821 | 25.209 s | 64 |

Run 43 used at least 47 signers and run 38 used at least 45 signers across all heights. The lowest observed count in run 30 was 43. The first cuts in runs 31, 40 and 42 recovered within 22.438 s, 14.557 s and 17.224 s respectively. A single successful recovery cannot establish that the remaining two would have passed.

### Windows receipt distribution

| Run | Receipts | Median | 95th percentile | Maximum | Over 120 s |
|---|---:|---:|---:|---:|---:|
| 30 · complete | 72,576 | 84.362 s | 128.452 s | 196.229 s | 7,296 |
| 38 · complete | 85,824 | 67.826 s | 92.275 s | 141.629 s | 448 |
| 42 · incomplete | 24,992 | 50.817 s | 68.618 s | 371.665 s | 416 |
| 43 · complete | 99,008 | 55.541 s | 78.014 s | 278.917 s | 512 |

Compared with run 38, run 43 processed 15.4% more load transfers over a similar window and its Windows receipt p95 was 15.5% lower. The first load receipt took 48.846 s, up from 41.360 s. The worst wait increased by 137.288 s. The share taking over two minutes stayed close to 0.52% in both trials.

Run 42’s 99th percentile reached 188.356 s. Its lower median hides long waits in 13 batches. The remaining duration is unobserved, so we cannot rank its full-day performance against completed trials.

## What changed

We worked on repeated payment checks, message scheduling, temporary memory use and the distinction between observer and validator traffic. A regression test confirmed that observers can still retrieve missing votes. The private test builds retained the signing, voting and locking rules. These results describe development builds. They do not certify the code in the public reference release.

| Measure | Run 30 | Run 38 | Run 43 |
|---|---:|---:|---:|
| macOS peak process RSS | 4,043 MiB | 3,516 MiB | 2,803 MiB |
| Windows peak process RSS | 4,227 MiB | 3,339 MiB | 2,690 MiB |
| Windows framed messages per verified height, sent + received | 417.986 MiB | 214.002 MiB | 222.242 MiB |
| Windows queue drops | 2,367 | 0 | 0 |

Of the 2,367 Windows drops in run 30, 2,018 occurred in the 16th hour by sampled counters. Runs 38 and 43 recorded none. Run 40 later recorded 64, while 41 and 42 recorded none before stopping. Fewer drops alone do not explain a stall. RSS covers a process hosting 32 validators. Framed bytes include local peers and omit TLS and IP overhead. They do not measure Internet bandwidth or an individual node’s requirements.

Run 43 used the same application build as 41 and 42. Only the Windows test process ran at Above Normal priority. The host workloads varied. We cannot isolate the effect of priority from those differences. Windows framed traffic per height increased 3.9% relative to run 38 despite lower peak memory on both hosts.

### Short trials with a 900-second target

All six short trials recovered after three cuts each. These figures use Windows observations except for the paired recovery bound. The first batch enters at H2 and its receipt follows at H3.

| Run | Load receipts | First batch | Receipt p95 | Peak RSS | Framed MiB per height | Slowest recovery bound |
|---|---:|---:|---:|---:|---:|---:|
| 38 | 1,312 | 45.822 s | 53.530 s | 2,086 MiB | 206.486 | 16.390 s |
| 39 | 1,344 | 65.571 s | 52.431 s | 2,199 MiB | 209.924 | 18.063 s |
| 40 | 1,408 | 40.586 s | 51.206 s | 2,133 MiB | 200.286 | 15.092 s |
| 41 | 864 | 116.924 s | 115.166 s | 2,010 MiB | 284.122 | 17.676 s |
| 42 | 1,184 | 53.433 s | 64.612 s | 1,975 MiB | 212.184 | 20.873 s |
| 43 | 1,120 | 57.653 s | 106.957 s | 1,892 MiB | 203.032 | 35.634 s |

Runs 41, 42 and 43 used the same application build. The spread in the first batch and traffic illustrates why we need repeated measurements. Different machine load, timing and software across the series prevent attributing the observed differences to any one optimization.

### Platform checks

On the application build used in trials 41–43, 873 tests passed on macOS and in a Linux VM. Windows passed 872 and skipped one POSIX-only test. These were local checks with Node.js 24.24.0 and OpenSSL 3.5.10. The [public repository checks](https://github.com/nopecube/qubitcent-public/actions) cover the separately published source.

## What remains open

Repeat the 24-hour workload with three cuts and unchanged limits. Compare the first batch, long receipt delays, memory and transport counters over equal intervals. Investigate missed block deadlines even when queues stay clear.

The two machines share one administration. This is a project report with aggregate data. Raw traces and private development changes remain unpublished. The trials establish **zero public test days**, no operator independence and no assurance for real funds. [Apply to participate](testnet-join.md) or [discuss the methodology](https://bitcointalk.org/index.php?topic=5602770.0).

## Archive · 19 December 2026

The comparisons below refer only to the trials available on that date.

**Long run incomplete.** The 64-validator, 32+32 rehearsal stopped at H730 after the Windows local-commit deadline. H729 was the last verified common height. The joint load window lasted 23,639.8 seconds (about 6 h 34 min), short of the 24-hour target. It contained 23,296 load payments and 23,264 receipts. Including the initial payment, the verified totals were 23,297 payments and 23,265 receipts.

The first full cut at H278 recovered the same proposed block on 64/64 validators within an observed upper bound of 14.759 s. The second and third planned cuts were not reached. A verified common block does not imply that every stored certificate contains 64 signatures. The minimum observed signer count in the long run was 44.

### Short gate

A separate 900-second target rehearsal passed in 933.231 s. It recorded 1,185 payments and receipts and reached H39. Three cuts recovered the same block on 64/64 validators, with observed upper bounds of 17.025 s, 21.460 s and 15.257 s. Saved certificates at those cuts contained 64, 57 and 64 votes respectively.

### Comparison

| Measure | Earlier 24-hour run | Latest incomplete run |
| --- | ---: | ---: |
| Joint load time | 86,451 s | 23,640 s |
| Load payments | 94,688 | 23,296 |
| Last common height | 2,967 | 729 |
| Mac peak resident memory | 5,087 MiB | 3,533 MiB |
| Windows peak resident memory | 4,139 MiB | 4,250 MiB |
| Windows commit p95 | 39.873 s | 74.757 s |
| Windows commit maximum | 183.435 s | 182.955 s |

The earlier cuts occurred before load; the latest cut occurred during load. Durations and scheduling differ. These measurements cannot establish a controlled speedup or prove 24-hour reliability. Windows reported 241 queue drops, including 84 vote drops, in the latest run versus 485,289 and 49,130 in the earlier run. The latest implementation also recorded 492 throttled and 18,649,765 coalesced messages. Queue counters alone do not establish a reduction in total work or lost votes.

### Scope and next steps at that time

These were synthetic payments on two hosts under one administration. They do not establish independent-operator participation, public network readiness or real-value safety. Investigate the H730 deadline and Windows tail latency, then repeat a full 24-hour run with three cuts under comparable load. Publish sanitized summaries and retain raw evidence privately.

## Catching up and resuming finality

On 30 December 2026 (UTC), three separate drills used four processes on one Mac with one operator. The [height samples and header hashes](local-recovery.json) record private tests with synthetic balances. These drills measure recovery without a payment workload. They add zero public days.

| Drill | Active keys by side | Last split height | First verified match after the split | Time from reconnection | Archive commits checked |
| --- | --- | ---: | ---: | ---: | ---: |
| Four minutes | 2 + 2 | 27 | 28 | 4.009 s | 74 |
| Twenty minutes under host load | 2 + 2 | 105 | 106 | 56.420 s | 319 |
| Four minutes with accelerated suspension | 2 + 1 | 19 | 20 | 3.007 s | 76 |

All three splits stopped progress. After reconnection we sampled the four heights roughly once a second. We compared all four live headers at the first equal height above the split. We checked one archive's signed commit at every common height, compared the two archives and checked retained headers on the pruning nodes. The timer records when we observed the matching height. It excludes the subsequent proof checks.

**Where the time went.** In the twenty-minute drill one node started 49 blocks behind. All four reached height 105 by the sample at 11.174 seconds. They first reported height 106 together at 56.416 seconds. That is 45.242 seconds between observations. These offsets use the first sample as their origin. The separate timer starting when the links reopened measured 56.420 seconds. Other work ran on the same Mac. The samples cannot isolate the cause of the wait or predict recovery on independent hosts.

**Which keys could vote.** All four keys remained active during this longer split. The [earlier three drills](testnet-status.md#four-processes-and-three-active-keys) had only three active keys. In the separate accelerated case, we shortened the missed-signature window and suspension period for the local fixture. The two-key side could supply exactly two thirds of the power. Three votes were required. All four processes agreed at height 20. The fourth key regained voting rights at height 37. The accelerated case tests membership changes and should be excluded from speed comparisons.
