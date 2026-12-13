import { randomBytes } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, realpath, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CONS_SIG_BYTES, decodeBlock, decodeCommit, equal, fromHex, headerHash, hex, U64_MAX } from '@qubitcent/core';
import type { Block, Bytes, Commit } from '@qubitcent/core';
import { writeNewFile } from '../store/atomic.ts';
import { SNAPSHOT_REPLAY_MAX_BLOCKS as MAX_PREFIX_BLOCKS } from '../store/block-store.ts';
import type { Snapshot } from '../store/snapshot.ts';
import { trustSource } from './source.ts';

const POINTER = 'active-snapshot.json';
const GENERATION = /^snapshot-sync-[0-9a-f]{32}$/;
const MAX_ORIGINS = 8;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_SNAPSHOT_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const WITNESS_RESERVE_BYTES = 1024 * 1024;
const OVERALL_MS = 120_000;
const REQUEST_MS = 5_000;
const CLOCK_DRIFT_MS = 10_000n;
const MAX_SNAPSHOT_HEIGHT = MAX_PREFIX_BLOCKS - 1n;

type Json = Record<string, unknown>;
type StorePaths = { blocks: string; state: string };

/** Remote absence, incompatibility, or transfer limits permit observer-only P2P bootstrap. */
export class SnapshotSyncUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SnapshotSyncUnavailableError';
  }
}

const object = (raw: unknown): Json => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new TypeError('snapshot sync requires a JSON object');
  return raw as Json;
};
const decimal = (raw: unknown): bigint => {
  if (typeof raw !== 'string' || raw.length > 20 || !/^(0|[1-9][0-9]*)$/.test(raw)) throw new TypeError('invalid snapshot RPC decimal');
  const value = BigInt(raw);
  if (value > U64_MAX) throw new RangeError('snapshot RPC decimal exceeds u64');
  return value;
};
const expectHex = (raw: unknown, bytes?: number): string => {
  if (typeof raw !== 'string' || (bytes !== undefined && raw.length !== 2 * bytes) || raw.length % 2 !== 0 || !/^[0-9a-f]+$/.test(raw)) {
    throw new TypeError('invalid snapshot RPC hex');
  }
  return raw;
};
const expectBase64 = (raw: unknown): Uint8Array => {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) {
    throw new TypeError('invalid snapshot RPC base64');
  }
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.toString('base64') !== raw) throw new TypeError('non-canonical snapshot RPC base64');
  return bytes;
};

/** Bound candidate height using a conservative base64 commit-size estimate from the trusted genesis roster. */
export function snapshotCandidateMaxHeight(genesisValidatorCount: number): bigint {
  if (!Number.isSafeInteger(genesisValidatorCount) || genesisValidatorCount < 1) throw new RangeError('genesis validator count must be a positive safe integer');
  // Reserve 1/3 of the total budget for non-signature block data, JSON framing, and the separately fetched top commit.
  const estimatedBytesPerBlock = BigInt(genesisValidatorCount) * BigInt(CONS_SIG_BYTES) * 4n / 3n;
  const estimatedBudget = BigInt(MAX_SNAPSHOT_DOWNLOAD_BYTES) * 2n / 3n;
  const replayBlocks = estimatedBudget / estimatedBytesPerBlock;
  const maxHeight = replayBlocks > 0n ? replayBlocks - 1n : 0n;
  return maxHeight < MAX_SNAPSHOT_HEIGHT ? maxHeight : MAX_SNAPSHOT_HEIGHT;
}

function snapshotOf(raw: Json, maxHeight: bigint): Snapshot {
  const height = decimal(raw.height);
  if (height < 1n) throw new RangeError('snapshot height must be positive');
  if (height > maxHeight) throw new SnapshotSyncUnavailableError('snapshot RPC returned a snapshot above the requested replay bound');
  if (height >= MAX_PREFIX_BLOCKS) throw new SnapshotSyncUnavailableError('snapshot height exceeds the bounded genesis replay limit');
  if (typeof raw.state !== 'string') throw new TypeError('snapshot RPC state must be serialized JSON');
  return { height, appHash: expectHex(raw.appHash, 48), state: raw.state };
}

