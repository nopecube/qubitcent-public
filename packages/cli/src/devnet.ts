import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Genesis, Policy, SuiteKeys } from '@qubitcent/core';

const LOOPBACK = '127.0.0.1';
const VALIDATORS = 4;
const MANIFEST = 'devnet.json';
const NODE_MAIN = fileURLToPath(new URL('../../node/src/main.ts', import.meta.url));
const QC = 100_000_000n;
const OPERATOR_BALANCE = 1_000_000n * QC;
const SELF_BOND = 100_000n * QC;
const FAUCET_BALANCE = 100_000_000n * QC;
const SUPPLY = 1_000_000_000n * QC;

interface Manifest {
  schema: 'qubitcent-devnet/1';
  chainId: string;
  basePort: number;
}

const isManifest = (value: unknown): value is Manifest => {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as Partial<Manifest>;
  return m.schema === 'qubitcent-devnet/1' && typeof m.chainId === 'string' && /^[0-9a-f]{96}$/.test(m.chainId) &&
    typeof m.basePort === 'number' && Number.isInteger(m.basePort) && m.basePort > 0 && m.basePort <= 65504;
};

const nodeLayout = (basePort: number) => Array.from({ length: VALIDATORS }, (_, i) => ({
  name: `node-${i}`,
  p2pPort: basePort + 10 * i,
  rpcPort: basePort + 10 * i + 1,
}));

async function writeNewJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

export async function initDevnet(directory: string, basePort: number, batchTransfers = false): Promise<void> {
  const dir = resolve(directory);
  if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65504) throw new RangeError('devnet base port must be between 1 and 65504');
  // Create the root exclusively. An incomplete initialization has no start manifest.
  await mkdir(dir, { mode: 0o700 });
  await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  const {
    ALGOS, DEFAULT_PARAMS, QC_SUITE_1, accountIdOf, chainIdOf, checkGenesisSupply, consKeyOf,
    encodeAddress, encodePolicy, hex, paramsToJson, policyHash, suiteKeygen,
  } = await import('@qubitcent/core');
  const { createOpensslBackend } = await import('@qubitcent/core/openssl');
  const { FilePrivVal, nodePaths } = await import('@qubitcent/node');
  const backend = createOpensslBackend();
  const layout = nodeLayout(basePort);
  const operators = await Promise.all(layout.map(() => suiteKeygen(backend, QC_SUITE_1)));
  const consensus = await Promise.all(layout.map(() => suiteKeygen(backend, QC_SUITE_1)));
  const faucet = await suiteKeygen(backend, QC_SUITE_1);
  const policyOf = (key: SuiteKeys): Policy => ({ suiteId: key.suiteId, pkA: key.a.publicKey, pkB: key.b.publicKey });
  const encodedPolicy = (key: SuiteKeys): string => hex(encodePolicy(policyOf(key)));
  const genesis: Genesis = {
    chainName: 'qubitcent-local-devnet',
    networkProfile: 'devnet',
    addressHrp: 'tqc',
    genesisTimeMs: Date.now(),
    params: paramsToJson(batchTransfers ? { ...DEFAULT_PARAMS, batchTransfers: 1 } : DEFAULT_PARAMS),
    genesisSupply: SUPPLY.toString(),
    reserve: (SUPPLY - (OPERATOR_BALANCE + SELF_BOND) * BigInt(VALIDATORS) - FAUCET_BALANCE).toString(),
    accounts: [
      ...operators.map((key) => ({ policy: encodedPolicy(key), balance: OPERATOR_BALANCE.toString() })),
      { policy: encodedPolicy(faucet), balance: FAUCET_BALANCE.toString() },
    ],
    validators: operators.map((key, i) => ({
      operatorPolicy: encodedPolicy(key), consKey: hex(consKeyOf(consensus[i]!)), selfBond: SELF_BOND.toString(),
    })),
  };
  checkGenesisSupply(genesis);
  const chainId = chainIdOf(genesis);
  for (const [i, n] of layout.entries()) {
    const home = join(dir, n.name);
    await mkdir(home, { mode: 0o700 });
    const paths = nodePaths(home);
    const others = layout.filter((peer) => peer !== n);
    await writeNewJson(paths.config, {
      moniker: n.name, listenHost: LOOPBACK, rpcHost: LOOPBACK, p2pPort: n.p2pPort, rpcPort: n.rpcPort,
      validator: true, archive: true, compactProposals: true,
      peers: others.map((peer) => `${LOOPBACK}:${peer.p2pPort}`),
      trust: { sources: others.map((peer) => `http://${LOOPBACK}:${peer.rpcPort}`) },
    });
    await writeNewJson(paths.genesis, genesis);
    await FilePrivVal.addKeyFile(paths.privval, consensus[i]!);
  }
  const wallets = join(dir, 'wallets');
  await mkdir(wallets, { mode: 0o700 });
  const accounts = [...layout.map((n, i) => [n.name, operators[i]!] as const), ['faucet', faucet] as const];
  for (const [name, keys] of accounts) {
    const policy = policyOf(keys);
    const accountId = accountIdOf(chainId, policy);
    for (const [part, key, algo] of [['A', keys.a, QC_SUITE_1.algoA], ['B', keys.b, QC_SUITE_1.algoB]] as const) {
      if (key.secretKey.length !== ALGOS[algo].skLen) throw new Error('unexpected devnet key size');
      await writeNewJson(join(wallets, `${name}-${part.toLowerCase()}.json`), {
        kind: 'qubitcent-key-backup', version: 2, part, suiteId: keys.suiteId, algo,
        secretKeyHex: hex(key.secretKey), publicKeyHex: hex(key.publicKey), policyHashHex: hex(policyHash(policy)),
        policyEpoch: 0, accountIdHex: hex(accountId), address: encodeAddress(genesis.addressHrp, accountId),
        chainIdHex: hex(chainId), networkName: genesis.chainName, createdAt: new Date(genesis.genesisTimeMs).toISOString(),
      });
    }
  }
  await writeNewJson(join(dir, MANIFEST), { schema: 'qubitcent-devnet/1', chainId: hex(chainId), basePort } satisfies Manifest);
}

