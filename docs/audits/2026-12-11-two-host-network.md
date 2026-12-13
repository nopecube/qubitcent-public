# Acceptance test with 64 validators on two physical hosts

**11 December 2026 · Historical record.** The source under test was `b7430a6541dcd20556e01277e0c23a2b4a9cc63b`. Original run IDs are preserved so the measurements can be matched to the files. See the original record and [current project status](../../README.md).

**Mainnet failed acceptance.** In one of three normal runs every validator finalized four blocks with all 12 transactions at the expected heights. After one interruption, all 64 nodes reached the same H2 block. During a separate run with a complete partition of at least 3.5 seconds, 62 nodes finalized the same candidate after reconnection. Two nodes were still waiting at H2 after 300 seconds.

## Setup

Mac and Windows each ran one Node.js process hosting 32 separate consensus engines, applications, signers and in-memory block stores. Both machines shared a LAN. Each node connected directly to the other 63 over TLS 1.3. Of 2,016 connections, 1,024 crossed between hosts. Peer certificates were generated locally for this experiment. Setup and measurement notifications used a separate connection. See [TCP/TLS transport](../../packages/node/src/p2p/tcp.ts).

With equal voting power, quorum was 43/64. Every run used a fresh devnet genesis and validator keys. For each of the first three heights, the expected proposer received four unique signed transactions in advance. The fourth block was empty and confirmed the previous AppHash in its header. Initial proposal, prevote and precommit timers stayed at five seconds. Full acceptance required every node to record the expected transaction IDs with `OK` receipts at each height.

## Results

Times are in seconds. Fractions count nodes with a recorded commit by the deadline. A dash indicates an unmeasured height.

| Run | H1 | H2 | H3 | H4 | Four blocks and 12 transactions |
| --- | ---: | ---: | ---: | ---: | --- |
| normal-native-1 | 16.62 | 0/64 | — | — | Failed |
| normal-native-2 | 44.74 | 30.55 | 28.34 | 18.86 | Passed |
| normal-native-3-tekrar | 15.44 | 0/64 | — | — | Failed |
| kesinti-native-1 | 28.58 | 40/64 | — | — | Failed |
| kesinti-native-2 | 18.91 | 53/64 | — | — | Failed |
| kesinti-native-3-oy | 24.80 | 66.19 | 106.65 | 0/64 | Failed |
| kesinti-native-4-tam | 15.46 | 62/64 | — | — | Failed |

The first attempt at the third normal run timed out while the hosts waited for each other during transaction preparation. The table shows `normal-native-3-tekrar` after successful setup. On retry, Windows established outbound TLS connections sequentially per node. Every validator again saw 63 peers before consensus began.

## After connection loss

Validator processes and persistent signing journals stayed open. Local peers remained connected. Each group had 32 votes. The block-vote trigger required observing a signed precommit for a block ID on the opposite host. The final column compares the candidate ID at interruption with each node's stored H2 block after signature reverification.

| Run | Trigger | Interruption | H2 within 120 seconds | Recorded after reconnect | Original candidate |
| --- | --- | --- | ---: | ---: | ---: |
| kesinti-native-1 | H2 proposal | Close existing sockets | 40/64 | 40/64 | 0/64 |
| kesinti-native-2 | H2 proposal | Close existing sockets | 53/64 | 54/64 | 0/64 |
| kesinti-native-3-oy | H2 block vote | Close existing sockets | 64/64 | 64/64 | 64/64 |
| kesinti-native-4-tam | H2 block vote | Block messages for 3.5 s and close sockets | 62/64 | 62/64 | 62/64 |

The first two interruptions began when the H2 proposal was transmitted. After reconnection, 40 and 53 nodes respectively finalized a different, empty H2 block within 120 seconds. In the second run one more node reached that block after the deadline.

In `kesinti-native-3-oy`, existing connections closed when the first signed H2 precommit for a block reached the other host. Peers reconnected quickly. The lowest one-second TCP sample on Mac showed 14 connections. All 64 nodes finalized the voted block `d479270918905f8f126833d03f74f4cda961c4a5d3849858c3be75f1b2b05c02` at H2 in 66.19 seconds. Its four receipt IDs matched transactions prepared for H3. H3 remained empty and H4 exceeded the deadline.

