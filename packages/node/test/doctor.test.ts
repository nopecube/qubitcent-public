// The read-only node preflight: `node packages/node/src/main.ts --check --home <dir>`.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { chainIdOf, hex } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { nodeConfigFrom } from '../src/config.ts';
import { checkNodeHome, formatChecks } from '../src/doctor.ts';
import type { CheckOptions, CheckResult } from '../src/doctor.ts';
import { FilePrivVal } from '../src/privval/privval.ts';
import { getAppFixture } from './app-fixture.ts';

const GIB = 1024 ** 3;
const posix = process.platform !== 'win32';
const plenty: CheckOptions = { freeBytes: async () => 500 * GIB, versions: { node: '24.22.2', openssl: '3.5.9' } };

async function home(t: TestContext, config: Record<string, unknown> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = await getAppFixture();
  await writeFile(join(dir, 'config.json'), JSON.stringify({ moniker: 'alpha', p2pPort: 0, rpcPort: 0, ...config }));
  await writeFile(join(dir, 'genesis.json'), JSON.stringify(f.genesis));
  await mkdir(join(dir, 'privval'), { mode: 0o700 });
  await writeFile(join(dir, 'privval', 'priv_validator_key.json'), '{}', { mode: 0o600 });
  if (posix) {
    await chmod(dir, 0o700);
    await chmod(join(dir, 'privval'), 0o700);
  }
  return dir;
}

const levelOf = (results: CheckResult[], item: string): string | undefined => results.find((r) => r.item === item)?.level;
const detailOf = (results: CheckResult[], item: string): string => results.find((r) => r.item === item)?.detail ?? '';

test('check: a sound local home passes and names the chain ID to compare', async (t) => {
  const dir = await home(t);
  const results = await checkNodeHome(dir, plenty);
  assert.deepEqual(results.filter((r) => r.level !== 'ok'), []);
  assert.ok(detailOf(results, 'genesis').includes(hex(chainIdOf((await getAppFixture()).genesis))));
  assert.match(detailOf(results, 'config'), /pruning/);
  const { text, failed } = formatChecks(dir, results);
  assert.equal(failed, false);
  assert.match(text, /^qubitcent node check: /);
  assert.match(text, /result: 0 failure\(s\), 0 warning\(s\)\n$/);
});

test('check: wrong runtime, unreadable config and broken genesis fail', async (t) => {
  const dir = await home(t);
  const old = await checkNodeHome(dir, { ...plenty, versions: { node: '22.11.0', openssl: '3.0.15' } });
  assert.equal(levelOf(old, 'runtime'), 'fail');
  await writeFile(join(dir, 'genesis.json'), '{"chainName": 1}');
  assert.equal(levelOf(await checkNodeHome(dir, plenty), 'genesis'), 'fail');
  await writeFile(join(dir, 'config.json'), JSON.stringify({ moniker: 'alpha', surprise: true }));
  const bad = await checkNodeHome(dir, plenty);
  assert.deepEqual(bad.map((r) => [r.item, r.level]), [['runtime', 'ok'], ['config', 'fail']]);
  assert.match(detailOf(bad, 'config'), /surprise/);
  assert.equal(formatChecks(dir, bad).failed, true);
});

test('check: validator needs a key and signing state unless the observer guard is in force', async (t) => {
  const dir = await home(t, { validator: true, peers: ['127.0.0.1:26656'] });
  const signer = join(dir, 'privval');
  const state = join(signer, 'privval_state.json');
  assert.match(detailOf(await checkNodeHome(dir, plenty), 'signer'), /privval_state/);
  // Intentionally invalid contents. Preflight checks file metadata only.
  await writeFile(state, 'placeholder', { mode: 0o600 });
  await rename(join(signer, 'priv_validator_key.json'), join(signer, 'priv_validator_key.2.json'));
  assert.equal(formatChecks(dir, await checkNodeHome(dir, plenty)).failed, false);
  await rm(join(signer, 'priv_validator_key.2.json'));
  assert.equal(levelOf(await checkNodeHome(dir, plenty), 'signer'), 'fail');
  await rm(signer, { recursive: true });
  assert.equal(levelOf(await checkNodeHome(dir, { ...plenty, platform: 'win32' }), 'signer'), 'fail');
  const markers = join(dir, 'data', 'state');
  await mkdir(markers, { recursive: true });
  await writeFile(join(markers, 'snapshot-sync-observer-only.json'), '{}');
  const guarded = await checkNodeHome(dir, plenty);
  assert.equal(levelOf(guarded, 'signing guard'), 'warn');
  assert.equal(formatChecks(dir, guarded).failed, false);
  await writeFile(join(markers, 'consensus-conflict.json'), '{}');
  const conflicted = await checkNodeHome(dir, plenty);
  assert.equal(levelOf(conflicted, 'consensus conflict'), 'fail');
  assert.equal(formatChecks(dir, conflicted).failed, true);
});

