// Block store record format 3 (`block-<h>.qcb`). Binary, with two kinds of deduplication:
//
// 1. The block's previous commit is usually byte-identical to the commit stored for h-1. It is then
//    written once, in record h-1, and record h keeps only its SHA-256.
// 2. Validator membership (2,000-byte keys and powers) changes rarely. It is stored once per distinct
//    set in `sets/<sha256>.bin`; a record keeps the set's hash and the per-height proposer priorities.
//
// Layout, big-endian:
//   "QCB3" | u32 metaLength | meta (UTF-8 JSON) | u32 crc32(meta)
//          | u32 blockLength | block | u32 commitLength | commit | u32 crc32(all preceding bytes)
//
// The meta section can be read alone (transaction index, block times). A reader rebuilds the full
// block and checks its SHA-256 against the meta, so a wrong previous commit is never accepted.
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import {
  ERROR_CODES, U128_MAX, U64_MAX, ValidatorSet, decodeBlock, decodeCommit, encodeBlock, encodeCommit, equal, fromHex, hex,
  validatorAddress,
} from '@qubitcent/core';
import type { Block, ChainEvent, Commit, TxResult, ValidatorUpdate } from '@qubitcent/core';

export const RECORD_MAGIC = 'QCB3';
const MAGIC = Buffer.from(RECORD_MAGIC, 'ascii');
const SET_MAGIC = Buffer.from('QCS1', 'ascii');
const CONS_KEY_BYTES = 2000;
const MAX_META_BYTES = 16 * 1024 * 1024;
const DEC = /^(0|[1-9][0-9]*)$/;
const SIGNED_DEC = /^(0|-?[1-9][0-9]*)$/;
const HASH_HEX = /^[0-9a-f]{64}$/;
const RESULT_CODES: ReadonlySet<string> = new Set(['OK', ...ERROR_CODES]);

/** The parts of a stored height that the record keeps. Mirrors StoredBlock. */
export interface RecordContent {
  block: Block;
  commit: Commit;
  validators: ValidatorSet;
  nextValidators: ValidatorSet;
  results: TxResult[];
  validatorUpdates: ValidatorUpdate[];
  events: ChainEvent[];
}

/** What can be read without the block and commit bytes. */
export interface RecordMeta {
  height: bigint;
  timeMs: bigint;
  /** Lengths of the full QCE-1 block and commit encodings. */
  blockBytes: number;
  commitBytes: number;
  blockSha256: string;
  lastCommit: 'inline' | 'previous';
  /** SHA-256 of the previous commit when lastCommit is 'previous'. */
  lastCommitSha256: string | null;
  validators: { set: string; priorities: bigint[] };
  nextValidators: { set: string; priorities: bigint[] };
  results: TxResult[];
  validatorUpdates: ValidatorUpdate[];
  events: ChainEvent[];
}

export const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
};

/** Membership in canonical order: u32 count, then consKey (2000) || u64 power per validator. */
export function encodeMembership(set: ValidatorSet): Uint8Array {
  const parts: Buffer[] = [SET_MAGIC, u32(set.validators.length)];
  for (const v of set.validators) {
    const power = Buffer.alloc(8);
    power.writeBigUInt64BE(v.power, 0);
    parts.push(Buffer.from(v.consKey.buffer, v.consKey.byteOffset, v.consKey.byteLength), power);
  }
  return Buffer.concat(parts);
}

export type Membership = { consKey: Uint8Array; power: bigint }[];

export function decodeMembership(bytes: Uint8Array, expectedSha256: string): Membership {
  if (sha256Hex(bytes) !== expectedSha256) throw new TypeError('validator set file does not match its hash');
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 8 || !b.subarray(0, 4).equals(SET_MAGIC)) throw new TypeError('not a validator set file');
  const count = b.readUInt32BE(4);
  if (count === 0 || b.length !== 8 + count * (CONS_KEY_BYTES + 8)) throw new TypeError('validator set file has the wrong length');
  const out: Membership = [];
  for (let i = 0, at = 8; i < count; i++, at += CONS_KEY_BYTES + 8) {
    out.push({ consKey: new Uint8Array(b.subarray(at, at + CONS_KEY_BYTES)), power: b.readBigUInt64BE(at + CONS_KEY_BYTES) });
  }
  return out;
}

