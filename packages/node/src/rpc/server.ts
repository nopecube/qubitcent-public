import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { finished } from 'node:stream/promises';
import {
  AddressError, decodeAddress, encodeBlock, encodeCommit, encodeHeader, encodeResultLeaf, headerHash,
  hex, parseGenesis, prepareMerkleProofs, sha256, U64_MAX,
} from '@qubitcent/core';
import type { AccountJson, Bytes, ChainEventKind, InvariantReport, TxResult } from '@qubitcent/core';
import type { QubitcentApp } from '../app/app.ts';
import type { AccountQueryResult } from '../app/app.ts';
import { checkRpcMode, defaultLogger } from '../config.ts';
import type { Logger, RpcMode } from '../config.ts';
import type { Mempool } from '../mempool/mempool.ts';
import type { TxGossip } from '../p2p/tx-gossip.ts';
import { prometheusText } from '../metrics.ts';
import type { Metrics } from '../metrics.ts';
import type { P2PMessage } from '../p2p/messages.ts';
import type { TransportStats } from '../p2p/tcp.ts';
import { SNAPSHOT_REPLAY_MAX_BLOCKS } from '../store/block-store.ts';
import type { BlockStore, StoredBlock } from '../store/block-store.ts';
import type { StateStore } from '../store/state-store.ts';
import type { FinalityStatus } from '../trust/finality.ts';
import { MAX_SNAPSHOT_DOWNLOAD_BYTES } from '../trust/snapshot-sync.ts';

/** Key concentration at a voting height. Operator independence cannot be inferred from keys. */
export interface VotingPowerStatus {
  readonly height: string;
  readonly validatorKeys: number;
  readonly totalVotingPower: string;
  readonly minimumCommitPower: string;
  readonly minimumBlockingPower: string;
  readonly minimumCommitKeys: number;
  readonly minimumBlockingKeys: number;
  /** True when withholding the votes of at most two keys can prevent a commit. */
  readonly twoKeysCanBlock: boolean;
}

/** The body of GET /status (Task 20 ruling 9). */
export interface NodeStatus {
  chainIdHex: string;
  chainName: string;
  moniker: string;
  height: string;
  round: number;
  /** The engine step, or 'HALTED' after an engine halt. */
  step: string;
  /** Awaiting a verified commit before reusing the local validator key after restart. */
  signingPausedUntil?: string;
  /** Snapshot sync fell back to an observer and the operator has not cleared its durable guard. */
  signingDisabledReason?: 'SNAPSHOT_OBSERVER_ONLY';
  appHashHex: string;
  latestBlockTimeMs: string;
  catchingUp: boolean;
  peers: number;
  mempool: { txs: number; bytes: number };
  /** Current and next consensus heights, distinct from the last committed height. */
  votingPower: { current: VotingPowerStatus; next: VotingPowerStatus } | null;
  finality: FinalityStatus;
  invariants: 'ok' | 'violated';
  version: string;
}

/** A penalty event of a committed block, as GET /penalties lists it. */
export interface PenaltyEntry {
  height: bigint;
  kind: ChainEventKind;
  data: Record<string, string>;
}

/** Where a committed transaction is: its block, its index there and its result. */
export interface TxLocation {
  height: bigint;
  index: number;
  result: TxResult;
}

/** What the RPC server reads; the node provides it. */
export interface RpcSource {
  status(): NodeStatus;
  /** The genesis file exactly as read. */
  genesisText: string;
  hrp: string;
  app: QubitcentApp;
  mempool: Mempool;
  /** Standard local ingress path; absent only for standalone RPC fixtures. */
  txGossip?: TxGossip;
  store: BlockStore;
  stateStore: StateStore;
  metrics: Metrics;
  transport: { broadcast(m: P2PMessage): void; stats(): TransportStats };
  txLocation(txIdHex: string): TxLocation | null;
  /** Newest first, at most `limit`. */
  penalties(limit: number): PenaltyEntry[];
  invariants(): { status: 'ok' | 'violated'; report: InvariantReport | null };
  /** Resolves once the committed state and the mempool agree (no commit is half done). */
  settled(): Promise<void>;
}

export interface RpcServerOptions {
  host: string;
  port: number;
  rpcMode?: RpcMode;
  corsOrigins: string[];
  source: RpcSource;
  log?: Logger;
}

export type RpcEvent = 'block' | 'step' | 'tx' | 'finality';