test('check: plain P2P uses the transport rules and both listeners need distinct sockets', async (t) => {
  for (const [config, message] of [
    [{ listenHost: 'localhost' }, /literal loopback/],
    [{ peers: ['peer.example:26656'] }, /literal loopback/],
    [{ peers: ['invalid'] }, /bad peer address/],
    [{ peers: Array.from({ length: 129 }, (_, i) => '127.0.0.1:' + (1000 + i)) }, /too many/],
  ] as const) {
    const dir = await home(t, config);
    const checked = formatChecks(dir, await checkNodeHome(dir, plenty));
    assert.equal(checked.failed, true);
    assert.match(checked.text, message);
  }
  const clash = await home(t, { p2pPort: 26656, rpcPort: 26656 });
  assert.equal(levelOf(await checkNodeHome(clash, plenty), 'rpc port'), 'fail');
  const local = await home(t, { peers: ['[::1]:26656', '127.0.0.1:26656'] });
  assert.equal(formatChecks(local, await checkNodeHome(local, plenty)).failed, false);
});

test('check: public observer example retains the entire campaign and pruning observers get a warning', async (t) => {
  const docs = await readFile(new URL('../../../docs/observer.md', import.meta.url), 'utf8');
  const example = docs.split('## Prepare an independently operated testnet observer')[1]!.split('```json')[1]!.split('```')[0]!;
  const config = nodeConfigFrom('.', JSON.parse(example));
  assert.equal(config.rpcMode, 'observer');
  assert.equal(config.archive, true);
  const dir = await home(t, { rpcMode: 'observer' });
  assert.equal(levelOf(await checkNodeHome(dir, plenty), 'archive'), 'warn');
});

test('check: key files open to others and writable directories fail', { skip: !posix && 'POSIX modes only' }, async (t) => {
  const dir = await home(t);
  await chmod(join(dir, 'privval', 'priv_validator_key.json'), 0o644);
  await chmod(join(dir, 'privval'), 0o777);
  const results = await checkNodeHome(dir, plenty);
  assert.equal(levelOf(results, 'permissions'), 'fail');
  assert.match(detailOf(results, 'permissions'), /priv_validator_key\.json is open to group or others \(mode 0644\)/);
  assert.match(detailOf(results, 'permissions'), /privval is writable by group or others \(mode 0777\)/);
  await chmod(join(dir, 'privval'), 0o755);
  await chmod(join(dir, 'privval', 'priv_validator_key.json'), 0o600);
  assert.equal(levelOf(await checkNodeHome(dir, plenty), 'permissions'), 'ok', 'others may list a directory');
  await mkdir(join(dir, 'operator'), { mode: 0o700 });
  const operatorKey = join(dir, 'operator', 'priv_validator_key.json');
  await writeFile(operatorKey, '{}');
  await chmod(operatorKey, 0o644);
  assert.equal(levelOf(await checkNodeHome(dir, plenty), 'permissions'), 'fail');
  await chmod(operatorKey, 0o600);
  // A routine check during operation must accept the signer's own lock.
  const empty = join(dir, 'privval');
  await rm(join(empty, 'priv_validator_key.json'));
  const signer = await FilePrivVal.open(empty, createOpensslBackend());
  try {
    assert.equal((await stat(join(empty, 'privval.lock'))).mode & 0o077, 0);
    assert.equal(levelOf(await checkNodeHome(dir, plenty), 'permissions'), 'ok');
  } finally { await signer.close(); }
  await chmod(dir, 0o775);
  assert.match(detailOf(await checkNodeHome(dir, plenty), 'permissions'), /home is writable/);
  assert.equal(levelOf(await checkNodeHome(dir, { ...plenty, platform: 'win32' }), 'permissions'), 'ok');
});

