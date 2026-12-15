// A read-only preflight for a node home: `node packages/node/src/main.ts --check --home <dir>`.
// It never starts consensus, opens no outbound connection and reads no private key contents;
// for key files it looks only at metadata.
import { X509Certificate } from 'node:crypto';
import { lstat, readFile, readdir, stat, statfs } from 'node:fs/promises';
import { createServer, isIP } from 'node:net';
import { join, relative } from 'node:path';
import { chainIdOf, hex, parseGenesis } from '@qubitcent/core';
import { loadNodeConfig, nodePaths } from './config.ts';
import type { NodeConfig } from './config.ts';
import { peerTargets } from './p2p/tcp.ts';

export type CheckLevel = 'ok' | 'warn' | 'fail';
export interface CheckResult { level: CheckLevel; item: string; detail: string }

const GIB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Free space below which the check fails, and below which it warns (pruning node, archive node). */
export const DISK_FAIL_BYTES = 2 * GIB;
export const DISK_WARN_BYTES = { pruning: 40 * GIB, archive: 100 * GIB } as const;
/** A peer certificate that expires sooner than this is reported. */
export const CERT_WARN_MS = 14 * DAY_MS;

export interface CheckOptions {
  /** Defaults to the running process; tests pass other versions. */
  versions?: { node: string; openssl: string };
  platform?: NodeJS.Platform;
  now?: number;
  /** Free bytes at the home; tests pass a fixed value. */
  freeBytes?: (path: string) => Promise<number>;
}

const isLoopbackHost = (host: string): boolean =>
  host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));

const modeText = (mode: number): string => '0' + (mode & 0o777).toString(8);

/** Marker presence must match startup even for a dangling symbolic link. */
async function hasMarker(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/** Inspect only the files FilePrivVal can use, without opening a signer or acquiring its lock. */
async function checkSignerFiles(dir: string): Promise<string | null> {
  let names;
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing privval directory';
    throw e;
  }
  const keys = names.filter((name) => /^priv_validator_key(?:\.[1-9][0-9]*)?\.json$/.test(name));
  if (!keys.length) return 'missing validator key';
  for (const name of [...keys, 'privval_state.json']) {
    if (!names.includes(name) || !(await stat(join(dir, name))).isFile()) return `missing or invalid ${name}`;
  }
  return null;
}

/** 'free', 'in use', or the bind error. */
async function portState(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'EADDRINUSE' ? 'in use' : `${e.code ?? 'error'}: ${e.message}`));
    server.listen({ host, port, exclusive: true }, () => server.close(() => resolve('free')));
  });
}

/** Files below a directory, depth first; a missing directory has none. */
async function filesBelow(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: string[] = [dir];
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) out.push(...await filesBelow(path));
    else out.push(path);
  }
  return out;
}

