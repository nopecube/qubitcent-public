import { equal, hex, maxTxBytes, peekTxType, staticCheck } from '@qubitcent/core';
import type { Bytes } from '@qubitcent/core';
import type { CheckTxResult, QubitcentApp } from '../app/app.ts';

/** Node-local mempool limits. Not a chain parameter: nothing here enters the chain id (F6). */
export interface MempoolConfig {
  maxPendingPerAccount: number;
  maxTxs: number;
  maxBytes: number;
  /** A peer that sends this many invalid-signature transactions within `invalidSigWindowMs` is banned. */
  invalidSigThreshold: number;
  invalidSigWindowMs: number;
  banMs: number;
}

export const DEFAULT_MEMPOOL_CONFIG: Readonly<MempoolConfig> = Object.freeze({
  maxPendingPerAccount: 16,
  maxTxs: 5000,
  maxBytes: 64 * 1024 * 1024,
  invalidSigThreshold: 3,
  invalidSigWindowMs: 600_000,
  banMs: 600_000,
});

/** Bytes a transaction costs inside a proposal: its 4-byte length prefix plus its bytes (as in prepareProposal). */
const PROPOSAL_PREFIX = 4;
const EMPTY: Bytes = new Uint8Array(0);
const STRIKE_CODES: ReadonlySet<string> = new Set(['E_SIG_A', 'E_SIG_B', 'E_POP']);
const MAX_TRACKED_PEERS = 1024;

interface Entry {
  tx: Bytes;
  txId: Bytes;
  wtxId: Bytes;
  sender: string;
  senderId: Bytes;
  sequence: bigint | undefined;
}

const duplicate = (entry: Entry): CheckTxResult => ({
  ok: true, code: 'M_DUPLICATE', txId: entry.txId, wtxId: entry.wtxId, sender: entry.senderId, sequence: entry.sequence,
});

/**
 * The node's mempool, between peers/RPC and the application. Everything that reaches the app's check
 * state (add after its cheap checks, update) runs one at a time in call order, so two transactions of
 * one sender never interleave their checks. The engine must never call app.commit() outside update():
 * the commit runs as a step of the update job, so no NEW check can run between the check-state reset and
 * the recheck pass (as CometBFT holds its mempool lock across Commit and Update). A crypto backend failure (M_BACKEND) stores nothing,
 * removes nothing and blames no peer.
 */
