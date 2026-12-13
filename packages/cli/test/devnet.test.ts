import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { lstat, mkdtempDisposable, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chainIdOf, checkGenesisSupply, hex, parseGenesis } from '@qubitcent/core';

import { checkDevnetBatch, checkDevnetWallet, configureDevnetConsensusForTest } from '../../wallet/test/devnet-receipt.ts';

const CLI = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const run = promisify(execFile);
// One absolute budget covers setup, adaptive signing timeouts, inclusion, and the H+1 successor.
// Fast machines still exit as soon as the wallet proof completes.
const DEVNET_DEADLINE_MS = 660_000;

function remainingMs(deadline: number): number {
  return Math.max(0, Math.ceil(deadline - performance.now()));
}

async function availableBasePort(): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const base = randomInt(30_000, 47_000);
    const listeners: Server[] = [];
    try {
      for (const offset of [0, 1, 10, 11, 20, 21, 30, 31]) {
        const server = createServer();
        await new Promise<void>((done, fail) => {
          server.once('error', fail);
          server.listen(base + offset, '127.0.0.1', done);
        });
        listeners.push(server);
      }
      return base;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    } finally {
      await Promise.all(listeners.map((server) => new Promise<void>((done) => server.close(() => done()))));
    }
  }
  throw new Error('no available loopback ports for devnet smoke test');
}

interface Status {
  chainIdHex: string;
  height: string;
  appHashHex: string;
}

async function statusAt(port: number): Promise<Status | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(5000) });
    return res.ok ? await res.json() as Status : null;
  } catch {
    return null;
  }
}

test('the devnet CLI starts four validators with a common commit and shuts down on SIGINT (IPC on Windows)', { timeout: 720_000 }, async () => {
  const deadline = performance.now() + DEVNET_DEADLINE_MS;
  await using temp = await mkdtempDisposable(join(tmpdir(), 'qc-cli-'));
  const dir = join(temp.path, 'devnet');
  const base = await availableBasePort();
  const init = [CLI, 'devnet', 'init', '--dir', dir, '--base-port', String(base), '--validators', '4', '--batch-transfers', '1'];
  await run(process.execPath, init, { timeout: Math.max(1, remainingMs(deadline)), windowsHide: true });
  const manifestPath = join(dir, 'devnet.json');
  const manifest = await readFile(manifestPath, 'utf8');
  await assert.rejects(
    run(process.execPath, init, { timeout: Math.max(1, remainingMs(deadline)), windowsHide: true }),
    { code: 1, stderr: /EEXIST/ },
  );
  assert.equal(await readFile(manifestPath, 'utf8'), manifest);
  await configureDevnetConsensusForTest(dir);
  const { chainId } = JSON.parse(manifest) as { chainId: string };
  for (let i = 0; i < 4; i++) {
    const genesis = parseGenesis(await readFile(join(dir, `node-${i}`, 'genesis.json'), 'utf8'));
    assert.equal(genesis.validators.length, 4);
    assert.equal(genesis.params.batchTransfers, 1);
    assert.equal(hex(chainIdOf(genesis)), chainId);
    checkGenesisSupply(genesis);
  }

  const child = fork(CLI, ['devnet', 'start', '--dir', dir], { execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  let logs = '';
  let exited = false;
  const done = new Promise<number | null>((resolve) => {
    child.once('error', (e) => { logs += e.message; exited = true; resolve(null); });
    child.once('exit', (code) => { exited = true; resolve(code); });
  });
  for (const stream of [child.stdout!, child.stderr!]) {
    stream.on('data', (data: Buffer) => { logs = (logs + data.toString()).slice(-8192); });
  }
  let statuses: Status[] | undefined;
  let shutdownCode: number | null;
  try {
    while (!exited && remainingMs(deadline) > 0) {
      const rows = await Promise.all([1, 11, 21, 31].map((offset) => statusAt(base + offset)));
      const readyRows = rows.filter((row): row is Status => row !== null && BigInt(row.height) >= 1n);
      if (readyRows.length !== rows.length || readyRows.some((row) => row.height !== readyRows[0]!.height)) {
        await sleep(150);
        continue;
      }
      for (const row of readyRows) {
        assert.equal(row.chainIdHex, chainId);
        assert.equal(row.appHashHex, readyRows[0]!.appHashHex);
      }
      statuses = readyRows;
      break;
    }
    assert.ok(statuses, `no stable common commit before devnet deadline; ${remainingMs(deadline)}ms remaining\n${logs}`);
    await checkDevnetWallet(dir, base, deadline);
    await checkDevnetBatch(dir, base, deadline);
    const received = await Promise.all([1, 11, 21, 31].map(async offset => {
      const res = await fetch(`http://127.0.0.1:${base + offset}/metrics`, { signal: AbortSignal.timeout(5_000) });
      assert.ok(res.ok);
      const metrics = await res.json() as { p2p: { byType: Record<string, { in: number }> } };
      return metrics.p2p.byType.COMPACT_PROPOSAL?.in ?? 0;
    }));
    assert.ok(received.reduce((a, b) => a + b, 0) > 0, 'no negotiated compact proposal received');
  } finally {
    // Windows terminates on child.kill('SIGINT'). Use the supported IPC path there.
    if (process.platform !== 'win32' && statuses && !exited) child.kill('SIGINT');
    else if (child.connected) child.send({ type: 'shutdown' }, () => undefined);
    const leash = setTimeout(() => { child.kill('SIGKILL'); }, 30_000);
    try { shutdownCode = await done; } finally { clearTimeout(leash); }
  }
  assert.equal(shutdownCode, 0, logs);
  for (let i = 0; i < 4; i++) {
    await assert.rejects(lstat(join(dir, `node-${i}`, 'privval', 'privval.lock')), { code: 'ENOENT' });
  }
});

test('batch transfers require an explicit init option and a fresh devnet', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'qc-legacy-'));
  const dir = join(temp.path, 'devnet');
  const init = [CLI, 'devnet', 'init', '--dir', dir];
  await assert.rejects(run(process.execPath, [...init, '--batch-transfers', 'true']), { code: 2 });
  await run(process.execPath, init);
  const genesis = parseGenesis(await readFile(join(dir, 'node-0', 'genesis.json'), 'utf8'));
  assert.equal(Object.hasOwn(genesis.params, 'batchTransfers'), false);
  await assert.rejects(run(process.execPath, [...init, '--batch-transfers', '1']), { code: 1, stderr: /EEXIST/ });
});
