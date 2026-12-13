import { decodeBlock, decodeCommit, encodeBlock, encodeCommit } from '@qubitcent/core';
import type { Block, Commit } from '@qubitcent/core';
import { defaultLogger } from '../config.ts';
import type { Logger } from '../config.ts';
import { systemClock } from '../consensus/clock.ts';
import type { Clock } from '../consensus/clock.ts';
import type { ConsensusEngine } from '../consensus/engine.ts';
import { P2P_FRAME_BYTES } from '../p2p/messages.ts';
import type { P2PMessage } from '../p2p/messages.ts';
import type { Transport } from '../p2p/transport.ts';
import type { BlockStore } from '../store/block-store.ts';

/** A request without an answer is given up after this long, and the next qualifying peer is asked. */
const REQUEST_TIMEOUT_MS = 5000;
/** A peer one height ahead is asked only after it has been ahead this long: a node a moment behind catches up by consensus. */
const GRACE_MS = 3000;
const TICK_MS = 500;
/** BLOCK_REQUESTs served per peer and window; more are dropped (Task 20 ruling 13). */
const SERVE_WINDOW_MS = 1000;
const SERVE_PER_WINDOW = 20;
const MAX_SERVING_JOBS = 64;
const TIP_COMPARISON_MS = 30_000;
/** Height reports kept per peer. */
const MAX_MARKS = 16;
/** A late block frame can take as long as the transport's bounded frame read; keep a small request history. */
const LATE_REQUEST_TTL_MS = 60_000;
const MAX_LATE_REQUESTS = 64;
/** After an IGNORED answer (the engine is deciding that height itself, or its backend failed) the same height waits this long. */
const IGNORED_BACKOFF_MS = 1000;

export interface BlockSyncOptions {
  engine: Pick<ConsensusEngine, 'state' | 'applySyncedBlock'>;
  transport: Transport;
  store: BlockStore;
  clock?: Clock;
  log?: Logger;
}

interface Outstanding {
  peer: string;
  height: bigint;
  timer: unknown;
  comparison: boolean;
}

interface SolicitedLate {
  peer: string;
  height: bigint;
  expiresAt: number;
}

interface DeferredLateResponse {
  request: SolicitedLate;
  block: Uint8Array;
  commit: Uint8Array;
}

const lateKey = (peer: string, height: bigint): string => `${peer}\u0000${height}`;

interface Serving {
  windowStart: number;
  count: number;
  queue: Promise<void>;
  pending: number;
}

/**
 * Block sync (Task 20 ruling 7): follows the heights peers report in STATUS and, while the engine is behind,
 * fetches its current height with BLOCK_REQUEST, one request at a time, and hands each block and commit to
 * `engine.applySyncedBlock`, which verifies them. It also answers other nodes' BLOCK_REQUESTs from the block
 * store, outside the engine's queue and rate-limited per peer (ruling 13).
 */
export class BlockSync {
  readonly #engine: BlockSyncOptions['engine'];
  readonly #transport: Transport;
  readonly #store: BlockStore;
  readonly #clock: Clock;
  readonly #log: Logger;
  /** Per peer, the first time each reported height was seen, ascending. */
  readonly #marks = new Map<string, { height: bigint; at: number }[]>();
  readonly #serving = new Map<string, Serving>();
  /** Timed-out requests only; responses remain unsolicited unless peer and current height match exactly. */
  readonly #lateRequests = new Map<string, SolicitedLate>();
  #deferredLate: DeferredLateResponse | null = null;
  #outstanding: Outstanding | null = null;
  #applying = false;
  /** The peer asked last; after a failure the next one in id order is asked. */
  #cursor: string | null = null;
  #cursorFailed = false;
  #tickTimer: unknown = null;
  #ignored: { height: bigint; until: number } | null = null;
  #started = false;
  #stopped = false;
  #applied = 0;
  #servingJobs = 0;
  #nextTipComparison = 0;
  #comparisonPeer: string | null = null;

  constructor(o: BlockSyncOptions) {
    this.#engine = o.engine;
    this.#transport = o.transport;
    this.#store = o.store;
    this.#clock = o.clock ?? systemClock;
    this.#log = o.log ?? defaultLogger;
  }

