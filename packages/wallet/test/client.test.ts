import test from 'node:test';
import assert from 'node:assert/strict';
import { NodeClient } from '../src/client.ts';

test('NodeClient retains a configured RPC base path and uses safe detached fetch options', async () => {
  let target = ''; let options: RequestInit | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    target = String(input); options = init;
    return new Response(JSON.stringify({ chainIdHex: 'ab'.repeat(48), height: '4', step: 'NEW_HEIGHT' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client = new NodeClient('https://rpc.example.test/gateway/', fetchImpl);
  const status = await client.status();
  assert.equal(target, 'https://rpc.example.test/gateway/status');
  assert.equal(status.height, '4');
  assert.equal(options?.credentials, 'omit');
  assert.equal(options?.redirect, 'error');
  assert.ok(options?.signal instanceof AbortSignal);
});

test('NodeClient submit uses the retained path prefix and bounded no-redirect POST settings', async () => {
  let target = ''; let options: RequestInit | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    target = String(input); options = init;
    return new Response(JSON.stringify({ code: 'OK', txIdHex: 'ab'.repeat(48) }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client = new NodeClient('http://127.0.0.1:26657/proxy', fetchImpl);
  const result = await client.submit(new Uint8Array([1, 2, 3]));
  assert.equal(target, 'http://127.0.0.1:26657/proxy/tx');
  assert.equal(options?.method, 'POST');
  assert.equal((options?.headers as Record<string, string> | undefined)?.['content-type'], 'application/octet-stream');
  assert.equal(options?.credentials, 'omit');
  assert.equal(options?.redirect, 'error');
  assert.ok(options?.signal instanceof AbortSignal);
  assert.equal(result.txIdHex, 'ab'.repeat(48));
});

test('NodeClient sends the account proof flag as a query and rejects insecure remote RPCs', async () => {
  let target = '';
  const client = new NodeClient('https://proof.example/gateway', async (input, options) => {
    target = String(input);
    assert.equal(options?.cache, 'no-store');
    assert.equal(options?.referrerPolicy, 'no-referrer');
    return new Response('{}');
  });
  await client.account('tqc1abc', true);
  assert.equal(target, 'https://proof.example/gateway/account/tqc1abc?prove=1');
  await client.account('tqc1abc');
  assert.equal(target, 'https://proof.example/gateway/account/tqc1abc');
  assert.throws(() => new NodeClient('http://node.example/'), /HTTPS/);
});
