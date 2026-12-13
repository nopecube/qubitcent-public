import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { headerHash, hex } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { buildLightChain } from '../../core/test/light-chain.ts';
import { BlockStore } from '../src/store/block-store.ts';
import { FinalityTracker } from '../src/trust/finality.ts';
import type { FinalityOptions } from '../src/trust/finality.ts';

const backend = createOpensslBackend();
const a = 'https://source-a.example';
const b = 'https://source-b.example';
const trustPeriodMs = 60_000n;

async function fixture() {
  const { chainId, blocks } = await buildLightChain();
  const store = new BlockStore(null);
  for (const e of blocks.slice(0, 4)) {
    await store.save({
      block: { header: e.header, lastCommit: null, txs: [], evidence: [] },
      commit: e.commit, validators: e.validators, nextValidators: e.nextValidators,
      validatorUpdates: [], events: [], results: [],
    });
  }
  const root = blocks[2]!;
  const now = root.header.timeMs + 400n;
  const rootJson = { height: '3', headerHashHex: hex(headerHash(root.header)), headerTimeMs: root.header.timeMs.toString() };
  const manual = { source: 'First operator', height: rootJson.height, hash: rootJson.headerHashHex };
  const status = { height: '3', chainIdHex: hex(chainId) };
  const calls: string[] = [];
  const fetchJson = async (url: string): Promise<unknown> => {
    calls.push(url);
    return url.endsWith('/status') ? status : rootJson;
  };
  const tracker = (options: Partial<FinalityOptions> = {}): FinalityTracker =>
    new FinalityTracker({ backend, chainId, trustPeriodMs, sources: [a, b], fetchJson, ...options });
  return { store, root, now, status, rootJson, manual, tracker, calls };
}

test('two agreeing sources prove a local commit at their common height', async () => {
  const f = await fixture();
  const tracker = f.tracker({ fetchJson: async (url) => {
    f.calls.push(url);
    if (url === `${a}/status`) return { ...f.status, height: '9' };
    return url.endsWith('/status') ? f.status : f.rootJson;
  } });
  const result = await tracker.refresh(f.store, f.now);
  assert.deepEqual(result, {
    state: 'final', reason: '', trustRoot: { height: '3', hash: f.rootJson.headerHashHex, sources: [a, b], ageMs: '400' },
  });
  assert.deepEqual(f.calls, [`${a}/status`, `${b}/status`, `${a}/trust-root/3`, `${b}/trust-root/3`]);
  result.trustRoot!.sources.length = 0;
  assert.deepEqual(tracker.current().trustRoot?.sources, [a, b]);
  assert.equal(tracker.current(f.now + 500n).trustRoot?.ageMs, '900');
  assert.deepEqual(tracker.current(f.now + trustPeriodMs), { state: 'unverified', reason: 'TOO_OLD' });
});

test('two current sources can confirm above a lagging third while disagreement at either height remains visible', async () => {
  const f = await fixture();
  const lagging = 'https://lagging.example';
  const header = (await f.store.load(1n))!.block.header;
  const oldRoot = { height: '1', headerHashHex: hex(headerHash(header)), headerTimeMs: header.timeMs.toString() };
  let disagree = '';
  let unavailable = false;
  let incorrectHistory = false;
  const tracker = f.tracker({ sources: [a, lagging, b], trustPeriodMs: f.now - f.root.header.timeMs,
    fetchJson: async (url) => {
      const { origin, pathname } = new URL(url);
      if (pathname === '/status') return { ...f.status, height: origin === lagging ? '1' : '3' };
      if (unavailable && origin === b && pathname === '/trust-root/3') throw new Error('temporarily unavailable');
      const result = pathname === '/trust-root/1' ? oldRoot : f.rootJson;
      if (url === disagree || (incorrectHistory && pathname === '/trust-root/1')) return { ...result, headerHashHex: 'aa'.repeat(32) };
      return result;
    },
  });
  assert.ok(header.timeMs < f.root.header.timeMs);
  const latest = await tracker.refresh(f.store, f.now);
  assert.equal(latest.trustRoot?.height, '3');
  assert.deepEqual(latest.trustRoot?.sources, [a, b]);
  for (disagree of [lagging + '/trust-root/1', b + '/trust-root/3']) {
    assert.equal((await tracker.refresh(f.store, f.now)).reason, 'SOURCES_DISAGREE');
  }
  disagree = '';
  incorrectHistory = true;
  assert.equal((await tracker.refresh(f.store, f.now)).reason, 'SOURCE_INVALID');
  incorrectHistory = false;
  unavailable = true;
  assert.equal((await tracker.refresh(f.store, f.now)).reason, 'TOO_OLD');
  // If still fresh, the lower height remains available after a failed higher observation.
  assert.equal((await tracker.refresh(f.store, header.timeMs)).trustRoot?.height, '1');
});

test('absent, duplicate and different-chain sources cannot establish quorum', async () => {
  const f = await fixture();
  const options = { sources: ['https://SOURCE-a.example:443/', `${a}/rpc`, 'https://source-a.example./'] };
  assert.equal((await f.tracker({ sources: [] }).refresh(f.store, f.now)).reason, 'NO_TRUST_ROOT');
  assert.equal((await f.tracker(options).refresh(f.store, f.now)).reason, 'NOT_ENOUGH_SOURCES');
  assert.deepEqual(f.calls, [`${a}/status`, `${a}/trust-root/3`]);
  assert.equal((await f.tracker({ fetchJson: async (url) => {
    if (url === `${b}/status`) return { ...f.status, chainIdHex: '00'.repeat(48) };
    return url.endsWith('/status') ? f.status : f.rootJson;
  } }).refresh(f.store, f.now)).reason, 'NOT_ENOUGH_SOURCES');
});

