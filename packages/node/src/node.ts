import { lstat, open, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { HASH_BYTES, QC_SUITE_1, ValidatorSet, chainIdOf, encodeCommit, encodeHeader, equal, genesisValidatorQuorum, headerHash, hex, paramsFromJson, parseGenesis, registryForProfile, resultsHash, validateBlock, validatorAddress, verifyCommit } from '@qubitcent/core';
import type { Block, Bytes, Commit, CryptoBackend, FinalizeOutput, Genesis, InvariantReport, ValidatorUpdate } from '@qubitcent/core';
import { createOpensslBackend } from '@qubitcent/core/openssl';
import { QubitcentApp } from './app/app.ts';
import type { FinalizeRequest } from './app/app.ts';
import { checkRpcMode, defaultLogger, nodePaths } from './config.ts';
import type { Logger, NodeConfig } from './config.ts';
import { ConflictingCommitError, ConsensusEngine, expectedBlockProposer, finalizeRequestOf } from './consensus/engine.ts';
import type { EngineHalt } from './consensus/engine.ts';
import { Mempool } from './mempool/mempool.ts';
import { Metrics } from './metrics.ts';
import { TcpTransport } from './p2p/tcp.ts';
import { TxGossip } from './p2p/tx-gossip.ts';
import { FilePrivVal } from './privval/privval.ts';
import { retainFrom } from './retention.ts';
import { RpcServer } from './rpc/server.ts';
import type { NodeStatus, PenaltyEntry, RpcSource, TxLocation, VotingPowerStatus } from './rpc/server.ts';
import { writeAtomic, writeNewFile } from './store/atomic.ts';
import { BlockStore, StoreError } from './store/block-store.ts';
import type { StoredBlock, StoredMeta } from './store/block-store.ts';
import type { Snapshot } from './store/snapshot.ts';
import { DENSE_BOOTSTRAP_HEIGHT, StateStore } from './store/state-store.ts';
import { BlockSync } from './sync/block-sync.ts';
import { requireMainnetLaunch } from './trust/launch.ts';
import { FinalityTracker } from './trust/finality.ts';
import { activeSnapshotPaths, beginSnapshotSync, SnapshotSyncUnavailableError, snapshotGeneration } from './trust/snapshot-sync.ts';

export interface NodeStartOptions {
  /** Warnings and errors go to stderr by default; tests pass a silent logger (ruling 11). */
  log?: Logger;
}

const PENALTY_KINDS: ReadonlySet<string> = new Set(['SLASHED', 'JAILED', 'UNJAILED', 'TOMBSTONED']);

/** Transaction locations, penalty events and block times of the stored heights. */
interface HistoryIndex {
  readonly txs: Map<string, TxLocation>;
  /** Ascending by height. */
  readonly penalties: PenaltyEntry[];
  /** Block time by height, for the pruning window. */
  readonly times: Map<bigint, bigint>;
}

const newHistoryIndex = (): HistoryIndex => ({ txs: new Map(), penalties: [], times: new Map() });

function indexEntry(index: HistoryIndex, h: bigint, m: StoredMeta): void {
  m.results.forEach((result, i) => {
    if (result.txId.length > 0) index.txs.set(hex(result.txId), { height: h, index: i, result });
  });
  for (const ev of m.events) if (PENALTY_KINDS.has(ev.kind)) index.penalties.push({ height: h, kind: ev.kind, data: ev.data });
  index.times.set(h, m.timeMs);
}

const metaOf = (s: StoredBlock): StoredMeta => ({ timeMs: s.block.header.timeMs, results: s.results, events: s.events });
const CONFLICT_FILE = 'consensus-conflict.json';
const SNAPSHOT_OBSERVER_ONLY_FILE = 'snapshot-sync-observer-only.json';
const FINALITY_REFRESH_MS = 30_000;

// Validator updates create a new set. Reuse its immutable summary across polls and height transitions.
const votingPowerCache = new WeakMap<ValidatorSet, VotingPowerStatus>();
function votingPowerAt(engine: ConsensusEngine, height: bigint): VotingPowerStatus {
  const set = engine.validatorsAt(height);
  const cached = votingPowerCache.get(set);
  const at = height.toString(10);
  if (cached?.height === at) return cached;
  const quorum = genesisValidatorQuorum(set.validators);
  const summary = Object.freeze({
    height: at,
    validatorKeys: set.validators.length,
    totalVotingPower: quorum.totalVotingPower.toString(10),
    minimumCommitPower: quorum.minimumCommitPower.toString(10),
    minimumBlockingPower: quorum.minimumBlockingPower.toString(10),
    minimumCommitKeys: quorum.minimumCommitKeys,
    minimumBlockingKeys: quorum.minimumBlockingKeys,
    twoKeysCanBlock: quorum.minimumBlockingKeys <= 2,
  });
  votingPowerCache.set(set, summary);
  return summary;
}

/** An app that keeps the invariant report of the last finalized block (GET /invariants). */
class ReportingApp extends QubitcentApp {
  lastReport: InvariantReport | null = null;

  override async finalizeBlock(r: FinalizeRequest): Promise<FinalizeOutput> {
    const out = await super.finalizeBlock(r);
    this.lastReport = out.invariants;
    return out;
  }
}

let versionText: Promise<string> | undefined;
const nodeVersion = (): Promise<string> =>
  (versionText ??= readFile(new URL('../../../package.json', import.meta.url), 'utf8').then((t) => `qubitcent/${(JSON.parse(t) as { version: string }).version}`));

/** Reads genesis.json; the app checks its content on initChain. */
const readGenesis = async (path: string): Promise<{ genesis: Genesis; text: string }> => {
  const bytes = await readFile(path);
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { genesis: parseGenesis(text), text };
  } catch (e) {
    throw new Error(`${path}: invalid genesis: ${(e as Error).message}`, { cause: e });
  }
};