async function readLocalFile(path: string): Promise<string> {
  if (!(await lstat(path)).isFile()) throw new Error(`${path}: expected a regular devnet file`);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path));
}

async function readLayout(dir: string): Promise<{ home: string; name: string }[]> {
  if (!(await lstat(dir)).isDirectory()) throw new Error('expected a regular devnet directory');
  const manifest: unknown = JSON.parse(await readLocalFile(join(dir, MANIFEST)));
  if (!isManifest(manifest)) throw new Error('invalid devnet manifest');
  const { chainIdOf, checkGenesisSupply, hex, parseGenesis } = await import('@qubitcent/core');
  const { loadNodeConfig, nodePaths } = await import('@qubitcent/node');
  const nodes = nodeLayout(manifest.basePort);
  return Promise.all(nodes.map(async (n) => {
    const home = join(dir, n.name);
    if (!(await lstat(home)).isDirectory()) throw new Error(`${n.name}: expected a regular node directory`);
    const paths = nodePaths(home);
    await readLocalFile(paths.config);
    const config = await loadNodeConfig(home);
    const others = nodes.filter((p) => p !== n);
    const expectedPeers = others.map((p) => `${LOOPBACK}:${p.p2pPort}`);
    const expectedTrust = others.map((p) => `http://${LOOPBACK}:${p.rpcPort}`);
    if (
      config.moniker !== n.name || config.listenHost !== LOOPBACK || config.rpcHost !== LOOPBACK ||
      config.p2pPort !== n.p2pPort || config.rpcPort !== n.rpcPort || !config.validator || config.p2pTls !== undefined ||
      config.peers.length !== expectedPeers.length || !expectedPeers.every((peer) => config.peers.includes(peer)) ||
      config.stateSync || config.trust.manual !== undefined || config.trust.sources.length !== expectedTrust.length ||
      !expectedTrust.every((peer) => config.trust.sources.includes(peer))
    ) throw new Error(`${n.name}: configuration differs from the local manifest`);
    const genesis = parseGenesis(await readLocalFile(paths.genesis));
    if (genesis.networkProfile !== 'devnet' || genesis.validators.length !== VALIDATORS || hex(chainIdOf(genesis)) !== manifest.chainId) {
      throw new Error(`${n.name}: genesis differs from the devnet manifest`);
    }
    checkGenesisSupply(genesis);
    if (!(await lstat(paths.privval)).isDirectory()) throw new Error(`${n.name}: expected a regular signer directory`);
    for (const path of [join(home, 'data'), paths.blocks, paths.state]) {
      try {
        if (!(await lstat(path)).isDirectory()) throw new Error(`${path}: expected a regular data directory`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    return { home, name: n.name };
  }));
}

interface Member {
  name: string;
  process: ChildProcess;
  exited: Promise<{ code: number | null; detail: string }>;
}

function spawnNode(home: string, name: string): Member {
  const child = fork(NODE_MAIN, ['--home', home], { execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true });
  const exited = new Promise<{ code: number | null; detail: string }>((done) => {
    child.on('error', (e) => done({ code: null, detail: e.message }));
    child.once('exit', (code, signal) => done({ code, detail: signal ?? `exit ${String(code)}` }));
  });
  return { name, process: child, exited };
}

async function stopNode(node: Member): Promise<number | null> {
  const kill = setTimeout(() => { node.process.kill('SIGKILL'); }, 10_000);
  try {
    if (node.process.connected) node.process.send({ type: 'shutdown' }, () => undefined);
    return (await node.exited).code;
  } finally {
    clearTimeout(kill);
  }
}

export async function runDevnet(directory: string): Promise<void> {
  const layout = await readLayout(resolve(directory));
  const nodes: Member[] = [];
  let stop!: () => void;
  // Node passes the signal name to listeners. Only a member exit should supply a race result.
  const stopped = new Promise<void>((done) => { stop = () => done(); });
  const onMessage = (message: unknown): void => {
    if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'shutdown') stop();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.once('disconnect', stop);
  process.on('message', onMessage);
  let stoppedCleanly: boolean;
  try {
    for (const n of layout) nodes.push(spawnNode(n.home, n.name));
    const failure = await Promise.race([stopped, ...nodes.map(async (n) => ({ name: n.name, ...await n.exited }))]);
    if (failure !== undefined) throw new Error(`${failure.name} stopped unexpectedly: ${failure.detail}`);
  } finally {
    const codes = await Promise.all(nodes.map(stopNode));
    stoppedCleanly = codes.every((code) => code === 0);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.off('disconnect', stop);
    process.off('message', onMessage);
  }
  if (!stoppedCleanly) throw new Error('one or more devnet processes did not shut down cleanly');
}
