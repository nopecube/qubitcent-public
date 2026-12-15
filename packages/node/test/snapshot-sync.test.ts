// Error paths of state-sync bootstrap against scripted RPC servers. Each case checks that a
// malformed, slow, oversized or disagreeing source either falls back to the next source
// (SnapshotSyncUnavailableError) or stops startup outright, never activating unchecked data.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { hex } from '@qubitcent/core';
import {
  activeSnapshotPaths, beginSnapshotSync, SnapshotSyncUnavailableError, snapshotGeneration,
} from '../src/trust/snapshot-sync.ts';

const CHAIN = new Uint8Array(48).fill(7);
const DAY = 86_400_000n;
const HEADER_ID = 'bb'.repeat(32);
// Honest witnesses report the same header time.
const T0 = String(Date.now());

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
type Routes = Record<string, Handler>;

const json = (body: unknown, status = 200): Handler => (_req, res) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
};
const snapshot = (height = '5', appHash = 'aa'.repeat(48)) => json({ height, appHash, state: '{}' });
const status = (height = '10', chainIdHex = hex(CHAIN)) => json({ chainIdHex, height });
const root = (height = '6', headerHashHex = HEADER_ID, headerTimeMs = T0) => json({ height, headerHashHex, headerTimeMs });
const healthy = (over: Routes = {}): Routes => ({ snapshot: snapshot(), status: status(), root: root(), ...over });

const servers: Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

/** A loopback RPC whose handlers can be swapped between cases. */
async function rpc(routes: Routes): Promise<{ url: string; routes: Routes; hits: string[] }> {
  const state = { routes, hits: [] as string[] };
  const server = createServer((req, res) => {
    const path = req.url ?? '/';
    state.hits.push(path);
    const key = path.startsWith('/snapshot/latest') ? 'snapshot' : path === '/status' ? 'status'
      : path.startsWith('/trust-root/') ? 'root' : path.startsWith('/block/') ? 'block' : path.startsWith('/commit/') ? 'commit' : '';
    const handler = state.routes[key];
    if (handler === undefined) json({ code: 'NOT_FOUND' }, 404)(req, res);
    else handler(req, res);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, get routes() { return state.routes; }, set routes(r) { state.routes = r; }, hits: state.hits } as never;
}

/** A loopback port that refuses connections. */
async function closedPort(): Promise<string> {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

test('snapshot sync: two agreeing witnesses authenticate the successor of the snapshot', async () => {
  const [a, b] = [await rpc(healthy()), await rpc(healthy())];
  const sync = await beginSnapshotSync([a.url, b.url], CHAIN, DAY, 4);
  assert.equal(sync.snapshot.height, 5n);
  assert.equal(sync.successor.height, 6n);
  assert.equal(hex(sync.successor.id), HEADER_ID);
  sync.checkDeadline();
  // Replay is bounded to the authenticated prefix before any request is made.
  for (const h of [0n, 7n]) {
    await assert.rejects(sync.loadBlock(h), RangeError);
    await assert.rejects(sync.loadCommit(h), RangeError);
  }
  assert.ok(a.hits.some((h) => h.startsWith('/snapshot/latest?maxHeight=511&maxReplayBytes=')));
});

test('snapshot sync: block and commit payloads must be canonical encodings', async () => {
  const [a, b] = [await rpc(healthy()), await rpc(healthy())];
  const sync = await beginSnapshotSync([a.url, b.url], CHAIN, DAY, 4);
  for (const [field, value, message] of [
    ['blockBase64', 'AB==', /non-canonical snapshot RPC base64/],
    ['blockBase64', '!!!!', /invalid snapshot RPC base64/],
    ['blockBase64', 'AAA', /invalid snapshot RPC base64/],
    ['blockHex', 'zz', /invalid snapshot RPC hex/],
    ['blockHex', 'abc', /invalid snapshot RPC hex/],
  ] as const) {
    a.routes = healthy({ block: json({ [field]: value }) });
    b.routes = a.routes;
    await assert.rejects(sync.loadBlock(1n), message, `${field}=${value}`);
  }
  a.routes = healthy({ commit: json({ commitBase64: 'AB==' }) });
  b.routes = a.routes;
  await assert.rejects(sync.loadCommit(1n), /non-canonical/);
});

test('snapshot sync: a malformed snapshot stops startup instead of falling back', async () => {
  const [a, b] = [await rpc(healthy({ snapshot: snapshot('5', 'aa'.repeat(47)) })), await rpc(healthy())];
  await assert.rejects(beginSnapshotSync([a.url, b.url], CHAIN, DAY, 4), /invalid snapshot RPC hex/);
  a.routes = healthy({ snapshot: snapshot('0') });
  await assert.rejects(beginSnapshotSync([a.url, b.url], CHAIN, DAY, 4), /must be positive/);
  a.routes = healthy({ snapshot: json({ height: '5', appHash: 'aa'.repeat(48), state: {} }) });
  await assert.rejects(beginSnapshotSync([a.url, b.url], CHAIN, DAY, 4), /serialized JSON/);
  a.routes = healthy({ snapshot: (_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('[1,2]'); } });
  await assert.rejects(beginSnapshotSync([a.url, b.url], CHAIN, DAY, 4), /JSON object/);
});

test('snapshot sync: unavailable sources fall through to the next one', async () => {
  const refused = await closedPort();
  const failing = await rpc(healthy({ snapshot: json({ code: 'BUSY' }, 503) }));
  const oversized = await rpc(healthy({
    snapshot: (_q, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(17 * 1024 * 1024) });
      res.write('{');
    },
  }));
  const truncated = await rpc(healthy({
    snapshot: (_q, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"height":"5",');
      setTimeout(() => res.socket?.destroy(), 20);
    },
  }));
  // Without Content-Length the limit is enforced on the streamed bytes.
  const streamed = await rpc(healthy({
    snapshot: (_q, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(1024 * 1024, 0x20);
      let sent = 0;
      const pump = (): void => {
        while (sent < 17 && res.write(chunk)) sent++;
        if (sent < 17) res.once('drain', () => { sent++; pump(); });
        else res.end();
      };
      pump();
    },
  }));
  const good = [await rpc(healthy()), await rpc(healthy())];
  const sync = await beginSnapshotSync([refused, failing.url, oversized.url, truncated.url, streamed.url, good[0]!.url], CHAIN, DAY, 4);
  assert.equal(sync.snapshot.height, 5n);
  for (const source of [failing, oversized, truncated, streamed]) assert.ok(source.hits.some((h) => h.startsWith('/snapshot/latest')));
  // Witnesses that fail are skipped; the two good ones still agree.
  assert.equal(hex(sync.successor.id), HEADER_ID);

  failing.routes = healthy({ snapshot: json({ code: 'BUSY' }, 503) });
  await assert.rejects(beginSnapshotSync([refused, failing.url], CHAIN, DAY, 4),
    (e: unknown) => e instanceof SnapshotSyncUnavailableError && /no configured RPC supplies a snapshot/.test(e.message));
});