/** POST /tx reads at most this many bytes; one more gives 413 and a closed connection. */
export const MAX_TX_BODY_BYTES = 131_072;
const SSE_PING_MS = 15_000;
/** An SSE client with more than this much unsent data is dropped. */
const SSE_MAX_BEHIND_BYTES = 1024 * 1024;
const MAX_EVENT_STREAMS = 32;
const MAX_ACTIVE_REQUESTS = 32;
const MAX_OBSERVER_REQUESTS = 4;
const MAX_OBSERVER_RESPONSE_BYTES = 16 * 1024 * 1024; // The wallet's per-response verification budget.
const MAX_CONNECTIONS = 128;
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
/**
 * Browsers always send Host. On a loopback socket any other name means a web page pointed its
 * own domain at this address (DNS rebinding) and could read replies or submit transactions.
 */
const LOOPBACK_HOST = /^(localhost|[a-z0-9-]+\.localhost|127(\.[0-9]{1,3}){3}|\[::1\])(:[0-9]{1,5})?$/i;
const loopbackBind = (host: string): boolean => host === 'localhost' || host === '::1' || /^127(\.[0-9]{1,3}){3}$/.test(host);
const DEC = /^(0|[1-9][0-9]{0,19})$/;
const HEX = /^([0-9a-f]{2})+$/;

/** Match the raw target before URL normalization. Query strings are closed by default. */
function observerTarget(target: string, receiptProofs: boolean): boolean {
  return target === '/status' || target === '/genesis' || target === '/light/latest' ||
    /^\/(light|block|trust-root)\/[1-9][0-9]{0,19}$/.test(target) ||
    /^\/tx\/[0-9a-f]{96}$/.test(target) ||
    (receiptProofs && /^\/tx\/[0-9a-f]{96}\?prove=1$/.test(target)) ||
    /^\/account\/[a-z0-9]{1,90}\?prove=1$/.test(target);
}

/** Index only the two committed trees. Drop the block's certificates, validator sets and events. */
function receiptIndex({ block, results }: StoredBlock) {
  if (block.txs.length !== results.length) throw new Error('Inconsistent receipt count');
  return {
    txs: block.txs,
    results,
    txPath: prepareMerkleProofs(sha256, block.txs.map(tx => sha256(tx))),
    resultPath: prepareMerkleProofs(sha256, results.map(encodeResultLeaf)),
  };
}

/** Test profiles accept extra metadata. Never publish it or silently change the chain ID by stripping it. */
function observerGenesis(text: string): string {
  if (Buffer.byteLength(text) > MAX_OBSERVER_RESPONSE_BYTES) throw new Error('observer RPC: genesis exceeds 16 MiB');
  const genesis = parseGenesis(text);
  const only = (record: object, keys: string[]): void => {
    if (Object.keys(record).some((key) => !keys.includes(key))) throw new Error('observer RPC: unexpected genesis field');
  };
  only(genesis, ['chainName', 'networkProfile', 'addressHrp', 'genesisTimeMs', 'params', 'genesisSupply', 'reserve', 'accounts', 'validators']);
  for (const a of genesis.accounts) only(a, ['policy', 'balance']);
  for (const v of genesis.validators) only(v, ['operatorPolicy', 'consKey', 'selfBond']);
  return text;
}

function observerStatus(s: NodeStatus) {
  const { chainIdHex, chainName, height, step, appHashHex, latestBlockTimeMs, catchingUp, votingPower, invariants } = s;
  return { rpcMode: 'observer', chainIdHex, chainName, height, step, appHashHex, latestBlockTimeMs, catchingUp,
    votingPower, finality: { state: s.finality.state }, invariants };
}

/** HTTP status of each POST /tx result code that is not a ledger code. */
const MEMPOOL_STATUS: Readonly<Record<string, number>> = { M_ACCOUNT_LIMIT: 429, M_FULL: 503, M_BACKEND: 503 };

class HttpError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.message ?? body.code));
    this.status = status;
    this.body = body;
  }
}

const badRequest = (message: string, code = 'BAD_REQUEST'): HttpError => new HttpError(400, { code, message });
const notFound = (): HttpError => new HttpError(404, { code: 'NOT_FOUND' });

/**
 * JSON form of a value (ruling 8): bigint as a decimal string, bytes as lowercase hex under a `…Hex` key,
 * objects with toJSON as that, everything else as is.
 */
