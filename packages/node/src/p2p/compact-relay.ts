import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  DecodeError, MAX_OTHER_BYTES, PROPOSAL_BYTES, Reader, Writer,
  concat, decodeProposal, hex,
} from '@qubitcent/core';
import type { Bytes } from '@qubitcent/core';
import { compactBlock, compactTxId, expandBlock, MAX_COMPACT_REFS, rememberVote } from './compact.ts';
import type { CompactKind } from './compact.ts';
import { encodeP2P, P2P_FRAME_BYTES, P2P_TYPE } from './messages.ts';
import type { P2PMessage } from './messages.ts';

// This extension is private to a TCP connection. A pre-extension peer understands
// STATUS but never proposes at height zero. Never infer support from a node ID.
export const COMPACT_HELLO = encodeP2P({ t: 'STATUS', height: 0n, round: 0x51434231, step: 0xfd });
const TAG = { COMPACT_PROPOSAL: 10, COMPACT_WANT: 11, COMPACT_PARTS: 12 } as const;
export type RelayTag = keyof typeof TAG;
export function relayTag(type: number): RelayTag | undefined {
  if (type === TAG.COMPACT_PROPOSAL) return 'COMPACT_PROPOSAL';
  if (type === TAG.COMPACT_WANT) return 'COMPACT_WANT';
  if (type === TAG.COMPACT_PARTS) return 'COMPACT_PARTS';
}
type Reply = (type: RelayTag | 'PROPOSAL', payload: Bytes) => void;
const MAX_MANIFEST = 64 * 1024;
const MAX_CACHE = 16 * 1024 * 1024;
const MAX_ENTRIES = 1024;
const MAX_OFFERS = 2;
const idOf = (manifest: Bytes) =>
  createHash('sha3-384').update('qubitcent/compact/offer/1').update(manifest).digest();

interface Offer {
  key: string;
  created: number;
  manifest: Bytes;
  full: Bytes;
  parts: Bytes[];
}
interface Pending {
  expires: number;
  manifest: Bytes;
  indexes: number[];
}
export interface RelayPeer {
  enabled: boolean;
  sent?: Map<string, 'open' | 'parts' | 'full'>;
  pending?: Map<string, Pending>;
  nextWindow?: number;
  expanded?: number;
}

// Per-node byte cache and two recent outbound proposals, shared across all sockets.
// Received bytes are never used to answer requests. A peer may only request
// positions in a proposal we actually sent it on this connection.
export class CompactRelay {
  readonly #cache = new Map<string, Bytes>();
  readonly #offers = new Map<string, Offer>();
  #bytes = 0;
  #nextWindow = 0;
  #expanded = 0;

