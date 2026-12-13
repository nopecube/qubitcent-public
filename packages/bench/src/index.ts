import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { arch, availableParallelism, cpus, platform, release, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CTX, QC_SUITE_1, ascii, consKeyOf, consSign, consVerify, createNobleBackend, suiteKeygen } from '@qubitcent/core';
import type { AlgoId } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';

const ALGORITHMS: readonly AlgoId[] = ['ml-dsa-65', 'slh-dsa-sha2-192s', 'slh-dsa-sha2-192f'];
const MESSAGE = ascii('qubitcent local research benchmark');
const RUN = promisify(execFile);

export function summarize(samples: readonly number[]) {
  if (samples.length === 0 || samples.some((s) => !Number.isFinite(s) || s < 0)) throw new RangeError('expected non-empty non-negative timing samples');
  const sorted = [...samples].sort((a, b) => a - b);
  const nearest = (p: number): number => sorted[Math.ceil((p * sorted.length) / 100) - 1]!;
  return {
    n: sorted.length,
    mean: sorted.reduce((sum, n) => sum + n, 0) / sorted.length,
    p50: nearest(50),
    p95: nearest(95),
    p99: nearest(99),
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
  };
}

async function sourceInfo(): Promise<{ commit: string | null; dirty: boolean | null }> {
  try {
    const cwd = fileURLToPath(new URL('../../..', import.meta.url));
    const opts = { cwd, timeout: 2000, windowsHide: true };
    const [head, status] = await Promise.all([RUN('git', ['rev-parse', 'HEAD'], opts), RUN('git', ['status', '--porcelain'], opts)]);
    return { commit: head.stdout.trim(), dirty: status.stdout.trim() !== '' };
  } catch {
    return { commit: null, dirty: null };
  }
}

async function dependencyVersions(): Promise<Record<string, string>> {
  const resolveFromCore = createRequire(import.meta.resolve('@qubitcent/core')).resolve;
  return Object.fromEntries(await Promise.all([
    ['@noble/hashes', '@noble/hashes/sha3.js'],
    ['@noble/post-quantum', '@noble/post-quantum/ml-dsa.js'],
  ].map(async ([name, entry]) => {
    const meta = JSON.parse(await readFile(join(dirname(resolveFromCore(entry!)), 'package.json'), 'utf8')) as { version: string };
    return [name!, meta.version];
  })));
}

export async function runBench(iterations: number) {
  if (!Number.isSafeInteger(iterations) || iterations < 1) throw new RangeError('bench iterations must be a positive integer');
  const raw: Record<string, number[]> = {};
  const measure = async <T>(name: string, operation: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    const result = await operation();
    (raw[name] ??= []).push(performance.now() - start);
    return result;
  };
  for (const backend of [createOpensslBackend(), createNobleBackend()]) {
    for (const algorithm of ALGORITHMS) {
      const prefix = backend.name + '/' + algorithm;
      for (let i = 0; i < iterations; i++) {
        const keys = await measure(prefix + '/keygen', () => backend.keygen(algorithm));
        const signature = await measure(prefix + '/sign', () => backend.sign(algorithm, keys.secretKey, MESSAGE, ascii(CTX.tx)));
        const authentic = await measure(prefix + '/verify', () => backend.verify(algorithm, keys.publicKey, MESSAGE, ascii(CTX.tx), signature));
        if (!authentic) throw new Error(prefix + ': local signature verification failed');
      }
    }
    const prefix = backend.name + '/qc-suite-1';
    const keys = await suiteKeygen(backend, QC_SUITE_1);
    const pubkey = consKeyOf(keys);
    for (let i = 0; i < iterations; i++) {
      const signature = await measure(prefix + '/sign', () => consSign(backend, keys, MESSAGE, CTX.cons));
      const authentic = await measure(prefix + '/verify', () => consVerify(backend, pubkey, MESSAGE, CTX.cons, signature));
      if (!authentic) throw new Error(prefix + ': local composite signature verification failed');
    }
  }
  return {
    schema: 'qubitcent-bench/1',
    environment: 'node',
    createdAt: new Date().toISOString(),
    ...await sourceInfo(),
    hardware: { cpu: cpus()[0]?.model ?? 'unknown', cores: availableParallelism(), memoryBytes: totalmem(), os: platform(), release: release(), arch: arch() },
    dependencies: { node: process.versions.node, openssl: process.versions.openssl, ...await dependencyVersions() },
    unit: 'ms',
    iterations,
    t0Approval: null,
    raw,
    results: Object.fromEntries(Object.entries(raw).map(([key, samples]) => [key, summarize(samples)])),
    limits: [
      'T0 not approved. These local observations do not evaluate the specification thresholds.',
      'Wall-clock API timings on one Node.js host. The process is not pinned to a CPU core.',
      'Phone, reference validator server, 100-signature single-core check, network, disk growth, light-client data and hardware wallets were not measured.',
    ],
  };
}
