import { agreeTrustRoot, CHAIN_ID_BYTES, checkLightBlock, equal, fromHex, HASH_BYTES, headerHash, hex, U64_MAX, verifyCommit } from '@qubitcent/core';
import type { Bytes, CryptoBackend, TrustRootCandidate } from '@qubitcent/core';
import type { BlockStore } from '../store/block-store.ts';
import { trustSource } from './source.ts';

export interface FinalityStatus {
  state: 'final' | 'unverified' | 'halted';
  reason: string;
  trustRoot?: { height: string; hash: string; sources: string[]; ageMs: string };
}

export interface ManualTrustSource {
  source: string;
  height: string;
  hash: string;
}

export interface FinalityOptions {
  chainId: Bytes;
  backend: CryptoBackend;
  trustPeriodMs: bigint;
  sources: readonly string[];
  manual?: readonly ManualTrustSource[];
  fetchJson?: (url: string) => Promise<unknown>;
}

const MAX_RPC_BYTES = 32 * 1024;
const RPC_TIMEOUT_MS = 3_000;
const MAX_CLOCK_DRIFT_MS = 10_000n;
const UNVERIFIED = (reason: string): FinalityStatus => ({ state: 'unverified', reason });

const asObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

const u64 = (value: unknown): bigint | null => {
  if (typeof value !== 'string' || value.length > 20 || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= U64_MAX ? parsed : null;
};

const hashBytes = (value: unknown): Bytes | null =>
  typeof value === 'string' && value.length === HASH_BYTES * 2 && /^[0-9a-f]+$/.test(value) ? fromHex(value) : null;

function manualIdentity(source: string): string {
  const label = source.trim().normalize('NFC').toLowerCase();
  if (/^https?:\/\//.test(label)) return trustSource(label).origin;
  if (label === '') throw new TypeError('manual trust source requires an operator name');
  return `manual:${label}`;
}

async function fetchTrustJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    redirect: 'error', signal: AbortSignal.timeout(RPC_TIMEOUT_MS), headers: { accept: 'application/json' },
  });
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('trust RPC returned no body');
  try {
    const declaredSize = Number(response.headers.get('content-length'));
    if (!response.ok || declaredSize > MAX_RPC_BYTES) throw new Error('trust RPC response rejected');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let body = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MAX_RPC_BYTES) throw new Error('trust RPC response too large');
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode()) as unknown;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Derives finality from a locally verified history and separately configured trust sources. */
export class FinalityTracker {
  readonly #chainId: Bytes;
  readonly #backend: CryptoBackend;
  readonly #trustPeriodMs: bigint;
  readonly #sources = new Map<string, string>();
  readonly #manual: { source: string; height: bigint; hash: Bytes }[] = [];
  readonly #fetchJson: (url: string) => Promise<unknown>;
  #status: FinalityStatus = UNVERIFIED('NO_TRUST_ROOT');
  #rootTimeMs: bigint | null = null;
  #refreshId = 0;