/** A checkpoint download for small histories. Replay must verify every commit before use. */
export async function beginSnapshotSync(sources: readonly string[], chainId: Bytes, trustPeriodMs: bigint, genesisValidatorCount: number): Promise<{
  snapshot: Snapshot;
  successor: { height: bigint; id: Bytes; timeMs: bigint };
  loadBlock(height: bigint): Promise<Block>;
  loadCommit(height: bigint): Promise<Commit>;
  checkDeadline(): void;
}> {
  const byOrigin = new Map<string, string>();
  for (const input of sources) {
    const { origin, base } = trustSource(input);
    if (!byOrigin.has(origin)) byOrigin.set(origin, base);
  }
  if (byOrigin.size < 2 || byOrigin.size > MAX_ORIGINS) throw new RangeError('snapshot sync requires two to eight distinct RPC origins');
  const bases = [...byOrigin.values()];
  const maxSnapshotHeight = snapshotCandidateMaxHeight(genesisValidatorCount);
  const deadline = AbortSignal.timeout(OVERALL_MS);
  const expiresAt = Date.now() + OVERALL_MS;
  const checkClock = (): void => {
    try {
      deadline.throwIfAborted();
    } catch (cause) {
      throw new SnapshotSyncUnavailableError('snapshot replay exceeded the startup deadline', { cause });
    }
    if (Date.now() > expiresAt) throw new SnapshotSyncUnavailableError('snapshot replay exceeded the startup deadline');
  };
  let totalBytes = 0;
  const read = async (base: string, route: string): Promise<Json> => {
    checkClock();
    let response: Response;
    try {
      response = await fetch(base + route, {
        redirect: 'error', signal: AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_MS)]),
        headers: { accept: 'application/json' },
      });
    } catch (cause) {
      throw new SnapshotSyncUnavailableError(`snapshot RPC request failed for ${route}`, { cause });
    }
    const reader = response.body?.getReader();
    if (reader === undefined) throw new SnapshotSyncUnavailableError('snapshot RPC returned no body');
    try {
      if (!response.ok) throw new SnapshotSyncUnavailableError(`snapshot RPC rejected ${route} with HTTP ${response.status}`);
      if (Number(response.headers.get('content-length')) > MAX_BODY_BYTES) {
        throw new SnapshotSyncUnavailableError(`snapshot RPC response exceeds the per-response budget for ${route}`);
      }
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let body = '';
      let bytes = 0;
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (cause) {
          throw new SnapshotSyncUnavailableError(`snapshot RPC response ended while reading ${route}`, { cause });
        }
        const { value, done } = chunk;
        if (done) break;
        bytes += value.length;
        totalBytes += value.length;
        if (bytes > MAX_BODY_BYTES || totalBytes > MAX_SNAPSHOT_DOWNLOAD_BYTES) {
          throw new SnapshotSyncUnavailableError('snapshot RPC response exceeds the download budget');
        }
        body += decoder.decode(value, { stream: true });
      }
      return object(JSON.parse(body + decoder.decode()) as unknown);
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  };

  let snapshot: Snapshot | null = null;
  let snapshotBase: string | undefined;
  for (const base of bases) {
    // Advisory for upgraded RPCs. Reserve one snapshot and witness metadata, and still count
    // every streamed payload locally even when a peer ignores or misjudges the limit.
    const budget = MAX_SNAPSHOT_DOWNLOAD_BYTES - totalBytes - MAX_BODY_BYTES - WITNESS_RESERVE_BYTES;
    if (budget <= 0) break;
    try {
      const route = `/snapshot/latest?maxHeight=${maxSnapshotHeight}&maxReplayBytes=${budget}`;
      snapshot = snapshotOf(await read(base, route), maxSnapshotHeight);
      snapshotBase = base;
      break;
    } catch (error) {
      if (!(error instanceof SnapshotSyncUnavailableError)) throw error;
    }
  }
  if (snapshot === null) throw new SnapshotSyncUnavailableError('no configured RPC supplies a snapshot within the supported size and replay limits');

  const height = snapshot.height + 1n;
  const witnesses = await Promise.all(bases.map(async (base) => {
    let status: Json;
    try {
      status = await read(base, '/status');
    } catch (error) {
      if (error instanceof SnapshotSyncUnavailableError) return null;
      throw error;
    }
    if (status.chainIdHex !== hex(chainId) || decimal(status.height) < height) return null;
    let root: Json;
    try {
      root = await read(base, `/trust-root/${height}`);
    } catch (error) {
      if (error instanceof SnapshotSyncUnavailableError) return null;
      throw error;
    }
    if (decimal(root.height) !== height) throw new TypeError('snapshot witness returned a different height');
    return { base, id: fromHex(expectHex(root.headerHashHex, 32)), timeMs: decimal(root.headerTimeMs) };
  }));
  const agreed = witnesses.filter((w) => w !== null);
  // Prefer the witness that selected this prefix using its local encoding and commit sizes.
  const primary = agreed.find((w) => w.base === snapshotBase) ?? agreed[0];
  if (primary === undefined || agreed.length < 2) throw new SnapshotSyncUnavailableError('snapshot successor lacks two independent RPC confirmations');
  if (agreed.some((w) => !equal(w.id, primary.id) || w.timeMs !== primary.timeMs)) throw new Error('snapshot successor witnesses disagree');
  const current = BigInt(Date.now());
  if (primary.timeMs > current + CLOCK_DRIFT_MS || current - primary.timeMs > trustPeriodMs) {
    throw new SnapshotSyncUnavailableError('snapshot successor is outside the trust period or allowed clock drift');
  }
  return {
    snapshot,
    successor: { height, id: primary.id, timeMs: primary.timeMs },
    async loadBlock(at) {
      if (at < 1n || at > height) throw new RangeError('snapshot replay height outside the authenticated prefix');
      const blockRaw = await read(primary.base, `/block/${at}?encoding=base64`);
      const block = decodeBlock(blockRaw.blockBase64 === undefined
        ? fromHex(expectHex(blockRaw.blockHex)) : expectBase64(blockRaw.blockBase64));
      if (at === height && (!equal(headerHash(block.header), primary.id) || block.header.timeMs !== primary.timeMs)) {
        throw new Error('replayed successor differs from the independently confirmed header');
      }
      return block;
    },
    async loadCommit(at) {
      if (at < 1n || at > height) throw new RangeError('snapshot replay height outside the authenticated prefix');
      const commitRaw = await read(primary.base, `/commit/${at}?encoding=base64`);
      return decodeCommit(commitRaw.commitBase64 === undefined
        ? fromHex(expectHex(commitRaw.commitHex)) : expectBase64(commitRaw.commitBase64));
    },
    checkDeadline() {
      checkClock();
      const now = BigInt(Date.now());
      if (primary.timeMs > now + CLOCK_DRIFT_MS || now - primary.timeMs > trustPeriodMs) {
        throw new SnapshotSyncUnavailableError('snapshot successor expired during startup');
      }
    },
  };
}

