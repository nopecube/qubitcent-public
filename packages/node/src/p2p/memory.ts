import { systemClock } from '../consensus/clock.ts';
import type { Clock } from '../consensus/clock.ts';
import { decodeP2P, encodeP2P } from './messages.ts';
import type { P2PMessage } from './messages.ts';
import type { Transport } from './transport.ts';

export type NetworkFilter = (from: string, to: string, m: P2PMessage) => 'deliver' | 'drop' | { delayMs: number };

type Subscriber = (peer: string, m: P2PMessage, size: number) => void;

const pairKey = (a: string, b: string): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/** Runs a subscriber; its exception must not hide the message from the others, nor vanish. */
const notify = (cb: Subscriber, peer: string, m: P2PMessage, size: number): void => {
  try {
    cb(peer, m, size);
  } catch (e) {
    queueMicrotask(() => {
      throw e;
    });
  }
};

/**
 * A full-mesh network inside one process, for tests (F4). Every message is encoded at the sender and
 * decoded per recipient, so nodes share no objects and `size` is the encoded length. Delivery is always
 * asynchronous (a later turn of the event loop, FIFO per link) or, when the filter asks, delayed through
 * the clock. A down node neither sends nor receives; a disconnected pair exchanges nothing.
 */
export class InMemoryNetwork {
  readonly #clock: Clock;
  readonly #subscribers = new Map<string, Subscriber[]>();
  readonly #connectSubscribers = new Map<string, ((peer: string) => void)[]>();
  readonly #down = new Set<string>();
  readonly #cut = new Set<string>();
  readonly #pending = new Set<unknown>();
  #filter: NetworkFilter | null = null;
  #closed = false;

  constructor(opts: { clock?: Clock } = {}) {
    this.#clock = opts.clock ?? systemClock;
  }

  join(id: string): Transport {
    if (this.#subscribers.has(id)) throw new RangeError(`node ${id} already joined`);
    const priorPeers = [...this.#subscribers.keys()];
    const subs: Subscriber[] = [];
    this.#subscribers.set(id, subs);
    this.#connectSubscribers.set(id, []);
    for (const peer of priorPeers) this.#notifyConnected(id, peer);
    const peers = (): string[] => [...this.#subscribers.keys()].filter((p) => p !== id && this.#reachable(id, p)).sort();
    return {
      id,
      broadcast: (m) => {
        for (const p of peers()) this.#send(id, p, m);
      },
      send: (peer, m) => this.#send(id, peer, m),
      onMessage: (cb) => {
        subs.push(cb);
      },
      onPeerConnected: (cb) => {
        const listeners = this.#connectSubscribers.get(id)!;
        listeners.push(cb);
        for (const peer of peers()) cb(peer);
        return () => {
          const index = listeners.indexOf(cb);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      peers,
      disconnect: (peer) => {
        this.#cut.add(pairKey(id, peer));
      },
    };
  }

  setDown(id: string, down: boolean): void {
    if (down === this.#down.has(id)) return;
    if (down) {
      this.#down.add(id);
      return;
    }
    this.#down.delete(id);
    for (const peer of this.#subscribers.keys()) {
      if (peer !== id && this.#reachable(id, peer)) {
        for (const cb of this.#connectSubscribers.get(id) ?? []) cb(peer);
        for (const cb of this.#connectSubscribers.get(peer) ?? []) cb(id);
      }
    }
  }

  setFilter(f: NetworkFilter | null): void {
    this.#filter = f;
  }

  /** Drops every delivery still in flight and accepts no more messages. */
  close(): void {
    this.#closed = true;
    for (const h of this.#pending) this.#clock.clearTimeout(h);
    this.#pending.clear();
  }

  #reachable(from: string, to: string): boolean {
    return this.#subscribers.has(to) && !this.#down.has(from) && !this.#down.has(to) && !this.#cut.has(pairKey(from, to));
  }

  #notifyConnected(a: string, b: string): void {
    if (!this.#reachable(a, b)) return;
    for (const cb of this.#connectSubscribers.get(a) ?? []) cb(b);
    for (const cb of this.#connectSubscribers.get(b) ?? []) cb(a);
  }

  #send(from: string, to: string, m: P2PMessage): void {
    if (this.#closed || !this.#reachable(from, to)) return;
    const bytes = encodeP2P(m);
    const verdict = this.#filter === null ? 'deliver' : this.#filter(from, to, m);
    if (verdict === 'drop') return;
    const deliver = (): void => {
      if (this.#closed || !this.#reachable(from, to)) return;
      for (const cb of this.#subscribers.get(to)!) notify(cb, from, decodeP2P(bytes), bytes.length);
    };
    if (verdict === 'deliver') {
      setImmediate(deliver);
      return;
    }
    const h = this.#clock.setTimeout(() => {
      this.#pending.delete(h);
      deliver();
    }, verdict.delayMs);
    this.#pending.add(h);
  }
}
