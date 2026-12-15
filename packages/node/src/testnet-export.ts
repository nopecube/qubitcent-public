import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { chainIdOf, decodeTx, headerHash, hex, parseGenesis, registryForProfile } from '@qubitcent/core';
import { nodePaths } from './config.ts';
import { reviewTestnetArchive } from './node.ts';
import { BlockStore } from './store/block-store.ts';
import { loadPlan } from './testnet-window.ts';
import { activeSnapshotPaths } from './trust/snapshot-sync.ts';

type Binding = Pick<Awaited<ReturnType<typeof loadPlan>>, 'chainId' | 'dates' | 'operators' | 'planSha256' | 'validators'>;

/** Read only genesis and the block archive. The operator runs this on their own independently synced copy. */
export async function exportObserverDay(home: string, dir: string, day: string, operator: string) {
  return writeObserverDay(home, dir, day, operator, await loadPlan(dir), Date.now());
}

/** Separate the archive verifier from the 64-validator campaign preflight for small signed fixtures. */
export async function writeObserverDay(home: string, dir: string, day: string, operator: string, plan: Binding, now: number) {
  if (!plan.operators.includes(operator) || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(operator)) throw new Error('unknown observer');
  if (!plan.dates.includes(day) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('day outside plan');
  const start = Date.parse(day + 'T00:00:00Z');
  const end = start + 86_400_000;
  if (!Number.isSafeInteger(start) || end > now) throw new Error('expected a closed UTC day');
  const paths = nodePaths(home);
  const genesis = parseGenesis(await readFile(paths.genesis, 'utf8'));
  const chainId = chainIdOf(genesis);
  if (hex(chainId) !== plan.chainId) throw new Error('observer genesis differs from plan');
  // Match node startup without opening a writable state store. Never guess which
  // history to publish if a second store was copied into a recovered home.
  const active = await activeSnapshotPaths(dirname(paths.state), chainId);
  if (active) {
    const saved = await lstat(join(paths.state, 'state.json')).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
      return null;
    });
    if (saved || new BlockStore(paths.blocks).height() !== 0n) {
      throw new Error('both the original and the activated snapshot stores contain data');
    }
  }
  const blocks = (active ?? paths).blocks;
  if (!(await stat(blocks, { throwIfNoEntry: false }))?.isDirectory()) throw new Error('expected a block archive');
  const archive = new BlockStore(blocks);
  const roster = new Set(plan.validators);
  const registry = registryForProfile('testnet');
  const name = day + '.' + operator + '.ndjson';
  const tmp = await mkdtemp(join(dir, '.observer-'));
  const body = join(tmp, 'body');
  const ready = join(tmp, 'complete');
  try {
    let previousTimeMs: number | null = null;
    let successorTimeMs = 0;
    let heights = 0;
    let transactions = 0;
    const rows = await open(body, 'wx', 0o600);
    try {
      await reviewTestnetArchive(genesis, archive, async (entry, previous) => {
        const current = entry.block.header;
        const time = Number(current.timeMs);
        if (!Number.isSafeInteger(time) || time > now) throw new Error('invalid or future block timestamp');
        if (time < start) previousTimeMs = time;
        // Only emit H after replay verified H+1, including its lastResultsHash.
        if (!previous) return;
        const header = previous.block.header;
        const timeMs = Number(header.timeMs);
        if (timeMs < start || timeMs >= end) return;
        if (time >= end) successorTimeMs = time;
        for (const set of [previous.validators, previous.nextValidators]) {
          if (set.validators.length !== roster.size || set.validators.some(v => !roster.has(hex(v.address)))) {
            throw new Error('validator membership changed during campaign');
          }
        }
        // Keep the declared workload comparable. Never count failed executions or governance as payments.
        const txIds = previous.results.map((r, i) => {
          if (r.code !== 'OK' || decodeTx(previous.block.txs[i], registry).body.type !== 'TRANSFER') {
            throw new Error('campaign requires successful single transfers');
          }
          return hex(r.txId);
        });
        heights++;
        transactions += txIds.length;
        await rows.writeFile(JSON.stringify({
          height: String(header.height), blockHash: hex(headerHash(header)), previousHash: hex(header.lastBlockId),
          successorHash: hex(headerHash(current)), timeMs, txIds,
        }) + '\n');
      });
    } finally { await rows.close(); }
    if (!heights || !successorTimeMs) throw new Error('missing day or signed successor across UTC boundary');
    const digest = createHash('sha256');
    const file = await open(ready, 'wx', 0o600);
    try {
      const header = JSON.stringify({
        schema: 'qubitcent-observer/1', operator, day, chainId: plan.chainId, planSha256: plan.planSha256,
        previousTimeMs, successorTimeMs,
      }) + '\n';
      digest.update(header);
      await file.writeFile(header);
      for await (const chunk of createReadStream(body)) {
        digest.update(chunk);
        await file.writeFile(chunk);
      }
      await file.sync();
    } finally { await file.close(); }
    // Publish atomically without replacing an earlier operator's report.
    await link(ready, join(dir, name));
    return { name, operator, sha256: digest.digest('hex'), heights, transactions };
  } finally { await rm(tmp, { recursive: true, force: true }); }
}
