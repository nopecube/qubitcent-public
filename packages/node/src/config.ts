import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DEVNET_ENGINE_CONFIG } from './consensus/timeouts.ts';
import type { EngineConfig } from './consensus/timeouts.ts';
import { DEFAULT_MEMPOOL_CONFIG } from './mempool/mempool.ts';
import type { MempoolConfig } from './mempool/mempool.ts';

export type RpcMode = 'full' | 'observer';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
/** Log output of the node and its parts (English text); tests pass a silent one. */
export type Logger = (level: LogLevel, msg: string) => void;

/** Warnings and errors to stderr; debug and info are dropped. */
export const defaultLogger: Logger = (level, msg) => {
  if (level === 'warn' || level === 'error') process.stderr.write(`${level}: ${msg}\n`);
};

/** A node's configuration: `<home>/config.json` holds everything but `home`. */
export interface NodeConfig {
  home: string;
  /** The node's P2P id: 1-64 characters of [A-Za-z0-9._-], unique within a network. */
  moniker: string;
  /** Address P2P listens on. RPC uses rpcHost when explicitly configured. */
  listenHost: string;
  rpcHost?: string;
  /** Use observer for a read-only loopback endpoint behind a TLS gateway. Defaults to full. */
  rpcMode?: RpcMode;
  /** 0: an ephemeral port (tests). */
  p2pPort: number;
  rpcPort: number;
  /** Peers to dial, as host:port ([v6]:port for IPv6). */
  peers: string[];
  /** Enable negotiated compact proposal relay on research networks. */
  compactProposals?: boolean;
  /** Paths to the required peer key, certificate and dedicated CA for non-loopback transport. */
  p2pTls?: { keyPath: string; certPath: string; caPath: string };
  validator: boolean;
  /**
   * Keep every block and verify the whole history on every start. When false (the default) the node
   * starts from its newest verified checkpoint and prunes heights older than the unbonding window once
   * a newer checkpoint exists. Set true for public observers, state-sync sources and evidence archives.
   */
  archive: boolean;
  /** A snapshot is written every this many heights. */
  snapshotInterval: number;
  /** --state-sync (Task 21, F21). */
  stateSync: boolean;
  mempool: MempoolConfig;
  trust: { sources: string[]; manual?: { source: string; height: string; hash: string }[] };
  engine: EngineConfig;
  /** Exact origins the RPC allows besides the local ones. */
  corsOrigins: string[];
  faucetKeyDir?: string;
}

export const DEFAULT_NODE_CONFIG: Readonly<Omit<NodeConfig, 'home'>> = Object.freeze({
  moniker: 'node',
  listenHost: '127.0.0.1',
  p2pPort: 26656,
  rpcPort: 26657,
  peers: [],
  validator: false,
  archive: false,
  snapshotInterval: 100,
  stateSync: false,
  mempool: { ...DEFAULT_MEMPOOL_CONFIG },
  trust: { sources: [] },
  engine: { ...DEVNET_ENGINE_CONFIG },
  corsOrigins: [],
});

/** The files and directories of a node home (Task 20 ruling 1). */
export interface NodePaths {
  config: string;
  genesis: string;
  privval: string;
  blocks: string;
  state: string;
}

export const nodePaths = (home: string): NodePaths => ({
  config: join(home, 'config.json'),
  genesis: join(home, 'genesis.json'),
  privval: join(home, 'privval'),
  blocks: join(home, 'data', 'blocks'),
  state: join(home, 'data', 'state'),
});

