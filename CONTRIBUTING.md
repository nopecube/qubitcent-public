# Contributing to Qubitcent

Start with a reproducible local test, a [translation review](docs/i18n/README.md) or an [operator proposal](docs/testnet-operators.md). The [community handover plan](docs/community-handover.md) describes how contributors will help shape the charter, nominate maintainers and review the transfer from Nopecube LLC.

Use a fresh checkout with Node.js 24, bundled OpenSSL 3.5 and Git. Use disposable test accounts only. Keep validator keys, plaintext and encrypted wallet files, node data and private operator evidence outside the source tree.

1. Identify the [protocol rule](PROTOCOL.md) and related [implementation decisions](docs/deviations.md). Describe the expected behavior and provide a focused regression test. Explain impacts on older nodes, stored data, wire encodings, consensus safety and restart behavior where relevant.
2. Keep changes scoped. The core package defines consensus data. The node runs networking and storage. The CLI owns local startup. The wallet library verifies payments. The independent `@qubitcent/qce-b` decoder must never import core. Benchmarking lives in `packages/bench`. Website and wallet screens live in `apps/web`.
3. Run the checks below. Include platform, runtime, commit, actual results and known gaps in your pull request. Do not publish confidential findings in issues, tests, logs or pull requests. Follow [SECURITY.md](SECURITY.md).

```sh
npm ci
npm run check:public-files
npm run typecheck
npm run vectors
npm run web:build
npm test
```

The public-files check reads the Git index. Stage only reviewed files and run it again before committing. Its patterns cover known Qubitcent key names and private key markers. Check history and artifacts separately. If a vector change is necessary, use `npm run vectors:gen` and inspect both files.

## Languages and evidence

English is the source and fallback. Keep [quickstarts](docs/i18n/README.md), website and wallet catalogs and CLI help aligned. Preserve safety warnings, message placeholders, protocol names, tQC, identifiers and numeric values. Test long strings, narrow screens, Arabic reading order, keyboard navigation and language changes during a test session. Report translation errors with only the language, string key, public example and commit.

Keep measured results tied to a commit, host count, workload and limitations. Separate local evidence from public network data. Provide enough detail for another researcher to reproduce the check.

Contributions to the project's own code are offered under the [MIT license](LICENSE). Keep third-party notices with any dependency, font or asset.
