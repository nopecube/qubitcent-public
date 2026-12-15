import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect as connectTcp } from 'node:net';
import type { Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { promisify } from 'node:util';
import { MAX_PENDING_PER_SOURCE, sourceKey, TcpTransport } from '../src/p2p/tcp.ts';
import type { TcpTlsCredentials } from '../src/p2p/tcp.ts';

const chainId = new Uint8Array(48);
const run = promisify(execFile);
const programFiles = process.env.ProgramFiles ?? 'C:/Program Files';
const openssl = [
  ...(process.platform === 'win32' ? [join(programFiles, 'OpenSSL/bin/openssl.exe')] : []),
  'openssl',
  ...(process.platform === 'win32' ? [join(programFiles, 'Git/usr/bin/openssl.exe'), join(programFiles, 'Git/mingw64/bin/openssl.exe')] : []),
].find((file) => spawnSync(file, ['version'], { stdio: 'ignore', timeout: 10_000, windowsHide: true }).status === 0);
if (process.env.GITHUB_ACTIONS === 'true' && !openssl) {
  throw new Error('The hosted TLS tests require the OpenSSL executable for ephemeral certificates');
}
const withOpenSsl = { skip: openssl === undefined ? 'OpenSSL CLI needed for ephemeral test certificates' : false, timeout: 20_000 };

async function testCa(t: TestContext): Promise<(id: string, ip?: string) => Promise<TcpTlsCredentials>> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-peer-tls-'));
  t.after(async () => {
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  });
  const cmd = async (args: string[]): Promise<void> => {
    await run(openssl!, args, { cwd: dir, windowsHide: true, timeout: 5000 });
  };
  const keyArgs = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  await cmd([
    'req', '-x509', ...keyArgs, '-keyout', 'ca.key', '-out', 'ca.pem', '-subj', '/CN=Qubitcent Test CA', '-days', '2',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  const ca = await readFile(join(dir, 'ca.pem'));
  let serial = 1;
  return async (id, ip = '127.0.0.1') => {
    await cmd(['req', '-new', ...keyArgs, '-keyout', `${id}.key`, '-out', `${id}.csr`, '-subj', `/CN=${id}`]);
    await writeFile(join(dir, 'extensions'), [
      'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=serverAuth,clientAuth', `subjectAltName=IP:${ip}`, '',
    ].join('\n'));
    await cmd([
      'x509', '-req', '-in', `${id}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', String(serial++),
      '-out', `${id}.pem`, '-days', '2', '-extfile', 'extensions',
    ]);
    return { ca, key: await readFile(join(dir, `${id}.key`)), cert: await readFile(join(dir, `${id}.pem`)) };
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error('timed out waiting for the TLS transport');
    await sleep(20);
  }
}

test('plain TCP requires literal loopback for listening and dialing', async () => {
  const options = { id: 'local-node', port: 0, peers: [], chainId };
  await assert.rejects(TcpTransport.listen({ ...options, host: '0.0.0.0' }), /literal loopback/);
  await assert.rejects(TcpTransport.listen({ ...options, peers: ['peer.example:26656'] }), /literal loopback/);
});

test('mutual TLS connects CA-certified peers and delivers frames by node id', withOpenSsl, async (t) => {
  const leaf = await testCa(t);
  const a = await TcpTransport.listen({ id: 'alpha', port: 0, peers: [], chainId, tls: await leaf('alpha') });
  t.after(() => a.close());
  const b = await TcpTransport.listen({ id: 'beta', port: 0, peers: [`127.0.0.1:${a.port()}`], chainId, tls: await leaf('beta') });
  t.after(() => b.close());
  await waitFor(() => a.peers().length === 1 && b.peers().length === 1);
  assert.deepEqual(a.peers(), ['beta']);
  assert.deepEqual(b.peers(), ['alpha']);

  const received: [string, string][] = [];
  a.onMessage((peer, message) => received.push([peer, message.t]));
  b.send('alpha', { t: 'STATUS', height: 1n, round: 0, step: 0 });
  await waitFor(() => received.length === 1);
  assert.deepEqual(received, [['beta', 'STATUS']]);
});

test('mutual TLS validates the local node id and the dial endpoint certificate', withOpenSsl, async (t) => {
  const leaf = await testCa(t);
  const edge = await leaf('edge', '127.0.0.2');
  await assert.rejects(TcpTransport.listen({ id: 'other', port: 0, peers: [], chainId, tls: edge }), /common name/);
  const server = await TcpTransport.listen({ id: 'edge', port: 0, peers: [], chainId, tls: edge });
  t.after(() => server.close());
  const logs: string[] = [];
  const client = await TcpTransport.listen({
    id: 'client', port: 0, peers: [`127.0.0.1:${server.port()}`], chainId, tls: await leaf('client'),
    log: (_level, message) => logs.push(message),
  });
  t.after(() => client.close());
  await waitFor(() => logs.some((message) => message.includes("not in the cert's list")));
  assert.deepEqual(client.peers(), []);
  assert.deepEqual(server.peers(), []);
});

test('mutual TLS requires the connecting peer to present a certificate from the peer CA', withOpenSsl, async (t) => {
  const leaf = await testCa(t);
  const tls = await leaf('alpha');
  const server = await TcpTransport.listen({ id: 'alpha', port: 0, peers: [], chainId, tls });
  t.after(() => server.close());
  const otherCa = await testCa(t);
  const foreign = await otherCa('foreign');
  for (const credentials of [{}, { cert: foreign.cert, key: foreign.key }]) {
    const client = connectTls({ ...credentials, host: '127.0.0.1', port: server.port(), ca: tls.ca, rejectUnauthorized: true });
    t.after(() => { client.destroy(); });
    let closed = false;
    let received = 0;
    client.on('error', () => undefined);
    client.on('data', (chunk: Buffer) => { received += chunk.length; });
    client.on('close', () => { closed = true; });
    await waitFor(() => closed);
    assert.equal(received, 0);
    assert.deepEqual(server.peers(), []);
  }
});

test('inbound sources are grouped by IPv4 address or IPv6 /64, and loopback is exempt', () => {
  for (const loopback of ['127.0.0.1', '127.9.9.9', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', undefined]) {
    assert.equal(sourceKey(loopback), null, String(loopback));
  }
  assert.equal(sourceKey('203.0.113.9'), '203.0.113.9');
  assert.equal(sourceKey('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(sourceKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(sourceKey('2001:0db8:0000:0000:ffff::7'), '2001:db8:0:0::/64', 'one /64 is one source');
  assert.notEqual(sourceKey('2001:db8:0:1::1'), sourceKey('2001:db8:0:2::1'));
  assert.equal(sourceKey('fe80::1%en0'), 'fe80:0:0:0::/64');
});

// A second, non-loopback address of this machine makes the connections count against a real source.
const lan = Object.values(networkInterfaces()).flat().find((i) => i?.family === 'IPv4' && !i.internal)?.address;

test('one source cannot hold more than its share of pending TLS handshakes', {
  ...withOpenSsl, skip: withOpenSsl.skip || (lan === undefined ? 'no non-loopback IPv4 address' : false),
}, async (t) => {
  const leaf = await testCa(t);
  const server = await TcpTransport.listen({ id: 'alpha', host: '0.0.0.0', port: 0, peers: [], chainId, tls: await leaf('alpha') });
  t.after(() => server.close());
  const sockets: Socket[] = [];
  t.after(() => { for (const s of sockets) s.destroy(); });
  const open = async (): Promise<{ socket: Socket; closed: () => boolean }> => {
    const socket = connectTcp(server.port(), lan!);
    sockets.push(socket);
    let closed = false;
    socket.on('error', () => undefined);
    socket.on('close', () => { closed = true; });
    await new Promise((resolve) => socket.once('connect', resolve));
    return { socket, closed: () => closed };
  };
  const idle: { socket: Socket; closed: () => boolean }[] = [];
  for (let i = 0; i < MAX_PENDING_PER_SOURCE; i++) idle.push(await open());
  const extra = await open();
  await waitFor(() => extra.closed());
  await sleep(200);
  assert.ok(idle.every((s) => !s.closed()), 'sockets within the limit wait for their handshake');
  // A configured peer on another source still gets in while the first source is at its limit.
  const beta = await TcpTransport.listen({ id: 'beta', port: 0, peers: [`127.0.0.1:${server.port()}`], chainId, tls: await leaf('beta') });
  t.after(() => beta.close());
  await waitFor(() => server.peers().includes('beta'));
  // Closing pending sockets frees their slots.
  for (const s of idle) s.socket.destroy();
  await waitFor(() => idle.every((s) => s.closed()));
  const again = await open();
  await sleep(200);
  assert.equal(again.closed(), false);
});
