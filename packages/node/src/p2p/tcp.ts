import { createHash, X509Certificate } from 'node:crypto';
import { connect, createServer, isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import type { AddressInfo, Server, Socket } from 'node:net';
import { checkServerIdentity, connect as connectTls, createServer as createTlsServer, TLSSocket } from 'node:tls';
import { equal, PROPOSAL_BYTES } from '@qubitcent/core';
import type { Bytes } from '@qubitcent/core';
import { defaultLogger } from '../config.ts';
import type { Logger } from '../config.ts';
import { P2P_FRAME_BYTES, decodeP2P, encodeP2P } from './messages.ts';
import type { P2PMessage } from './messages.ts';
import { CompactRelay, COMPACT_HELLO, relayTag } from './compact-relay.ts';
import type { RelayPeer, RelayTag } from './compact-relay.ts';
import type { Transport } from './transport.ts';

/** Largest frame payload; a longer length prefix closes the connection before its body is read (F12). */
export const MAX_FRAME_BYTES = P2P_FRAME_BYTES;
const MAGIC = new TextEncoder().encode('QCP1');
const CHAIN_ID_BYTES = 48;
const MAX_ID_BYTES = 64;
const HANDSHAKE_MS = 5000;
const MAX_HANDSHAKE_BYTES = MAGIC.length + CHAIN_ID_BYTES + 1 + MAX_ID_BYTES;
const FRAME_READ_MS = 10_000;
const LARGE_FRAME_READ_MAX_MS = 60_000;
const LARGE_FRAME_PROGRESS_MIN_BYTES = 128 * 1024;
const LARGE_FRAME_PROGRESS_WINDOWS = LARGE_FRAME_READ_MAX_MS / FRAME_READ_MS - 1;
const MAX_CONNECTIONS_PER_DIRECTION = 128;
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const REDIAL_MS = 2000;
/** Gossip frames remembered for the duplicate check (design §11). */
const DEDUPE_WINDOW = 10_000;
/**
 * The deduplicated frame types (R71). PROPOSAL and VOTE always reach the subscribers: a peer resends the
 * same bytes after our STATUS (Task 19 ruling 25), and the engine drops a byte-identical proposal or vote
 * before verifying it (ruling 26).
 */
const GOSSIP: ReadonlySet<P2PMessage['t']> = new Set(['TX', 'EVIDENCE', 'COMMIT_CONFLICT']);
/** A peer that lets this much of our output pile up unread is dropped. */
const MAX_SEND_BUFFER = 64 * 1024 * 1024;
/**
 * Inbound sockets one source may hold before its TLS handshake completes. Without it a single host could
 * keep every inbound slot busy with idle sockets, each for up to HANDSHAKE_MS. A source is one IPv4
 * address or one IPv6 /64. Loopback is exempt: local devnets and single-host trials dial from 127.0.0.1.
 */
export const MAX_PENDING_PER_SOURCE = 16;

/** The rate-limit bucket of an inbound address: IPv4 as is, IPv6 by its /64; null for loopback. */
export function sourceKey(address: string | undefined): string | null {
  if (address === undefined) return null;
  const v4 = address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
  if (isIP(v4) === 4) return v4.startsWith('127.') ? null : v4;
  const bare = v4.split('%')[0]!.toLowerCase();
  if (isIP(bare) !== 6) return address;
  const [head, tail] = bare.includes('::') ? bare.split('::') as [string, string] : [bare, null];
  const left = head === '' ? [] : head.split(':');
  const right = tail === null || tail === '' ? [] : tail.split(':');
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right].map((g) => g.replace(/^0+(?=.)/, ''));
  if (groups.slice(0, 7).every((g) => g === '0') && groups[7] === '1') return null;
  return groups.slice(0, 4).join(':') + '::/64';
}