/** Start fails when OpenSSL cannot run either algorithm of QC-SUITE-1; there is no other backend (ruling 5). */
const probeBackend = async (backend: CryptoBackend): Promise<void> => {
  for (const algo of [QC_SUITE_1.algoA, QC_SUITE_1.algoB]) {
    try {
      await backend.keygen(algo);
    } catch (e) {
      throw new Error(`OpenSSL cannot run ${algo}: ${(e as Error).message}`);
    }
  }
};

interface Started {
  config: NodeConfig;
  log: Logger;
  genesis: Genesis;
  genesisText: string;
  chainId: Bytes;
  version: string;
  app: ReportingApp;
  blocks: BlockStore;
  stateStore: StateStore;
  privval: FilePrivVal | null;
  finality: FinalityTracker;
  genesisValidators: ValidatorUpdate[] | undefined;
  observerOnly: boolean;
  /** Built during the verified replay; absent when the store was not replayed at startup. */
  index?: HistoryIndex;
}

/**
 * A running node (Task 20 ruling 5): the app restored from the state store and the block store, then the
 * mempool, the TCP transport, the consensus engine, block sync and the RPC server. After every block the
 * state is saved (the block store first); a failed save halts the engine.
 */
export class QubitcentNode {
  readonly config: NodeConfig;
  readonly chainId: Bytes;
  readonly genesis: Genesis;
  readonly app: QubitcentApp;
  readonly blocks: BlockStore;
  readonly stateStore: StateStore;
  readonly mempool: Mempool;
  readonly metrics = new Metrics();
  readonly #log: Logger;
  readonly #version: string;
  readonly #genesisText: string;
  readonly #app: ReportingApp;
  readonly #privval: FilePrivVal | null;
  readonly #finality: FinalityTracker;
  readonly #observerOnly: boolean;
  #transport: TcpTransport | null = null;
  #txGossip: TxGossip | null = null;
  #engine: ConsensusEngine | null = null;
  #sync: BlockSync | null = null;
  #rpc: RpcServer | null = null;
  #halt: EngineHalt | null = null;
  #conflictWrite: Promise<void> | null = null;
  #finalityTimer: ReturnType<typeof setInterval> | null = null;
  #finalityJob: Promise<void> | null = null;
  #stopping: Promise<void> | null = null;
  /** The height of the last block whose commit finished (mempool cleaned): until then the app may be ahead of the mempool. */
  #announced: bigint;
  #announcedAppHash: Bytes;
  #latestTimeMs: bigint;
  #settleWaiters: (() => void)[] = [];
  readonly #txIndex: Map<string, TxLocation>;
  /** Ascending by height. */
  #penalties: PenaltyEntry[];
  readonly #blockTimes: Map<bigint, bigint>;
  /** True when startup replay already indexed the whole store. */
  readonly #indexed: boolean;

  private constructor(s: Started) {
    this.config = s.config;
    this.chainId = s.chainId;
    this.genesis = s.genesis;
    this.app = s.app;
    this.#app = s.app;
    this.blocks = s.blocks;
    this.stateStore = s.stateStore;
    this.#log = s.log;
    this.#version = s.version;
    this.#genesisText = s.genesisText;
    this.#privval = s.privval;
    this.#finality = s.finality;
    this.#observerOnly = s.observerOnly;
    this.mempool = new Mempool({ app: s.app, config: s.config.mempool });
    this.#announced = s.app.info().lastHeight;
    this.#announcedAppHash = s.app.info().lastAppHash;
    this.#latestTimeMs = s.app.state().lastBlockTimeMs;
    this.#txIndex = s.index?.txs ?? new Map();
    this.#penalties = s.index?.penalties ?? [];
    this.#blockTimes = s.index?.times ?? new Map();
    this.#indexed = s.index !== undefined;
  }