test('snapshot sync: an unconfirmed, conflicting or stale successor is refused', async () => {
  const [a, b] = [await rpc(healthy()), await rpc(healthy())];
  const sources = [a.url, b.url];
  const unavailable = (pattern: RegExp) => (e: unknown) => e instanceof SnapshotSyncUnavailableError && pattern.test(e.message);

  b.routes = healthy({ status: json({ code: 'BUSY' }, 500) });
  await assert.rejects(beginSnapshotSync(sources, CHAIN, DAY, 4), unavailable(/lacks two independent RPC confirmations/));
  b.routes = healthy({ root: (_q, res) => res.socket?.destroy() });
  await assert.rejects(beginSnapshotSync(sources, CHAIN, DAY, 4), unavailable(/lacks two independent/));
  b.routes = healthy({ status: status('10', '00'.repeat(48)) });
  await assert.rejects(beginSnapshotSync(sources, CHAIN, DAY, 4), unavailable(/lacks two independent/), 'a different chain is not a witness');
  b.routes = healthy({ status: status('5') });
  await assert.rejects(beginSnapshotSync(sources, CHAIN, DAY, 4), unavailable(/lacks two independent/), 'a lagging node is not a witness');

  // A reachable witness that answers with malformed data stops startup rather than being skipped.
  b.routes = healthy({ status: json([1, 2]) });
  await assert.rejects(beginSnapshotSync(sources, CHAIN, DAY, 4), (e: unknown) => e instanceof TypeError && /JSON object/.test(e.message));
  b.routes = healthy({ root: json(['x']) });
  await assert.rejects(beginSnapshotSync(sources, CHAIN, DAY, 4), (e: unknown) => e instanceof TypeError && /JSON object/.test(e.message));

  b.routes = healthy({ root: root('6', 'cc'.repeat(32)) });
  await assert.rejects(beginSnapshotSync(sources, CHAIN, DAY, 4), /witnesses disagree/);
  b.routes = healthy({ root: root('7') });
  await assert.rejects(beginSnapshotSync(sources, CHAIN, DAY, 4), /different height/);

  const old = String(BigInt(Date.now()) - 2n * DAY);
  a.routes = healthy({ root: root('6', HEADER_ID, old) });
  b.routes = a.routes;
  await assert.rejects(beginSnapshotSync(sources, CHAIN, DAY, 4), unavailable(/outside the trust period/));
  const future = String(BigInt(Date.now()) + 60_000n);
  a.routes = healthy({ root: root('6', HEADER_ID, future) });
  b.routes = a.routes;
  await assert.rejects(beginSnapshotSync(sources, CHAIN, DAY, 4), unavailable(/clock drift/));
});