/** Return the next timeout delay, requiring bounded, size-aware progress after the original frame window. */
export function frameReadNextDelayMs(frame: Pick<Conn, 'frameExpectedBytes' | 'buffered' | 'frameProgressBytes'>, elapsedMs: number): number | null {
  const expectedFrameBytes = frame.frameExpectedBytes;
  const progressBytes = frame.buffered - frame.frameProgressBytes;
  if (elapsedMs < FRAME_READ_MS) return Math.max(1, Math.ceil(FRAME_READ_MS - elapsedMs));
  if (expectedFrameBytes === null || expectedFrameBytes <= LARGE_FRAME_PROGRESS_MIN_BYTES
      || elapsedMs >= LARGE_FRAME_READ_MAX_MS || progressBytes < 0) return null;
  const requiredBytes = Math.max(LARGE_FRAME_PROGRESS_MIN_BYTES, Math.ceil(expectedFrameBytes / LARGE_FRAME_PROGRESS_WINDOWS));
  if (progressBytes < requiredBytes) return null;
  // A timer that wakes before the first complete window must keep the bytes already received.
  frame.frameProgressBytes = frame.buffered;
  return Math.max(1, Math.min(FRAME_READ_MS, Math.ceil(LARGE_FRAME_READ_MAX_MS - elapsedMs)));
}

export interface TypeStats {
  in: number;
  out: number;
  bytesIn: number;
  bytesOut: number;
}

/** Whole frames, length prefix included; the totals also count the handshakes. */
export interface TransportStats {
  bytesIn: number;
  bytesOut: number;
  byType: Record<string, TypeStats>;
}

export interface TcpTransportOptions {
  /** Our P2P id (the moniker): 1-64 bytes of UTF-8. */
  id: string;
  host?: string;
  /** 0: an ephemeral port. */
  port: number;
  /** Addresses to dial, host:port or [v6]:port. */
  peers: string[];
  /** Required for external peers. The leaf's subject CN must equal the node id. */
  tls?: TcpTlsCredentials;
  chainId: Bytes;
  /** How long disconnect() refuses a peer id. */
  banMs?: number;
  compactProposals?: boolean;
  log?: Logger;
}

export interface TcpTlsCredentials {
  key: Buffer;
  /** Leaf certificate followed by intermediates, if any, in PEM. */
  cert: Buffer;
  /** Dedicated peer CA certificates in PEM. */
  ca: Buffer;
}

type Subscriber = (peer: string, m: P2PMessage, size: number) => void;

interface DialTarget {
  addr: string;
  host: string;
  port: number;
  conn: Conn | null;
  /** The id the last handshake on this address named. */
  lastPeer: string | null;
  timer: ReturnType<typeof setTimeout> | null;
}

interface Conn {
  compact: RelayPeer;
  socket: Socket;
  outbound: boolean;
  dial: DialTarget | null;
  /** Set once the peer's handshake arrived; only then do P2P frames flow. */
  peer: string | null;
  chunks: Buffer[];
  buffered: number;
  frameStartedAt: number | null;
  frameExpectedBytes: number | null;
  frameProgressBytes: number;
  timer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

const idBytes = (id: string): Bytes | null => {
  const b = new TextEncoder().encode(id);
  return b.length >= 1 && b.length <= MAX_ID_BYTES ? b : null;
};

const isLoopback = (host: string): boolean => (isIP(host) === 4 && host.startsWith('127.')) || host === '::1';

/** host:port or [v6]:port; RangeError otherwise. */
export function parsePeerAddress(addr: string): { host: string; port: number } {
  const m = /^\[([^\]]+)\]:([0-9]{1,5})$/.exec(addr) ?? /^([^:[\]]+):([0-9]{1,5})$/.exec(addr);
  const port = m === null ? NaN : Number(m[2]);
  if (m === null || !(port >= 1 && port <= 65535)) throw new RangeError(`bad peer address ${JSON.stringify(addr)}: expected host:port`);
  return { host: m[1]!, port };
}

/** Validate the listener and dial targets before opening sockets, also used by --check. */
export function peerTargets(host: string, peers: readonly string[], tls: boolean) {
  const targets = [...new Set(peers)].map((addr) => ({ addr, ...parsePeerAddress(addr) }));
  if (targets.length > MAX_CONNECTIONS_PER_DIRECTION) throw new RangeError('too many configured P2P peers');
  if (!tls && (!isLoopback(host) || targets.some((p) => !isLoopback(p.host)))) {
    throw new RangeError('P2P without TLS requires literal loopback listen and peer addresses');
  }
  return targets;
}