  static async start(config: NodeConfig, o: NodeStartOptions = {}): Promise<QubitcentNode> {
    checkRpcMode(config);
    const log = o.log ?? defaultLogger;
    const paths = nodePaths(config.home);
    const conflictPath = join(paths.state, CONFLICT_FILE);
    const unresolvedConflict = await lstat(conflictPath).then(() => true, (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return false;
      throw e;
    });
    if (unresolvedConflict) throw new StoreError('CONFLICT', `resolve the recorded consensus conflict at ${conflictPath} before restarting`);
    const { genesis, text } = await readGenesis(paths.genesis);
    const chainId = chainIdOf(genesis);
    const backend = createOpensslBackend();
    await probeBackend(backend);
    const version = await nodeVersion();
    const observerOnlyPath = join(paths.state, SNAPSHOT_OBSERVER_ONLY_FILE);
    let observerOnly = await lstat(observerOnlyPath).then(() => true, (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return false;
      throw e;
    });
    if (observerOnly) log('warn', `signing remains disabled by ${observerOnlyPath}`);
    if (config.validator && !observerOnly && genesis.networkProfile === 'mainnet') {
      await requireMainnetLaunch(config.home, genesis, backend);
    }
    let privval = config.validator && !observerOnly
      ? await FilePrivVal.open(paths.privval, backend, { chainId, log: (m) => log('warn', m) }) : null;
    let node: QubitcentNode | null = null;
    try {
      if (genesis.networkProfile === 'mainnet' && privval !== null && privval.consKeys().length === 0) {
        throw new Error('mainnet validator has no signing key (use validator=false to observe)');
      }
      const data = dirname(paths.state);
      const active = await activeSnapshotPaths(data, chainId);
      const canonicalEmpty = async (): Promise<boolean> =>
        new BlockStore(paths.blocks).height() === 0n && await new StateStore(paths.state).load() === null;
      if (active !== null && !(await canonicalEmpty())) {
        throw new Error('both the original and the activated snapshot stores contain data');
      }
      let blocks = new BlockStore((active ?? paths).blocks);
      let stateStore = new StateStore((active ?? paths).state);
      let app = newApp(genesis, backend);
      let genesisValidators: ValidatorUpdate[] | undefined;
      let index: HistoryIndex | undefined;
      if (active === null && config.stateSync && blocks.height() === 0n && await stateStore.load() === null) {
        try {
          ({ blocks, stateStore, app } = await restoreSnapshot(data, config, genesis, chainId, backend, canonicalEmpty));
        } catch (error) {
          if (!(error instanceof SnapshotSyncUnavailableError) || !(await canonicalEmpty())) throw error;
          log('warn', `snapshot sync unavailable; starting an unverified P2P observer: ${error.message}`);
          // Never let an empty fallback chain use a configured validator key. Signing resumes only
          // after catch-up is verified, the node is stopped, and the operator clears the durable guard.
          if (config.validator && !observerOnly) {
            await writeNewFile(observerOnlyPath, JSON.stringify({ version: 1, chainId: hex(chainId), reason: 'SNAPSHOT_SYNC_UNAVAILABLE' }), 0o600);
            if (process.platform !== 'win32') {
              const directory = await open(paths.state, 'r');
              try {
                await directory.sync();
              } finally {
                await directory.close();
              }
            }
            observerOnly = true;
          }
          await privval?.close();
          privval = null;
          ({ genesisValidators, index } = await restore(app, blocks, stateStore, genesis, backend, config.archive));
        }
      } else {
        ({ genesisValidators, index } = await restore(app, blocks, stateStore, genesis, backend, config.archive));
      }
      const finality = new FinalityTracker({ chainId, backend, trustPeriodMs: app.chain().params.trustPeriodMs, ...config.trust });
      node = new QubitcentNode({
        config, log, genesis, genesisText: text, chainId, version, app, blocks, stateStore, privval, genesisValidators, finality, observerOnly, index,
      });
      await node.#build(backend, genesisValidators);
      return node;
    } catch (e) {
      if (node !== null) await node.stop().catch(() => undefined);
      else await privval?.close().catch(() => undefined);
      throw e;
    }
  }