export class Mempool {
  private readonly app: QubitcentApp;
  private readonly config: MempoolConfig;
  private readonly now: () => bigint;
  /** Accepted transactions by tx_id hex, in arrival order (Map keeps insertion order). */
  private readonly pending = new Map<string, Entry>();
  /** Remaining checks, in reverse arrival order so a retry resumes at the same entry. */
  private rechecks: [string, Entry][] = [];
  /** Accepted by CheckTx's queue position but not yet decided: counted for duplicates and limits. */
  private readonly inflight = new Map<string, { entry: Entry; result: Promise<CheckTxResult> }>();
  private pendingBytes = 0;
  private inflightBytes = 0;
  private inflightWaits = 0;
  private readonly perSender = new Map<string, number>();
  private readonly inflightSender = new Map<string, number>();
  private readonly strikes = new Map<string, number[]>();
  private readonly bans = new Map<string, number>();
  private readonly badPeerListeners: ((peer: string) => void)[] = [];
  private readonly txListeners: ((tx: Bytes, result: CheckTxResult) => void)[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(o: { app: QubitcentApp; config: MempoolConfig; now?: () => bigint }) {
    this.app = o.app;
    this.config = o.config;
    this.now = o.now ?? ((): bigint => BigInt(Date.now()));
  }

  // ------------------------------------------------------------ queries

  /** Pending transaction by witness id (hex). */
  has(wtxIdHex: string): boolean {
    for (const e of this.pending.values()) if (hex(e.wtxId) === wtxIdHex) return true;
    return false;
  }

  /** Pending or in-flight transaction by transaction id (hex). */
  hasTxId(txIdHex: string): boolean {
    return this.pending.has(txIdHex) || this.inflight.has(txIdHex);
  }

  size(): { txs: number; bytes: number } {
    return { txs: this.pending.size, bytes: this.pendingBytes };
  }

  /** Pending IDs in arrival order, without re-decoding transactions or walking the rest of the pool. */
  pendingIds(limit: number): string[] {
    const ids: string[] = [];
    for (const id of this.pending.keys()) {
      if (ids.length >= limit) break;
      ids.push(id);
    }
    return ids;
  }

  /** Pending transactions of one sender. */
  pendingFor(account: Bytes): number {
    return this.perSender.get(hex(account)) ?? 0;
  }

  get recheckPending(): boolean {
    return this.rechecks.length > 0;
  }

  onBadPeer(cb: (peer: string) => void): void {
    this.badPeerListeners.push(cb);
  }

  on(event: 'tx', cb: (tx: Bytes, result: CheckTxResult) => void): void {
    if (event !== 'tx') throw new RangeError(`unknown mempool event ${String(event)}`);
    this.txListeners.push(cb);
  }

  // ------------------------------------------------------------ add

  async add(tx: Bytes, fromPeer?: string): Promise<CheckTxResult> {
    const nowMs = Number(this.now());
    if (fromPeer !== undefined && this.isBanned(fromPeer, nowMs)) return this.reject('M_PEER_BANNED');

    const { registry, chainId, params } = this.app.chain();
    // Size, before any decoding.
    if (tx.length > maxTxBytes(peekTxType(tx), params.batchTransfers === 1)) {
      return { ok: false, code: 'E_SIZE', step: 1, txId: EMPTY, wtxId: EMPTY, message: 'transaction exceeds the size limit for its type' };
    }

    const checked = staticCheck(tx, registry, chainId, params.batchTransfers === 1);
    if (!checked.ok) {
      return { ok: false, code: checked.code, step: checked.step, txId: EMPTY, wtxId: EMPTY, message: checked.message };
    }
    const { txId, wtxId, header } = checked.tx;
    const key = hex(txId);

    const original = this.pending.get(key);
    if (original !== undefined) return duplicate(original);
    const sender = hex(header.accountId);
    if (this.pending.size + this.inflight.size + this.inflightWaits >= this.config.maxTxs ||
      this.pendingBytes + this.inflightBytes + tx.length > this.config.maxBytes) return this.reject('M_FULL');
    if ((this.perSender.get(sender) ?? 0) + (this.inflightSender.get(sender) ?? 0) >= this.config.maxPendingPerAccount) {
      return this.reject('M_ACCOUNT_LIMIT');
    }
    const first = this.inflight.get(key);
    if (first !== undefined) {
      this.inflightWaits++;
      this.inflightBytes += tx.length;
      this.bump(this.inflightSender, sender, 1);
      let result: CheckTxResult;
      try {
        result = await first.result;
      } finally {
        this.inflightWaits--;
        this.inflightBytes -= tx.length;
        this.bump(this.inflightSender, sender, -1);
      }
      if (result.ok) return duplicate(first.entry);
      if (equal(wtxId, first.entry.wtxId) && result.code !== 'M_PEER_BANNED') return result;
      return this.add(tx, fromPeer);
    }

    const entry: Entry = { tx, txId, wtxId, sender, senderId: header.accountId, sequence: header.sequence };
    this.inflightBytes += tx.length;
    this.bump(this.inflightSender, sender, 1);
    const result = this.enqueue(async () => {
      // A ban that arrived while this transaction waited stops it before any verification.
      if (fromPeer !== undefined && this.isBanned(fromPeer, Number(this.now()))) {
        this.release(key, entry);
        return this.reject('M_PEER_BANNED');
      }
      let result: CheckTxResult;
      try {
        if (this.recheckPending && !await this.resumeRechecks()) {
          result = { ok: false, code: 'M_BACKEND', txId, wtxId };
        } else {
          result = await this.app.checkTx(tx, 'NEW');
        }
      } catch (e) {
        this.release(key, entry);
        throw e;
      }
      this.release(key, entry);
      if (result.ok) {
        this.pending.set(key, entry);
        this.pendingBytes += tx.length;
        this.bump(this.perSender, sender, 1);
        for (const cb of this.txListeners) cb(tx, result);
      } else if (fromPeer !== undefined && STRIKE_CODES.has(result.code)) {
        this.strike(fromPeer);
      }
      return result;
    });
    this.inflight.set(key, { entry, result });
    return result;
  }

  // ------------------------------------------------------------ consensus side

  /** Pending transactions in arrival order within a proposal budget; one that does not fit is skipped. Removes nothing. */
  reap(maxBytes: number): Bytes[] {
    const out: Bytes[] = [];
    let spent = 0;
    for (const e of this.pending.values()) {
      const cost = PROPOSAL_PREFIX + e.tx.length;
      if (spent + cost > maxBytes) continue;
      spent += cost;
      out.push(e.tx);
    }
    return out;
  }

  /**
   * One job in the ordering queue: runs `commitStep` (the engine passes app.commit() with its block-store
   * save and hooks), drops the committed transactions (matched by tx_id, so a different witness counts),
   * then rechecks the rest in arrival order against the new check state and drops those that fail. A
   * recheck that returns M_BACKEND keeps its transaction and all later dependencies for retry. If `commitStep` throws, the error is rethrown,
   * nothing is rechecked or removed, and the queue keeps working.
   */
  update(_height: bigint, committed: Bytes[], commitStep: () => Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      await commitStep();
      const { registry, chainId, params } = this.app.chain();
      for (const raw of committed) {
        const c = staticCheck(raw, registry, chainId, params.batchTransfers === 1);
        if (!c.ok) continue;
        const key = hex(c.tx.txId);
        const e = this.pending.get(key);
        if (e !== undefined) this.remove(key, e);
      }
      this.rechecks = [...this.pending].reverse();
      await this.resumeRechecks();
    });
  }

  // ------------------------------------------------------------ internals

  private async resumeRechecks(): Promise<boolean> {
    while (this.rechecks.length > 0) {
      const [key, entry] = this.rechecks[this.rechecks.length - 1]!;
      const result = await this.app.checkTx(entry.tx, 'RECHECK');
      if (!result.ok && result.code === 'M_BACKEND') return false;
      if (!result.ok) this.remove(key, entry);
      this.rechecks.pop();
    }
    return true;
  }

  private reject(code: 'M_PEER_BANNED' | 'M_FULL' | 'M_ACCOUNT_LIMIT'): CheckTxResult {
    return { ok: false, code, txId: EMPTY, wtxId: EMPTY };
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private bump(counts: Map<string, number>, sender: string, by: number): void {
    const n = (counts.get(sender) ?? 0) + by;
    if (n <= 0) counts.delete(sender);
    else counts.set(sender, n);
  }

  /** The in-flight slot ends, accepted or not; an accepted transaction is then entered into the pending list. */
  private release(key: string, e: Entry): void {
    this.inflight.delete(key);
    this.inflightBytes -= e.tx.length;
    this.bump(this.inflightSender, e.sender, -1);
  }

  private remove(key: string, e: Entry): void {
    if (!this.pending.delete(key)) return;
    this.pendingBytes -= e.tx.length;
    this.bump(this.perSender, e.sender, -1);
  }

  private isBanned(peer: string, nowMs: number): boolean {
    const until = this.bans.get(peer);
    if (until === undefined) return false;
    if (until > nowMs) return true;
    this.bans.delete(peer);
    return false;
  }

  private strike(peer: string): void {
    const nowMs = Number(this.now());
    if (this.isBanned(peer, nowMs)) return;
    const recent = (this.strikes.get(peer) ?? []).filter((t) => nowMs - t < this.config.invalidSigWindowMs);
    recent.push(nowMs);
    if (recent.length >= this.config.invalidSigThreshold) {
      this.strikes.delete(peer);
      if (this.bans.size >= MAX_TRACKED_PEERS) {
        for (const [id, until] of this.bans) if (until <= nowMs) this.bans.delete(id);
        if (this.bans.size >= MAX_TRACKED_PEERS) this.bans.delete(this.bans.keys().next().value!);
      }
      this.bans.set(peer, nowMs + this.config.banMs);
      for (const cb of this.badPeerListeners) cb(peer);
    } else {
      if (!this.strikes.has(peer) && this.strikes.size >= MAX_TRACKED_PEERS) {
        for (const [id, times] of this.strikes) if (nowMs - times.at(-1)! >= this.config.invalidSigWindowMs) this.strikes.delete(id);
        if (this.strikes.size >= MAX_TRACKED_PEERS) this.strikes.delete(this.strikes.keys().next().value!);
      }
      this.strikes.set(peer, recent);
    }
  }
}
