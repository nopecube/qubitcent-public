# Qubitcent v0.1 reference implementation — agent notes

- The protocol source is [PROTOCOL.md](PROTOCOL.md). Design decisions are in `docs/superpowers/specs/` and the implementation plan is in `docs/superpowers/plans/`. These dated records describe the original proposals. Consult [implementation decisions](docs/deviations.md) for changes.
- The project uses TypeScript on Node.js 24. Node runs `.ts` directly with type stripping. Run `npm run typecheck` and `npm test`.
- Nodes use OpenSSL 3.5 through `node:crypto`. The browser and cross-checks use `@noble/post-quantum`. Never fall back to weaker verification after an error.
- `packages/qce-b` is the second, independent QCE-1 decoder. It must never import anything from `packages/core`.

## Local code graph

[graphify](https://github.com/Graphify-Labs/graphify) builds a local code graph from tree-sitter ASTs without an LLM, network access or API charges. Git ignores `graphify-out/`. Keep it local to each machine and never commit it. When present, `.graphifyignore` excludes evidence and generated directories.

- Use an existing graph for navigation when useful. Only create or refresh a graph on explicit request, locally and without scanning secrets. For an authorized refresh, `graphify update .` is incremental and can run before the first query or after code changes.
- Use `graphify explain "<symbol>"` to find callers, callees and imports with file and line references.
- Use `graphify affected "<symbol>"` to identify affected code and relevant tests.
- Use `graphify path "<A>" "<B>"` to trace how two parts connect.
- Use `graphify query "<question>"` only as a starting point. Keyword matches can be noisy.
- Read the relevant source to verify results, especially `INFERRED` edges. The graph cannot serve as evidence for builds, tests, releases or audits.
- If graphify is unavailable, use normal search. Do not install it as a side task.
