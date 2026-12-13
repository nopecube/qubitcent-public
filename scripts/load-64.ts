import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CTX, QC_SUITE_1, DEFAULT_PARAMS, TX_TYPE, ValidatorSet, accountIdOf,
  chainIdOf, consKeyOf, encodeBody, encodeM, encodePolicy, encodeTx, hex,
  headerHash, paramsToJson, policyHash, registryForProfile, suiteKeygen, suiteSign, validatorAddress,
} from '@qubitcent/core';
import type { Bytes, Genesis, SuiteKeys } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import {
  BlockStore, BlockSync, ConsensusEngine, DEFAULT_MEMPOOL_CONFIG, FilePrivVal, InMemoryNetwork,
  Mempool, Metrics, QubitcentApp,
} from '@qubitcent/node';

const VALIDATORS = 64;
const QUORUM = Math.floor((2 * VALIDATORS) / 3) + 1;
const HEIGHTS = 2;
const TX_COUNT = 4;
const HEIGHT_LIMIT_MS = 150_000;
const RUN_LIMIT_MS = 240_000;
const MEMORY_LIMIT_BYTES = 5 * 1024 ** 3;
const RESULT_DIR = process.env.QUBITCENT_LOAD_OUT ?? resolve('measurements/raw/load-64');
const MONEY = 10n ** 12n;
const RESERVE = 10n ** 15n;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const silent = () => undefined;

let interrupted = false;
process.on('SIGINT', () => { interrupted = true; });
process.on('SIGTERM', () => { interrupted = true; });

interface Member {
  id: string;
  engine: ConsensusEngine;
  sync: BlockSync;
  app: QubitcentApp;
  mempool: Mempool;
  store: BlockStore;
  pv: FilePrivVal;
  metrics: Metrics;
  halts: string[];
  committedAppHashes: Map<bigint, string>;
}

interface HeightReport {
  height: number;
  elapsedMs: number;
  committedNodes: number;
  expectedNodes: number;
  sharedBlockIds: number;
  blockIds: string[];
  minCommitSignatures: number;
  maxCommitSignatures: number;
  quorumRequired: number;
  transactionCounts: number[];
  transactionResultCounts: number[];
  allAppsAtHeight: boolean;
  distinctNodeAppHashes: number;
  appHashes: string[];
  headerAppHashes: string[];
  successorHeaderMatchesAppHash: boolean | null;
  expectedTransactions: number;
  allTransactionResultsOk: boolean;
  validatorHaltCount: number;
  sampleMetrics: unknown;
  sampleCounts: unknown;
}