export const toJson = (v: unknown): unknown => {
  if (typeof v === 'bigint') return v.toString(10);
  if (v instanceof Uint8Array) return hex(v);
  if (Array.isArray(v)) return v.map(toJson);
  if (v !== null && typeof v === 'object') {
    const j = (v as { toJSON?: () => unknown }).toJSON;
    if (typeof j === 'function') return j.call(v);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[x instanceof Uint8Array && !k.endsWith('Hex') ? `${k}Hex` : k] = toJson(x);
    return out;
  }
  return v;
};

const intParam = (q: URLSearchParams, name: string, def: number, min: number, max: number): number => {
  const raw = q.get(name);
  if (raw === null) return def;
  if (!/^[0-9]{1,6}$/.test(raw)) throw badRequest(`${name} must be an integer from ${min} to ${max}`);
  const n = Number(raw);
  if (n < min || n > max) throw badRequest(`${name} must be an integer from ${min} to ${max}`);
  return n;
};

interface SseClient {
  res: ServerResponse;
}

/**
 * The node's JSON RPC over `node:http` (Task 20 ruling 8): read endpoints, POST /tx and an SSE stream.
 * CORS is granted to local origins and to the configured ones only.
 */
export class RpcServer {
  readonly #server: Server;
  readonly #source: RpcSource;
  readonly #observer: boolean;
  readonly #receiptProofs: boolean;
  #receipts?: { height: bigint; index: Promise<ReturnType<typeof receiptIndex>> };
  readonly #genesisText: string;
  readonly #cors: ReadonlySet<string>;
  /** Full RPC on a loopback address accepts only loopback Host names. */
  readonly #loopbackHostOnly: boolean;
  readonly #log: Logger;
  readonly #clients = new Set<SseClient>();
  #activeRequests = 0;
  #ping: ReturnType<typeof setInterval> | null = null;
  #closed = false;

  private constructor(server: Server, o: RpcServerOptions) {
    this.#server = server;
    this.#source = o.source;
    const profile = o.source.app.networkProfile;
    this.#receiptProofs = profile === 'devnet' || profile === 'testnet';
    this.#observer = checkRpcMode({ rpcMode: o.rpcMode, rpcHost: o.host ?? '' }) === 'observer';
    this.#genesisText = this.#observer ? observerGenesis(o.source.genesisText) : o.source.genesisText;
    this.#cors = new Set(o.corsOrigins);
    // An observer sits behind a TLS gateway that forwards the public name, and serves only public reads.
    // A full RPC an operator binds to another address is outside this check.
    this.#loopbackHostOnly = !this.#observer && loopbackBind(o.host ?? '');
    this.#log = o.log ?? defaultLogger;
  }

