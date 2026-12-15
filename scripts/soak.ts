// Network fault soak test. Starts the four-validator devnet with a TCP proxy on every directed
// peer link, then runs a fixed schedule of faults: one isolated validator, a 2|2 split, healing,
// added latency, connection resets and a validator restart. It records heights once a second and
// finally checks that every node reports the same header hash at every height it still holds.
//
// Nodes 0 and 1 are archives. Nodes 2 and 3 prune with a 20-second unbonding window (the same
// rules as the default 21 days), so the restarted node 2 starts from a checkpoint over pruned history.
//
//   node scripts/soak.ts [--minutes 4] [--base-port 27650] [--sign-ms 400] [--report soak.json] [--keep]
//
// Pass criteria: the chain advances in every phase that keeps more than two thirds of voting power
// connected, does not advance more than one height during the 2|2 split, catches up within the
// recovery budget after healing, and never shows two different headers at one height.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { initDevnet } from '../packages/cli/src/devnet.ts';

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1]! : fallback;
};
const MINUTES = Number(option('--minutes', '4'));
const BASE = Number(option('--base-port', '27650'));
const SIGN_MS = Number(option('--sign-ms', '400'));
const REPORT = option('--report', '');
const KEEP = args.includes('--keep');
const N = 4;
const NODE_MAIN = join(import.meta.dirname, '../packages/node/src/main.ts');
assert.ok(MINUTES >= 1 && Number.isInteger(BASE) && SIGN_MS >= 50, 'invalid options');

/** A forwarding link that can drop, delay or reset traffic between two validators. */
class Link {
  mode: 'pass' | 'drop' = 'pass';
  latencyMs = 0;
  readonly #sockets = new Set<Socket>();
  readonly server: Server;
  readonly port: number;
  constructor(port: number, target: number) {
    this.port = port;
    this.server = createServer((inbound) => {
      if (this.mode === 'drop') {
        inbound.destroy();
        return;
      }
      const outbound = createConnection({ host: '127.0.0.1', port: target });
      for (const s of [inbound, outbound]) {
        this.#sockets.add(s);
        s.on('error', () => undefined);
        s.on('close', () => {
          this.#sockets.delete(s);
          inbound.destroy();
          outbound.destroy();
        });
      }
      const pipe = (from: Socket, to: Socket): void => {
        from.on('data', (chunk: Buffer) => {
          // Equal delays keep the byte order, so latency never reorders a stream.
          if (this.latencyMs === 0) to.write(chunk);
          else setTimeout(() => { if (!to.destroyed) to.write(chunk); }, this.latencyMs);
        });
      };
      pipe(inbound, outbound);
      pipe(outbound, inbound);
    });
    this.server.listen(port, '127.0.0.1');
  }
  drop(): void {
    this.mode = 'drop';
    this.reset();
  }
  reset(): void {
    for (const s of this.#sockets) s.destroy();
  }
}

type Sample = { t: number; phase: string; heights: (number | null)[] };
const p2p = (i: number): number => BASE + 10 * i;
const rpc = (i: number): number => BASE + 10 * i + 1;
const linkPort = (from: number, to: number): number => BASE + 1000 + 10 * from + to;

async function status(i: number): Promise<{ height: number; appHashHex: string } | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${rpc(i)}/status`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return null;
    const s = await r.json() as { height: string; appHashHex: string };
    if (!Number.isSafeInteger(Number(s.height)) || Number(s.height) < 0) return null;
    return { height: Number(s.height), appHashHex: s.appHashHex };
  } catch {
    return null;
  }
}

async function headerAt(i: number, h: number): Promise<string | null> {
  const r = await fetch(`http://127.0.0.1:${rpc(i)}/trust-root/${h}`, { signal: AbortSignal.timeout(5000) });
  // Only a pruning node can legitimately lack a height. Never let a reply
  // from another node hide a missing archive or an unavailable RPC.
  if (r.status === 404 && i >= 2) return null;
  assert.equal(r.status, 200, `node ${i}, height ${h}: unexpected HTTP ${r.status}`);
  const root = await r.json() as { height: string; headerHashHex: string };
  assert.equal(root.height, String(h), `node ${i} returned the wrong height`);
  assert.match(root.headerHashHex, /^[0-9a-f]{64}$/, `node ${i}, height ${h}: invalid header hash`);
  return root.headerHashHex;
}

const root = mkdtempSync(join(tmpdir(), 'qc-soak-'));
// initDevnet creates its own directory.
const dir = join(root, 'devnet');
const links: Link[] = [];
const nodes: (ChildProcess | null)[] = Array.from({ length: N }, () => null);
const samples: Sample[] = [];
const failures: string[] = [];
let phase = 'setup';