export async function checkNodeHome(home: string, o: CheckOptions = {}): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const add = (level: CheckLevel, item: string, detail: string): void => { results.push({ level, item, detail }); };
  const versions = o.versions ?? { node: process.versions.node, openssl: process.versions.openssl };
  const platform = o.platform ?? process.platform;
  const now = o.now ?? Date.now();

  const runtimeOk = versions.node.split('.')[0] === '24' && versions.openssl.startsWith('3.5.');
  add(runtimeOk ? 'ok' : 'fail', 'runtime', `Node ${versions.node}, OpenSSL ${versions.openssl}` +
    (runtimeOk ? '' : '; the node needs Node.js 24 with its bundled OpenSSL 3.5'));

  let config: NodeConfig;
  try {
    config = await loadNodeConfig(home);
    add('ok', 'config', `moniker ${config.moniker}, ${config.validator ? 'validator' : 'non-validator'}, ` +
      `${config.archive ? 'archive (keeps every block)' : 'pruning (retention depends on chain parameters)'}`);
  } catch (e) {
    add('fail', 'config', (e as Error).message);
    return results;
  }
  const paths = nodePaths(config.home);
  if (config.rpcMode === 'observer' && !config.archive) {
    add('warn', 'archive', 'pruning can prevent daily exports. Public observers need archive: true and a complete history from height 1');
  }

  try {
    const genesis = parseGenesis(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(paths.genesis)));
    add('ok', 'genesis', `${genesis.chainName}, ${genesis.networkProfile}, chain ID ${hex(chainIdOf(genesis))}; compare it with other operators`);
  } catch (e) {
    add('fail', 'genesis', `${paths.genesis}: ${(e as Error).message}`);
  }

  const conflict = join(paths.state, 'consensus-conflict.json');
  if (await hasMarker(conflict)) add('fail', 'consensus conflict', `resolve the recorded conflict at ${conflict} before restarting`);
  const marker = join(paths.state, 'snapshot-sync-observer-only.json');
  if (await hasMarker(marker)) {
    add('warn', 'signing guard', `${marker} keeps signing off. Follow the README observer fallback steps before removing it`);
  } else if (config.validator) {
    const problem = await checkSignerFiles(paths.privval);
    add(problem ? 'fail' : 'ok', 'signer', problem ?? 'key and signing state files present. Contents unchecked');
  }
  if (platform === 'win32') {
    add('ok', 'permissions', 'not checked on Windows; restrict the home to the service account');
  } else {
    const loose: string[] = [];
    const homeMode = (await stat(config.home)).mode;
    if ((homeMode & 0o022) !== 0) loose.push(`home is writable by group or others (mode ${modeText(homeMode)})`);
    const secrets = [...await filesBelow(paths.privval), ...await filesBelow(join(config.home, 'operator')),
      ...(config.p2pTls ? [config.p2pTls.keyPath] : [])];
    for (const path of secrets) {
      let info;
      try {
        info = await stat(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') { loose.push(`${path} is missing`); continue; }
        throw e;
      }
      // Key files are owner-only. A directory may be listed by others but never written.
      const name = relative(config.home, path) || path;
      if (info.isDirectory() ? (info.mode & 0o022) !== 0 : (info.mode & 0o077) !== 0) {
        loose.push(`${name} is ${info.isDirectory() ? 'writable by' : 'open to'} group or others (mode ${modeText(info.mode)})`);
      }
    }
    if (loose.length === 0) add('ok', 'permissions', `home ${modeText(homeMode)}; ${secrets.length} private path(s) owner-only`);
    else add('fail', 'permissions', loose.join('; ') + '; use chmod 700 for directories and chmod 600 for key files');
  }

  try {
    const targets = peerTargets(config.listenHost, config.peers, config.p2pTls !== undefined);
    if (config.validator && !targets.length) add('warn', 'peers', 'a validator without configured peers cannot reach the network');
    else add('ok', 'peers', `${targets.length} configured`);
    if (config.p2pTls === undefined) {
      add('ok', 'p2p transport', 'plain TCP on loopback (local networks only)');
    } else {
      if (!(await stat(config.p2pTls.keyPath)).isFile()) throw new Error('p2pTls.keyPath must be a file');
      const leaf = new X509Certificate(await readFile(config.p2pTls.certPath));
      const ca = new X509Certificate(await readFile(config.p2pTls.caPath));
      const cn = leaf.toLegacyObject().subject.CN;
      const problems: string[] = [];
      const warnings: string[] = [];
      if (leaf.ca) problems.push('the peer certificate must be a leaf');
      if (cn !== config.moniker) problems.push(`certificate CN ${JSON.stringify(cn)} differs from moniker ${JSON.stringify(config.moniker)}`);
      if (!ca.ca) problems.push('caPath is not a CA certificate');
      if (!leaf.checkIssued(ca) || !leaf.verify(ca.publicKey)) problems.push('the certificate was not issued by caPath');
      for (const [name, cert] of [['certificate', leaf], ['CA', ca]] as const) {
        const left = Date.parse(cert.validTo) - now;
        if (now < Date.parse(cert.validFrom)) problems.push(`${name} not yet valid until ${cert.validFrom}`);
        if (left <= 0) problems.push(`${name} expired on ${cert.validTo}`);
        else if (left < CERT_WARN_MS) warnings.push(`renew ${name} before ${cert.validTo}`);
      }
      if (problems.length) add('fail', 'p2p transport', problems.join('; '));
      else if (warnings.length) add('warn', 'p2p transport', warnings.join('; '));
      else add('ok', 'p2p transport', `TLS as ${config.moniker}, certificate valid until ${leaf.validTo}, CA valid until ${ca.validTo}`);
    }
  } catch (e) {
    add('fail', 'p2p transport', (e as Error).message);
  }

  const rpcHost = config.rpcHost ?? '127.0.0.1';
  const observer = config.rpcMode === 'observer';
  if (!observer && !isLoopbackHost(rpcHost)) {
    add('warn', 'rpc', `full RPC listens on ${rpcHost}; it accepts transactions and private reads, so keep it behind access control`);
  } else {
    add('ok', 'rpc', `${observer ? 'observer' : 'full'} RPC on ${rpcHost}:${config.rpcPort}`);
  }

  for (const [item, host, port] of [['p2p port', config.listenHost, config.p2pPort], ['rpc port', rpcHost, config.rpcPort]] as const) {
    if (port === 0) { add('ok', item, 'ephemeral'); continue; }
    if (item === 'rpc port' && port === config.p2pPort &&
        (host === config.listenHost || host === '::' || config.listenHost === '::' ||
          (host === '0.0.0.0' && isIP(config.listenHost) === 4) || (config.listenHost === '0.0.0.0' && isIP(host) === 4))) {
      add('fail', item, 'RPC and P2P cannot share this address and port');
      continue;
    }
    const state = await portState(host, port);
    if (state === 'free') add('ok', item, `${host}:${port} is free`);
    else if (state === 'in use') add('warn', item, `${host}:${port} is in use; is the node already running?`);
    else add('fail', item, `${host}:${port}: ${state}`);
  }

  const free = await (o.freeBytes ?? (async (p: string) => { const s = await statfs(p); return s.bavail * s.bsize; }))(config.home);
  const warnBelow = config.archive ? DISK_WARN_BYTES.archive : DISK_WARN_BYTES.pruning;
  add(free < DISK_FAIL_BYTES ? 'fail' : free < warnBelow ? 'warn' : 'ok', 'disk',
    `${(free / GIB).toFixed(1)} GiB free at the home` + (free < warnBelow ? `; plan for at least ${warnBelow / GIB} GiB (docs/storage-checkpoint-proposal.md)` : ''));

  return results;
}

export function formatChecks(home: string, results: readonly CheckResult[]): { text: string; failed: boolean } {
  const width = Math.max(...results.map((r) => r.item.length));
  const fails = results.filter((r) => r.level === 'fail').length;
  const warns = results.filter((r) => r.level === 'warn').length;
  const lines = [`qubitcent node check: ${home}`, ...results.map((r) => `  ${r.level.padEnd(4)}  ${r.item.padEnd(width)}  ${r.detail}`),
    `result: ${fails} failure(s), ${warns} warning(s)`];
  return { text: lines.join('\n') + '\n', failed: fails > 0 };
}
