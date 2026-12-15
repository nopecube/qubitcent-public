import { spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';

// A single integration file can run four signing validators. Leave a CPU for
// those children on small runners and keep the existing four-file ceiling.
const concurrency = Math.min(4, Math.max(1, availableParallelism() - 1));

// `--coverage` adds Node's built-in coverage for source files only. The
// patterns are passed here rather than in package.json so no shell expands them.
// The floors sit just below the measured totals (15 December 2026: lines 97.64,
// branches 90.54, functions 94.96). A drop below them fails the run. Raise them
// when coverage improves; never lower them to make a change pass.
const FLOOR = { lines: 97, branches: 90, functions: 94 };
const args = process.argv.slice(2);
const coverage = args.includes('--coverage') ? [
  '--experimental-test-coverage',
  '--test-coverage-include=packages/*/src/**',
  '--test-coverage-include=apps/web/src/**',
  `--test-coverage-lines=${FLOOR.lines}`,
  `--test-coverage-branches=${FLOOR.branches}`,
  `--test-coverage-functions=${FLOOR.functions}`,
] : [];

const result = spawnSync(process.execPath, [
  '--test',
  `--test-concurrency=${concurrency}`,
  ...coverage,
  ...args.filter((a) => a !== '--coverage'),
  'packages/*/test/**/*.test.ts',
  'apps/web/test/**/*.test.ts',
], {
  stdio: 'inherit',
  env: { ...process.env, UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? '16' },
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