/**
 * P2P over TCP (Task 20 ruling 3). A frame is a u32 big-endian length and that many payload bytes; the
 * first frame each way is the handshake "QCP1" ‖ chain id ‖ u8 id length ‖ id. Every configured address
 * is dialed at start and again 2 s after a failed dial or a close; two connections to one peer keep the
 * one dialed by the smaller id. Gossip frames seen recently are dropped before the subscribers.
 */
export class TcpTransport implements Transport {
  readonly id: string;
  readonly #idBytes: Bytes;
  readonly #chainId: Bytes;
  readonly #banMs: number;
  readonly #log: Logger;
  readonly #tls: TcpTlsCredentials | undefined;
  readonly #server: Server;
  readonly #relay?: CompactRelay;
  readonly #subs: Subscriber[] = [];
  readonly #peerConnected: ((peer: string) => void)[] = [];
  /** The live connection per peer id. */
  readonly #conns = new Map<string, Conn>();
  /** Every open socket, handshaken or not. */
  readonly #all = new Set<Conn>();
  readonly #dials: DialTarget[] = [];
  readonly #bans = new Map<string, number>();
  readonly #seen = new Set<string>();
  readonly #seenOrder: string[] = [];
  #seenHead = 0;
  #inboundConnections = 0;
  /** Raw inbound sockets still in their TLS handshake, by remote address and port, with their source. */
  readonly #pending = new Map<string, string>();
  readonly #pendingBySource = new Map<string, number>();
  #bufferedBytes = 0;
  readonly #stats: TransportStats = { bytesIn: 0, bytesOut: 0, byType: {} };
  #closed = false;

  private constructor(o: TcpTransportOptions, idB: Bytes, server: Server) {
    this.id = o.id;
    if (o.compactProposals === true) this.#relay = new CompactRelay();
    this.#idBytes = idB;
    this.#chainId = o.chainId.slice();
    this.#banMs = o.banMs ?? 600_000;
    this.#log = o.log ?? defaultLogger;
    this.#tls = o.tls;
    this.#server = server;
  }

