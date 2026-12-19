# Network performance and recovery

## 2026-12-19 · Private two-host rehearsal

**Long run incomplete.** The 64-validator, 32+32 rehearsal stopped at H730 after the Windows local-commit deadline. H729 was the last verified common height. The joint load window lasted 23,639.8 seconds (about 6 h 34 min), short of the 24-hour target. It contained 23,296 load payments and 23,264 receipts. Including the initial payment, the verified totals were 23,297 payments and 23,265 receipts.

The first full cut at H278 recovered the same proposed block on 64/64 validators within an observed upper bound of 14.759 s. The second and third planned cuts were not reached. A verified common block does not imply that every stored certificate contains 64 signatures. The minimum observed signer count in the long run was 44.

## Short gate

A separate 900-second target rehearsal passed in 933.231 s. It recorded 1,185 payments and receipts and reached H39. Three cuts recovered the same block on 64/64 validators, with observed upper bounds of 17.025 s, 21.460 s and 15.257 s. Saved certificates at those cuts contained 64, 57 and 64 votes respectively.

## Comparison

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

## Scope and next steps

These were synthetic payments on two hosts under one administration. They do not establish independent-operator participation, public network readiness or real-value safety. Investigate the H730 deadline and Windows tail latency, then repeat a full 24-hour run with three cuts under comparable load. Publish sanitized summaries and retain raw evidence privately.