test('snapshot sync: the successor can expire while history is replayed', async () => {
  const issued = String(BigInt(Date.now()) - 150n);
  const [a, b] = [await rpc(healthy({ root: root('6', HEADER_ID, issued) })), await rpc(healthy({ root: root('6', HEADER_ID, issued) }))];
  const sync = await beginSnapshotSync([a.url, b.url], CHAIN, 400n, 4);
  await sleep(300);
  assert.throws(() => sync.checkDeadline(), (e: unknown) => e instanceof SnapshotSyncUnavailableError && /expired during startup/.test(e.message));
});

test('snapshot sync: sources must be two to eight distinct origins', async () => {
  const a = await rpc(healthy());
  await assert.rejects(beginSnapshotSync([a.url, a.url + '/'], CHAIN, DAY, 4), /two to eight distinct RPC origins/);
  const many = Array.from({ length: 9 }, (_, i) => `http://127.0.0.${i + 1}:1`);
  await assert.rejects(beginSnapshotSync(many, CHAIN, DAY, 4), /two to eight/);
});

test('snapshot activation: only a published generation for this chain becomes visible', async (t) => {
  // Generations resolve the real path (macOS maps /var to /private/var).
  const data = await realpath(await mkdtemp(join(tmpdir(), 'qc-snapshot-activation-')));
  t.after(() => rm(data, { recursive: true, force: true }));
  assert.equal(await activeSnapshotPaths(data, CHAIN), null, 'no marker means no activated snapshot');

  const discarded = await snapshotGeneration(data, CHAIN);
  await discarded.discard();
  assert.equal(await activeSnapshotPaths(data, CHAIN), null);

  const generation = await snapshotGeneration(data, CHAIN);
  await mkdir(generation.paths.blocks);
  await mkdir(generation.paths.state);
  await generation.publish();
  await generation.discard(); // a published generation is never removed
  assert.deepEqual(await activeSnapshotPaths(data, CHAIN), generation.paths);
  await assert.rejects(activeSnapshotPaths(data, new Uint8Array(48).fill(8)), /wrong-chain/);

  const second = await snapshotGeneration(data, CHAIN);
  await assert.rejects(second.publish(), { code: 'EEXIST' }, 'the marker is never replaced');
  await second.discard();

  // A marker that names a symlinked generation is refused.
  const marker = JSON.parse(await readFile(join(data, 'active-snapshot.json'), 'utf8')) as { generation: string };
  const alias = 'snapshot-sync-' + 'f'.repeat(32);
  await symlink(join(data, marker.generation), join(data, alias));
  await writeFile(join(data, 'active-snapshot.json'), JSON.stringify({ ...marker, generation: alias }));
  await assert.rejects(activeSnapshotPaths(data, CHAIN), /invalid snapshot generation directory/);
  await writeFile(join(data, 'active-snapshot.json'), JSON.stringify({ ...marker, generation: '../outside' }));
  await assert.rejects(activeSnapshotPaths(data, CHAIN), /invalid or wrong-chain/);
});