/** Rebuilds a set from membership and priorities; the canonical order must be unchanged. */
export function setOf(members: Membership, priorities: bigint[]): ValidatorSet {
  if (members.length !== priorities.length) throw new TypeError('priority count differs from the validator set');
  const set = new ValidatorSet(members.map((m, i) => ({
    address: validatorAddress(m.consKey), consKey: m.consKey, power: m.power, priority: priorities[i]!,
  })));
  // The constructor sorts canonically. A stored order that differs means misaligned priorities.
  set.validators.forEach((v, i) => {
    if (!equal(v.consKey, members[i]!.consKey)) throw new TypeError('validator set file is not in canonical order');
  });
  return set;
}

const resultJson = (r: TxResult) => ({ txId: hex(r.txId), code: r.code, fee: r.fee.toString(10), weight: r.weight.toString(10) });

/**
 * Encodes one record. `previousCommit` is the encoded commit stored for h-1, or null when h-1 is not
 * in the store. Returns the record and the validator set files it refers to.
 */
export function encodeRecord(s: RecordContent, previousCommit: Uint8Array | null): {
  bytes: Uint8Array; sets: Map<string, Uint8Array>; blockBytes: number; commit: Uint8Array;
} {
  const fullBlock = encodeBlock(s.block);
  const commit = encodeCommit(s.commit);
  let storedBlock = fullBlock;
  let lastCommit: 'inline' | 'previous' = 'inline';
  let lastCommitSha256: string | null = null;
  if (s.block.lastCommit !== null && previousCommit !== null) {
    const encodedLast = encodeCommit(s.block.lastCommit);
    if (equal(encodedLast, previousCommit)) {
      storedBlock = encodeBlock({ ...s.block, lastCommit: null });
      lastCommit = 'previous';
      lastCommitSha256 = sha256Hex(encodedLast);
    }
  }
  const sets = new Map<string, Uint8Array>();
  const setRef = (set: ValidatorSet) => {
    const membership = encodeMembership(set);
    const hash = sha256Hex(membership);
    sets.set(hash, membership);
    return { set: hash, priorities: set.validators.map((v) => v.priority.toString(10)) };
  };
  const meta = Buffer.from(JSON.stringify({
    format: 3,
    height: s.block.header.height.toString(10),
    timeMs: s.block.header.timeMs.toString(10),
    block: { bytes: fullBlock.length, sha256: sha256Hex(fullBlock), lastCommit, lastCommitSha256 },
    commitBytes: commit.length,
    validators: setRef(s.validators),
    nextValidators: setRef(s.nextValidators),
    results: s.results.map(resultJson),
    validatorUpdates: s.validatorUpdates.map((u) => ({ consKey: hex(u.consKey), power: u.power.toString(10) })),
    events: s.events.map((e) => ({ kind: e.kind, data: { ...e.data } })),
  }), 'utf8');
  const body = Buffer.concat([
    MAGIC, u32(meta.length), meta, u32(crc32(meta)),
    u32(storedBlock.length), Buffer.from(storedBlock), u32(commit.length), Buffer.from(commit),
  ]);
  return { bytes: Buffer.concat([body, u32(crc32(body))]), sets, blockBytes: fullBlock.length, commit };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const keysAre = (o: Record<string, unknown>, keys: string): boolean => Object.keys(o).sort().join(',') === keys;
const fail = (why: string): never => {
  throw new TypeError(why);
};
const dec = (v: unknown, max: bigint, what: string): bigint => {
  if (typeof v !== 'string' || !DEC.test(v)) return fail(`${what}: not a decimal string`);
  const n = BigInt(v);
  return n <= max ? n : fail(`${what}: out of range`);
};
const hexBytes = (v: unknown, what: string): Uint8Array => {
  if (typeof v !== 'string' || v.length % 2 !== 0 || !/^[0-9a-f]*$/.test(v)) return fail(`${what}: not lowercase hex`);
  return fromHex(v);
};
const lengthOf = (v: unknown, what: string): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= 0xffffffff ? v : fail(`${what}: not a positive length`);

function parseSetRef(v: unknown, what: string): { set: string; priorities: bigint[] } {
  if (!isObject(v) || !keysAre(v, 'priorities,set')) return fail(`${what}: wrong fields`);
  if (typeof v.set !== 'string' || !HASH_HEX.test(v.set)) return fail(`${what}.set: not a SHA-256`);
  if (!Array.isArray(v.priorities) || v.priorities.length === 0) return fail(`${what}.priorities: expected a list`);
  const priorities = v.priorities.map((p, i) =>
    typeof p === 'string' && SIGNED_DEC.test(p) ? BigInt(p) : fail(`${what}.priorities[${i}]: not a signed decimal`));
  return { set: v.set, priorities };
}

function parseMeta(text: string, h: bigint): RecordMeta {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return fail(`meta: ${(e as Error).message}`);
  }
  const fields = 'block,commitBytes,events,format,height,nextValidators,results,timeMs,validatorUpdates,validators';
  if (!isObject(raw) || !keysAre(raw, fields) || raw.format !== 3) return fail('meta: wrong fields or format');
  const height = dec(raw.height, U64_MAX, 'height');
  if (height !== h) fail('meta: height mismatch');
  const block = raw.block;
  if (!isObject(block) || !keysAre(block, 'bytes,lastCommit,lastCommitSha256,sha256')) return fail('meta.block: wrong fields');
  if (typeof block.sha256 !== 'string' || !HASH_HEX.test(block.sha256)) return fail('meta.block.sha256: not a SHA-256');
  if (block.lastCommit !== 'inline' && block.lastCommit !== 'previous') return fail('meta.block.lastCommit: unknown');
  const lastCommitSha256 = block.lastCommit === 'previous'
    ? (typeof block.lastCommitSha256 === 'string' && HASH_HEX.test(block.lastCommitSha256) ? block.lastCommitSha256 : fail('meta.block.lastCommitSha256'))
    : (block.lastCommitSha256 === null ? null : fail('meta.block.lastCommitSha256: must be null'));
  if (!Array.isArray(raw.results) || !Array.isArray(raw.validatorUpdates) || !Array.isArray(raw.events)) return fail('meta: lists expected');
  const results: TxResult[] = raw.results.map((r: unknown, i) => {
    if (!isObject(r) || !keysAre(r, 'code,fee,txId,weight')) return fail(`results[${i}]: wrong fields`);
    if (typeof r.code !== 'string' || !RESULT_CODES.has(r.code)) return fail(`results[${i}]: unknown code`);
    return { txId: hexBytes(r.txId, `results[${i}].txId`), code: r.code as TxResult['code'], fee: dec(r.fee, U128_MAX, 'fee'), weight: dec(r.weight, U64_MAX, 'weight') };
  });
  const validatorUpdates: ValidatorUpdate[] = raw.validatorUpdates.map((u: unknown, i) => {
    if (!isObject(u) || !keysAre(u, 'consKey,power')) return fail(`validatorUpdates[${i}]: wrong fields`);
    return { consKey: hexBytes(u.consKey, 'consKey'), power: dec(u.power, U64_MAX, 'power') };
  });
  const events: ChainEvent[] = raw.events.map((e: unknown, i) => {
    if (!isObject(e) || !keysAre(e, 'data,kind') || typeof e.kind !== 'string' || !isObject(e.data)) return fail(`events[${i}]: wrong shape`);
    const data: Record<string, string> = {};
    for (const [k, v] of Object.entries(e.data)) data[k] = typeof v === 'string' ? v : fail(`events[${i}].data.${k}: not a string`);
    return { kind: e.kind as ChainEvent['kind'], data };
  });
  return {
    height,
    timeMs: dec(raw.timeMs, U64_MAX, 'timeMs'),
    blockBytes: lengthOf(block.bytes, 'meta.block.bytes'),
    commitBytes: lengthOf(raw.commitBytes, 'meta.commitBytes'),
    blockSha256: block.sha256,
    lastCommit: block.lastCommit,
    lastCommitSha256,
    validators: parseSetRef(raw.validators, 'validators'),
    nextValidators: parseSetRef(raw.nextValidators, 'nextValidators'),
    results,
    validatorUpdates,
    events,
  };
}