test('check: transport, peers, RPC exposure, busy ports, disk and the signing guard', async (t) => {
  const busy = createServer();
  await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => busy.close(() => resolve())));
  const port = (busy.address() as AddressInfo).port;
  const dir = await home(t, { validator: true, rpcHost: '0.0.0.0', p2pPort: port, listenHost: '127.0.0.1' });
  const results = await checkNodeHome(dir, { ...plenty, freeBytes: async () => 10 * GIB });
  assert.equal(levelOf(results, 'peers'), 'warn');
  assert.equal(levelOf(results, 'rpc'), 'warn');
  assert.equal(levelOf(results, 'p2p port'), 'warn');
  assert.match(detailOf(results, 'p2p port'), /already running/);
  assert.equal(levelOf(results, 'disk'), 'warn');
  assert.equal(levelOf(await checkNodeHome(dir, { ...plenty, freeBytes: async () => 1 * GIB }), 'disk'), 'fail');
  // Without an injected value the check reads the file system. An address this host does not own fails to bind.
  const real = await home(t, { rpcHost: '192.0.2.1', rpcPort: 26657 });
  const measured = await checkNodeHome(real, { versions: plenty.versions });
  assert.match(detailOf(measured, 'disk'), /^\d+\.\d GiB free at the home/);
  assert.equal(levelOf(measured, 'rpc port'), 'fail');
  assert.match(detailOf(measured, 'rpc port'), /^192\.0\.2\.1:26657: E/);

  const exposed = await home(t, { listenHost: '0.0.0.0', archive: true, rpcMode: 'observer', rpcHost: '127.0.0.1' });
  await mkdir(join(exposed, 'data', 'state'), { recursive: true });
  await writeFile(join(exposed, 'data', 'state', 'snapshot-sync-observer-only.json'), '{}');
  const open = await checkNodeHome(exposed, { ...plenty, freeBytes: async () => 60 * GIB });
  assert.equal(levelOf(open, 'p2p transport'), 'fail');
  assert.equal(levelOf(open, 'rpc'), 'ok');
  assert.equal(levelOf(open, 'disk'), 'warn', 'an archive needs more room');
  assert.equal(levelOf(open, 'signing guard'), 'warn');
  assert.equal(levelOf(open, 'p2p port'), 'ok');
});

const openssl = ['openssl'].find((file) => spawnSync(file, ['version'], { stdio: 'ignore', timeout: 10_000, windowsHide: true }).status === 0);

test('check: peer TLS must match the moniker, chain to the CA and not expire', { skip: openssl === undefined && 'OpenSSL CLI needed' }, async (t) => {
  const dir = await home(t, { listenHost: '0.0.0.0', p2pTls: { keyPath: 'tls/alpha.key', certPath: 'tls/alpha.pem', caPath: 'tls/ca.pem' } });
  const tls = join(dir, 'tls');
  await mkdir(tls, { mode: 0o700 });
  const run = (args: string[]) => promisify(execFile)(openssl!, args, { cwd: tls, timeout: 10_000, windowsHide: true });
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  const ca = async (name: string) => run(['req', '-x509', ...key, '-keyout', `${name}.key`, '-out', `${name}.pem`, '-subj', `/CN=${name}`, '-days', '20',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign']);
  await ca('ca');
  await ca('other-ca');
  const leaf = async (cn: string, issuer: string) => {
    await run(['req', '-new', ...key, '-keyout', 'alpha.key', '-out', 'alpha.csr', '-subj', `/CN=${cn}`]);
    await run(['x509', '-req', '-in', 'alpha.csr', '-CA', `${issuer}.pem`, '-CAkey', `${issuer}.key`, '-set_serial', '7', '-out', 'alpha.pem', '-days', '30']);
    if (posix) await chmod(join(tls, 'alpha.key'), 0o600);
  };
  await leaf('alpha', 'ca');
  const ok = await checkNodeHome(dir, plenty);
  assert.equal(levelOf(ok, 'p2p transport'), 'ok', detailOf(ok, 'p2p transport'));
  assert.equal(levelOf(ok, 'permissions'), 'ok', detailOf(ok, 'permissions'));
  const issuer = new X509Certificate(await readFile(join(tls, 'ca.pem')));
  const future = await checkNodeHome(dir, { ...plenty, now: Date.parse(issuer.validFrom) - 1 });
  assert.match(detailOf(future, 'p2p transport'), /not yet valid/);
  const expiredCa = await checkNodeHome(dir, { ...plenty, now: Date.parse(issuer.validTo) + 1 });
  assert.match(detailOf(expiredCa, 'p2p transport'), /CA expired/);
  const expiry = Date.parse(new X509Certificate(await readFile(join(tls, 'alpha.pem'))).validTo);
  assert.equal(levelOf(await checkNodeHome(dir, { ...plenty, now: Date.parse(issuer.validTo) - 2 * 24 * 3600_000 }), 'p2p transport'), 'warn');
  assert.match(detailOf(await checkNodeHome(dir, { ...plenty, now: expiry + 1 }), 'p2p transport'), /expired/);
  await leaf('beta', 'ca');
  assert.match(detailOf(await checkNodeHome(dir, plenty), 'p2p transport'), /differs from moniker/);
  await leaf('alpha', 'other-ca');
  assert.match(detailOf(await checkNodeHome(dir, plenty), 'p2p transport'), /not issued by caPath/);
  await writeFile(join(dir, 'config.json'), JSON.stringify({ moniker: 'alpha', p2pPort: 0, rpcPort: 0, p2pTls: { keyPath: 'tls/none.key', certPath: 'tls/none.pem', caPath: 'tls/ca.pem' } }));
  const missing = await checkNodeHome(dir, plenty);
  assert.equal(levelOf(missing, 'p2p transport'), 'fail');
  if (posix) assert.match(detailOf(missing, 'permissions'), /none\.key is missing/);
});