In `kesinti-native-4-tam` the same trigger also closed attempted reconnections. Both hosts blocked inter-host consensus traffic for at least 3.5 seconds. The Mac OS reported zero connections for three consecutive one-second samples. No node finalized H2 during the partition. The first connection returned after about four seconds on both hosts and all 1,024 connections after about 13 seconds. Within 120 seconds, 30 Mac nodes and 32 Windows nodes finalized the voted block `793925140c12f9ff731477c92a8ae2a1aa8dcb08ca854943e415029c54795686`. Each of those 62 records contained the four expected successful H2 transaction receipts.

After 300 seconds, the count remained 62/64. Mac nodes `v28` and `v31` were in PREVOTE in H2 round 3. Neither showed a PRECOMMIT received for that round. Node `v31` retained its round-zero lock. Node `v28` had yet to lock.

The cryptographic backend reverified commit certificates in 924 stored local block records. No two certified block IDs differed at the same height in the same run. Every run used a different chain ID. Progress and time to finality were evaluated separately.

## Open release criteria at the time

- **Network progress.** The third normal run logged 1,496 connection closures on Mac due to incomplete frames. The longest observed signing call was 9.80 seconds on Mac and 7.01 seconds on Windows. These numbers do not isolate the cause. Trace large proposal transmission times per peer alongside the signing queue and round timeouts. Acceptance requires repeatable finalization of the same transactions across all nodes with unchanged thresholds. See [transport timeouts](../../packages/node/src/p2p/tcp.ts) and the [consensus engine](../../packages/node/src/consensus/engine.ts).
- **Operators and economics.** Approved start time, supply, allocations, operator identities and public keys were missing. Loss of either physical machine left 32 votes. Agree on distribution across independent operators, providers and regions, and agree on acceptance thresholds. See [genesis preparation](../genesis-mainnet.md).
- **Recovery and security.** Verify power-loss recovery and key handover on production-equivalent disks, independent wallet trust roots and correspondence between signed packages and source. The experiment used P-256 certificates for inter-node TLS identity. System-wide claims about quantum and AI-assisted attacks require a defined threat model and independent review. See the [earlier mainnet review](2026-12-11-mainnet-readiness.md).

## Source and local verification

The Mac arm64 host ran Node.js 24.22.2 with OpenSSL 3.5.9. Windows x64 ran Node.js 24.18.0 with OpenSSL 3.5.7. The first full run on Mac passed 533/535 tests. The two tests for proof block production and voting behavior of a locked validator passed when repeated separately. The last full run passed 535/535. Type checks and test vectors passed.

## SHA-256 digests of measurement files

For each run the Mac column hashes `worker-mac.json` and the Windows column hashes the result envelope received from the Windows host.

| Run | Mac | Windows |
| --- | --- | --- |
| normal-native-1 | `32cf2fb9452a3bcc8ef444e1cb5cbbf8700cdcee1154f8912c8f9b5039684e86` | `708d0a18d43ad0938f041144cd4c853abfcffac608e98c53b7d284cf38a33f8e` |
| normal-native-2 | `8e18755f08ab30f7c40371a12cb0f1ffdc34ef0e6fc46b242a27cdcc69ab1f6e` | `d31a88845fed2a82df858990efebf67e3b917f252da05cd3e7bc45774bc231dd` |
| normal-native-3-tekrar | `9748fa2cb6af92f6666bc65aa908cc76b6b0d2fbfa6c9f323fad028406ddf734` | `18a29b9c987f5a11ca62e74f24134e1916e23bf94b80bdb31ce65a35d6280526` |
| kesinti-native-1 | `11a06ad35df703001f73cf148a837b4cbb8bb5b3a9e55e70ac67fdea4f923b83` | `de7ae75659c85fc9390935232c154c803efade47e48f919745f894dfacc90052` |
| kesinti-native-2 | `60c89ff76385ae14f893d6e645a6f901599fc1e2f44fb868de768ef421b9ca05` | `ef164b32db421eaab4704951e3701e29e01ab9e382b6b8c6d8f1314ccfc8792c` |
| kesinti-native-3-oy | `5093973066c8aec7e778f227f3b4bc8ab9a5e3047ea10b24716c07ea705ae343` | `33c5ff45a9fa7aa55e0b9970efab841d7b6f28e36c11e1d62aaa1a5d541329ea` |
| kesinti-native-4-tam | `511a65a332ae61835bb1865ef4aef0a4bd61a14f290e35133315eb7bcd87ab20` | `b22a68119bbd09e5d9d38c54b4049541da4ce9e72964c66f9ea425ce48f3fa3d` |