  static async listen(o: TcpTransportOptions): Promise<TcpTransport> {
    const idB = idBytes(o.id);
    if (idB === null) throw new RangeError('p2p id must be 1-64 bytes of UTF-8');
    if (o.chainId.length !== CHAIN_ID_BYTES) throw new RangeError(`chain id must be ${CHAIN_ID_BYTES} bytes`);
    const host = o.host ?? '127.0.0.1';
    const targets = peerTargets(host, o.peers, o.tls !== undefined);
    if (o.tls !== undefined) {
      const own = new X509Certificate(o.tls.cert);
      if (own.ca || own.toLegacyObject().subject.CN !== o.id) throw new RangeError('P2P TLS leaf common name must equal the node id');
      if (!new X509Certificate(o.tls.ca).ca) throw new RangeError('P2P TLS requires a peer CA certificate');
    }
    const secureServer = o.tls === undefined ? null : createTlsServer({
      ...o.tls,
      minVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: true,
      handshakeTimeout: HANDSHAKE_MS,
    });
    const server = secureServer ?? createServer();
    // The native listener applies this limit before allocating TLS handshakes.
    server.maxConnections = MAX_CONNECTIONS_PER_DIRECTION;
    const t = new TcpTransport(o, idB, server);
    if (secureServer === null) server.on('connection', (socket) => t.#attach(socket, null));
    else {
      secureServer.on('connection', (socket: Socket) => t.#admit(socket));
      secureServer.on('secureConnection', (socket) => {
        t.#settle(`${socket.remoteAddress}|${socket.remotePort}`);
        t.#attach(socket, null);
      });
      secureServer.on('tlsClientError', (_error, socket) => socket.destroy());
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(o.port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (e) => t.#log('error', `p2p server: ${e.message}`));
    for (const target of targets) {
      const d: DialTarget = { ...target, conn: null, lastPeer: null, timer: null };
      t.#dials.push(d);
      t.#dial(d);
    }
    return t;
  }

  /** The bound port. */
  port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  broadcast(m: P2PMessage): void {
    if (!this.#closed) this.#sendTo(this.peers().map(peer => this.#conns.get(peer)!), m, true);
  }

  send(peer: string, m: P2PMessage): void {
    const conn = this.#conns.get(peer);
    if (!this.#closed && conn) this.#sendTo([conn], m, false);
  }

  #sendTo(targets: Conn[], m: P2PMessage, broadcast: boolean): void {
    const payload = this.#encode(m);
    if (!payload) return;
    this.#relay?.remember(m);
    // Targeted catch-up and proposal pulls must also work after offer eviction.
    const offer = broadcast && m.t === 'PROPOSAL' && targets.some(c => c.compact.enabled) ? this.#relay?.prepare(payload) : undefined;
    let compact: Buffer | undefined;
    let full: Buffer | undefined;
    for (const c of targets) {
      if (offer && this.#relay!.advertise(c.compact, offer)) {
        this.#write(c, compact ??= this.#frame(offer.manifest), 'COMPACT_PROPOSAL');
      } else this.#write(c, full ??= this.#frame(payload), m.t);
    }
  }

  onMessage(cb: Subscriber): void {
    this.#subs.push(cb);
  }

  onPeerConnected(cb: (peer: string) => void): () => void {
    this.#peerConnected.push(cb);
    for (const peer of this.peers()) cb(peer);
    return () => {
      const index = this.#peerConnected.indexOf(cb);
      if (index >= 0) this.#peerConnected.splice(index, 1);
    };
  }

  peers(): string[] {
    return [...this.#conns.keys()].sort();
  }

  /** Closes the connection and refuses the id, inbound and outbound, for banMs. */
  disconnect(peer: string, reason: string): void {
    if (!this.#conns.has(peer)) return;
    const now = Date.now();
    for (const [id, until] of this.#bans) if (until <= now) this.#bans.delete(id);
    if (this.#bans.size >= MAX_CONNECTIONS_PER_DIRECTION * 4) {
      this.#bans.delete(this.#bans.keys().next().value!);
    }
    this.#bans.set(peer, now + this.#banMs);
    this.#log('warn', `p2p: disconnecting ${peer}: ${reason}`);
    for (const c of [...this.#all]) if (c.peer === peer) this.#destroy(c, reason);
  }

  stats(): TransportStats {
    const byType: Record<string, TypeStats> = {};
    for (const k of Object.keys(this.#stats.byType).sort()) byType[k] = { ...this.#stats.byType[k]! };
    return { bytesIn: this.#stats.bytesIn, bytesOut: this.#stats.bytesOut, byType };
  }

  /** Stops dialing and closes every socket and the server. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const d of this.#dials) if (d.timer !== null) clearTimeout(d.timer);
    for (const c of [...this.#all]) this.#destroy(c, 'transport closed');
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  // ------------------------------------------------------------ connections

  #dial(d: DialTarget): void {
    if (this.#closed) return;
    // An address that last led to a peer we are connected to (or refuse) is not dialed meanwhile.
    if (d.lastPeer !== null && (this.#conns.has(d.lastPeer) || this.#isBanned(d.lastPeer))) {
      this.#redial(d);
      return;
    }
    const address = { host: d.host, port: d.port };
    const socket = this.#tls === undefined ? connect(address) : connectTls({
      ...address,
      ...this.#tls,
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      servername: isIP(d.host) === 0 ? d.host : undefined,
      checkServerIdentity: (_host, cert) => checkServerIdentity(d.host, cert),
    });
    d.conn = this.#attach(socket, d);
  }

  #redial(d: DialTarget): void {
    if (this.#closed || d.timer !== null) return;
    d.timer = setTimeout(() => {
      d.timer = null;
      this.#dial(d);
    }, REDIAL_MS);
  }

  /** Counts a raw inbound socket against its source until its TLS handshake completes or it closes. */
  #admit(socket: Socket): void {
    const source = sourceKey(socket.remoteAddress);
    if (source === null) return;
    const n = this.#pendingBySource.get(source) ?? 0;
    if (n >= MAX_PENDING_PER_SOURCE) {
      this.#log('debug', `p2p: refusing inbound from ${source}: ${n} handshakes pending`);
      socket.destroy();
      return;
    }
    const id = `${socket.remoteAddress}|${socket.remotePort}`;
    this.#pending.set(id, source);
    this.#pendingBySource.set(source, n + 1);
    socket.once('close', () => this.#settle(id));
  }

  #settle(id: string): void {
    const source = this.#pending.get(id);
    if (source === undefined) return;
    this.#pending.delete(id);
    const n = this.#pendingBySource.get(source)! - 1;
    if (n > 0) this.#pendingBySource.set(source, n);
    else this.#pendingBySource.delete(source);
  }

  #attach(socket: Socket, dial: DialTarget | null): Conn {
    const conn: Conn = {
      compact: { enabled: false },
      socket, outbound: dial !== null, dial, peer: null, chunks: [], buffered: 0,
      frameStartedAt: null, frameExpectedBytes: null, frameProgressBytes: 0, timer: null, closed: false,
    };
    if (this.#closed || (dial === null && this.#inboundConnections >= MAX_CONNECTIONS_PER_DIRECTION)) {
      conn.closed = true;
      socket.destroy();
      return conn;
    }
    this.#all.add(conn);
    if (dial === null) this.#inboundConnections++;
    socket.setNoDelay(true);
    conn.timer = setTimeout(() => this.#destroy(conn, 'no handshake within 5 s'), HANDSHAKE_MS);
    socket.on('data', (chunk: Buffer) => this.#onData(conn, chunk));
    socket.on('error', (e) => this.#log('debug', `p2p: ${conn.peer ?? dial?.addr ?? 'inbound'}: ${e.message}`));
    socket.on('close', () => this.#onClose(conn));
    if (dial !== null && socket instanceof TLSSocket) socket.once('secureConnect', () => this.#sendHandshake(conn));
    else this.#sendHandshake(conn);
    return conn;
  }

  #sendHandshake(conn: Conn): void {
    const { socket } = conn;
    if (socket instanceof TLSSocket && (!socket.authorized || socket.isSessionReused())) {
      return this.#destroy(conn, 'peer did not complete a fresh authenticated TLS handshake');
    }
    const hs = new Uint8Array(MAGIC.length + CHAIN_ID_BYTES + 1 + this.#idBytes.length);
    hs.set(MAGIC, 0);
    hs.set(this.#chainId, MAGIC.length);
    hs[MAGIC.length + CHAIN_ID_BYTES] = this.#idBytes.length;
    hs.set(this.#idBytes, MAGIC.length + CHAIN_ID_BYTES + 1);
    this.#write(conn, this.#frame(hs), null);
  }

  #destroy(conn: Conn, reason: string): void {
    if (conn.closed) return;
    conn.closed = true;
    this.#log('debug', `p2p: closing ${conn.peer ?? conn.dial?.addr ?? 'inbound connection'}: ${reason}`);
    conn.socket.destroy();
    this.#forget(conn);
  }

  #onClose(conn: Conn): void {
    conn.closed = true;
    this.#forget(conn);
  }

  #forget(conn: Conn): void {
    if (conn.timer !== null) clearTimeout(conn.timer);
    conn.timer = null;
    if (!this.#all.delete(conn)) return;
    if (!conn.outbound) this.#inboundConnections--;
    this.#bufferedBytes -= conn.buffered;
    conn.chunks = [];
    conn.buffered = 0;
    if (conn.peer !== null && this.#conns.get(conn.peer) === conn) this.#conns.delete(conn.peer);
    if (conn.dial !== null && conn.dial.conn === conn) {
      conn.dial.conn = null;
      this.#redial(conn.dial);
    }
  }

  #isBanned(peer: string): boolean {
    const until = this.#bans.get(peer);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.#bans.delete(peer);
    return false;
  }

  /** The handshake: magic, our chain, a well-formed id that is not ours and not banned. */
  #onHandshake(conn: Conn, p: Uint8Array): void {
    const head = MAGIC.length + CHAIN_ID_BYTES;
    if (p.length < head + 2 || !equal(p.subarray(0, MAGIC.length), MAGIC)) return this.#destroy(conn, 'bad handshake');
    if (!equal(p.subarray(MAGIC.length, head), this.#chainId)) return this.#destroy(conn, 'another chain id');
    const n = p[head]!;
    if (n < 1 || n > MAX_ID_BYTES || p.length !== head + 1 + n) return this.#destroy(conn, 'malformed peer id');
    let id: string;
    try {
      id = utf8.decode(p.subarray(head + 1));
    } catch {
      return this.#destroy(conn, 'malformed peer id');
    }
    if (conn.socket instanceof TLSSocket) {
      const cert = conn.socket.getPeerCertificate();
      if (!conn.socket.authorized || !('subject' in cert) || cert.subject.CN !== id) {
        return this.#destroy(conn, 'peer id does not match the authenticated certificate');
      }
    }
    if (id === this.id) return this.#destroy(conn, 'our own id');
    if (this.#isBanned(id)) return this.#destroy(conn, `peer ${id} is banned`);
    if (conn.timer !== null) clearTimeout(conn.timer);
    conn.timer = null;
    conn.peer = id;
    if (conn.dial !== null) conn.dial.lastPeer = id;
    const existing = this.#conns.get(id);
    if (existing === undefined) {
      this.#conns.set(id, conn);
      this.#notifyPeerConnected(id);
      return;
    }
    // Two connections to one peer: keep the one dialed by the smaller id; both ends decide alike.
    const dialer = (c: Conn): string => (c.outbound ? this.id : id);
    const keepNew = dialer(conn) !== dialer(existing) && dialer(conn) < dialer(existing);
    if (keepNew) {
      this.#conns.set(id, conn);
      this.#destroy(existing, 'duplicate connection');
      this.#notifyPeerConnected(id);
    } else {
      this.#destroy(conn, 'duplicate connection');
    }
  }

  #notifyPeerConnected(peer: string): void {
    if (this.#relay) this.#write(this.#conns.get(peer)!, this.#frame(COMPACT_HELLO), 'COMPACT_HELLO');
    for (const cb of this.#peerConnected) {
      try {
        cb(peer);
      } catch (error) {
        queueMicrotask(() => { throw error; });
      }
    }
  }

  // ------------------------------------------------------------ frames

  #onData(conn: Conn, chunk: Buffer): void {
    if (conn.closed) return;
    if (this.#bufferedBytes + chunk.length > MAX_BUFFERED_BYTES) return this.#destroy(conn, 'receive buffer budget exceeded');
    conn.chunks.push(chunk);
    conn.buffered += chunk.length;
    this.#bufferedBytes += chunk.length;
    while (!conn.closed && conn.buffered >= 4) {
      const first = conn.chunks[0]!;
      const len = first.length >= 4 ? first.readUInt32BE(0) : Buffer.concat(conn.chunks, 4).readUInt32BE(0);
      // F12: the length alone decides; no body byte is read and nothing is allocated for it.
      if (len === 0 || len > MAX_FRAME_BYTES) return this.#destroy(conn, `frame length ${len} out of range`);
      if (conn.peer === null && len > MAX_HANDSHAKE_BYTES) return this.#destroy(conn, 'handshake too large');
      if (conn.peer !== null) conn.frameExpectedBytes = 4 + len;
      if (conn.buffered < 4 + len) break;
      const all = conn.chunks.length === 1 ? first : Buffer.concat(conn.chunks, conn.buffered);
      const payload = new Uint8Array(all.subarray(4, 4 + len));
      const rest = all.subarray(4 + len);
      // Reuse the remaining slice to avoid copying every later frame in a coalesced TCP chunk.
      // Copy when the slice would otherwise retain substantially more backing storage than it uses.
      const oversizedBacking = all.buffer.byteLength > Buffer.poolSize && rest.length * 2 < all.buffer.byteLength;
      conn.chunks = rest.length > 0 ? [oversizedBacking ? Buffer.from(rest) : rest] : [];
      conn.buffered = rest.length;
      this.#bufferedBytes -= 4 + len;
      if (conn.peer !== null && conn.timer !== null) {
        clearTimeout(conn.timer);
        conn.timer = null;
      }
      if (conn.peer !== null) {
        conn.frameStartedAt = null;
        conn.frameExpectedBytes = null;
        conn.frameProgressBytes = 0;
      }
      this.#stats.bytesIn += 4 + len;
      if (conn.peer === null) this.#onHandshake(conn, payload);
      else this.#onFrame(conn, payload);
    }
    if (!conn.closed && conn.peer !== null && conn.buffered > 0 && conn.timer === null) {
      const now = performance.now();
      if (conn.frameStartedAt === null) {
        conn.frameStartedAt = now;
        conn.frameProgressBytes = conn.buffered;
      }
      conn.timer = setTimeout(() => this.#onFrameReadTimeout(conn), FRAME_READ_MS);
    }
  }

  #onFrameReadTimeout(conn: Conn): void {
    conn.timer = null;
    if (conn.closed) return;
    const startedAt = conn.frameStartedAt;
    const elapsed = startedAt === null ? FRAME_READ_MS : performance.now() - startedAt;
    const nextDelay = frameReadNextDelayMs(conn, elapsed);
    if (nextDelay === null) return this.#destroy(conn, 'incomplete frame');
    conn.timer = setTimeout(() => this.#onFrameReadTimeout(conn), nextDelay);
  }

  #onFrame(conn: Conn, payload: Uint8Array): void {
    const peer = conn.peer!;
    let m: P2PMessage;
    let size = payload.length;
    try {
      if (payload.length === COMPACT_HELLO.length && equal(payload, COMPACT_HELLO)) {
        this.#received('COMPACT_HELLO', size);
        conn.compact.enabled = this.#relay !== undefined;
        return;
      }
      const tag = relayTag(payload[0]!);
      if (tag) {
        if (!this.#relay) return this.disconnect(peer, 'unsupported compact extension');
        this.#received(tag, size);
        const expanded = this.#relay.receive(conn.compact, tag, payload, (type, response) =>
          this.#write(conn, this.#frame(response), type));
        if (!expanded) return;
        m = expanded;
        // Consensus budgets use reconstructed bytes. Traffic counters use actual frames.
        size = 1 + PROPOSAL_BYTES + m.block.length;
      } else {
        m = decodeP2P(payload);
        this.#received(m.t, size);
        if (GOSSIP.has(m.t) && !this.#firstSeen(payload)) return;
        this.#relay?.remember(m);
      }
    } catch {
      this.disconnect(peer, 'malformed message');
      return;
    }
    for (const cb of this.#subs) {
      try {
        cb(peer, m, size);
      } catch (e) {
        // A failing subscriber must not hide the message from the others, nor vanish.
        queueMicrotask(() => {
          throw e;
        });
      }
    }
  }

  /** Records the frame's digest; false when it is among the last DEDUPE_WINDOW TX or EVIDENCE frames delivered. */
  #firstSeen(payload: Uint8Array): boolean {
    const key = createHash('sha256').update(payload).digest('base64');
    if (this.#seen.has(key)) return false;
    this.#seen.add(key);
    if (this.#seenOrder.length < DEDUPE_WINDOW) this.#seenOrder.push(key);
    else {
      this.#seen.delete(this.#seenOrder[this.#seenHead]!);
      this.#seenOrder[this.#seenHead] = key;
      this.#seenHead = (this.#seenHead + 1) % DEDUPE_WINDOW;
    }
    return true;
  }

  #encode(m: P2PMessage): Bytes | null {
    const payload = encodeP2P(m);
    if (payload.length > MAX_FRAME_BYTES) {
      this.#log('error', `p2p: ${m.t} of ${payload.length} bytes exceeds the frame limit; not sent`);
      return null;
    }
    return payload;
  }

  #frame(payload: Bytes): Buffer {
    const frame = Buffer.allocUnsafe(4 + payload.length);
    frame.writeUInt32BE(payload.length, 0);
    frame.set(payload, 4);
    return frame;
  }

  /** `frame` is private and immutable after construction, so broadcasts may share it across sockets. */
  #write(conn: Conn, frame: Buffer, type: P2PMessage['t'] | RelayTag | 'COMPACT_HELLO' | null): void {
    if (conn.closed) return;
    conn.socket.write(frame);
    this.#stats.bytesOut += frame.length;
    if (type !== null) {
      const s = this.#typeStats(type);
      s.out++;
      s.bytesOut += frame.length;
    }
    if (conn.socket.writableLength > MAX_SEND_BUFFER) this.#destroy(conn, 'peer does not read its messages');
  }

  #received(type: string, bytes: number): void {
    const stats = this.#typeStats(type);
    stats.in++;
    stats.bytesIn += 4 + bytes;
  }

  #typeStats(t: string): TypeStats {
    let s = this.#stats.byType[t];
    if (s === undefined) {
      s = { in: 0, out: 0, bytesIn: 0, bytesOut: 0 };
      this.#stats.byType[t] = s;
    }
    return s;
  }
}