  remember(m: P2PMessage): void {
    if (m.t === 'TX' && m.tx.length > 0 && m.tx.length <= MAX_OTHER_BYTES) {
      this.#put(compactTxId(m.tx), m.tx);
    } else if (m.t === 'VOTE') {
      rememberVote(m.vote, (id, data) => this.#put(id, data));
    }
  }

  #put(id: Bytes, data: Bytes): void {
    const key = hex(id);
    if (this.#cache.has(key)) return;
    while (this.#bytes + data.length > MAX_CACHE || this.#cache.size >= MAX_ENTRIES) {
      const oldest = this.#cache.keys().next().value!;
      this.#bytes -= this.#cache.get(oldest)!.length;
      this.#cache.delete(oldest);
    }
    this.#cache.set(key, Uint8Array.from(data));
    this.#bytes += data.length;
  }

  /** Once per broadcast. The full payload is the transport's own encoded snapshot. */
  prepare(full: Bytes): Offer | undefined {
    if (full.length > P2P_FRAME_BYTES || full[0] !== P2P_TYPE.PROPOSAL) return;
    const parts: Bytes[] = [];
    const start = 1 + PROPOSAL_BYTES;
    let body: Bytes;
    try {
      body = compactBlock(full.subarray(start), (_, data) => parts.push(data));
    } catch (err) {
      if (err instanceof DecodeError || err instanceof RangeError) return;
      throw err;
    }
    if (!parts.length || body.length + start > MAX_MANIFEST || body.length + start >= full.length) return;
    const manifest = concat(Uint8Array.of(TAG.COMPACT_PROPOSAL), full.subarray(1, start), body);
    const key = hex(idOf(manifest));
    const prior = this.#offers.get(key);
    if (prior) return prior;
    const created = performance.now();
    if (this.#offers.size >= MAX_OFFERS) {
      const oldest = this.#offers.values().next().value!;
      // Preserve both repairs during bursts. Further proposals travel in full.
      if (created - oldest.created < 1_000) return;
      this.#offers.delete(oldest.key);
    }
    const offer = { key, created, manifest, full, parts };
    this.#offers.set(key, offer);
    return offer;
  }

  /** A repeat of either outstanding offer always takes the ordinary path. */
  advertise(peer: RelayPeer, offer: Offer): boolean {
    if (!peer.enabled || this.#offers.get(offer.key) !== offer || peer.sent?.has(offer.key)) return false;
    const sent = peer.sent ??= new Map();
    for (const key of sent.keys()) if (!this.#offers.has(key)) sent.delete(key);
    sent.set(offer.key, 'open');
    return true;
  }

  // A short manifest must not grant unlimited work before engine admission.
  // Throttle *expanded* bytes across all sockets and per connection. Exhaustion
  // takes the full-frame path and never changes the consensus acceptance rules.
  #charge(peer: RelayPeer, n: number): boolean {
    const now = performance.now();
    if (now >= this.#nextWindow) {
      this.#expanded = 0;
      this.#nextWindow = now + 1000;
    }
    if (now >= (peer.nextWindow ?? 0)) {
      peer.expanded = 0;
      peer.nextWindow = now + 1000;
    }
    if ((peer.expanded ?? 0) + n > 4 * P2P_FRAME_BYTES || this.#expanded + n > 32 * P2P_FRAME_BYTES) return false;
    peer.expanded = (peer.expanded ?? 0) + n;
    this.#expanded += n;
    return true;
  }

  receive(peer: RelayPeer, tag: RelayTag, payload: Bytes, reply: Reply): Extract<P2PMessage, { t: 'PROPOSAL' }> | undefined {
    if (!peer.enabled || payload[0] !== TAG[tag] || payload.length > P2P_FRAME_BYTES) throw new DecodeError('unexpected compact frame');
    if (tag === 'COMPACT_WANT') {
      this.#answer(peer, payload, reply);
      return;
    }
    if (tag === 'COMPACT_PROPOSAL') {
      if (payload.length > MAX_MANIFEST) throw new DecodeError('oversize compact proposal');
      return this.#expand(peer, payload, reply);
    }
    const r = new Reader(payload);
    r.u8();
    const key = hex(r.fixed(48));
    const pending = peer.pending?.get(key);
    if (!pending) return;
    peer.pending!.delete(key);
    const received = new Map<number, Bytes>();
    for (const index of pending.indexes) {
      const size = r.u16();
      if (!size || size > MAX_OTHER_BYTES) throw new DecodeError('invalid compact repair length');
      received.set(index, r.fixed(size));
    }
    r.end();
    return this.#expand(peer, pending.manifest, reply, received);
  }

  #expand(peer: RelayPeer, manifest: Bytes, reply: Reply, received?: Map<number, Bytes>) {
    const r = new Reader(manifest);
    r.u8();
    const proposal = decodeProposal(r.fixed(PROPOSAL_BYTES));
    const indexes: number[] = [];
    let total = 0;
    let limited = false;
    const block = expandBlock(r.rest(), (digest: Bytes, _kind: CompactKind, length: number) => {
      const index = total++;
      if (limited || !this.#charge(peer, length)) {
        limited = true;
        return undefined;
      }
      const data = received?.get(index) ?? this.#cache.get(hex(digest));
      if (data === undefined || data.length !== length) indexes.push(index);
      return data;
    });
    if (block) return { t: 'PROPOSAL' as const, proposal, block };

    // A bad/missing repair, a cold cache or an eviction during the round trip
    // requests an ordinary proposal exactly once. No partial bytes reach consensus.
    const id = idOf(manifest);
    const key = hex(id);
    const pending = peer.pending ??= new Map();
    const now = performance.now();
    // A lost answer must not permanently occupy one of the two repair slots.
    for (const [id, entry] of pending) if (entry.expires <= now) pending.delete(id);
    pending.delete(key);
    if (limited || received || !indexes.length || indexes.length === total || pending.size >= MAX_OFFERS) {
      indexes.length = 0;
    } else pending.set(key, { expires: now + 30_000, manifest: Uint8Array.from(manifest), indexes });
    const want = new Writer().u8(TAG.COMPACT_WANT).bytes(id).u16(indexes.length);
    for (const i of indexes) want.u16(i);
    reply('COMPACT_WANT', want.finish());
    return undefined;
  }

  #answer(peer: RelayPeer, payload: Bytes, reply: Reply): void {
    const r = new Reader(payload);
    r.u8();
    const id = r.fixed(48);
    const n = r.u16();
    if (n > MAX_COMPACT_REFS || r.remaining() !== 2 * n) throw new DecodeError('bad compact request count');
    const key = hex(id);
    const offer = this.#offers.get(key);
    const state = peer.sent?.get(key);
    if (!state || !offer || state === 'full' || (state === 'parts' && n)) return;
    if (!n) {
      peer.sent!.set(key, 'full');
      return reply('PROPOSAL', offer.full);
    }
    let last = -1;
    let size = 49;
    const response = new Writer().u8(TAG.COMPACT_PARTS).bytes(id);
    for (let j = 0; j < n; j++) {
      const i = r.u16();
      if (i <= last || i >= offer.parts.length) throw new DecodeError('bad compact request index');
      last = i;
      const bytes = offer.parts[i]!;
      size += 2 + bytes.length;
      if (size < offer.full.length) response.u16(bytes.length).bytes(bytes);
    }
    if (size >= offer.full.length) {
      peer.sent!.set(key, 'full');
      return reply('PROPOSAL', offer.full);
    }
    peer.sent!.set(key, 'parts');
    reply('COMPACT_PARTS', response.finish());
  }
}
