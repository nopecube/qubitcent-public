# Bounded 64-validator load sample

This report records a local load sample through the actual consensus engine. It uses 64 independent
`ConsensusEngine` instances, each with its own `QubitcentApp`, `BlockStore`, and `FilePrivVal` signer.
All 64 generated QC-SUITE-1 consensus keys are distinct. The engines exchange encoded messages over
`InMemoryNetwork`'s full mesh on one Mac and one Node.js process.

## Run

Use Node.js 24 with OpenSSL 3.5. Set `QUBITCENT_LOAD_OUT` to the desired results directory; without
it, the ignored local directory `measurements/raw/load-64/` is used.

```sh
node scripts/load-64.ts
```

The script writes `load-64.json`, removes its temporary key directory in `finally`, and returns a
nonzero exit status if the expected heights, quorum, node convergence, transaction results, or app
state checks fail. It handles SIGINT and SIGTERM and stops at 240 seconds total, 150 seconds per
height, or 5 GiB RSS.

## Observed run

The successful run used Node 24.22.2, OpenSSL 3.5.9, an Apple M4 with 10 logical cores and 16 GiB
RAM. It generated the 64 keypairs in 1.91 s, started all engines in 0.17 s, and finished both heights
in 35.19 s end to end (26.46 s from engine start through the second shared commit).

| Measure | Height 1 | Height 2 |
| --- | ---: | ---: |
| Shared block commits | 64 of 64 nodes | 64 of 64 nodes |
| Shared block IDs | 1 | 1 |
| Commit signatures in stored commits | 45–64 | 44–62 |
| Quorum required | 43 | 43 |
| Transactions and successful results | 4 and 4 | 0 and 0 |
| Commit time | 11.63 s | 14.66 s |

All engines reported the same execution app hash at each height. Height 2's header matched height
1's execution app hash, and no engine halted. The first proposer accepted four distinct signed
transfers in 3.47 ms. End-to-end throughput, including setup and key generation, was 0.114
transactions/s and 0.0568 blocks/s. These figures describe only this two-height run; they do not
establish sustained throughput or a protocol acceptance threshold.

Peak RSS was 1.99 GB. The process accumulated 180.4 CPU seconds of user time and 1.86 seconds of
system time. One sample engine measured proposal processing at 231 ms and vote verification at
15.6 ms median for height 1. Height 2's measured commit interval was 11.15 s. The metric sample and
all node-level hashes are in the raw JSON report.

## Limits

This run used real signing and verification in the application and consensus paths, but it remained
on one host. The in-memory full mesh does not measure multi-machine networking, durable block-store
I/O, or a production deployment. Height 1 carried four transfers and height 2 was empty; two heights
are too few to estimate sustained throughput. Commit signature counts vary because nodes commit once
they have a verified quorum and may have received different late signatures by then.

Private validator keys were temporary, created with restricted file permissions, excluded from logs
and reports, and deleted after the run. Earlier incomplete attempts are preserved alongside the
successful JSON in the selected output directory.