  static async listen(o: RpcServerOptions): Promise<RpcServer> {
    let self: RpcServer | null = null;
    const server = createServer(
      { requestTimeout: 10_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000 },
      (req, res) => self!.#handle(req, res),
    );
    server.maxConnections = MAX_CONNECTIONS;
    self = new RpcServer(server, o);
    if (self.#observer) {
      // Never invite the client to upload a body. Bound idle time while sending historical blocks.
      server.on('checkContinue', (req, res) => self!.#handle(req, res));
      server.setTimeout(15_000);
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(o.port, o.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    if (!self.#observer) {
      self.#ping = setInterval(() => self!.#write(': ping\n\n'), SSE_PING_MS);
      self.#ping.unref();
    }
    return self;
  }

  /** The bound port. */
  port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  /** Sends an event to every SSE client. */
  publish(event: RpcEvent, data: unknown): void {
    if (this.#clients.size === 0) return;
    this.#write(`event: ${event}\ndata: ${JSON.stringify(toJson(data))}\n\n`);
  }

  /** Stops listening, ends every SSE stream and closes every connection. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#ping !== null) clearInterval(this.#ping);
    for (const c of this.#clients) c.res.end();
    this.#clients.clear();
    const done = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    this.#server.closeAllConnections();
    await done;
  }

  #write(chunk: string): void {
    for (const c of this.#clients) {
      if (c.res.writableLength > SSE_MAX_BEHIND_BYTES) {
        this.#clients.delete(c);
        c.res.destroy();
        continue;
      }
      c.res.write(chunk);
    }
  }

  // ------------------------------------------------------------ requests

  #corsHeaders(req: IncomingMessage): Record<string, string> {
    const origin = req.headers.origin;
    const h: Record<string, string> = { Vary: 'Origin' };
    if (origin !== undefined && (LOCAL_ORIGIN.test(origin) || this.#cors.has(origin))) h['Access-Control-Allow-Origin'] = origin;
    return h;
  }

  #send(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    this.#sendText(req, res, status, JSON.stringify(body), extra);
  }

  #sendText(req: IncomingMessage, res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}): void {
    const bytes = Buffer.byteLength(text);
    if (this.#observer && bytes > MAX_OBSERVER_RESPONSE_BYTES) {
      this.#send(req, res, 503, { code: 'RESPONSE_TOO_LARGE' });
      return;
    }
    res.writeHead(status, { ...this.#corsHeaders(req), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(bytes), ...extra });
    res.end(text);
  }

  #handle(req: IncomingMessage, res: ServerResponse): void {
    const host = req.headers.host;
    if (this.#loopbackHostOnly && host !== undefined && !LOOPBACK_HOST.test(host)) {
      req.resume();
      this.#send(req, res, 403, { code: 'HOST_NOT_ALLOWED' }, { Connection: 'close' });
      return;
    }
    if (this.#observer) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.method !== 'GET' && req.method !== 'OPTIONS') {
        this.#send(req, res, 405, { code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, OPTIONS', Connection: 'close' });
        return;
      }
      if (req.headers.expect !== undefined || req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] ?? '0') !== '0') {
        this.#send(req, res, 400, { code: 'BODY_NOT_ALLOWED' }, { Connection: 'close' });
        return;
      }
      if (!observerTarget(req.url ?? '', this.#receiptProofs)) {
        this.#send(req, res, 404, { code: 'NOT_FOUND' });
        return;
      }
    }
    if (this.#activeRequests >= (this.#observer ? MAX_OBSERVER_REQUESTS : MAX_ACTIVE_REQUESTS)) {
      req.resume();
      this.#send(req, res, 429, { code: 'BUSY' }, { Connection: 'close', 'Retry-After': '1' });
      return;
    }
    this.#activeRequests++;
    // Keep the slot until both the underlying read and the queued response are complete.
    const drained = this.#observer ? finished(res, { cleanup: true }).catch(() => undefined) : undefined;
    void this.#serve(req, res, drained);
  }

  /** Runs one admitted request. Never rejects: each failure becomes a response or a closed socket. */
  async #serve(req: IncomingMessage, res: ServerResponse, drained: Promise<unknown> | undefined): Promise<void> {
    try {
      await this.#route(req, res);
    } catch (e: unknown) {
      try {
        if (res.headersSent) {
          res.destroy();
        } else if (e instanceof HttpError) {
          this.#send(req, res, e.status, e.body);
        } else {
          if (this.#observer) {
            // Neither account addresses nor transaction lookups belong in public gateway logs.
            this.#log('error', `observer RPC: ${req.method} /${req.url?.split('/')[1]} failed`);
          } else {
            this.#log('error', `rpc: ${req.method} ${req.url}: ${(e as Error).stack ?? String(e)}`);
          }
          this.#send(req, res, 500, { code: 'INTERNAL' });
        }
      } catch {
        // The error response itself failed. Drop the connection rather than leave a rejection unhandled.
        res.destroy();
      }
    } finally {
      if (drained) await drained;
      this.#activeRequests--;
    }
  }

  async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    let parts: string[];
    try {
      url = new URL(req.url ?? '/', 'http://rpc.invalid');
      parts = url.pathname.split('/').filter((p) => p !== '').map((p) => decodeURIComponent(p));
    } catch {
      throw badRequest('malformed path');
    }
    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') {
      res.writeHead(204, { ...this.#corsHeaders(req), 'Access-Control-Allow-Methods': this.#observer ? 'GET' : 'GET, POST', 'Access-Control-Allow-Headers': 'content-type' });
      res.end();
      return;
    }
    const isPost = parts.length === 1 && parts[0] === 'tx';
    if (isPost) {
      if (method !== 'POST') throw new HttpError(405, { code: 'METHOD_NOT_ALLOWED' });
      await this.#postTx(req, res);
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      if (this.#getRoute(parts) !== null) throw new HttpError(405, { code: 'METHOD_NOT_ALLOWED' });
      throw notFound();
    }
    if (parts.length === 1 && parts[0] === 'events') {
      if (method === 'HEAD') {
        res.writeHead(200, { ...this.#corsHeaders(req), 'Content-Type': 'text/event-stream' });
        res.end();
      } else {
        this.#openEvents(req, res);
      }
      return;
    }
    if (parts.length === 1 && parts[0] === 'genesis') {
      this.#sendText(req, res, 200, this.#genesisText);
      return;
    }
    if (parts.length === 1 && parts[0] === 'metrics' && url.searchParams.get('format') === 'prometheus' && !this.#observer) {
      const s = this.#source;
      const text = prometheusText({ status: s.status(), summary: s.metrics.summary(), counts: s.metrics.counts(), p2p: s.transport.stats() });
      this.#sendText(req, res, 200, text, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      return;
    }
    const route = this.#getRoute(parts);
    if (route === null) throw notFound();
    this.#send(req, res, 200, await route(url.searchParams));
  }

  /** The GET handler of a path, or null when there is none. */
  #getRoute(parts: string[]): ((q: URLSearchParams) => Promise<unknown>) | null {
    const s = this.#source;
    const [a, b] = parts;
    if (parts.length === 1) {
      switch (a) {
        case 'status':
          return async () => this.#observer ? observerStatus(s.status()) : s.status();
        case 'blocks':
          return (q) => this.#blocks(q);
        case 'validators':
          return async () => {
            await this.#requireSettled();
            return s.app.query('validators');
          };
        case 'unbonding':
          return async () => {
            await this.#requireSettled();
            return s.app.query('unbonding');
          };
        case 'penalties':
          return async (q) => toJson(s.penalties(intParam(q, 'limit', 50, 1, 100)));
        case 'mempool':
          return async () => this.#mempool();
        case 'metrics':
          return async () =>
            toJson({ summary: s.metrics.summary(), counts: s.metrics.counts(), blocks: s.metrics.blocks().slice(-100), p2p: s.transport.stats() });
        case 'invariants':
          return async () => toJson(s.invariants());
        case 'genesis':
        case 'events':
          return async () => null; // served in #route; listed here for the 405 of other methods
        default:
          return null;
      }
    }
    if (parts.length !== 2 || b === undefined) return null;
    switch (a) {
      case 'block':
        return async (q) => {
          const e = await this.#load(b);
          if (this.#observer) {
            return { height: e.block.header.height.toString(10), blockHex: hex(encodeBlock(e.block)), results: toJson(e.results) };
          }
          const id = headerHash(e.block.header);
          if (q.get('encoding') === 'base64') {
            return { height: e.block.header.height.toString(10), blockBase64: Buffer.from(encodeBlock(e.block)).toString('base64') };
          }
          return {
            height: e.block.header.height.toString(10),
            hashHex: hex(id),
            header: toJson(e.block.header),
            blockHex: hex(encodeBlock(e.block)),
            txIdsHex: e.results.map((r) => hex(r.txId)),
            results: toJson(e.results),
            events: e.events,
          };
        };
      case 'commit':
        return async (q) => {
          const e = await this.#load(b);
          if (q.get('encoding') === 'base64') {
            return { height: e.block.header.height.toString(10), commitBase64: Buffer.from(encodeCommit(e.commit)).toString('base64') };
          }
          return { height: e.block.header.height.toString(10), commitHex: hex(encodeCommit(e.commit)) };
        };
      case 'light':
        return async () => {
          const e = await this.#load(b);
          return {
            height: e.block.header.height.toString(10),
            header: hex(encodeHeader(e.block.header)),
            commit: hex(encodeCommit(e.commit)),
            validators: e.validators.toJSON(),
            nextValidators: e.nextValidators.toJSON(),
          };
        };
      case 'trust-root':
        return async () => {
          const e = await this.#load(b);
          return { height: e.block.header.height.toString(10), headerHashHex: hex(headerHash(e.block.header)), headerTimeMs: e.block.header.timeMs.toString(10) };
        };
      case 'tx':
        return (q) => this.#tx(b, this.#receiptProofs && q.size === 1 && q.get('prove') === '1');
      case 'account':
        return (q) => this.#account(b, q);
      case 'snapshot':
        if (b !== 'latest') return null;
        return async (q) => {
          const rawLimit = q.get('maxHeight');
          if (rawLimit !== null && (rawLimit.length > 20 || !/^(0|[1-9][0-9]*)$/.test(rawLimit) || BigInt(rawLimit) > U64_MAX)) {
            throw badRequest('maxHeight must be a decimal u64');
          }
          const rawBudget = q.get('maxReplayBytes');
          if (rawBudget !== null && (rawLimit === null || q.getAll('maxReplayBytes').length !== 1 ||
            !/^[1-9][0-9]{0,8}$/.test(rawBudget) || Number(rawBudget) > MAX_SNAPSHOT_DOWNLOAD_BYTES)) {
            throw badRequest('maxReplayBytes requires maxHeight and a positive byte limit up to 256 MiB');
          }
          const fits = rawBudget === null ? undefined : (height: bigint): boolean => {
            const top = height + 1n;
            if (height < 1n || top > SNAPSHOT_REPLAY_MAX_BLOCKS || top > s.store.height() || s.store.base() !== 1n) return false;
            // Cold caches keep legacy selection. The downloader enforces all byte limits independently.
            const bytes = s.store.snapshotReplayBytes(top);
            return bytes === null || bytes <= Number(rawBudget);
          };
          const snap = rawLimit === null
            ? await s.stateStore.latestSnapshot()
            : await s.stateStore.latestSnapshotAtOrBelow(BigInt(rawLimit), fits);
          if (snap === null) throw notFound();
          return toJson(snap);
        };
      default:
        return null;
    }
  }

  // ------------------------------------------------------------ handlers

  #height(raw: string): bigint {
    if (raw === 'latest') return this.#source.store.height();
    if (!DEC.test(raw)) throw badRequest(`height must be a decimal integer or 'latest'`);
    return BigInt(raw);
  }

  async #load(raw: string): Promise<StoredBlock> {
    const h = this.#height(raw);
    const store = this.#source.store;
    if (h < 1n || h < store.base() || h > store.height()) throw notFound();
    const e = await store.load(h);
    if (e === null) throw notFound();
    return e;
  }

  async #blocks(q: URLSearchParams): Promise<unknown> {
    const store = this.#source.store;
    const limit = intParam(q, 'limit', 20, 1, 100);
    const top = store.height();
    const base = store.base();
    let from: bigint;
    const raw = q.get('from');
    if (raw === null) from = top - BigInt(limit) + 1n;
    else if (DEC.test(raw)) from = BigInt(raw);
    else throw badRequest('from must be a decimal integer');
    if (from < base) from = base;
    if (from < 1n) from = 1n;
    const out: unknown[] = [];
    for (let h = from; h <= top && out.length < limit; h++) {
      const e = await store.load(h);
      if (e === null) continue;
      const b = e.block;
      out.push({
        height: b.header.height.toString(10),
        hashHex: hex(headerHash(b.header)),
        timeMs: b.header.timeMs.toString(10),
        txs: b.txs.length,
        bytes: encodeBlock(b).length,
        proposerHex: hex(b.header.proposerAddress),
        appHashHex: hex(b.header.appHash),
      });
    }
    return out;
  }

  async #tx(raw: string, prove: boolean): Promise<unknown> {
    const id = raw.toLowerCase();
    if (!HEX.test(id)) throw badRequest('the transaction id must be hex');
    const at = this.#source.txLocation(id);
    if (at !== null) {
      const location = { txIdHex: id, height: at.height.toString(10), index: at.index, code: at.result.code, fee: at.result.fee.toString(10), weight: at.result.weight.toString(10) };
      if (!prove) return location;
      // Share one immutable height, including an in-flight read. Never serve a pruned height.
      const { height, index, result } = at;
      if (height < this.#source.store.base() || height > this.#source.store.height()) throw notFound();
      if (this.#receipts?.height !== height) {
        const pending = this.#load(location.height).then(receiptIndex);
        this.#receipts = { height, index: pending };
        pending.catch(() => { if (this.#receipts?.index === pending) this.#receipts = undefined; });
      }
      const data = await this.#receipts.index;
      const stored = data.results[index];
      if (!stored || hex(stored.txId) !== id || stored.code !== result.code ||
          stored.fee !== result.fee || stored.weight !== result.weight) throw new Error('Inconsistent receipt index');
      return { ...location, proof: {
        version: 1, total: data.txs.length, txHex: hex(data.txs[index]!),
        txPath: data.txPath(index).map(hex), resultPath: data.resultPath(index).map(hex),
      } };
    }
    if (!this.#observer && this.#source.mempool.hasTxId(id)) return { txIdHex: id, pending: true };
    throw notFound();
  }

  async #account(addr: string, q: URLSearchParams): Promise<unknown> {
    const s = this.#source;
    let id: Bytes;
    try {
      id = decodeAddress(addr, s.hrp);
    } catch (e) {
      if (e instanceof AddressError || e instanceof TypeError) throw badRequest(`not an address of this chain: ${(e as Error).message}`, 'BAD_ADDRESS');
      throw e;
    }
    const prove = q.get('prove') === '1';
    // The committed state and the mempool's pending count must describe the same moment.
    await this.#requireSettled();
    if (!this.#observer && s.mempool.recheckPending) throw new HttpError(503, { code: 'M_BACKEND' });
    const r = s.app.query('account', addr, prove) as AccountQueryResult;
    if (this.#observer) return { height: r.height.toString(10), account: r.account, proof: r.proof };
    const account: AccountJson | null = r.account;
    const next = (account === null ? 0n : BigInt(account.sequence)) + BigInt(s.mempool.pendingFor(id));
    const out: Record<string, unknown> = { height: r.height.toString(10), account, nextSequence: next.toString(10) };
    if (r.proof !== undefined) out.proof = r.proof;
    return out;
  }

  #mempool(): unknown {
    const { mempool } = this.#source;
    return { ...mempool.size(), txIdsHex: mempool.pendingIds(100) };
  }

  async #postTx(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.#source.status().step === 'HALTED') {
      req.resume();
      this.#send(req, res, 503, { code: 'NODE_HALTED' }, { Connection: 'close' });
      return;
    }
    const tooLarge = (): void => {
      this.#send(req, res, 413, { code: 'TOO_LARGE' }, { Connection: 'close' });
      res.once('finish', () => req.socket.destroy());
    };
    const body = await new Promise<Buffer | 'TOO_LARGE' | 'ABORTED'>((resolve) => {
      const chunks: Buffer[] = [];
      let n = 0;
      let done = false;
      const finish = (v: Buffer | 'TOO_LARGE' | 'ABORTED'): void => {
        if (done) return;
        done = true;
        resolve(v);
      };
      req.on('data', (c: Buffer) => {
        if (done) return;
        n += c.length;
        if (n > MAX_TX_BODY_BYTES) {
          req.pause();
          finish('TOO_LARGE');
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => finish(Buffer.concat(chunks, n)));
      req.on('close', () => finish('ABORTED'));
      req.on('error', () => finish('ABORTED'));
    });
    if (body === 'ABORTED') return; // the client went away: nobody to answer
    if (body === 'TOO_LARGE') {
      tooLarge();
      return;
    }
    const tx = new Uint8Array(body); // a copy: the mempool keeps it
    if (this.#source.status().step === 'HALTED') throw new HttpError(503, { code: 'NODE_HALTED' });
    const r = this.#source.txGossip === undefined
      ? await this.#source.mempool.add(tx)
      : await this.#source.txGossip.submit(tx);
    if (this.#source.status().step === 'HALTED') throw new HttpError(503, { code: 'NODE_HALTED' });
    const txIdHex = r.txId.length > 0 ? hex(r.txId) : undefined;
    if (r.code === 'OK') {
      if (this.#source.txGossip === undefined) this.#source.transport.broadcast({ t: 'TX', tx });
      this.#send(req, res, 200, { code: r.code, txIdHex, wtxIdHex: hex(r.wtxId), fee: (r.fee ?? 0n).toString(10) });
      return;
    }
    if (r.code === 'M_DUPLICATE') {
      this.#send(req, res, 200, { code: r.code, txIdHex, wtxIdHex: hex(r.wtxId) });
      return;
    }
    const status = MEMPOOL_STATUS[r.code];
    if (status !== undefined) {
      this.#send(req, res, status, { code: r.code, txIdHex, message: r.message ?? r.code });
      return;
    }
    this.#send(req, res, 400, { code: r.code, step: r.step, message: r.message ?? r.code, txIdHex });
  }

  #openEvents(req: IncomingMessage, res: ServerResponse): void {
    if (this.#clients.size >= MAX_EVENT_STREAMS) throw new HttpError(429, { code: 'BUSY' });
    res.writeHead(200, { ...this.#corsHeaders(req), 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    const c: SseClient = { res };
    this.#clients.add(c);
    const drop = (): void => {
      this.#clients.delete(c);
    };
    res.on('close', drop);
    res.on('error', drop);
  }

  async #requireSettled(): Promise<void> {
    await this.#source.settled();
    if (this.#source.status().step === 'HALTED') throw new HttpError(503, { code: 'NODE_HALTED' });
  }
}