function start(i: number): void {
  const child = fork(NODE_MAIN, ['--home', join(dir, `node-${i}`)], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  nodes[i] = child;
  child.once('exit', (code, signal) => {
    if (nodes[i] === child) {
      nodes[i] = null;
      failures.push(`${phase}: node ${i} exited unexpectedly (${signal ?? code})`);
    }
  });
}

async function stop(i: number): Promise<void> {
  const child = nodes[i];
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  nodes[i] = null;
  const exited = new Promise<void>((done) => child.once('exit', () => done()));
  const kill = setTimeout(() => child.kill('SIGKILL'), 10_000);
  if (child.connected) child.send({ type: 'shutdown' }, () => undefined);
  await exited;
  clearTimeout(kill);
}

function setLinks(fn: (from: number, to: number) => Partial<Pick<Link, 'mode' | 'latencyMs'>>): void {
  for (let from = 0; from < N; from++) {
    for (let to = 0; to < N; to++) {
      if (from === to) continue;
      const link = links[from * N + to]!;
      const next = fn(from, to);
      if (next.mode === 'drop' && link.mode !== 'drop') link.drop();
      else if (next.mode !== undefined) link.mode = next.mode;
      if (next.latencyMs !== undefined) link.latencyMs = next.latencyMs;
    }
  }
}

async function sampleFor(ms: number, name: string, during?: () => void): Promise<Sample[]> {
  phase = name;
  const out: Sample[] = [];
  const end = Date.now() + ms;
  while (Date.now() < end) {
    during?.();
    const heights = (await Promise.all(Array.from({ length: N }, (_, i) => status(i)))).map((s) => s?.height ?? null);
    const sample = { t: Date.now(), phase: name, heights };
    samples.push(sample);
    out.push(sample);
    await sleep(1000);
  }
  return out;
}

const top = (s: Sample[], which: 'first' | 'last'): number => {
  const pick = which === 'first' ? s[0] : s[s.length - 1];
  const available = pick?.heights.filter((h): h is number => h !== null);
  assert.ok(available?.length, `${pick?.phase ?? phase}: missing ${which} height sample`);
  return Math.max(...available);
};
function expectProgress(name: string, s: Sample[], min = 2): void {
  const advanced = top(s, 'last') - top(s, 'first');
  if (advanced < min) failures.push(`${name}: the chain advanced ${advanced} heights, expected at least ${min}`);
}

async function main(): Promise<void> {
  const unit = (MINUTES * 60_000) / 12;
  console.log(`soak: ${MINUTES} min, phase unit ${Math.round(unit / 1000)} s, devnet ${dir}`);
  await initDevnet(dir, BASE);
  // A short retention window for this run. Every node gets the same genesis, so they share one chain.
  const genesisOf = (i: number) => join(dir, `node-${i}`, 'genesis.json');
  const genesis = JSON.parse(readFileSync(genesisOf(0), 'utf8')) as { params: Record<string, unknown> };
  genesis.params = { ...genesis.params, unbondingMs: '20000', evidenceMaxAgeMs: '20000', trustPeriodMs: '15000' };
  for (let i = 0; i < N; i++) writeFileSync(genesisOf(i), `${JSON.stringify(genesis, null, 2)}\n`);
  const engine = {
    proposeMs: 4 * SIGN_MS, proposeDeltaMs: SIGN_MS / 2, prevoteMs: 2 * SIGN_MS, prevoteDeltaMs: SIGN_MS / 2,
    precommitMs: 2 * SIGN_MS, precommitDeltaMs: SIGN_MS / 2, commitMs: 2 * SIGN_MS, createEmptyBlocks: true, emptyBlockIntervalMs: 60_000,
  };
  for (let i = 0; i < N; i++) {
    const path = join(dir, `node-${i}`, 'config.json');
    const config = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const peers = Array.from({ length: N }, (_, j) => j).filter((j) => j !== i).map((j) => `127.0.0.1:${linkPort(i, j)}`);
    writeFileSync(path, `${JSON.stringify({ ...config, peers, engine, archive: i < 2, snapshotInterval: 5 }, null, 2)}\n`);
  }
  for (let from = 0; from < N; from++) for (let to = 0; to < N; to++) links.push(new Link(linkPort(from, to), p2p(to)));
  for (let i = 0; i < N; i++) start(i);

  // Wait until every node serves status and the chain has a few blocks.
  const ready = Date.now() + 120_000;
  while ((await Promise.all(Array.from({ length: N }, (_, i) => status(i)))).some((s) => s === null || s.height < 2)) {
    if (Date.now() > ready) throw new Error('devnet did not reach height 2 within 120 s');
    await sleep(1000);
  }

  expectProgress('baseline', await sampleFor(unit, 'baseline'));

  setLinks((from, to) => ({ mode: from === 3 || to === 3 ? 'drop' : 'pass' }));
  expectProgress('one validator isolated (3 of 4 connected)', await sampleFor(2 * unit, 'isolate-3'));

  setLinks((from, to) => ({ mode: (from < 2) === (to < 2) ? 'pass' : 'drop' }));
  const split = await sampleFor(2 * unit, 'split-2-2');
  const duringSplit = top(split, 'last') - top(split, 'first');
  if (duringSplit > 1) failures.push(`2|2 split: the chain advanced ${duringSplit} heights without a two-thirds quorum`);

  setLinks(() => ({ mode: 'pass' }));
  const healedAt = Date.now();
  const heal = await sampleFor(2 * unit, 'heal');
  expectProgress('after healing', heal);
  // Recovered: the chain moved past the split height and all four nodes are within one height.
  const splitTop = top(split, 'last');
  const together = heal.find((s) => {
    const hs = s.heights.filter((h): h is number => h !== null);
    return hs.length === N && Math.min(...hs) > splitTop && Math.max(...hs) - Math.min(...hs) <= 1;
  });
  const recoveryMs = together ? together.t - healedAt : null;
  if (recoveryMs === null) failures.push('after healing: the four nodes did not come within one height of each other');

  setLinks(() => ({ latencyMs: 150 }));
  expectProgress('150 ms latency on every link', await sampleFor(unit, 'latency-150ms'));
  setLinks(() => ({ latencyMs: 0 }));

  let tick = 0;
  expectProgress('connection resets', await sampleFor(2 * unit, 'resets', () => {
    // Reset a different link every second; the pattern is fixed, so runs are comparable.
    links[(tick++ * 7) % links.length]!.reset();
  }), 1);

  await stop(2);
  await sampleFor(unit / 2, 'node-2-down');
  start(2);
  expectProgress('validator restart', await sampleFor(1.5 * unit, 'node-2-restarted'));

  // Safety: at every height, every node that still holds it reports the same header. The archives
  // hold all heights; the pruning nodes hold the retention window and everything after a checkpoint.
  const finals = await Promise.all(Array.from({ length: N }, (_, i) => status(i)));
  const common = Math.min(...finals.map((s) => s?.height ?? 0));
  let checked = 0;
  let everywhere = 0;
  for (let h = 1; h <= common; h++) {
    const ids = (await Promise.all(Array.from({ length: N }, (_, i) => headerAt(i, h)))).filter((id): id is string => id !== null);
    if (new Set(ids).size > 1) failures.push(`height ${h}: nodes report different headers ${JSON.stringify(ids)}`);
    checked++;
    if (ids.length === N) everywhere++;
  }
  const pruned = await Promise.all([2, 3].map(async (i) => (await fetch(`http://127.0.0.1:${rpc(i)}/block/1`, { signal: AbortSignal.timeout(5000) })).status));
  if (pruned.some((code) => code !== 404)) failures.push(`the pruning nodes still serve height 1 (status ${pruned.join(', ')})`);
  if (everywhere < 10) failures.push(`only ${everywhere} heights are held by all four nodes`);

  const report = { minutes: MINUTES, signMs: SIGN_MS, commonHeight: common, comparedHeights: checked, heldByAll: everywhere, recoveryMs, failures, samples };
  if (REPORT) writeFileSync(REPORT, JSON.stringify(report, null, 2) + '\n');
  console.log(`soak: common height ${common}, ${checked} heights compared (${everywhere} held by all four), recovery after split ${recoveryMs ?? '-'} ms`);
  for (const p of [...new Set(samples.map((s) => s.phase))]) {
    const s = samples.filter((x) => x.phase === p);
    console.log(`  ${p.padEnd(18)} ${top(s, 'first')} -> ${top(s, 'last')}`);
  }
}

let exitCode = 0;
try {
  await main();
} catch (e) {
  failures.push(`${phase}: ${(e as Error).message}`);
} finally {
  await Promise.all(nodes.map((_, i) => stop(i)));
  for (const l of links) {
    l.reset();
    l.server.close();
  }
  if (!KEEP) rmSync(root, { recursive: true, force: true });
}
if (failures.length > 0) {
  exitCode = 1;
  console.error(`soak FAILED:\n- ${failures.join('\n- ')}`);
} else {
  console.log('soak passed');
}
process.exit(exitCode);
