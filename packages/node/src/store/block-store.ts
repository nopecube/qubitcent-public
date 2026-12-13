import { mkdirSync, readdirSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ERROR_CODES, U128_MAX, U64_MAX, ValidatorSet, decodeBlock, decodeCommit, encodeBlock, encodeCommit, hex } from '@qubitcent/core';
import type { Block, ChainEvent, Commit, TxResult, ValidatorUpdate } from '@qubitcent/core';
import { writeAtomic } from './atomic.ts';

/** Everything kept per height: the block, its commit, the sets of that height and what its execution returned (R5, R28, R54). */
export interface StoredBlock {
  block: Block;
  commit: Commit;
  /** vals(h): the set that signed this block. */
  validators: ValidatorSet;
  /** vals(h+1). */
  nextValidators: ValidatorSet;
  results: TxResult[];
  /** What finalizeBlock(h) returned; a restart builds vals(h+2) from it without re-executing. */
  validatorUpdates: ValidatorUpdate[];
  events: ChainEvent[];
}

/**
 * CORRUPT: an unreadable or malformed file. GAP: a block save that is not at height() + 1. STATE_AHEAD: the
 * saved state is above the block store. APPHASH_MISMATCH: a replayed block disagrees with the state or with
 * what was stored for it. MISSING_BLOCKS: a block the replay needs is not in the store.
 */
export type StoreErrorCode = 'CORRUPT' | 'GAP' | 'STATE_AHEAD' | 'APPHASH_MISMATCH' | 'MISSING_BLOCKS' | 'CONFLICT';

export class StoreError extends Error {
  readonly code: StoreErrorCode;
  constructor(code: StoreErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'StoreError';
    this.code = code;
  }
}

interface BlockFile {
  version: 2;
  blockBase64: string;
  commitBase64: string;
  validators: unknown;
  nextValidators: unknown;
  results: { txId: string; code: string; fee: string; weight: string }[];
  validatorUpdates: { consKey: string; power: string }[];
  events: { kind: string; data: Record<string, string> }[];
}

/** Includes the independently authenticated successor of the snapshot. */
export const SNAPSHOT_REPLAY_MAX_BLOCKS = 512n;
const FILE_RE = /^block-([1-9][0-9]*)\.json$/;
const DEC = /^(0|[1-9][0-9]*)$/;
const RESULT_CODES: ReadonlySet<string> = new Set(['OK', ...ERROR_CODES]);

const fileName = (h: bigint): string => `block-${h.toString(10)}.json`;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasKeys = (o: Record<string, unknown>, keys: string): boolean => Object.keys(o).sort().join(',') === keys;

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');

// Only the envelope on disk changes. Both formats carry the exact QCE-1 bytes.
const toFile = (s: StoredBlock): BlockFile => ({
  version: 2,
  blockBase64: base64(encodeBlock(s.block)),
  commitBase64: base64(encodeCommit(s.commit)),
  validators: s.validators.toJSON(),
  nextValidators: s.nextValidators.toJSON(),
  results: s.results.map((r) => ({ txId: hex(r.txId), code: r.code, fee: r.fee.toString(10), weight: r.weight.toString(10) })),
  validatorUpdates: s.validatorUpdates.map((u) => ({ consKey: hex(u.consKey), power: u.power.toString(10) })),
  events: s.events.map((e) => ({ kind: e.kind, data: { ...e.data } })),
});