const pathsAt = (directory: string): StorePaths => ({ blocks: join(directory, 'blocks'), state: join(directory, 'state') });
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

export async function activeSnapshotPaths(data: string, chainId: Bytes): Promise<StorePaths | null> {
  let text: string;
  try {
    text = await readFile(join(data, POINTER), 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const marker = object(JSON.parse(text) as unknown);
  if (marker.version !== 1 || marker.chainId !== hex(chainId) || typeof marker.generation !== 'string' || !GENERATION.test(marker.generation)) {
    throw new Error('invalid or wrong-chain snapshot activation marker');
  }
  const directory = join(data, marker.generation);
  const paths = pathsAt(directory);
  for (const path of [directory, paths.blocks, paths.state]) {
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== join(await realpath(dirname(path)), basename(path))) {
      throw new Error('invalid snapshot generation directory');
    }
  }
  return paths;
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const fd = await open(path, 'r');
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

/** Stage in a unique sibling. Only the no-replace marker makes a checked generation visible. */
export async function snapshotGeneration(data: string, chainId: Bytes) {
  await mkdir(data, { recursive: true });
  const parent = await realpath(data);
  const generation = `snapshot-sync-${randomBytes(16).toString('hex')}`;
  const directory = join(parent, generation);
  await mkdir(directory);
  let published = false;
  return {
    paths: pathsAt(directory),
    async publish(): Promise<void> {
      const tmp = join(parent, `.${generation}.json`);
      await syncDirectory(directory);
      await syncDirectory(parent);
      await writeNewFile(tmp, JSON.stringify({ version: 1, chainId: hex(chainId), generation }), 0o600);
      try {
        await link(tmp, join(parent, POINTER));
        published = true;
        await syncDirectory(parent);
      } finally {
        await unlink(tmp).catch(() => undefined);
      }
    },
    async discard(): Promise<void> {
      if (published) return;
      const target = await realpath(directory);
      if (target !== directory || dirname(target) !== parent || !GENERATION.test(basename(target))) throw new Error('unexpected snapshot staging directory');
      await rm(target, { recursive: true });
    },
  };
}