  constructor(options: FinalityOptions) {
    if (options.chainId.length !== CHAIN_ID_BYTES) throw new RangeError('wrong finality chain ID length');
    if (options.trustPeriodMs <= 0n) throw new RangeError('finality trust period must be positive');
    this.#chainId = Uint8Array.from(options.chainId);
    this.#backend = options.backend;
    this.#trustPeriodMs = options.trustPeriodMs;
    this.#fetchJson = options.fetchJson ?? fetchTrustJson;
    for (const url of options.sources) {
      const { origin, base } = trustSource(url);
      if (!this.#sources.has(origin)) this.#sources.set(origin, base);
    }
    for (const entry of options.manual ?? []) {
      const height = u64(entry.height);
      const hash = hashBytes(entry.hash);
      if (height === null || height === 0n || hash === null) throw new TypeError('malformed manual trust root');
      this.#manual.push({ source: manualIdentity(entry.source), height, hash });
    }
  }

  current(nowMs?: bigint): FinalityStatus {
    const { state, reason, trustRoot } = this.#status;
    if (state !== 'final' || trustRoot === undefined || this.#rootTimeMs === null) return { state, reason };
    const age = nowMs === undefined ? BigInt(trustRoot.ageMs) : nowMs - this.#rootTimeMs;
    if (age > this.#trustPeriodMs) return UNVERIFIED('TOO_OLD');
    if (age < -MAX_CLOCK_DRIFT_MS) return UNVERIFIED('CLOCK_DRIFT');
    return { state, reason, trustRoot: { ...trustRoot, sources: [...trustRoot.sources], ageMs: (age < 0n ? 0n : age).toString() } };
  }

  halt(reason: string): void {
    if (this.#status.state !== 'halted') this.#status = { state: 'halted', reason: reason || 'HALTED' };
  }

  async refresh(store: BlockStore, nowMs: bigint): Promise<FinalityStatus> {
    if (this.#status.state === 'halted') return this.current();
    const id = ++this.#refreshId;
    let result: { status: FinalityStatus; rootTimeMs: bigint | null };
    try {
      result = await this.#evaluate(store, nowMs);
    } catch {
      result = { status: UNVERIFIED('LOCAL_INVALID'), rootTimeMs: null };
    }
    if (id === this.#refreshId && this.current().state !== 'halted') {
      this.#status = result.status;
      this.#rootTimeMs = result.rootTimeMs;
    }
    return this.current();
  }

  async #evaluate(store: BlockStore, nowMs: bigint): Promise<{ status: FinalityStatus; rootTimeMs: bigint | null }> {
    const unverified = (reason: string) => ({ status: UNVERIFIED(reason), rootTimeMs: null });
    if (this.#sources.size === 0 && this.#manual.length === 0) return unverified('NO_TRUST_ROOT');
    if (store.height() === 0n) return unverified('NOT_SYNCED');
    const peers = await Promise.all([...this.#sources].map(async ([source, base]) => ({
      source, base,
      height: await this.#read(`${base}/status`, (body) => body.chainIdHex === hex(this.#chainId) ? u64(body.height) : null),
    })));
    const tip = store.height();
    const heights = peers.flatMap(({ height }) => height === null || height < 1n ? [] : [height < tip ? height : tip])
      .sort((a, b) => a === b ? 0 : a > b ? -1 : 1);
    const common = heights.at(-1) ?? tip;
    // Prefer the highest common height of two distinct RPC origins. Still compare every
    // reachable origin at the old common height so a lagging witness cannot hide a fork.
    const target = heights[1] ?? common;
    const readHeight = async (height: bigint): Promise<TrustRootCandidate[]> => {
      const replies = await Promise.all(peers.filter(peer => peer.height !== null && peer.height >= height).map(peer =>
        this.#read(`${peer.base}/trust-root/${height}`, (body) => {
          const hash = hashBytes(body.headerHashHex);
          const time = u64(body.headerTimeMs);
          if (u64(body.height) !== height || hash === null || time === null) return null;
          return { source: peer.source, height, headerHash: hash, headerTimeMs: time };
        })));
      return replies.filter(reply => reply !== null);
    };
    const [shared, newer] = await Promise.all([readHeight(common), target > common ? readHeight(target) : []]);
    const candidates = [...shared];
    let missing = false;
    let invalidManualRoot = false;
    for (const entry of this.#manual) {
      const local = await store.load(entry.height);
      if (local === null) {
        missing = true;
        continue;
      }
      if (!equal(entry.hash, headerHash(local.block.header))) invalidManualRoot = true;
      candidates.push({ source: entry.source, height: entry.height, headerHash: entry.hash, headerTimeMs: local.block.header.timeMs });
    }
    if (candidates.length === 0 && newer.length === 0) {
      if (missing) return unverified('NOT_SYNCED');
      return unverified('SOURCE_ERROR');
    }

    // Repeated identities never count as independent confirmations. Detect inconsistent reports
    // at the same height before the agreement helper deduplicates the input by source.
    const sameHeight = new Map<bigint, TrustRootCandidate>();
    for (const candidate of [...candidates, ...newer]) {
      const previous = sameHeight.get(candidate.height);
      if (previous !== undefined && (!equal(previous.headerHash, candidate.headerHash) || previous.headerTimeMs !== candidate.headerTimeMs)) {
        return unverified('SOURCES_DISAGREE');
      }
      sameHeight.set(candidate.height, candidate);
    }
    if (invalidManualRoot) return unverified('SOURCE_INVALID');
    let agreement = agreeTrustRoot(candidates, nowMs, this.#trustPeriodMs);
    if (newer.length > 0) {
      const fresh = agreeTrustRoot([...newer, ...candidates.filter(c => c.height === target)], nowMs, this.#trustPeriodMs);
      if (fresh.ok) {
        // Consistent replies at the lower height can still contradict our own history.
        const observed = sameHeight.get(common);
        if (observed !== undefined) {
          const older = await store.load(common);
          if (older !== null && (!equal(headerHash(older.block.header), observed.headerHash) ||
              older.block.header.timeMs !== observed.headerTimeMs)) return unverified('SOURCE_INVALID');
        }
        agreement = fresh;
      }
    }
    if (!agreement.ok) return unverified(agreement.reason === 'too old' ? 'TOO_OLD' : 'NOT_ENOUGH_SOURCES');

    const local = await store.load(agreement.root.height);
    if (local === null) return unverified('NOT_SYNCED');
    const { header } = local.block;
    const { commit, validators, nextValidators } = local;
    const id = headerHash(header);
    const observed = sameHeight.get(agreement.root.height)!;
    if (!equal(id, agreement.root.headerHash) || header.timeMs !== observed.headerTimeMs) return unverified('SOURCE_INVALID');
    const age = nowMs - header.timeMs;
    if (age > this.#trustPeriodMs) return unverified('TOO_OLD');
    if (age < -MAX_CLOCK_DRIFT_MS) return unverified('CLOCK_DRIFT');
    if (header.height !== agreement.root.height || checkLightBlock({ header, commit, validators, nextValidators }, this.#chainId) !== null ||
        !(await verifyCommit(this.#backend, this.#chainId, validators, id, header.height, commit)).ok) {
      return unverified('LOCAL_INVALID');
    }
    return {
      status: {
        state: 'final', reason: '',
        trustRoot: { height: header.height.toString(), hash: hex(id), sources: agreement.root.sources, ageMs: (age < 0n ? 0n : age).toString() },
      },
      rootTimeMs: header.timeMs,
    };
  }

  async #read<T>(url: string, decode: (data: Record<string, unknown>) => T | null): Promise<T | null> {
    try {
      const body = asObject(await this.#fetchJson(url));
      return body === null ? null : decode(body);
    } catch {
      return null;
    }
  }
}