/** Strict parse of a block file; any violation is a TypeError naming it (the caller turns it into CORRUPT). */
const fromFile = (raw: unknown, h: bigint) => {
  const fail = (why: string): never => {
    throw new TypeError(why);
  };
  const bytesOf = (v: unknown, what: string, encoding: 'hex' | 'base64' = 'hex'): Uint8Array => {
    if (typeof v !== 'string') return fail(`${what}: expected ${encoding} string`);
    const bytes = Buffer.from(v, encoding);
    // Buffer accepts truncated hex, alternate alphabets, missing padding and whitespace.
    if (bytes.toString(encoding) !== v) return fail(`${what}: noncanonical ${encoding}`);
    // Reader.fixed uses slice(). A Uint8Array slice copies instead of retaining the entire file.
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  const decOf = (v: unknown, max: bigint, what: string): bigint => {
    if (typeof v !== 'string' || !DEC.test(v)) return fail(`${what}: not a decimal string`);
    const n = BigInt(v);
    return n <= max ? n : fail(`${what}: out of range`);
  };
  if (!isObject(raw)) return fail('wrong fields');
  const o = raw;
  const compact = o.version === 2;
  const fields = compact
    ? 'blockBase64,commitBase64,events,nextValidators,results,validatorUpdates,validators,version'
    : 'block,commit,events,nextValidators,results,validatorUpdates,validators';
  if (!hasKeys(o, fields)) return fail('wrong fields or version');
  const blockBytes = compact ? bytesOf(o.blockBase64, 'blockBase64', 'base64') : bytesOf(o.block, 'block');
  const commitBytes = compact ? bytesOf(o.commitBase64, 'commitBase64', 'base64') : bytesOf(o.commit, 'commit');
  const block = decodeBlock(blockBytes);
  const commit = decodeCommit(commitBytes);
  if (block.header.height !== h || commit.height !== h) fail('height mismatch');
  if (!Array.isArray(o.results) || !Array.isArray(o.validatorUpdates) || !Array.isArray(o.events)) fail('lists expected');
  const results: TxResult[] = (o.results as unknown[]).map((r, i) => {
    if (!isObject(r) || !hasKeys(r, 'code,fee,txId,weight')) return fail(`results[${i}]: wrong fields`);
    if (typeof r.code !== 'string' || !RESULT_CODES.has(r.code)) return fail(`results[${i}]: unknown code`);
    return { txId: bytesOf(r.txId, `results[${i}].txId`), code: r.code as TxResult['code'], fee: decOf(r.fee, U128_MAX, 'fee'), weight: decOf(r.weight, U64_MAX, 'weight') };
  });
  const validatorUpdates: ValidatorUpdate[] = (o.validatorUpdates as unknown[]).map((u, i) => {
    if (!isObject(u) || !hasKeys(u, 'consKey,power')) return fail(`validatorUpdates[${i}]: wrong fields`);
    return { consKey: bytesOf(u.consKey, 'consKey'), power: decOf(u.power, U64_MAX, 'power') };
  });
  const events: ChainEvent[] = (o.events as unknown[]).map((e, i) => {
    if (!isObject(e) || !hasKeys(e, 'data,kind') || typeof e.kind !== 'string' || !isObject(e.data)) return fail(`events[${i}]: wrong shape`);
    const data: Record<string, string> = {};
    for (const [k, v] of Object.entries(e.data)) data[k] = typeof v === 'string' ? v : fail(`events[${i}].data.${k}: not a string`);
    return { kind: e.kind as ChainEvent['kind'], data };
  });
  const entry: StoredBlock = {
    block,
    commit,
    validators: ValidatorSet.fromJSON(o.validators),
    nextValidators: ValidatorSet.fromJSON(o.nextValidators),
    results,
    validatorUpdates,
    events,
  };
  return { entry, blockChars: 4 * Math.ceil(blockBytes.length / 3), commitChars: 4 * Math.ceil(commitBytes.length / 3) };
};

/**
 * Committed blocks by height, in memory (`dir` null) or one file per height `block-<h>.json` on disk. The
 * first save may start at any height (state sync); afterwards only height() + 1 (GAP otherwise). The
 * constructor scans the directory for heights synchronously; contents load lazily, and a malformed file
 * is CORRUPT. Saves and prunes run one at a time.
 */
export class BlockStore {
  readonly #dir: string | null;
  readonly #memory = new Map<bigint, StoredBlock>();
  readonly #replayBytes = new Map<bigint, { block: number; commit: number }>();
  #base = 0n;
  #height = 0n;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(dir: string | null) {
    this.#dir = dir;
    if (dir === null) return;
    mkdirSync(dir, { recursive: true });
    const heights = readdirSync(dir)
      .map((n) => FILE_RE.exec(n)?.[1])
      .filter((x): x is string => x !== undefined)
      .map((x) => BigInt(x))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (heights.length === 0) return;
    for (let i = 1; i < heights.length; i++) {
      if (heights[i] !== heights[i - 1]! + 1n) throw new StoreError('CORRUPT', `${dir}: height ${heights[i - 1]! + 1n} is missing`);
    }
    this.#base = heights[0]!;
    this.#height = heights[heights.length - 1]!;
  }

  /** The highest stored height, 0 when empty. */
  height(): bigint {
    return this.#height;
  }

  /** The lowest stored height, 0 when empty. */
  base(): bigint {
    return this.#base;
  }

  /** Compact RPC bodies for blocks 1..top and just the final commit. No disk reads on a request. */
  snapshotReplayBytes(top: bigint): number | null {
    if (top < 1n || top > SNAPSHOT_REPLAY_MAX_BLOCKS || this.#base !== 1n || top > this.#height) return null;
    let bytes = 0;
    for (let h = 1n; h <= top; h++) {
      const part = this.#replayBytes.get(h);
      if (!part) return null; // In-memory store or not yet loaded from disk.
      bytes += part.block;
      if (h === top) bytes += part.commit;
    }
    return bytes;
  }

  #rememberBytes(h: bigint, blockChars: number, commitChars: number): void {
    if (h > SNAPSHOT_REPLAY_MAX_BLOCKS || h < 1n) return;
    const height = h.toString(10);
    this.#replayBytes.set(h, {
      block: JSON.stringify({ height, blockBase64: '' }).length + blockChars,
      commit: JSON.stringify({ height, commitBase64: '' }).length + commitChars,
    });
  }

  save(e: StoredBlock): Promise<void> {
    return this.#enqueue(async () => {
      const h = e.block.header.height;
      if (this.#height !== 0n && h !== this.#height + 1n) throw new StoreError('GAP', `save at ${h}, expected ${this.#height + 1n}`);
      if (this.#dir === null) this.#memory.set(h, e);
      else {
        const file = toFile(e);
        await writeAtomic(join(this.#dir, fileName(h)), JSON.stringify(file));
        this.#rememberBytes(h, file.blockBase64.length, file.commitBase64.length);
      }
      if (this.#height === 0n) this.#base = h;
      this.#height = h;
    });
  }

  async load(h: bigint): Promise<StoredBlock | null> {
    if (this.#height === 0n || h < this.#base || h > this.#height) return null;
    if (this.#dir === null) return this.#memory.get(h) ?? null;
    const path = join(this.#dir, fileName(h));
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (e) {
      // A pruned height (a prune may run concurrently) is simply gone.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && h < this.#base) return null;
      throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
    }
    try {
      const { entry, blockChars, commitChars } = fromFile(JSON.parse(text), h);
      this.#rememberBytes(h, blockChars, commitChars);
      return entry;
    } catch (e) {
      throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
    }
  }

  /** Deletes the heights below `retainHeight`, never the latest one; returns how many were deleted. */
  prune(retainHeight: bigint): Promise<number> {
    return this.#enqueue(async () => {
      if (this.#height === 0n) return 0;
      const stop = retainHeight < this.#height ? retainHeight : this.#height;
      let n = 0;
      for (let h = this.#base; h < stop; h++) {
        // The base moves first: a concurrent load of h then sees a pruned height, not a missing file.
        this.#base = h + 1n;
        if (this.#dir === null) this.#memory.delete(h);
        else await unlink(join(this.#dir, fileName(h)));
        n++;
      }
      return n;
    });
  }

  #enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(job);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
