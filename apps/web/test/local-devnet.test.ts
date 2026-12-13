import assert from 'node:assert/strict';
import test from 'node:test';
import { chainIdOf, DEFAULT_PARAMS, hex, paramsToJson, type Genesis } from '@qubitcent/core';
import { discoverLocalNetwork, isLocalPage } from '../src/lib/local-devnet.ts';
import { checkSettings } from '../src/lib/wallet-session.ts';

const origin = 'http://127.0.0.1:5173';
const rpc = 'http://127.0.0.1:26657';
const witness = 'http://127.0.0.1:26667';
const rootHashHex = 'ab'.repeat(32);

function pair(patch: Partial<Genesis> = {}) {
  const genesis: Genesis = {
    chainName: 'qubitcent-local-devnet', networkProfile: 'devnet', addressHrp: 'tqc',
    params: paramsToJson(DEFAULT_PARAMS), genesisTimeMs: Date.now() - 1000,
    genesisSupply: '0', reserve: '0', accounts: [], validators: [], ...patch,
  };
  const chainIdHex = hex(chainIdOf(genesis));
  const responses = new Map<string, Response>();
  for (const base of [rpc, witness]) {
    responses.set(base + '/status', Response.json({
      chainName: genesis.chainName, chainIdHex, height: base === rpc ? '8' : '7', step: 'NEW_HEIGHT',
    }));
    responses.set(base + '/genesis', Response.json(genesis));
    responses.set(base + '/trust-root/1', Response.json({
      height: '1', headerHashHex: rootHashHex, headerTimeMs: String(genesis.genesisTimeMs),
    }));
  }
  const seen: string[] = [];
  const fetchRpc: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push(url);
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(init?.body, undefined);
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    assert.ok(init?.signal);
    const response = responses.get(url);
    assert.ok(response, 'unexpected URL ' + url);
    return response;
  };
  return { responses, seen, fetchRpc, genesis, chainIdHex };
}

test('only exact loopback page origins can request local suggestions', async () => {
  for (const value of [origin, 'https://localhost', 'http://[::1]:8090']) assert.ok(isLocalPage(value));
  for (const value of ['null', 'file://', 'https://qubitcent.org', 'http://localhost.example', 'http://127.0.0.1.example',
    'http://localhost@other.example', 'http://user@localhost', 'http://localhost:99999', origin + '/wallet',
    origin + '?x', origin + '#x', 'blob:http://localhost/id', 'http://192.168.1.1', 'http://127.1']) {
    const local = pair();
    assert.equal(isLocalPage(value), false);
    await assert.rejects(discoverLocalNetwork(local.fetchRpc, value), /loopback/);
    assert.deepEqual(local.seen, []);
  }
});

test('two fixed local nodes can suggest a form without starting a session or requesting keys', async () => {
  const local = pair();
  const network = await discoverLocalNetwork(local.fetchRpc, origin);
  assert.deepEqual(network, { rpc, witness, name: local.genesis.chainName, chainIdHex: local.chainIdHex,
    rootHeight: '1', rootHashHex, hrp: 'tqc' });
  checkSettings(network);
  assert.deepEqual(local.seen.sort(), [...local.responses.keys()].sort());
});

test('matching RPCs still cannot propose a non-devnet, wrong prefix, inconsistent supply or stale root', async () => {
  const alternatives: Partial<Genesis>[] = [
    { networkProfile: 'testnet' }, { networkProfile: 'mainnet', addressHrp: 'qc' }, { addressHrp: 'qc' },
    { reserve: '1' }, { genesisTimeMs: Date.now() - Number(DEFAULT_PARAMS.trustPeriodMs) - 1000 },
    { genesisTimeMs: Date.now() + 60_000 },
  ];
  for (const patch of alternatives) await assert.rejects(discoverLocalNetwork(pair(patch).fetchRpc, origin));
});

test('a missing, disagreeing or malformed source stops discovery without fallback', async () => {
  for (const base of [rpc, witness]) {
    for (const path of ['/status', '/genesis', '/trust-root/1']) {
      const local = pair();
      local.responses.set(base + path, new Response(null, { status: 404 }));
      await assert.rejects(discoverLocalNetwork(local.fetchRpc, origin));
      assert.equal(local.seen.filter(u => u === base + path).length, 1);
      assert.ok(local.seen.every(u => local.responses.has(u)));
    }
    for (const [path, patch] of [
      ['/status', { chainIdHex: 'ff'.repeat(48) }], ['/status', { chainName: 'wrong' }],
      ['/status', { height: '0' }], ['/status', { rpcMode: 'observer' }], ['/status', { step: 'HALTED' }],
      ['/genesis', { genesisTimeMs: 1 }], ['/trust-root/1', { height: '2' }],
      ['/trust-root/1', { headerHashHex: 'cd'.repeat(32) }], ['/trust-root/1', { headerHashHex: 'bad' }],
      ['/trust-root/1', { headerTimeMs: '0' }],
    ] as const) {
      const local = pair();
      const url = base + path;
      local.responses.set(url, Response.json({ ...await local.responses.get(url)!.json(), ...patch }));
      await assert.rejects(discoverLocalNetwork(local.fetchRpc, origin));
    }
  }
});

test('discovery rejects duplicate genesis fields and oversized checkpoint streams', async () => {
  const local = pair();
  const text = JSON.stringify(local.genesis);
  local.responses.set(witness + '/genesis', new Response('{"networkProfile":"testnet",' + text.slice(1)));
  await assert.rejects(discoverLocalNetwork(local.fetchRpc, origin), /duplicate/);
  const second = pair();
  const root = witness + '/trust-root/1';
  second.responses.set(root, new Response(' '.repeat(4096) + await second.responses.get(root)!.text()));
  await assert.rejects(discoverLocalNetwork(second.fetchRpc, origin), /large/);
});