/** Reads and checks only the meta section, from at least the first 8 + metaLength + 4 bytes of a record. */
export function readMeta(prefix: Uint8Array, h: bigint): { meta: RecordMeta; end: number } {
  const b = Buffer.from(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  if (b.length < 12 || !b.subarray(0, 4).equals(MAGIC)) fail('not a format 3 record');
  const length = b.readUInt32BE(4);
  if (length === 0 || length > MAX_META_BYTES) fail('meta length out of range');
  const end = 8 + length;
  if (b.length < end + 4) fail('truncated meta');
  const meta = b.subarray(8, end);
  if (crc32(meta) !== b.readUInt32BE(end)) fail('meta checksum mismatch');
  return { meta: parseMeta(meta.toString('utf8'), h), end: end + 4 };
}

/** The length of the prefix that readMeta needs, from the first 8 bytes. */
export function metaPrefixLength(head: Uint8Array): number {
  const b = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  if (b.length < 8 || !b.subarray(0, 4).equals(MAGIC)) fail('not a format 3 record');
  const length = b.readUInt32BE(4);
  if (length === 0 || length > MAX_META_BYTES) fail('meta length out of range');
  return 8 + length + 4;
}

/** Splits a whole record after checking its checksum. */
export function splitRecord(bytes: Uint8Array, h: bigint): { meta: RecordMeta; storedBlock: Uint8Array; commit: Uint8Array } {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 4 || crc32(b.subarray(0, b.length - 4)) !== b.readUInt32BE(b.length - 4)) fail('record checksum mismatch');
  const { meta, end } = readMeta(b, h);
  let at = end;
  const take = (): Uint8Array => {
    if (at + 4 > b.length - 4) fail('truncated record');
    const length = b.readUInt32BE(at);
    at += 4;
    if (at + length > b.length - 4) fail('truncated record');
    // A copy, so the decoded block never retains the whole file buffer.
    const out = new Uint8Array(b.subarray(at, at + length));
    at += length;
    return out;
  };
  const storedBlock = take();
  const commit = take();
  if (at !== b.length - 4) fail('trailing bytes in record');
  if (commit.length !== meta.commitBytes) fail('commit length differs from meta');
  return { meta, storedBlock, commit };
}