export const MONIKER_RE = /^[A-Za-z0-9._-]{1,64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const fail = (field: string, why: string): never => {
  throw new Error(`config.${field}: ${why}`);
};

/** Also check programmatic startup, which can bypass config.json entirely. */
export function checkRpcMode(c: { rpcMode?: unknown; rpcHost?: string; validator?: boolean; faucetKeyDir?: string }): RpcMode {
  if (c.rpcMode === undefined || c.rpcMode === 'full') return 'full';
  if (c.rpcMode !== 'observer') return fail('rpcMode', 'expected full or observer');
  if (c.validator) fail('validator', 'observer RPC requires a non-signing node');
  if (c.faucetKeyDir !== undefined) fail('faucetKeyDir', 'observer RPC cannot run a faucet');
  if (c.rpcHost !== undefined && c.rpcHost !== '127.0.0.1' && c.rpcHost !== '::1') {
    fail('rpcHost', 'observer RPC requires 127.0.0.1 or ::1 behind a TLS gateway');
  }
  return 'observer';
}

const checkKeys = (o: Record<string, unknown>, allowed: readonly string[], prefix: string): void => {
  for (const k of Object.keys(o).sort()) if (!allowed.includes(k)) fail(`${prefix}${k}`, 'unknown field');
};

const str = (v: unknown, field: string): string => (typeof v === 'string' ? v : fail(field, 'expected a string'));
const bool = (v: unknown, field: string): boolean => (typeof v === 'boolean' ? v : fail(field, 'expected a boolean'));
const int = (v: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : fail(field, `expected an integer in ${min}..${max}`);
const strings = (v: unknown, field: string): string[] =>
  Array.isArray(v) ? v.map((x, i) => str(x, `${field}[${i}]`)) : fail(field, 'expected an array of strings');

/** Merges a nested object field by field over its defaults; every value must have the default's type. */
const mergeNumbers = <T extends object>(v: unknown, defaults: T, field: string): T => {
  if (!isObject(v)) return fail(field, 'expected an object');
  const out: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  checkKeys(v, Object.keys(defaults), `${field}.`);
  for (const [k, x] of Object.entries(v)) {
    const d = (defaults as Record<string, unknown>)[k];
    out[k] = typeof d === 'boolean' ? bool(x, `${field}.${k}`) : int(x, `${field}.${k}`, 0);
  }
  return out as T;
};

const TOP_KEYS = [
  'moniker',
  'listenHost',
  'rpcHost',
  'rpcMode',
  'p2pPort',
  'rpcPort',
  'peers',
  'compactProposals',
  'p2pTls',
  'validator',
  'archive',
  'snapshotInterval',
  'stateSync',
  'mempool',
  'trust',
  'engine',
  'corsOrigins',
  'faucetKeyDir',
] as const;

/**
 * Validates the contents of config.json (a NodeConfig without `home`) and fills the defaults. Unknown
 * fields and values of the wrong type throw an Error naming the field; `mempool` and `engine` merge over
 * their defaults field by field.
 */
export function nodeConfigFrom(home: string, raw: unknown): NodeConfig {
  if (!isObject(raw)) return fail('(root)', 'expected an object');
  checkKeys(raw, TOP_KEYS, '');
  const d = DEFAULT_NODE_CONFIG;
  const c: NodeConfig = {
    home: resolve(home),
    moniker: d.moniker,
    listenHost: d.listenHost,
    p2pPort: d.p2pPort,
    rpcPort: d.rpcPort,
    peers: [...d.peers],
    validator: d.validator,
    archive: d.archive,
    snapshotInterval: d.snapshotInterval,
    stateSync: d.stateSync,
    mempool: { ...d.mempool },
    trust: { sources: [...d.trust.sources] },
    engine: { ...d.engine },
    corsOrigins: [...d.corsOrigins],
  };
  if (raw.moniker !== undefined) {
    const m = str(raw.moniker, 'moniker');
    if (!MONIKER_RE.test(m)) fail('moniker', 'expected 1-64 characters of [A-Za-z0-9._-]');
    c.moniker = m;
  }
  if (raw.listenHost !== undefined) c.listenHost = str(raw.listenHost, 'listenHost');
  if (raw.rpcHost !== undefined) c.rpcHost = str(raw.rpcHost, 'rpcHost');
  if (raw.p2pPort !== undefined) c.p2pPort = int(raw.p2pPort, 'p2pPort', 0, 65535);
  if (raw.rpcPort !== undefined) c.rpcPort = int(raw.rpcPort, 'rpcPort', 0, 65535);
  if (raw.peers !== undefined) c.peers = strings(raw.peers, 'peers');
  if (raw.compactProposals !== undefined) c.compactProposals = bool(raw.compactProposals, 'compactProposals');
  if (raw.p2pTls !== undefined) {
    const tls = raw.p2pTls;
    if (!isObject(tls)) return fail('p2pTls', 'expected keyPath, certPath and caPath');
    checkKeys(tls, ['keyPath', 'certPath', 'caPath'], 'p2pTls.');
    const path = (field: 'keyPath' | 'certPath' | 'caPath'): string => {
      const value = str(tls[field], `p2pTls.${field}`);
      if (value.trim() === '') return fail(`p2pTls.${field}`, 'expected a nonempty file path');
      return resolve(c.home, value);
    };
    c.p2pTls = { keyPath: path('keyPath'), certPath: path('certPath'), caPath: path('caPath') };
  }
  if (raw.validator !== undefined) c.validator = bool(raw.validator, 'validator');
  if (raw.archive !== undefined) c.archive = bool(raw.archive, 'archive');
  if (raw.snapshotInterval !== undefined) c.snapshotInterval = int(raw.snapshotInterval, 'snapshotInterval', 1);
  if (raw.stateSync !== undefined) c.stateSync = bool(raw.stateSync, 'stateSync');
  if (raw.mempool !== undefined) c.mempool = mergeNumbers(raw.mempool, d.mempool, 'mempool');
  if (raw.engine !== undefined) c.engine = mergeNumbers(raw.engine, d.engine, 'engine');
  if (raw.corsOrigins !== undefined) c.corsOrigins = strings(raw.corsOrigins, 'corsOrigins');
  if (raw.faucetKeyDir !== undefined) c.faucetKeyDir = str(raw.faucetKeyDir, 'faucetKeyDir');
  if (raw.rpcMode !== undefined) c.rpcMode = checkRpcMode({ ...c, rpcMode: raw.rpcMode });
  if (raw.trust !== undefined) {
    const t = raw.trust;
    if (!isObject(t)) return fail('trust', 'expected an object');
    checkKeys(t, ['sources', 'manual'], 'trust.');
    c.trust = { sources: t.sources === undefined ? [] : strings(t.sources, 'trust.sources') };
    if (t.manual !== undefined) {
      if (!Array.isArray(t.manual)) return fail('trust.manual', 'expected an array');
      c.trust.manual = t.manual.map((m: unknown, i) => {
        const f = `trust.manual[${i}]`;
        if (!isObject(m)) return fail(f, 'expected an object');
        checkKeys(m, ['source', 'height', 'hash'], `${f}.`);
        return { source: str(m.source, `${f}.source`), height: str(m.height, `${f}.height`), hash: str(m.hash, `${f}.hash`) };
      });
    }
  }
  return c;
}

/** Reads `<home>/config.json`, which must exist. */
export async function loadNodeConfig(home: string): Promise<NodeConfig> {
  const path = nodePaths(home).config;
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    throw new Error(`cannot read ${path}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`${path}: invalid JSON: ${(e as Error).message}`);
  }
  return nodeConfigFrom(home, raw);
}