  async #build(backend: CryptoBackend, genesisValidators: ValidatorUpdate[] | undefined): Promise<void> {
    const c = this.config;
    // The verified replay already read every block. Only a store activated by snapshot sync is read again.
    if (!this.#indexed) await this.#buildIndexes();
    const tls = c.p2pTls === undefined ? undefined : {
      key: await readFile(c.p2pTls.keyPath),
      cert: await readFile(c.p2pTls.certPath),
      ca: await readFile(c.p2pTls.caPath),
    };
    const transport = await TcpTransport.listen({
      id: c.moniker, host: c.listenHost, port: c.p2pPort, peers: c.peers, chainId: this.chainId, tls, log: this.#log,
      compactProposals: c.compactProposals === true && this.genesis.networkProfile !== 'mainnet',
    });
    this.#transport = transport;
    this.#txGossip = new TxGossip(this.mempool, transport);
    this.mempool.onBadPeer((peer) => transport.disconnect(peer, 'invalid transactions'));
    const engine = new ConsensusEngine({
      chainId: this.chainId,
      genesis: this.genesis,
      app: this.app,
      mempool: this.mempool,
      privval: this.#privval,
      transport,
      store: this.blocks,
      backend,
      config: c.engine,
      metrics: this.metrics,
      genesisValidators,
      consensusJournalPath: join(nodePaths(c.home).state, 'consensus-journal.json'),
      afterCommit: (s) => this.#afterCommit(s),
    });
    this.#engine = engine;
    const sync = new BlockSync({ engine, transport, store: this.blocks, log: this.#log });
    this.#sync = sync;
    this.#app.onHalt((e) => {
      if (e.report !== null) this.#app.lastReport = e.report;
    });
    engine.on('block', (s) => {
      this.#announced = s.block.header.height;
      this.#announcedAppHash = this.app.info().lastAppHash;
      this.#latestTimeMs = s.block.header.timeMs;
      this.#settle();
      this.#rpc?.publish('block', {
        height: s.block.header.height,
        hashHex: hex(headerHash(s.block.header)),
        txs: s.block.txs.length,
        timeMs: s.block.header.timeMs,
        appHashHex: hex(s.block.header.appHash),
      });
    });
    engine.on('step', (st) => this.#rpc?.publish('step', st));
    engine.on('halt', (h) => {
      this.#halt = h;
      this.#finality.halt(h.reason);
      this.#rpc?.publish('finality', this.#finality.current());
      this.#log('error', `node ${c.moniker}: engine halted (${h.reason}): ${(h.error as Error)?.message ?? String(h.error)}`);
      if (h.error instanceof ConflictingCommitError) {
        const { proof } = h.error;
        const path = join(nodePaths(c.home).state, CONFLICT_FILE);
        const record = JSON.stringify({
          chainId: hex(this.chainId),
          height: proof.height.toString(10),
          local: { header: hex(encodeHeader(proof.local.header)), commit: hex(encodeCommit(proof.local.commit)) },
          competing: { header: hex(encodeHeader(proof.competing.header)), commit: hex(encodeCommit(proof.competing.commit)) },
        });
        this.#conflictWrite = writeAtomic(path, record, 0o600).catch((e: unknown) => {
          this.#log('error', `could not persist consensus conflict at ${path}: ${(e as Error).message}`);
        });
      }
      void sync.stop();
      this.#settle();
    });
    this.mempool.on('tx', (_tx, r) => this.#rpc?.publish('tx', { txIdHex: hex(r.txId), code: r.code }));
    await engine.start();
    sync.start();
    const source: RpcSource = {
      status: () => this.status(),
      genesisText: this.#genesisText,
      hrp: this.genesis.addressHrp,
      app: this.app,
      mempool: this.mempool,
      txGossip: this.#txGossip,
      store: this.blocks,
      stateStore: this.stateStore,
      metrics: this.metrics,
      transport,
      txLocation: (id) => this.#txIndex.get(id) ?? null,
      penalties: (limit) => this.#penalties.slice(-limit).reverse(),
      invariants: () => this.#invariants(),
      settled: () => this.#settled(),
    };
    this.#rpc = await RpcServer.listen({
      host: c.rpcHost ?? '127.0.0.1', port: c.rpcPort, rpcMode: c.rpcMode, corsOrigins: c.corsOrigins, source, log: this.#log,
    });
    if (c.trust.sources.length > 0 || (c.trust.manual?.length ?? 0) > 0) {
      this.#refreshFinality();
      this.#finalityTimer = setInterval(() => this.#refreshFinality(), FINALITY_REFRESH_MS);
      this.#finalityTimer.unref();
    }
  }

  /** Bound ports (the configured ones may be 0). */
  rpcPort(): number {
    if (this.#rpc === null) throw new Error('the RPC server is not running');
    return this.#rpc.port();
  }

  p2pPort(): number {
    if (this.#transport === null) throw new Error('the transport is not running');
    return this.#transport.port();
  }

  get engine(): ConsensusEngine {
    if (this.#engine === null) throw new Error('the engine is not running');
    return this.#engine;
  }

  get transport(): TcpTransport {
    if (this.#transport === null) throw new Error('the transport is not running');
    return this.#transport;
  }

  get sync(): BlockSync {
    if (this.#sync === null) throw new Error('block sync is not running');
    return this.#sync;
  }

  /** The engine halt, or null while it runs. */
  halted(): EngineHalt | null {
    return this.#halt;
  }

  status(): NodeStatus {
    const st = this.#engine?.state();
    return {
      chainIdHex: hex(this.chainId),
      chainName: this.genesis.chainName,
      moniker: this.config.moniker,
      height: this.#announced.toString(10),
      round: st?.round ?? 0,
      step: this.#halt !== null ? 'HALTED' : (st?.step ?? 'NEW_HEIGHT'),
      ...(st?.signingPausedUntil == null ? {} : { signingPausedUntil: st.signingPausedUntil.toString(10) }),
      ...(this.#observerOnly ? { signingDisabledReason: 'SNAPSHOT_OBSERVER_ONLY' as const } : {}),
      appHashHex: hex(this.#announcedAppHash),
      latestBlockTimeMs: this.#latestTimeMs.toString(10),
      catchingUp: this.#sync?.catchingUp() ?? false,
      peers: this.#transport?.peers().length ?? 0,
      mempool: this.mempool.size(),
      votingPower: st === undefined ? null : {
        current: votingPowerAt(this.engine, st.height),
        next: votingPowerAt(this.engine, st.height + 1n),
      },
      finality: this.#finality.current(BigInt(Date.now())),
      invariants: this.#invariants().status,
      version: this.#version,
    };
  }

  /** Reverse order of start: RPC, block sync, engine, transport, privval. Idempotent. */
  stop(): Promise<void> {
    this.#stopping ??= (async () => {
      if (this.#finalityTimer !== null) clearInterval(this.#finalityTimer);
      await this.#rpc?.close();
      this.#txGossip?.close();
      await this.#sync?.stop();
      await this.#engine?.stop();
      await this.#conflictWrite;
      await this.#transport?.close();
      await this.#privval?.close();
      this.#settle();
      await this.#finalityJob;
    })();
    return this.#stopping;
  }

  // ------------------------------------------------------------ commits and indexes

  #refreshFinality(): void {
    if (this.#finalityJob !== null || this.#halt !== null || this.#stopping !== null) return;
    const old = this.#finality.current();
    this.#finalityJob = this.#finality.refresh(this.blocks, BigInt(Date.now())).then((current) => {
      if (!isDeepStrictEqual(old, current)) this.#rpc?.publish('finality', current);
    }).catch((e: unknown) => {
      this.#log('warn', `could not refresh finality: ${(e as Error).message}`);
    }).finally(() => { this.#finalityJob = null; });
  }

  /**
   * Ruling 6: persist the committed state, a short bootstrap checkpoint and periodic snapshots. A node that
   * is not an archive then prunes the heights that neither the retention window nor a checkpoint needs.
   */
  async #afterCommit(s: StoredBlock): Promise<void> {
    const h = s.block.header.height;
    await this.stateStore.save(this.app.state(), this.app.info().lastAppHash, h);
    const checkpoint = h === DENSE_BOOTSTRAP_HEIGHT || h % BigInt(this.config.snapshotInterval) === 0n;
    if (checkpoint) await this.stateStore.saveSnapshot(this.app.exportSnapshot());
    this.#index(s);
    if (checkpoint && !this.config.archive) await this.#prune(s);
  }

  #index(s: StoredBlock): void {
    indexEntry({ txs: this.#txIndex, penalties: this.#penalties, times: this.#blockTimes }, s.block.header.height, metaOf(s));
  }

  /**
   * Deletes the heights that neither a restart nor the retention window needs (retention.ts): a restart
   * starts from the newest checkpoint below the top, so every height from the second-newest checkpoint up
   * stays, with every height whose time is within max(unbondingMs, evidenceMaxAgeMs) of it. Pruning is
   * housekeeping: a failure is logged and consensus continues with the extra blocks on disk.
   */
  async #prune(newest: StoredBlock): Promise<void> {
    const { params } = this.app.chain();
    const top = newest.block.header.height;
    try {
      const retain = retainFrom({
        base: this.blocks.base(),
        checkpoints: (await this.stateStore.snapshotHeights()).filter((x) => x <= top),
        retentionMs: params.unbondingMs > params.evidenceMaxAgeMs ? params.unbondingMs : params.evidenceMaxAgeMs,
        timeAt: (h) => this.#blockTimes.get(h),
      });
      if (retain === null) return;
      await this.blocks.prune(retain);
    } catch (e) {
      this.#log('warn', `pruning failed: ${(e as Error).message}`);
    }
    const base = this.blocks.base();
    for (const [id, location] of this.#txIndex) if (location.height < base) this.#txIndex.delete(id);
    for (const h of this.#blockTimes.keys()) if (h < base) this.#blockTimes.delete(h);
    if (this.#penalties.length > 0 && this.#penalties[0]!.height < base) this.#penalties = this.#penalties.filter((p) => p.height >= base);
  }

  async #buildIndexes(): Promise<void> {
    const top = this.blocks.height();
    for (let h = this.blocks.base(); h >= 1n && h <= top; h++) {
      const m = await this.blocks.loadMeta(h);
      if (m === null) continue;
      indexEntry({ txs: this.#txIndex, penalties: this.#penalties, times: this.#blockTimes }, h, m);
      if (h === top) this.#latestTimeMs = m.timeMs;
    }
  }

  #invariants(): { status: 'ok' | 'violated'; report: InvariantReport | null } {
    const report = this.#app.lastReport;
    const violated = (report !== null && report.violations.length > 0) || this.#halt?.reason === 'INVARIANT';
    return { status: violated ? 'violated' : 'ok', report };
  }

  #isSettled(): boolean {
    return this.#halt !== null || this.#stopping !== null || this.app.info().lastHeight <= this.#announced;
  }

  #settle(): void {
    if (!this.#isSettled()) return;
    const ws = this.#settleWaiters;
    this.#settleWaiters = [];
    for (const w of ws) w();
  }

  async #settled(): Promise<void> {
    while (!this.#isSettled()) await new Promise<void>((r) => this.#settleWaiters.push(r));
  }
}

/**
 * Replays from the configured genesis before allowing the node to sign or serve the store.
 * A local state file is a consistency check, not a trusted checkpoint.
 */
const newApp = (genesis: Genesis, backend: CryptoBackend): ReportingApp =>
  new ReportingApp({ genesis, registry: registryForProfile(genesis.networkProfile), backend, strict: true });

/** Replay an archive without startup, state writes, signing services or peer connections. */
export async function reviewTestnetArchive(
  genesis: Genesis, blocks: BlockStore,
  afterBlock: (entry: StoredBlock, previous: StoredBlock | null) => Promise<void>,
): Promise<void> {
  if (genesis.networkProfile !== 'testnet' || genesis.addressHrp !== 'tqc') throw new Error('expected testnet/tqc');
  if (blocks.base() !== 1n) throw new StoreError('MISSING_BLOCKS', 'review requires a full archive from height 1');
  const backend = createOpensslBackend();
  await replayHistory(newApp(genesis, backend), blocks, genesis, backend, blocks.height(), h => blocks.load(h), { afterBlock });
}

const restore = async (
  app: QubitcentApp,
  blocks: BlockStore,
  stateStore: StateStore,
  genesis: Genesis,
  backend: CryptoBackend,
  archive: boolean,
): Promise<{ genesisValidators: ValidatorUpdate[] | undefined; index: HistoryIndex }> => {
  const top = blocks.height();
  const saved = await stateStore.load();
  const index = newHistoryIndex();
  if (saved !== null && saved.height > top) throw new StoreError('STATE_AHEAD', `the state is at height ${saved.height}, the block store at ${top}`);
  const checkSaved = (height: bigint): void => {
    if (saved?.height === height && (
      !equal(saved.appHash, app.info().lastAppHash) || saved.state.lastBlockTimeMs !== app.state().lastBlockTimeMs
    )) throw new StoreError('APPHASH_MISMATCH', `saved state at ${height} disagrees with verified replay`);
  };
  // An archive verifies its whole history on every start. Other nodes start from the newest checkpoint
  // below the top and verify every height after it (docs/storage-checkpoint-proposal.md).
  const checkpoint = archive || top === 0n ? null : await findCheckpoint(blocks, stateStore, top, chainIdOf(genesis));
  if (checkpoint !== null) {
    const H = checkpoint.prev.block.header.height;
    for (let h = blocks.base(); h < H; h++) {
      const m = await blocks.loadMeta(h);
      if (m === null) throw new StoreError('MISSING_BLOCKS', `block ${h} is missing`);
      indexEntry(index, h, m);
    }
    indexEntry(index, H, metaOf(checkpoint.prev));
    try {
      app.importSnapshot(checkpoint.snapshot, checkpoint.successorAppHash);
    } catch (e) {
      throw new StoreError('APPHASH_MISMATCH', `checkpoint ${H}: ${(e as Error).message}`);
    }
    // The state root does not commit to the clock. Use the same check as snapshot sync.
    if (app.state().lastBlockTimeMs !== checkpoint.prev.block.header.timeMs) {
      throw new StoreError('APPHASH_MISMATCH', `checkpoint ${H} differs from the stored block time`);
    }
    checkSaved(H);
    await replayHistory(app, blocks, genesis, backend, top, (h) => blocks.load(h), {
      afterBlock: (s) => {
        checkSaved(s.block.header.height);
        indexEntry(index, s.block.header.height, metaOf(s));
      },
    }, { prev: checkpoint.prev });
    if (saved?.height !== top) await stateStore.save(app.state(), app.info().lastAppHash, top);
    return { genesisValidators: undefined, index };
  }
  if (top > 0n && blocks.base() !== 1n) {
    throw new StoreError('MISSING_BLOCKS', archive
      ? 'an archive needs the history from height 1'
      : 'no checkpoint below the newest block matches the stored history; restore the data directory or start empty with state sync');
  }
  // Capture the immutable serialization during the mandatory replay, but publish only if it all verifies.
  const backfill = top >= DENSE_BOOTSTRAP_HEIGHT && !(await stateStore.hasBootstrapSnapshot());
  let bootstrap: Snapshot | undefined;
  const initial = await replayHistory(app, blocks, genesis, backend, top, (h) => blocks.load(h), {
    afterInitial: () => checkSaved(0n),
    afterBlock: (s) => {
      checkSaved(s.block.header.height);
      indexEntry(index, s.block.header.height, metaOf(s));
      if (backfill && s.block.header.height === DENSE_BOOTSTRAP_HEIGHT) bootstrap = app.exportSnapshot();
    },
  });
  if (top > 0n && saved?.height !== top) await stateStore.save(app.state(), app.info().lastAppHash, top);
  if (bootstrap !== undefined) await stateStore.backfillBootstrapSnapshot(bootstrap);
  return { genesisValidators: top === 0n ? initial : undefined, index };
};

/**
 * The newest snapshot H below the top whose blocks H and H+1 are stored. Its AppHash must equal the one in
 * header H+1, whose commit the replay then verifies. A mismatch stops the start instead of silently
 * falling back to an older checkpoint: it means the store was damaged.
 */
async function findCheckpoint(
  blocks: BlockStore, stateStore: StateStore, top: bigint, chainId: Bytes,
): Promise<{ snapshot: Snapshot; prev: StoredBlock; successorAppHash: Bytes } | null> {
  const height = (await stateStore.snapshotHeights()).find((h) => h < top && h >= blocks.base());
  if (height === undefined) return null;
  let snapshot: Snapshot;
  try {
    snapshot = await stateStore.snapshotAt(height);
  } catch (e) {
    throw new StoreError('CORRUPT', `checkpoint ${height}: ${(e as Error).message}`);
  }
  const prev = await blocks.load(height);
  const next = await blocks.load(height + 1n);
  if (prev === null || next === null) throw new StoreError('MISSING_BLOCKS', `checkpoint ${height} needs blocks ${height} and ${height + 1n}`);
  if (!equal(next.block.header.chainId, chainId)) throw new StoreError('APPHASH_MISMATCH', `block ${height + 1n}: chain id differs from configured genesis`);
  if (snapshot.height !== height || snapshot.appHash !== hex(next.block.header.appHash)) {
    throw new StoreError('APPHASH_MISMATCH', `checkpoint ${height} does not match the AppHash in block ${height + 1n}`);
  }
  return { snapshot, prev, successorAppHash: next.block.header.appHash };
}

type ReplayBlock = Pick<StoredBlock, 'block' | 'commit'> | StoredBlock;

/** Verify from genesis, deriving proposer priorities and execution metadata even for network inputs. */
async function replayHistory(
  app: QubitcentApp,
  blocks: BlockStore,
  genesis: Genesis,
  backend: CryptoBackend,
  top: bigint,
  source: (height: bigint) => Promise<ReplayBlock | null>,
  observe: { afterInitial?: () => void; afterBlock: (entry: StoredBlock, previous: StoredBlock | null) => void | Promise<void> },
  /** Continue after a checkpoint: the app holds the imported state after `prev`. */
  from?: { prev: StoredBlock },
): Promise<ValidatorUpdate[]> {
  let initial: ValidatorUpdate[] = [];
  let vals: ValidatorSet;
  let nextVals: ValidatorSet;
  let prev: StoredBlock | null = null;
  if (from === undefined) {
    initial = (await app.initChain()).validators;
    observe.afterInitial?.();
    vals = new ValidatorSet(initial.map((v) => ({
      address: validatorAddress(v.consKey), consKey: v.consKey, power: v.power, priority: 0n,
    })));
    nextVals = vals.advance(1);
  } else {
    // The same derivation the engine uses when it resumes above a stored height.
    prev = from.prev;
    vals = prev.nextValidators;
    nextVals = prev.nextValidators.withUpdates(prev.validatorUpdates).advance(1);
  }
  const { chainId, params } = app.chain();
  const genesisTimeMs = BigInt(genesis.genesisTimeMs);
  for (let h = prev === null ? 1n : prev.block.header.height + 1n; h <= top; h++) {
    const s = await source(h);
    if (s === null) throw new StoreError('MISSING_BLOCKS', `block ${h} is missing`);
    const bad = (reason: string): StoreError => new StoreError('APPHASH_MISMATCH', `block ${h}: ${reason}`);
    if (!equal(s.block.header.chainId, chainId)) throw bad('chain id differs from configured genesis');
    if ('validators' in s && (
      !isDeepStrictEqual(s.validators.toJSON(), vals.toJSON()) || !isDeepStrictEqual(s.nextValidators.toJSON(), nextVals.toJSON())
    )) {
      throw bad('stored validator sets differ from the sets derived by replay');
    }
    const commit = await verifyCommit(backend, chainId, vals, headerHash(s.block.header), h, s.commit);
    if (!commit.ok) throw bad(`commit failed verification (${commit.reason})`);

    const evidenceHistory = new Map<bigint, StoredBlock>();
    for (const ev of s.block.evidence) {
      const height = ev.voteA.height;
      if (height < 1n || height >= h || evidenceHistory.has(height)) continue;
      const prior = height === h - 1n ? prev : await blocks.load(height);
      if (prior !== null) evidenceHistory.set(height, prior);
    }
    const checked = await validateBlock(backend, s.block, {
      chainId, height: h,
      lastBlockId: prev === null ? new Uint8Array(HASH_BYTES) : headerHash(prev.block.header),
      lastValidators: prev?.validators ?? null,
      validators: vals,
      nextValidators: nextVals,
      lastAppHash: app.info().lastAppHash,
      lastResultsHash: resultsHash(prev?.results ?? []),
      expectedProposer: expectedBlockProposer(vals, s.commit.round, s.block.header.proposerAddress),
      prevTimeMs: prev?.block.header.timeMs ?? genesisTimeMs,
      genesisTimeMs,
      maxBlockBytes: params.maxBlockBytes,
      evidenceMaxAgeMs: params.evidenceMaxAgeMs,
      validatorsAtHeight: (height) => evidenceHistory.get(height)?.validators ?? null,
      blockTimeAtHeight: (height) => evidenceHistory.get(height)?.block.header.timeMs ?? null,
    });
    if (!checked.ok) throw bad(checked.reason);
    const out = await app.finalizeBlock(finalizeRequestOf(s.block, prev?.validators ?? null));
    if (out.txResults.some((tx) => tx.code !== 'OK')) throw bad('replay rejected a committed transaction');
    if ('results' in s && (
      !isDeepStrictEqual(out.txResults, s.results) || !isDeepStrictEqual(out.validatorUpdates, s.validatorUpdates) || !isDeepStrictEqual(out.events, s.events)
    )) {
      throw bad('replayed results, validator updates or events differ from the stored ones');
    }
    const following = nextVals.withUpdates(out.validatorUpdates).advance(1);
    await app.commit();
    const entry: StoredBlock = {
      block: s.block, commit: s.commit, validators: vals, nextValidators: nextVals,
      results: out.txResults, validatorUpdates: out.validatorUpdates, events: out.events,
    };
    await observe.afterBlock(entry, prev);
    vals = nextVals;
    nextVals = following;
    prev = entry;
  }
  return initial;
}

async function restoreSnapshot(
  data: string, config: NodeConfig, genesis: Genesis, chainId: Bytes, backend: CryptoBackend, canonicalEmpty: () => Promise<boolean>,
) {
  const replay = newApp(genesis, backend);
  const source = await beginSnapshotSync(config.trust.sources, chainId, paramsFromJson(genesis.params).trustPeriodMs, genesis.validators.length);
  const top = source.successor.height;
  const successorBlock = await source.loadBlock(top);
  const successor = { block: successorBlock, commit: await source.loadCommit(top) };
  const working = newApp(genesis, backend);
  const generation = await snapshotGeneration(data, chainId);
  try {
    const blocks = new BlockStore(generation.paths.blocks);
    const stateStore = new StateStore(generation.paths.state);
    let lookahead = await source.loadBlock(1n);
    const replaySource = async (h: bigint): Promise<{ block: Block; commit: Commit }> => {
      if (h === top) return successor;
      const block = lookahead;
      if (block.header.height !== h) throw new StoreError('APPHASH_MISMATCH', `snapshot replay block ${h} is out of order`);
      lookahead = h + 1n === top ? successorBlock : await source.loadBlock(h + 1n);
      const commit = lookahead.lastCommit;
      if (commit === null) throw new StoreError('APPHASH_MISMATCH', `snapshot replay block ${h + 1n} has no previous commit`);
      return { block, commit };
    };
    await replayHistory(replay, blocks, genesis, backend, top, replaySource, {
      async afterBlock(entry, previous) {
        const h = entry.block.header.height;
        // Staging remains private until both the imported snapshot and its successor verify.
        if (h === DENSE_BOOTSTRAP_HEIGHT && h !== source.snapshot.height) await stateStore.saveSnapshot(replay.exportSnapshot());
        if (h === source.snapshot.height) {
          working.importSnapshot(source.snapshot, successor.block.header.appHash);
          if (!equal(working.info().lastAppHash, replay.info().lastAppHash) ||
              working.state().lastBlockTimeMs !== entry.block.header.timeMs) {
            throw new StoreError('APPHASH_MISMATCH', 'snapshot does not match the replayed state and block time');
          }
        } else if (h === top) {
          const out = await working.finalizeBlock(finalizeRequestOf(entry.block, previous?.validators ?? null));
          if (out.txResults.some((tx) => tx.code !== 'OK') || !equal(out.appHash, replay.info().lastAppHash) ||
              !isDeepStrictEqual(out.txResults, entry.results) || !isDeepStrictEqual(out.validatorUpdates, entry.validatorUpdates) ||
              !isDeepStrictEqual(out.events, entry.events)) {
            throw new StoreError('APPHASH_MISMATCH', 'snapshot replay differs at the independently authenticated successor');
          }
          await working.commit();
        }
        await blocks.save(entry);
      },
    });
    await stateStore.save(working.state(), working.info().lastAppHash, top);
    await stateStore.saveSnapshot(source.snapshot);
    if (!(await canonicalEmpty())) throw new Error('the original store acquired data during snapshot sync');
    source.checkDeadline();
    await generation.publish();
    return { blocks, stateStore, app: working };
  } finally {
    await generation.discard();
  }
}