test('loopback spellings of one endpoint give a single observation while distinct ports remain usable', async () => {
  const f = await fixture();
  const origin = 'http://127.0.0.1:8800';
  const aliases = [origin, 'http://LOCALHOST.:8800/rpc', 'http://[::1]:8800', 'http://[::ffff:127.0.0.1]:8800'];
  assert.equal((await f.tracker({ sources: aliases }).refresh(f.store, f.now)).reason, 'NOT_ENOUGH_SOURCES');
  assert.deepEqual(f.calls, [`${origin}/status`, `${origin}/trust-root/3`]);
  assert.equal((await f.tracker({ sources: [...aliases, 'http://localhost:8801'] }).refresh(f.store, f.now)).state, 'final');
});

test('manual observations are checked against locally stored headers and distinct identities', async () => {
  const f = await fixture();
  const manual = f.manual;
  const other = { ...manual, source: 'Second operator' };
  assert.equal((await f.tracker({ sources: [], manual: [manual, other] }).refresh(f.store, f.now)).state, 'final');
  assert.equal((await f.tracker({ sources: [], manual: [manual, { ...manual, source: '  FIRST OPERATOR  ' }] }).refresh(f.store, f.now)).reason, 'NOT_ENOUGH_SOURCES');
  assert.equal((await f.tracker({ sources: [a], manual: [{ ...manual, source: `${a}/rpc` }] }).refresh(f.store, f.now)).reason, 'NOT_ENOUGH_SOURCES');
  assert.equal((await f.tracker({ sources: [a], manual: [other] }).refresh(f.store, f.now)).state, 'final');
  assert.equal((await f.tracker({
    manual: [{ ...manual, height: '2', hash: 'aa'.repeat(32) }],
  }).refresh(f.store, f.now)).reason, 'SOURCE_INVALID');
  assert.equal((await f.tracker({
    sources: [], manual: [{ ...manual, height: '6' }, { ...other, height: '6' }],
  }).refresh(f.store, f.now)).reason, 'NOT_SYNCED');
});

test('disagreement, invalid local agreement, stale and future observations stay unverified', async () => {
  const f = await fixture();
  const alternate = { ...f.rootJson, headerHashHex: 'aa'.repeat(32) };
  const fakes = (distinct: boolean) => async (url: string): Promise<unknown> => {
    if (url.endsWith('/status')) return f.status;
    return distinct && url.startsWith(a) ? f.rootJson : alternate;
  };
  assert.equal((await f.tracker({ fetchJson: fakes(true) }).refresh(f.store, f.now)).reason, 'SOURCES_DISAGREE');
  assert.equal((await f.tracker({ fetchJson: fakes(false) }).refresh(f.store, f.now)).reason, 'SOURCE_INVALID');
  assert.equal((await f.tracker().refresh(f.store, f.now + trustPeriodMs)).reason, 'TOO_OLD');
  assert.equal((await f.tracker().refresh(f.store, f.now - 20_000n)).reason, 'CLOCK_DRIFT');
  const local = (await f.store.load(3n))!;
  local.commit.signatures.length = 0;
  assert.equal((await f.tracker().refresh(f.store, f.now)).reason, 'LOCAL_INVALID');
});

test('a halt stays visible when an outstanding refresh finishes', async () => {
  const f = await fixture();
  let resolve!: (value: unknown) => void;
  const waiting = new Promise<unknown>((r) => { resolve = r; });
  const tracker = f.tracker({ fetchJson: async (url) => url.endsWith('/status') ? f.status : waiting });
  const refresh = tracker.refresh(f.store, f.now);
  tracker.halt('CONFLICTING_COMMITS');
  resolve(f.rootJson);
  assert.deepEqual(await refresh, { state: 'halted', reason: 'CONFLICTING_COMMITS' });
  assert.deepEqual(await tracker.refresh(f.store, f.now), tracker.current());
});

async function serve(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

test('default fetch accepts local RPC and bounds response size, redirects and response time', async () => {
  const f = await fixture();
  let mode: 'valid' | 'large' | 'redirect' | 'slow' = 'valid';
  let redirected = false;
  const rpc = await serve((req, res) => {
    if (req.url === '/redirected') redirected = true;
    if (req.url === '/status') {
      res.end(JSON.stringify(f.status));
    } else if (mode === 'large') {
      res.write(' '.repeat(20 * 1024));
      res.end(' '.repeat(20 * 1024));
    } else if (mode === 'redirect') {
      res.writeHead(302, { location: '/redirected' }).end();
    } else if (mode === 'slow') {
      res.write('{');
    } else {
      res.end(JSON.stringify(f.rootJson));
    }
  });
  try {
    const tracker = f.tracker({ sources: [rpc.base], manual: [f.manual], fetchJson: undefined });
    assert.equal((await tracker.refresh(f.store, f.now)).state, 'final');
    mode = 'large';
    assert.equal((await tracker.refresh(f.store, f.now)).reason, 'NOT_ENOUGH_SOURCES');
    mode = 'redirect';
    assert.equal((await tracker.refresh(f.store, f.now)).reason, 'NOT_ENOUGH_SOURCES');
    assert.equal(redirected, false);
    mode = 'slow';
    assert.equal((await tracker.refresh(f.store, f.now)).reason, 'NOT_ENOUGH_SOURCES');
  } finally {
    await rpc.close();
  }
});