/**
 * Rebuilds a stored height. `previousCommit` supplies the commit bytes stored for h-1 when the record
 * refers to them; `membership` loads a validator set file by hash.
 */
export async function decodeRecord(
  bytes: Uint8Array, h: bigint,
  previousCommit: () => Promise<Uint8Array>,
  membership: (hash: string) => Promise<Membership>,
): Promise<{ content: RecordContent; meta: RecordMeta }> {
  const { meta, storedBlock, commit: commitBytes } = splitRecord(bytes, h);
  const block = decodeBlock(storedBlock);
  if (meta.lastCommit === 'previous') {
    if (block.lastCommit !== null) fail('a block that refers to the previous commit also carries one');
    const previous = await previousCommit();
    if (sha256Hex(previous) !== meta.lastCommitSha256) fail('the previous commit differs from the one this record refers to');
    block.lastCommit = decodeCommit(previous);
  }
  const full = encodeBlock(block);
  if (full.length !== meta.blockBytes || sha256Hex(full) !== meta.blockSha256) fail('rebuilt block differs from the recorded hash');
  const commit = decodeCommit(commitBytes);
  if (block.header.height !== h || commit.height !== h || block.header.timeMs !== meta.timeMs) fail('height or time mismatch');
  const [vals, next] = await Promise.all([membership(meta.validators.set), membership(meta.nextValidators.set)]);
  return {
    meta,
    content: {
      block, commit,
      validators: setOf(vals, meta.validators.priorities),
      nextValidators: setOf(next, meta.nextValidators.priorities),
      results: meta.results, validatorUpdates: meta.validatorUpdates, events: meta.events,
    },
  };
}
