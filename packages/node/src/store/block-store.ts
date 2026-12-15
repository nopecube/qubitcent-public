import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ERROR_CODES, U128_MAX, U64_MAX, ValidatorSet, decodeBlock, decodeCommit } from '@qubitcent/core';
import type { Block, ChainEvent, Commit, TxResult, ValidatorUpdate } from '@qubitcent/core';
import { writeAtomic } from './atomic.ts';
import { decodeMembership, decodeRecord, encodeRecord, metaPrefixLength, readMeta, splitRecord } from './record-v3.ts';
import type { Membership, RecordMeta } from './record-v3.ts';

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

/** Includes the independently authenticated successor of the snapshot. */
export const SNAPSHOT_REPLAY_MAX_BLOCKS = 512n;
const LEGACY_RE = /^block-([1-9][0-9]*)\.json$/;
const RECORD_RE = /^block-([1-9][0-9]*)\.qcb$/;
const SET_RE = /^([0-9a-f]{64})\.bin$/;
const SETS_DIR = 'sets';
const PRUNE_MARKER = 'prune.pending';
const SET_CACHE = 8;
/** Heights read out of order are remembered up to this many; beyond it set cleanup only waits longer. */
const MAX_RECORDED_AHEAD = 4096;
const DEC = /^(0|[1-9][0-9]*)$/;
const RESULT_CODES: ReadonlySet<string> = new Set(['OK', ...ERROR_CODES]);

const legacyName = (h: bigint): string => `block-${h.toString(10)}.json`;
const recordName = (h: bigint): string => `block-${h.toString(10)}.qcb`;
const fileName = (h: bigint, legacy: boolean): string => legacy ? legacyName(h) : recordName(h);
const base64Chars = (bytes: number): number => 4 * Math.ceil(bytes / 3);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasKeys = (o: Record<string, unknown>, keys: string): boolean => Object.keys(o).sort().join(',') === keys;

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
  return { entry, blockChars: base64Chars(blockBytes.length), commitChars: base64Chars(commitBytes.length), commitBytes };
};

/** Transaction results, chain events and block time of a height: what the node's indexes need. */
export interface StoredMeta {
  timeMs: bigint;
  results: TxResult[];
  events: ChainEvent[];
}

// A committed range change can outlive a partially removed prefix. Bind both boundaries to the exact
// self-contained first record. No file name or path is ever read from the marker.
function pruneMarker(from: bigint, base: bigint, bytes: Uint8Array): string {
  const prefix = `QCP1 ${from} ${base} `;
  return prefix + createHash('sha256').update(prefix).update(bytes).digest('hex');
}

function pendingBase(dir: string, found: Map<bigint, 'legacy' | 'record'>): bigint {
  try {
    const raw = readFileSync(join(dir, PRUNE_MARKER), 'utf8');
    const match = /^QCP1 ([1-9][0-9]{0,19}) ([1-9][0-9]{0,19}) [0-9a-f]{64}$/.exec(raw);
    if (!match) throw new Error('invalid marker');
    const from = BigInt(match[1]!);
    const base = BigInt(match[2]!);
    if (from >= base || base > U64_MAX || !found.has(base)) throw new Error('invalid range');
    for (const h of found.keys()) if (h < from) throw new Error('unexpected earlier height');
    const legacy = found.get(base) === 'legacy';
    const bytes = readFileSync(join(dir, fileName(base, legacy)));
    if (pruneMarker(from, base, bytes) !== raw) throw new Error('marker does not match retained block');
    if (legacy) fromFile(JSON.parse(bytes.toString('utf8')), base);
    else if (splitRecord(bytes, base).meta.lastCommit !== 'inline') throw new Error('retained record depends on pruned prefix');
    return base;
  } catch (e) {
    throw new StoreError('CORRUPT', `${dir}: invalid pending prune: ${(e as Error).message}`);
  }
}

/**
 * Committed blocks by height, in memory (`dir` null) or one file per height on disk. New heights are written
 * as format 3 records (`block-<h>.qcb`, see record-v3.ts); format 1 and 2 files (`block-<h>.json`) from
 * earlier releases stay readable and are never rewritten. Software that only knows `.json` sees a shorter
 * store and refuses to start (STATE_AHEAD) instead of misreading it.
 *
 * The first save may start at any height (state sync); afterwards only height() + 1 (GAP otherwise). The
 * constructor scans the directory for heights synchronously; contents load lazily, and a malformed file
 * is CORRUPT. Saves and prunes run one at a time.
 */
