# Mac mini development handoff

> Historical record of the initial private repository handoff. The original assignment used the repository and baseline below. Confirm the current authorized upstream and working agreement before reusing this procedure.

Continue work on Qubitcent v0.1. The initial priority was helping validators recover missing votes after reconnecting and commit the same block.

1. Clone the original private repository from `main` into a new temporary directory, preserving all existing checkouts. Run `git fetch origin main`, start from the freshly fetched `origin/main` and record `BASE_SHA=$(git rev-parse HEAD)`.
2. Read [AGENTS.md](../AGENTS.md), [README.md](../README.md) and the [technical audit](audits/2026-12-10-technical-audit.md). Verify Node.js 24 and its bundled OpenSSL 3.5 using `node -v` and `node -p 'process.versions.openssl'`. Run `npm ci`, `npm run typecheck`, `npm run vectors` and `npm test` in order. Record the first failing command and its cause. Windows had passed 467 tests at that point. Measure the Mac result afresh.
3. Compare the first finding with `packages/node/src/consensus/engine.ts` and its tests. Make the smallest change allowing peers in the same round and step to recover missing votes after reconnection. When enough voting power returns, validators must commit the same block ID at the same height without operator intervention. Prove this with a local network integration test. Preserve dual-signature verification, locking and the strict more-than-two-thirds power rule.
4. Complete permanent integration on Windows if reachable. Otherwise finish the fix and tests in the temporary Mac checkout. Run the focused test, type check, vectors and full suite. Commit only the intended sources and tests. Save `git format-patch --stdout "$BASE_SHA"..HEAD` to a new Windows-transferable `.patch` outside the clone.
5. Report base and fix SHAs, changed files, test results and patch location. Complete permanent integration and GitHub `main` synchronization on Windows. When handing off a patch, specify the exact base, commands for rerunning checks and how to verify the remote SHA.