  start(): void {
    if (this.#started) throw new Error('block sync was already started');
    this.#started = true;
    this.#nextTipComparison = this.#clock.now() + TIP_COMPARISON_MS;
    this.#transport.onMessage((peer, m, size) => this.#onMessage(peer, m, size));
    this.#scheduleTick();
  }

  stop(): Promise<void> {
    this.#stopped = true;
    if (this.#tickTimer !== null) this.#clock.clearTimeout(this.#tickTimer);
    this.#tickTimer = null;
    if (this.#outstanding !== null) this.#clock.clearTimeout(this.#outstanding.timer);
    this.#outstanding = null;
    this.#lateRequests.clear();
    this.#deferredLate = null;
    return Promise.resolve();
  }

  /** True while a connected peer reports a height at least two above ours. */
  catchingUp(): boolean {
    const h = this.#engine.state().height;
    const connected = new Set(this.#transport.peers());
    for (const [peer, marks] of this.#marks) if (connected.has(peer) && marks[marks.length - 1]!.height >= h + 2n) return true;
    return false;
  }

  /** Blocks applied through sync so far. */
  applied(): number {
    return this.#applied;
  }

  // ------------------------------------------------------------ messages

  #onMessage(peer: string, m: P2PMessage, size: number): void {
    if (this.#stopped) return;
    switch (m.t) {
      case 'STATUS':
        this.#onStatus(peer, m.height);
        return;
      case 'BLOCK_RESPONSE':
        this.#onResponse(peer, m.block, m.commit, size);
        return;
      case 'BLOCK_REQUEST':
        this.#onRequest(peer, m.height);
        return;
      default:
        return;
    }
  }

  #onStatus(peer: string, height: bigint): void {
    const marks = this.#marks.get(peer);
    const last = marks?.[marks.length - 1];
    // Round, step and recovery announcements repeat the same height. The periodic tick already
    // checks connection changes, the one-height grace period and tip comparisons.
    if (height === last?.height) return;
    const now = this.#clock.now();
    if (marks === undefined || last === undefined || height < last.height) this.#marks.set(peer, [{ height, at: now }]);
    else {
      marks.push({ height, at: now });
      if (marks.length > MAX_MARKS) marks.shift();
    }
    this.#tick();
  }

  #onResponse(peer: string, blockBytes: Uint8Array, commitBytes: Uint8Array, frameSize: number): void {
    this.#pruneLateRequests();
    const current = this.#outstanding;
    const currentSender = current?.peer === peer;
    const lateHeight = this.#engine.state().height;
    const lateKeyForSender = lateKey(peer, lateHeight);
    const late = this.#lateRequests.get(lateKeyForSender);
    const lateForCurrentSender = currentSender ? late : undefined;
    if (lateForCurrentSender !== undefined) this.#lateRequests.delete(lateKeyForSender);
    // Preserve the old fast-path for unsolicited senders: they cannot trigger expensive decoding or a disconnect.
    if (!currentSender && late === undefined) return;
    if (!currentSender && late !== undefined) {
      // A late reply is one-shot. Buffer at most one exact current-height answer while another request
      // is live or being verified; never cancel that request or parse repeated late frames.
      this.#lateRequests.delete(lateKeyForSender);
      this.#bufferLate(late, peer, blockBytes, commitBytes, frameSize);
      if (current === null && !this.#applying && !this.#applyDeferredLate()) this.#tick();
      return;
    }
    if (this.#applying) return;
    let block: Block;
    let commit: Commit;
    try {
      block = decodeBlock(blockBytes);
      commit = decodeCommit(commitBytes);
    } catch {
      if (current?.peer === peer) this.#fail(current);
      this.#transport.disconnect(peer, 'malformed block');
      if (!this.#applyDeferredLate()) this.#tick();
      return;
    }
    const height = block.header.height;
    if (current?.peer === peer && current.height === height) {
      this.#clock.clearTimeout(current.timer);
      this.#outstanding = null;
      this.#applyResponse(current, block, commit);
      return;
    }
    // This sender owns the current request but answered another height. Keep that request open unless
    // this is also its exact retained catch-up solicitation; in that case buffer it as a fallback.
    const retained = height === lateHeight ? lateForCurrentSender : undefined;
    if (retained !== undefined) {
      this.#bufferLate(retained, peer, blockBytes, commitBytes, frameSize);
    }
  }

  #bufferLate(request: SolicitedLate, peer: string, block: Uint8Array, commit: Uint8Array, frameSize: number): void {
    if (frameSize > P2P_FRAME_BYTES || block.byteLength + commit.byteLength + 5 > P2P_FRAME_BYTES) {
      this.#transport.disconnect(peer, 'oversized block response');
      return;
    }
    if (this.#deferredLate !== null) return;
    this.#deferredLate = { request, block: Uint8Array.from(block), commit: Uint8Array.from(commit) };
  }

  #applyResponse(o: Outstanding, block: Block, commit: Commit): void {
    this.#applying = true;
    this.#engine.applySyncedBlock(block, commit).then(
      (r) => {
        this.#applying = false;
        if (r === 'APPLIED') this.#applied++;
        else if (r === 'CONFLICT') {
          this.#deferredLate = null;
          void this.stop();
          return;
        } else if (r === 'IGNORED') {
          if (!o.comparison) this.#ignored = { height: o.height, until: this.#clock.now() + IGNORED_BACKOFF_MS };
        }
        else {
          this.#fail(o);
          this.#transport.disconnect(o.peer, `invalid block ${o.height}: ${r.rejected}`);
        }
        if (!this.#applyDeferredLate()) this.#tick();
      },
      (e: unknown) => {
        this.#applying = false;
        this.#log('error', `block sync: applying block ${o.height} failed: ${(e as Error).message}`);
        if (!this.#applyDeferredLate()) this.#tick();
      },
    );
  }

  /** Answers from the store: one load at a time per peer, at most SERVE_PER_WINDOW per window; unknown heights get nothing. */
  #onRequest(peer: string, height: bigint): void {
    const now = this.#clock.now();
    let s = this.#serving.get(peer);
    if (s === undefined) {
      s = { windowStart: now, count: 0, queue: Promise.resolve(), pending: 0 };
      this.#serving.set(peer, s);
    }
    if (now - s.windowStart >= SERVE_WINDOW_MS) {
      s.windowStart = now;
      s.count = 0;
    }
    if (++s.count > SERVE_PER_WINDOW) return;
    if (height < 1n || height < this.#store.base() || height > this.#store.height()) return;
    if (s.pending >= SERVE_PER_WINDOW || this.#servingJobs >= MAX_SERVING_JOBS) return;
    this.#servingJobs++;
    s.pending++;
    const serving = s;
    s.queue = s.queue.then(async () => {
      if (this.#stopped) return;
      try {
        const stored = await this.#store.load(height);
        if (stored !== null) this.#transport.send(peer, { t: 'BLOCK_RESPONSE', block: encodeBlock(stored.block), commit: encodeCommit(stored.commit) });
      } catch (e) {
        this.#log('error', `block sync: cannot serve block ${height}: ${(e as Error).message}`);
      }
    }).finally(() => {
      this.#servingJobs--;
      serving.pending--;
    });
  }

  // ------------------------------------------------------------ requests

  #fail(o: Outstanding): void {
    this.#clock.clearTimeout(o.timer);
    if (this.#outstanding === o) this.#outstanding = null;
    if (!o.comparison) {
      this.#cursor = o.peer;
      this.#cursorFailed = true;
    }
  }

  #rememberLate(o: Outstanding): void {
    if (o.comparison || o.height !== this.#engine.state().height) return;
    this.#pruneLateRequests();
    const key = lateKey(o.peer, o.height);
    this.#lateRequests.delete(key);
    this.#lateRequests.set(key, {
      peer: o.peer,
      height: o.height,
      expiresAt: this.#clock.now() + LATE_REQUEST_TTL_MS,
    });
    while (this.#lateRequests.size > MAX_LATE_REQUESTS) {
      const oldest = this.#lateRequests.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#lateRequests.delete(oldest);
    }
  }

  #pruneLateRequests(): void {
    const now = this.#clock.now();
    const height = this.#engine.state().height;
    for (const [key, request] of this.#lateRequests) {
      if (request.expiresAt <= now || request.height !== height) this.#lateRequests.delete(key);
    }
    if (this.#deferredLate !== null
      && (this.#deferredLate.request.expiresAt <= now || this.#deferredLate.request.height !== height)) this.#deferredLate = null;
  }

  /** Runs the one buffered late catch-up answer only after the live request has finished. */
  #applyDeferredLate(): boolean {
    if (this.#deferredLate === null || this.#applying || this.#outstanding !== null) return false;
    const pending = this.#deferredLate;
    this.#deferredLate = null;
    if (pending.request.height !== this.#engine.state().height || pending.request.expiresAt <= this.#clock.now()) return false;
    let block: Block;
    let commit: Commit;
    try {
      block = decodeBlock(pending.block);
      commit = decodeCommit(pending.commit);
    } catch {
      this.#transport.disconnect(pending.request.peer, 'malformed block');
      return false;
    }
    if (block.header.height !== pending.request.height) return false;
    const o: Outstanding = {
      peer: pending.request.peer,
      height: pending.request.height,
      timer: null,
      comparison: false,
    };
    this.#applyResponse(o, block, commit);
    return true;
  }

  #scheduleTick(): void {
    if (this.#stopped) return;
    this.#tickTimer = this.#clock.setTimeout(() => {
      this.#tickTimer = null;
      this.#tick();
      this.#scheduleTick();
    }, TICK_MS);
  }

  /** Whether `peer` may be asked for height h: it reports h + 2, or has reported h + 1 for longer than the grace. */
  #qualifies(peer: string, h: bigint, now: number): boolean {
    const marks = this.#marks.get(peer);
    if (marks === undefined) return false;
    if (marks[marks.length - 1]!.height >= h + 2n) return true;
    const ahead = marks.find((m) => m.height >= h + 1n);
    return ahead !== undefined && now - ahead.at > GRACE_MS;
  }

  #tick(): void {
    if (this.#stopped) return;
    this.#pruneLateRequests();
    const connected = new Set(this.#transport.peers());
    for (const peer of this.#marks.keys()) if (!connected.has(peer)) this.#marks.delete(peer);
    for (const [peer, serving] of this.#serving) {
      if (!connected.has(peer) && serving.pending === 0) this.#serving.delete(peer);
    }
    if (this.#outstanding !== null || this.#applying) return;
    const h = this.#engine.state().height;
    const now = this.#clock.now();
    if (this.#ignored !== null && this.#ignored.height === h && now < this.#ignored.until) return;
    const candidates = [...this.#marks.keys()].filter((p) => this.#qualifies(p, h, now)).sort();
    if (candidates.length === 0) {
      const top = this.#store.height();
      if (top === 0n || now < this.#nextTipComparison) return;
      this.#nextTipComparison = now + TIP_COMPARISON_MS;
      const comparable = [...this.#marks.keys()].filter((peer) => this.#marks.get(peer)!.at(-1)!.height > top).sort();
      const peer = this.#comparisonPeer === null
        ? (comparable.find((p) => p > this.#transport.id) ?? comparable[0])
        : (comparable.find((p) => p > this.#comparisonPeer!) ?? comparable[0]);
      if (peer !== undefined) {
        this.#comparisonPeer = peer;
        this.#request(peer, top, true);
      }
      return;
    }
    // After a success the same peer is asked again; after a failure the next one in id order.
    let peer = candidates[0]!;
    if (this.#cursor === null) peer = candidates.find((p) => p > this.#transport.id) ?? candidates[0]!;
    else {
      if (!this.#cursorFailed && candidates.includes(this.#cursor)) peer = this.#cursor;
      else peer = candidates.find((p) => p > this.#cursor!) ?? candidates[0]!;
    }
    this.#cursor = peer;
    this.#cursorFailed = false;
    this.#request(peer, h, false);
  }

  #request(peer: string, height: bigint, comparison: boolean): void {
    const o: Outstanding = { peer, height, timer: null, comparison };
    o.timer = this.#clock.setTimeout(() => {
      if (this.#outstanding !== o) return;
      this.#log('info', `block sync: ${peer} did not answer for block ${height}`);
      this.#rememberLate(o);
      this.#fail(o);
      if (!this.#applyDeferredLate()) this.#tick();
    }, REQUEST_TIMEOUT_MS);
    this.#outstanding = o;
    this.#transport.send(peer, { t: 'BLOCK_REQUEST', height });
  }
}