export class BlockStore {
  readonly #dir: string | null;
  readonly #memory = new Map<bigint, StoredBlock>();
  readonly #replayBytes = new Map<bigint, { block: number; commit: number }>();
  /** Heights stored as format 1 or 2 JSON. */
  readonly #legacy = new Set<bigint>();
  readonly #knownSets = new Set<string>();
  readonly #setCache = new Map<string, Membership>();
  /** For each validator set file, the highest height known to use it. */
  readonly #setUse = new Map<string, bigint>();
  /** Every height from the base up to this one has had its sets noted in #setUse. */
  #covered = 0n;
  /** Heights noted above #covered + 1, waiting for the heights below them. */
  readonly #recordedAhead = new Set<bigint>();
  /** The encoded commit of the newest height, so the next save need not read it back. */
  #tip: { height: bigint; commit: Uint8Array } | null = null;
  #base = 0n;
  #height = 0n;
  /** Files outside the committed range. Remove only on an explicit prune, never on read-only open. */
  #pending: string[] | null = null;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(dir: string | null) {
    this.#dir = dir;
    if (dir === null) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    for (const name of names.includes(SETS_DIR) ? readdirSync(join(dir, SETS_DIR)) : []) {
      const m = SET_RE.exec(name);
      if (m) this.#knownSets.add(m[1]!);
    }
    const found = new Map<bigint, 'legacy' | 'record'>();
    for (const name of names) {
      const legacy = LEGACY_RE.exec(name)?.[1];
      const record = RECORD_RE.exec(name)?.[1];
      const value = legacy ?? record;
      if (value === undefined) continue;
      const h = BigInt(value);
      if (found.has(h)) throw new StoreError('CORRUPT', `${dir}: height ${h} is stored twice`);
      found.set(h, legacy !== undefined ? 'legacy' : 'record');
    }
    const base = names.includes(PRUNE_MARKER) ? pendingBase(dir, found) : 0n;
    const heights = [...found.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (base !== 0n) {
      const stale = heights.splice(0, heights.indexOf(base));
      this.#pending = stale.map((h) => fileName(h, found.get(h) === 'legacy')).reverse();
    }
    if (heights.length === 0) return;
    for (let i = 1; i < heights.length; i++) {
      if (heights[i] !== heights[i - 1]! + 1n) throw new StoreError('CORRUPT', `${dir}: height ${heights[i - 1]! + 1n} is missing`);
    }
    for (const [h, kind] of found) if (kind === 'legacy' && h >= base) this.#legacy.add(h);
    this.#base = heights[0]!;
    this.#height = heights[heights.length - 1]!;
    this.#covered = this.#base - 1n;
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
      let used: Iterable<string> | null = null;
      if (this.#dir === null) this.#memory.set(h, e);
      else {
        // An unreadable previous commit only costs the deduplication; the block is stored in full.
        const previous = this.#height === 0n ? null : await this.#commitBytes(h - 1n).catch(() => null);
        const { bytes, sets, blockBytes, commit } = encodeRecord(e, previous);
        // Set files first: a record is never visible before what it refers to.
        if (this.#knownSets.size === 0) await mkdir(join(this.#dir, SETS_DIR), { recursive: true });
        for (const [hash, membership] of sets) {
          if (this.#knownSets.has(hash)) continue;
          await writeAtomic(join(this.#dir, SETS_DIR, `${hash}.bin`), membership);
          this.#knownSets.add(hash);
        }
        await writeAtomic(join(this.#dir, recordName(h)), bytes);
        this.#legacy.delete(h);
        this.#tip = { height: h, commit };
        this.#rememberBytes(h, base64Chars(blockBytes), base64Chars(commit.length));
        used = sets.keys();
      }
      if (this.#height === 0n) {
        this.#base = h;
        this.#covered = h - 1n;
      }
      this.#height = h;
      if (used !== null) this.#noteSets(h, used);
    });
  }

  /**
   * Notes the validator set files a height uses. The startup replay reads every stored height in order and
   * each save adds the next one, so #covered normally reaches the top. Set files are removed only while it
   * does: a set is never judged unused from heights that were not read.
   */
  #noteSets(h: bigint, sets: Iterable<string>): void {
    for (const hash of sets) if ((this.#setUse.get(hash) ?? 0n) < h) this.#setUse.set(hash, h);
    if (h <= this.#covered) return;
    if (h !== this.#covered + 1n) {
      if (this.#recordedAhead.size < MAX_RECORDED_AHEAD) this.#recordedAhead.add(h);
      return;
    }
    this.#covered = h;
    while (this.#recordedAhead.delete(this.#covered + 1n)) this.#covered++;
  }

  async load(h: bigint): Promise<StoredBlock | null> {
    if (this.#height === 0n || h < this.#base || h > this.#height) return null;
    if (this.#dir === null) return this.#memory.get(h) ?? null;
    return this.#loadDisk(h, true);
  }

  /** Results, events and block time without reading the block and commit (format 3). */
  async loadMeta(h: bigint): Promise<StoredMeta | null> {
    if (this.#height === 0n || h < this.#base || h > this.#height) return null;
    if (this.#dir === null || this.#legacy.has(h)) {
      const s = await this.load(h);
      return s === null ? null : { timeMs: s.block.header.timeMs, results: s.results, events: s.events };
    }
    const meta = await this.#metaOf(h);
    return meta === null ? null : { timeMs: meta.timeMs, results: meta.results, events: meta.events };
  }

  /** The checked meta section of a format 3 record; null when the height was pruned meanwhile. */
  async #metaOf(h: bigint): Promise<RecordMeta | null> {
    const path = join(this.#dir!, recordName(h));
    let fh;
    try {
      fh = await open(path, 'r');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && h < this.#base) return null;
      throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
    }
    try {
      const head = Buffer.alloc(8);
      const { bytesRead } = await fh.read(head, 0, 8, 0);
      const length = metaPrefixLength(head.subarray(0, bytesRead));
      const prefix = Buffer.alloc(length);
      const read = await fh.read(prefix, 0, length, 0);
      const { meta } = readMeta(prefix.subarray(0, read.bytesRead), h);
      this.#rememberBytes(h, base64Chars(meta.blockBytes), base64Chars(meta.commitBytes));
      this.#noteSets(h, [meta.validators.set, meta.nextValidators.set]);
      return meta;
    } catch (e) {
      throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
    } finally {
      await fh.close();
    }
  }

  async #loadDisk(h: bigint, retry: boolean): Promise<StoredBlock | null> {
    const dir = this.#dir!;
    const legacy = this.#legacy.has(h);
    const path = join(dir, legacy ? legacyName(h) : recordName(h));
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (e) {
      // A pruned height (a prune may run concurrently) is simply gone.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && h < this.#base) return null;
      throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
    }
    if (legacy) {
      try {
        const { entry, blockChars, commitChars } = fromFile(JSON.parse(bytes.toString('utf8')), h);
        this.#rememberBytes(h, blockChars, commitChars);
        this.#noteSets(h, []);
        return entry;
      } catch (e) {
        throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
      }
    }
    let previousPruned = false;
    try {
      const { content, meta } = await decodeRecord(bytes, h, async () => {
        const previous = h - 1n < this.#base ? null : await this.#commitBytes(h - 1n).catch((e: unknown) => {
          if (h - 1n < this.#base) return null;
          throw e;
        });
        if (previous === null) {
          previousPruned = true;
          throw new Error('the previous height was pruned');
        }
        return previous;
      }, (hash) => this.#membership(hash));
      this.#rememberBytes(h, base64Chars(meta.blockBytes), base64Chars(meta.commitBytes));
      this.#noteSets(h, [meta.validators.set, meta.nextValidators.set]);
      return content;
    } catch (e) {
      // A prune rewrites the new lowest record in full before it deletes the one below. A reader that
      // saw the old version reads it again.
      if (previousPruned && retry) return this.#loadDisk(h, false);
      // Pruned while it was read (its set file may be gone too): like a missing height, not damage.
      if (h < this.#base) return null;
      if (e instanceof StoreError) throw e;
      throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
    }
  }

  /** The exact commit bytes stored for h. */
  async #commitBytes(h: bigint): Promise<Uint8Array> {
    if (this.#tip?.height === h) return this.#tip.commit;
    const dir = this.#dir!;
    if (this.#legacy.has(h)) {
      const path = join(dir, legacyName(h));
      try {
        return fromFile(JSON.parse(await readFile(path, 'utf8')), h).commitBytes;
      } catch (e) {
        throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
      }
    }
    const path = join(dir, recordName(h));
    try {
      return splitRecord(await readFile(path), h).commit;
    } catch (e) {
      throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
    }
  }

  async #membership(hash: string): Promise<Membership> {
    const cached = this.#setCache.get(hash);
    if (cached) return cached;
    const path = join(this.#dir!, SETS_DIR, `${hash}.bin`);
    let members: Membership;
    try {
      members = decodeMembership(await readFile(path), hash);
    } catch (e) {
      throw new StoreError('CORRUPT', `${path}: ${(e as Error).message}`);
    }
    if (this.#setCache.size >= SET_CACHE) this.#setCache.delete(this.#setCache.keys().next().value!);
    this.#setCache.set(hash, members);
    return members;
  }

  /**
   * Move the logical base once, after the retained record and marker are durable, before deleting files.
   * Return the number of heights removed from the active range. A failed unlink leaves the marker intact.
   */
  prune(retainHeight: bigint): Promise<number> {
    return this.#enqueue(async () => {
      if (this.#height === 0n) return 0;
      const stop = retainHeight < this.#height ? retainHeight : this.#height;
      const dir = this.#dir;
      if (dir !== null && this.#pending !== null && stop >= this.#base) await this.#finishPrune(dir);
      if (stop <= this.#base) return 0;
      if (dir !== null) {
        const legacy = this.#legacy.has(stop);
        const path = join(dir, fileName(stop, legacy));
        const entry = await this.#loadDisk(stop, false);
        if (entry === null) throw new StoreError('CORRUPT', `height ${stop} is missing`);
        let bytes: Uint8Array;
        if (!legacy && (await this.#metaOf(stop))?.lastCommit === 'previous') {
          bytes = encodeRecord(entry, null).bytes;
          await writeAtomic(path, bytes);
        } else {
          bytes = await readFile(path);
        }
        await writeAtomic(join(dir, PRUNE_MARKER), pruneMarker(this.#base, stop, bytes));
        this.#pending = [];
      }
      const from = this.#base;
      this.#base = stop;
      for (let h = stop - 1n; h >= from; h--) {
        if (dir === null) this.#memory.delete(h);
        else {
          this.#pending!.push(fileName(h, this.#legacy.has(h)));
          this.#legacy.delete(h);
        }
        this.#replayBytes.delete(h);
      }
      if (dir !== null) await this.#finishPrune(dir);
      return Number(stop - from);
    });
  }

  async #finishPrune(dir: string): Promise<void> {
    const pending = this.#pending!;
    while (pending.length) {
      await unlink(join(dir, pending[pending.length - 1]!));
      pending.pop();
    }
    // Persist the range deletion before removing the only record of an interrupted prune. Node does not
    // support opening a directory for fsync on Windows, as in writeAtomic.
    if (process.platform !== 'win32') {
      const parent = await open(dir, 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    }
    await unlink(join(dir, PRUNE_MARKER));
    this.#pending = null;
    await this.#removeUnusedSets(dir);
  }

  /**
   * Removes the set files that no height from the base up uses. This also clears files left by a stop
   * between writing a set and its record, or between a prune and this cleanup.
   */
  async #removeUnusedSets(dir: string): Promise<void> {
    if (this.#covered < this.#base - 1n) this.#covered = this.#base - 1n;
    for (const h of this.#recordedAhead) if (h <= this.#covered) this.#recordedAhead.delete(h);
    while (this.#recordedAhead.delete(this.#covered + 1n)) this.#covered++;
    if (this.#covered !== this.#height) return;
    for (const hash of [...this.#knownSets]) {
      if ((this.#setUse.get(hash) ?? 0n) >= this.#base) continue;
      await unlink(join(dir, SETS_DIR, `${hash}.bin`)).catch(() => undefined);
      this.#knownSets.delete(hash);
      this.#setUse.delete(hash);
      this.#setCache.delete(hash);
    }
  }

  #enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(job);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
