# Contributing to Qubitcent

Choose a first contribution in the [participation guide](docs/testnet-join.md). The [community handover plan](docs/community-handover.md) describes how contributors will help shape the charter, nominate maintainers and review the transfer from Nopecube LLC.

You can [share ideas on Bitcointalk](https://bitcointalk.org/index.php?topic=5602770.0) without applying for a role. We welcome suggestions on how to verify operator independence and which home node measurements to publish first. The thread is public. Leave out private details and follow [SECURITY.md](SECURITY.md) for security reports.

## Help prepare the public testnet

Validators, read-only observer hosts and independent evidence reviewers can [apply on GitHub](https://github.com/nopecube/qubitcent-public/issues/new?template=testnet-operator.yml). Use a public project handle and broad descriptions only. A reviewer can help without operating a server. Never submit keys, registrations, infrastructure identifiers or private contact details in an issue or pull request. Check the [current requirements](docs/testnet-status.md) before making plans. An application grants no vote or access.

## Contribute code, tests or documentation

Fork the [public repository](https://github.com/nopecube/qubitcent-public), create a focused branch from current `main` and open a pull request against that repository's `main`. For a first task, reproduce a [local setup step](README.md#run-it-locally) or add a test for a documented rule. You can propose a correction to the instructions without joining the testnet.

Use a fresh checkout with Node.js 24, bundled OpenSSL 3.5 and Git. Use disposable test accounts only. Keep validator keys, plaintext and encrypted wallet files, node data and private operator evidence outside the source tree.

1. Identify the [protocol rule](PROTOCOL.md) and related [implementation decisions](docs/deviations.md). Describe the expected behavior and provide a focused regression test. Explain impacts on older nodes, stored data, wire encodings, consensus safety and restart behavior where relevant.
2. Keep changes scoped. The core package defines consensus data. The node runs networking and storage. The CLI owns local startup. The wallet library verifies payments. The independent `@qubitcent/qce-b` decoder must never import core. Benchmarking lives in `packages/bench`. Website and wallet screens live in `apps/web`.
3. Run the checks below. Include platform, runtime, commit, actual results and known gaps in your pull request. Do not publish confidential findings in issues, tests, logs or pull requests. Follow [SECURITY.md](SECURITY.md).

```sh
npm ci
npm run check:public-files
npm run typecheck
npm run lint
npm run vectors
npm run web:build
npm test
```

`npm run lint` applies type-aware rules: no floating or misused promises, exhaustive switches over unions and errors that are always `Error` objects. A finding is a bug to fix, not a rule to disable; if a disable is unavoidable, put the reason on the line above it.

Further checks, all run in CI:

- `npm run test:coverage` fails if line, branch or function coverage of source files drops below the floors in `scripts/test.ts`. Raise the floors when coverage improves; never lower them to make a change pass.
- Two property tests run on every `npm test`: core against the independent `qce-b` decoder (`packages/cli/test/differential-fuzz.test.ts`), and canonical encoding of consensus and peer messages (`packages/core/test/consensus-codec-property.test.ts`, `packages/node/test/p2p-codec-property.test.ts`). For a longer search set `QC_FUZZ_SEED`/`QC_FUZZ_CASES` or `QC_CODEC_SEED`/`QC_CODEC_CASES`. A failure prints the seed and case number that reproduce it.
- `npm run web:reproducible` builds the website twice and requires identical bytes.
- `node scripts/soak.ts --minutes 4` runs the network fault schedule locally. It runs for 20 minutes nightly in public repositories. Private repositories can run it manually.
- CodeQL runs on the public repository. For licensed private repositories, setting the repository variable `QUBITCENT_PRIVATE_CODEQL` to `true` enables push and pull request analysis. The scheduled job stays off there.
- Scorecard runs only on the public repository. Uploading results to the external Scorecard service requires an explicit `QUBITCENT_PUBLISH_SCORECARD` repository variable set to `true`. GitHub receives the local analysis report through the workflow.

The public-files check reads the Git index. Stage only reviewed files and run it again before committing. Its patterns cover known Qubitcent key names and private key markers. Check history and artifacts separately. If a vector change is necessary, use `npm run vectors:gen` and inspect both files.

## Languages and evidence

English is the source and fallback. Keep [quickstarts](docs/i18n/README.md), website and wallet catalogs and CLI help aligned. Preserve safety warnings, message placeholders, protocol names, tQC, identifiers and numeric values. Test long strings, narrow screens, Arabic reading order, keyboard navigation and language changes during a test session. Report translation errors with only the language, string key, public example and commit.

Keep measured results tied to a commit, host count, workload and limitations. Separate local evidence from public network data. Provide enough detail for another researcher to reproduce the check.

Contributions to the project's own code are offered under the [MIT license](LICENSE). Keep third-party notices with any dependency, font or asset.