const main = async (): Promise<void> => {
  await mkdir(RESULT_DIR, { recursive: true });
  const keyRoot = await mkdtemp(join(RESULT_DIR, '.load64-keys-'));
  const began = performance.now();
  const startedAt = new Date().toISOString();
  const cpu0 = process.resourceUsage();
  const backend = createOpensslBackend();
  const report: Record<string, unknown> = {};
  const keys: SuiteKeys[] = [];
  const members: Member[] = [];
  const networks: InMemoryNetwork[] = [];
  const heightReports: HeightReport[] = [];
  let offered = 0;
  let accepted = 0;
  let txBytes = 0;
  let abortReason: string | null = null;
  let consensusStartedAt: number | null = null;
  let consensusEndedAt: number | null = null;

  try {
    const keygenAt = performance.now();
    for (let i = 0; i < VALIDATORS; i += 1) {
      if (interrupted) break;
      keys.push(await suiteKeygen(backend, QC_SUITE_1));
    }
    report.keygenMs = performance.now() - keygenAt;
    if (keys.length !== VALIDATORS) throw new Error(`interrupted during key generation (${keys.length}/${VALIDATORS})`);

    const policies = keys.map((k) => ({ suiteId: k.suiteId, pkA: k.a.publicKey, pkB: k.b.publicKey }));
    const consKeys = keys.map(consKeyOf);
    const genesis: Genesis = {
      chainName: 'qubitcent-load-64', networkProfile: 'devnet', addressHrp: 'tqc',
      genesisTimeMs: Date.now() - 10_000, params: paramsToJson(DEFAULT_PARAMS),
      genesisSupply: (MONEY * BigInt(VALIDATORS * 3) + RESERVE).toString(), reserve: RESERVE.toString(),
      accounts: policies.map((p) => ({ policy: hex(encodePolicy(p)), balance: (MONEY * 2n).toString() })),
      validators: policies.map((p, i) => ({ operatorPolicy: hex(encodePolicy(p)), consKey: hex(consKeys[i]!), selfBond: MONEY.toString() })),
    };
    const chainId = chainIdOf(genesis);
    const initApp = new QubitcentApp({ genesis, registry: registryForProfile('devnet'), backend, strict: true });
    const init = await initApp.initChain();
    const canonicalValidators = new ValidatorSet(init.validators.map((v) => ({
      address: validatorAddress(v.consKey), consKey: v.consKey, power: v.power, priority: 0n,
    })));
    const privateIndex = new Map(consKeys.map((key, index) => [hex(key), index]));
    const validatorIndex = new Map(canonicalValidators.validators.map((v, index) => [hex(v.consKey), index]));
    if (init.validators.length !== VALIDATORS || privateIndex.size !== VALIDATORS || validatorIndex.size !== VALIDATORS) {
      throw new Error('expected 64 unique active validators');
    }
    report.validatorSetSize = VALIDATORS;
    report.distinctConsensusKeys = privateIndex.size;
    report.quorumRequired = QUORUM;

    const txs: Bytes[] = [];
    for (let i = 0; i < TX_COUNT; i += 1) {
      const policy = policies[i]!;
      const recipient = accountIdOf(chainId, policies[(i + 1) % VALIDATORS]!);
      const m = encodeM({
        chainId, txType: TX_TYPE.TRANSFER, accountId: accountIdOf(chainId, policy),
        policyEpoch: 0, policyHash: policyHash(policy), sequence: 0n, expiryHeight: 1000n,
        maxFee: 10n ** 9n,
      }, encodeBody({ type: 'TRANSFER', recipient, amount: 1_000_000n }));
      const { sigA, sigB } = await suiteSign(backend, QC_SUITE_1, keys[i]!, m, CTX.tx);
      txs.push(encodeTx(m, { suiteId: QC_SUITE_1.id, sigA, sigB, reveal: policy }));
    }
    offered = txs.length;
    txBytes = txs.reduce((n, tx) => n + tx.length, 0);

    const network = new InMemoryNetwork();
    networks.push(network);
    const mempoolByValidator: Mempool[] = [];
    for (let i = 0; i < VALIDATORS; i += 1) {
      if (interrupted) throw new Error('interrupted while constructing validator engines');
      if (process.memoryUsage().rss > MEMORY_LIMIT_BYTES) {
          abortReason = 'process RSS exceeded the 5 GiB safety cap during setup';
        throw new Error(abortReason);
      }
      const app = new QubitcentApp({ genesis, registry: registryForProfile('devnet'), backend, strict: true });
      await app.initChain();
      const mempool = new Mempool({ app, config: DEFAULT_MEMPOOL_CONFIG });
      mempoolByValidator.push(mempool);
      const id = `v${String(i).padStart(2, '0')}`;
      const dir = join(keyRoot, id);
      await FilePrivVal.addKeyFile(dir, keys[i]!);
      const pv = await FilePrivVal.open(dir, backend, { chainId, log: silent });
      const store = new BlockStore(null);
      const metrics = new Metrics();
      const transport = network.join(id);
      const engine = new ConsensusEngine({
        chainId, genesis, app, mempool, privval: pv, transport, store, backend,
        config: {
          proposeMs: 5000, proposeDeltaMs: 1000, prevoteMs: 5000, prevoteDeltaMs: 1000,
          precommitMs: 5000, precommitDeltaMs: 1000, commitMs: 500,
          createEmptyBlocks: true, emptyBlockIntervalMs: 60_000,
        },
        metrics, genesisValidators: init.validators,
      });
      const sync = new BlockSync({ engine, transport, store, log: silent });
      const halts: string[] = [];
      const committedAppHashes = new Map<bigint, string>();
      engine.on('block', (stored) => committedAppHashes.set(stored.block.header.height, hex(app.info().lastAppHash)));
      engine.on('halt', (h) => {
        halts.push(`${h.reason}: ${String(h.error)}`);
        void sync.stop();
      });
      members.push({ id, engine, sync, app, mempool, store, pv, metrics, halts, committedAppHashes });
    }
    report.engineInstancesConstructed = members.length;
    report.independentAppInstances = new Set(members.map((m) => m.app)).size;
    report.independentBlockStores = new Set(members.map((m) => m.store)).size;
    report.independentSigners = new Set(members.map((m) => m.pv)).size;
    if (members.length !== VALIDATORS) throw new Error('64 engine construction was incomplete');

    const proposer = canonicalValidators.proposer();
    const proposerIndex = privateIndex.get(hex(proposer.consKey));
    if (proposerIndex === undefined) throw new Error('initial proposer was not in the generated validator set');
    const mempoolAt = performance.now();
    const txChecks = await Promise.all(txs.map((tx) => mempoolByValidator[proposerIndex]!.add(tx)));
    accepted = txChecks.filter((x) => x.ok).length;
    report.firstHeightTransactionIngressMs = performance.now() - mempoolAt;
    if (accepted !== txs.length) throw new Error('one or more signed transfers failed proposer mempool validation');

    const startAt = performance.now();
    consensusStartedAt = startAt;
    await Promise.all(members.map(async (m) => {
      await m.engine.start();
      m.sync.start();
    }));
    report.allEnginesStartedMs = performance.now() - startAt;
    for (let height = 1; height <= HEIGHTS; height += 1) {
      const phaseAt = performance.now();
      const deadline = Math.min(Date.now() + HEIGHT_LIMIT_MS, Date.now() + Math.max(1, RUN_LIMIT_MS - (performance.now() - began)));
      while (!interrupted && Date.now() < deadline && members.some((m) => m.store.height() < BigInt(height))) {
        if (process.memoryUsage().rss > MEMORY_LIMIT_BYTES) {
          abortReason = 'process RSS exceeded the 5 GiB safety cap during consensus';
          interrupted = true;
          break;
        }
        await delay(150);
      }
      const elapsedMs = performance.now() - phaseAt;
      const records = await Promise.all(members.map((m) => m.store.load(BigInt(height))));
      const present = records.filter((r) => r !== null);
      const headerAppHashes = [...new Set(present.map((r) => hex(r!.block.header.appHash)))];
      const blockIds = [...new Set(present.map((r) => hex(headerHash(r!.block.header))))];
      const sigCounts = present.map((r) => r!.commit.signatures.filter((s) => s.signature !== null).length);
      const txCounts = present.map((r) => r!.block.txs.length);
      const resultCounts = records.map((r) => r?.results.length ?? 0);
      const appsAtHeight = members.map((m) => m.committedAppHashes.has(BigInt(height)));
      const committedAppHashes = members.flatMap((m) => {
        const appHash = m.committedAppHashes.get(BigInt(height));
        return appHash === undefined ? [] : [appHash];
      });
      heightReports.push({
        height, elapsedMs, committedNodes: present.length, expectedNodes: VALIDATORS,
        sharedBlockIds: blockIds.length, blockIds, headerAppHashes,
        minCommitSignatures: sigCounts.length ? Math.min(...sigCounts) : 0,
        maxCommitSignatures: sigCounts.length ? Math.max(...sigCounts) : 0,
        quorumRequired: QUORUM, transactionCounts: [...new Set(txCounts)],
        transactionResultCounts: [...new Set(resultCounts)], allAppsAtHeight: appsAtHeight.every(Boolean),
        distinctNodeAppHashes: new Set(committedAppHashes).size,
        appHashes: committedAppHashes, successorHeaderMatchesAppHash: null,
        expectedTransactions: height === 1 ? TX_COUNT : 0,
        allTransactionResultsOk: present.every((r) => r!.results.every((tx) => tx.code === 'OK')),
        validatorHaltCount: members.reduce((n, m) => n + m.halts.length, 0),
        sampleMetrics: members[0]?.metrics.summary(), sampleCounts: members[0]?.metrics.counts(),
      });
      if (present.length !== VALIDATORS || sigCounts.some((n) => n < QUORUM) || blockIds.length !== 1) break;
    }
    consensusEndedAt = performance.now();
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
  } finally {
    for (const m of members) await m.sync.stop();
    for (const m of members) await m.engine.stop().catch(() => undefined);
    for (const m of members) await m.pv.close().catch(() => undefined);
    for (const n of networks) n.close();
    await rm(keyRoot, { recursive: true, force: true });
  }

  for (const heightReport of heightReports) {
    if (heightReport.height >= HEIGHTS) continue;
    const nextRecords = await Promise.all(members.map((m) => m.store.load(BigInt(heightReport.height + 1))));
    heightReport.successorHeaderMatchesAppHash = nextRecords.every((next, index) => next !== null &&
      heightReport.appHashes[index] !== undefined && hex(next.block.header.appHash) === heightReport.appHashes[index]);
  }

  const cpu1 = process.resourceUsage();
  const elapsedMs = performance.now() - began;
  const completeHeights = heightReports.filter((h) => h.committedNodes === VALIDATORS && h.sharedBlockIds === 1).length;
  const txsInSharedBlocks = heightReports.reduce((n, h) => h.committedNodes === VALIDATORS && h.sharedBlockIds === 1
    ? n + (Array.isArray(h.transactionCounts) ? Number(h.transactionCounts[0] ?? 0) : 0) : n, 0);
  const failures: string[] = [];
  if (heightReports.length !== HEIGHTS) failures.push(`completed ${heightReports.length} of ${HEIGHTS} measured heights`);
  for (const [index, h] of heightReports.entries()) {
    if (h.committedNodes !== VALIDATORS) failures.push(`height ${index + 1}: only ${String(h.committedNodes)} of ${VALIDATORS} nodes committed`);
    if (h.sharedBlockIds !== 1) failures.push(`height ${index + 1}: nodes did not share exactly one block ID`);
    if (h.distinctNodeAppHashes !== 1) failures.push(`height ${index + 1}: committed app hashes differ across nodes`);
    if (h.minCommitSignatures < QUORUM) failures.push(`height ${index + 1}: commit signer count below quorum`);
    if (h.validatorHaltCount !== 0) failures.push(`height ${index + 1}: one or more engines halted`);
    if (h.allAppsAtHeight !== true || h.distinctNodeAppHashes !== 1) failures.push(`height ${index + 1}: committed app state differs across nodes`);
    if (index < HEIGHTS - 1 && h.successorHeaderMatchesAppHash !== true) failures.push(`height ${index + 1}: successor header does not commit the prior execution app hash`);
    if (h.allTransactionResultsOk !== true) failures.push(`height ${index + 1}: a transaction result was not OK`);
    const expectedTxs = index === 0 ? TX_COUNT : 0;
    if (!Array.isArray(h.transactionCounts) || h.transactionCounts.length !== 1 || h.transactionCounts[0] !== expectedTxs) failures.push(`height ${index + 1}: committed transaction count differs from expected`);
    if (!Array.isArray(h.transactionResultCounts) || h.transactionResultCounts.length !== 1 || h.transactionResultCounts[0] !== expectedTxs) failures.push(`height ${index + 1}: transaction result count differs from expected`);
  }
  if (interrupted) failures.push(abortReason ?? 'run was interrupted');
  if (typeof report.error === 'string') failures.push(report.error);
  Object.assign(report, {
    schema: 'qubitcent-load-64/3', startedAt, elapsedMs,
    transactionBatch: { offered, acceptedByProposer: accepted, encodedBytes: txBytes },
    heightReports, sharedCommittedHeights: completeHeights,
    status: failures.length === 0 ? 'PASS' : 'INCOMPLETE', failures,
    endToEndTransactionsPerSecond: txsInSharedBlocks / Math.max(0.001, elapsedMs / 1000),
    endToEndBlocksPerSecond: completeHeights / Math.max(0.001, elapsedMs / 1000),
    consensusWallClockMs: consensusStartedAt === null || consensusEndedAt === null ? null : consensusEndedAt - consensusStartedAt,
    environment: {
      node: process.versions.node, openssl: process.versions.openssl,
      platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model ?? 'unknown',
      logicalCores: cpus().length, memoryBytes: totalmem(),
    },
    resources: {
      rssBytes: process.memoryUsage().rss, heapUsedBytes: process.memoryUsage().heapUsed,
      peakRssBytes: cpu1.maxRSS * 1024,
      userCpuMs: (cpu1.userCPUTime - cpu0.userCPUTime) / 1000,
      systemCpuMs: (cpu1.systemCPUTime - cpu0.systemCPUTime) / 1000,
    },
    blocksAppliedThroughSync: members.reduce((sum, m) => sum + m.sync.applied(), 0),
    topology: '64 independent ConsensusEngine instances with distinct generated QC-SUITE-1 signers, app ledgers and block stores, connected by full-mesh in-process encoded-message transport on one Mac host and one Node.js process.',
    limits: [
      'Height 1 contains four distinct real signed transfers; height 2 is a real empty-block consensus height.',
      `Target: ${HEIGHTS} heights. The run is capped at 240 seconds total, 150 seconds per height, SIGINT/SIGTERM, or 5 GiB RSS; incomplete outcomes are marked INCOMPLETE and return nonzero.`,
      'Header appHash is checked against the next height because each block header commits the state before that block executes; final-height execution hashes are compared across all nodes.',
      'One host and in-memory transport do not measure independent-machine networking, disk persistence, or production topology.',
      'Ephemeral private keys are mode-restricted, never logged, and removed in finally.',
    ],
    interrupted, abortReason,
  });
  await writeFile(join(RESULT_DIR, 'load-64.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (failures.length > 0) process.exitCode = interrupted ? 130 : 1;
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
