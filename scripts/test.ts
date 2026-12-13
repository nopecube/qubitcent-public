import { spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';

// A single integration file can run four signing validators. Leave a CPU for
// those children on small runners and keep the existing four-file ceiling.
const concurrency = Math.min(4, Math.max(1, availableParallelism() - 1));
const result = spawnSync(process.execPath, [
  '--test',
  `--test-concurrency=${concurrency}`,
  ...process.argv.slice(2),
  'packages/*/test/**/*.test.ts',
  'apps/web/test/**/*.test.ts',
], {
  stdio: 'inherit',
  env: { ...process.env, UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? '16' },
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
