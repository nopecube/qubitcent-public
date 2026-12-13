import { createHash } from 'node:crypto';
import {
  ADDRESS_BYTES, BLOCK_HEADER_BYTES, BLOCK_ID_FLAG, CONS_SIG_BYTES, DecodeError, EVIDENCE_BYTES,
  HASH_BYTES, MAX_OTHER_BYTES, PROPOSAL_BYTES, Reader, TAG, VOTE_BYTES, VOTE_TYPE, Writer,
  decodeCommit, decodeVote, encodeVote, equal, hex,
} from '@qubitcent/core';
import type { Bytes, Commit, CommitSig, Vote } from '@qubitcent/core';
import { P2P_FRAME_BYTES } from './messages.ts';

// This is a relay limit only. Larger validator sets and nonstandard blocks use the full proposal.
export const MAX_COMPACT_REFS = 512;
const DIGEST_BYTES = 48;
const COMMIT_PREFIX = 8 + 4 + HASH_BYTES + 4;
const ENTRY_PREFIX = 1 + ADDRESS_BYTES + 8;
const VOTE_TAG = 'qubitcent/compact/precommit/1';

export type CompactKind = 'tx' | 'vote';
export type Remember = (digest: Bytes, data: Bytes, kind: CompactKind) => void;
type Lookup = (digest: Bytes, kind: CompactKind, expectedLength: number) => Bytes | undefined;

// Use native SHA3 on the relay path. The transaction digest must match core.wtxIdOf exactly.
const id = (tag: string, data: Bytes): Bytes =>
  Uint8Array.from(createHash('sha3-384').update(tag, 'ascii').update(data).digest());

export const compactTxId = (tx: Bytes): Bytes => id(TAG.wtxid, tx);
export const compactVoteId = (encodedVote: Bytes): Bytes => id(VOTE_TAG, encodedVote);

function checkSize(bytes: number): void {
  if (bytes + 1 + PROPOSAL_BYTES > P2P_FRAME_BYTES) throw new DecodeError('compact proposal exceeds frame budget');
}

function checkCount(count: number): void {
  if (count > MAX_COMPACT_REFS) throw new DecodeError('too many compact proposal references');
}

function checkLength(length: number): void {
  if (length === 0 || length > MAX_OTHER_BYTES) throw new DecodeError('invalid compact transaction length');
}

function unique(seen: Set<string>, digest: Bytes): void {
  const key = hex(digest);
  if (seen.has(key)) throw new DecodeError('duplicate compact reference');
  seen.add(key);
}

export function rememberVote(vote: Vote, remember: Remember): void {
  if (vote.type !== VOTE_TYPE.PRECOMMIT) return;
  const data = encodeVote(vote);
  remember(compactVoteId(data), data, 'vote');
}

function precommit(commit: Commit, entry: CommitSig, index: number): Vote {
  if (!entry.signature || (entry.flag !== BLOCK_ID_FLAG.COMMIT && entry.flag !== BLOCK_ID_FLAG.NIL)) {
    throw new DecodeError('invalid compact commit entry');
  }
  return {
    type: VOTE_TYPE.PRECOMMIT, height: commit.height, round: commit.round,
    blockId: entry.flag === BLOCK_ID_FLAG.NIL ? null : commit.blockId,
    validatorIndex: index, validatorAddress: entry.validatorAddress,
    timestampMs: entry.timestampMs, signature: entry.signature,
  };
}

export function rememberCommit(commit: Commit, remember: Remember): void {
  checkCount(commit.signatures.length);
  commit.signatures.forEach((entry, i) => {
    if (entry.flag !== BLOCK_ID_FLAG.ABSENT) rememberVote(precommit(commit, entry, i), remember);
  });
}

/** Evidence travels unchanged. Its internal vote encoding is checked by the ordinary full block decoder. */
function inlineEvidence(r: Reader): Bytes {
  const length = r.u32() * EVIDENCE_BYTES;
  checkSize(length);
  return r.fixed(length);
}

function hasCommit(r: Reader): boolean {
  const flag = r.u8();
  if (flag > 1) throw new DecodeError('invalid compact lastCommit flag');
  return flag === 1;
}

/**
 * Header || u32 tx count || (u16 byte length, wtxId)* || original evidence || u8 hasCommit.
 * A present commit keeps its QCE-1 height, round, block ID and count, followed by one flag
 * per validator and the digest of the exact precommit after each COMMIT or NIL flag.
 * Reference order for both callbacks is transaction order, then non-absent validator order.
 */
export function compactBlock(block: Bytes, remember?: Remember): Bytes {
  checkSize(block.length);
  const r = new Reader(block);
  const header = r.fixed(BLOCK_HEADER_BYTES);
  const count = r.u32();
  checkCount(count);
  const txs: Bytes[] = [];
  for (let i = 0; i < count; i++) {
    const length = r.u32();
    checkLength(length);
    // Buffer.slice can alias the entire frame. Give the cache a bounded, owned transaction.
    const tx = r.fixed(length);
    txs.push(Buffer.isBuffer(tx) ? Uint8Array.from(tx) : tx);
  }
  const evidence = inlineEvidence(r);
  let commit: Commit | null = null;
  if (hasCommit(r)) {
    const start = r.offset;
    r.fixed(COMMIT_PREFIX - 4);
    checkCount(count + r.u32());
    commit = decodeCommit(block.subarray(start));
  } else r.end();

  const out = new Writer().bytes(header).u32(count);
  const seen = new Set<string>();
  for (const tx of txs) {
    const digest = compactTxId(tx);
    unique(seen, digest);
    out.u16(tx.length).bytes(digest);
    remember?.(digest, tx, 'tx');
  }
  out.u32(evidence.length / EVIDENCE_BYTES).bytes(evidence).u8(commit ? 1 : 0);
  if (commit) {
    out.u64(commit.height).u32(commit.round).bytes(commit.blockId).u32(commit.signatures.length);
    for (const [i, entry] of commit.signatures.entries()) {
      out.u8(entry.flag);
      if (entry.flag === BLOCK_ID_FLAG.ABSENT) continue;
      const bytes = encodeVote(precommit(commit, entry, i));
      const digest = compactVoteId(bytes);
      unique(seen, digest);
      out.bytes(digest);
      remember?.(digest, bytes, 'vote');
    }
  }
  const result = out.finish();
  checkSize(result.length);
  return result;
}

interface Reference {
  kind: CompactKind;
  digest: Bytes;
  length: number;
}

/**
 * Rebuild only a full QCE-1 block. An unresolved or mismatched cache entry never authorizes
 * anything. A caller can request missing references, retry, or fall back to full delivery.
 * The consensus engine still checks the reconstructed bytes, roots, signatures and voting power.
 */
export function expandBlock(payload: Bytes, lookup: Lookup, missing?: Bytes[]): Bytes | undefined {
  checkSize(payload.length);
  const r = new Reader(payload);
  const header = r.fixed(BLOCK_HEADER_BYTES);
  const count = r.u32();
  checkCount(count);
  const refs: Reference[] = [];
  const seen = new Set<string>();
  const readRef = (kind: CompactKind, length: number) => {
    const digest = r.fixed(DIGEST_BYTES);
    unique(seen, digest);
    refs.push({ kind, length, digest });
  };

  // Preflight the entire expanded length, even when every reference misses the cache.
  let size = BLOCK_HEADER_BYTES + 4 + 4 + 1;
  for (let i = 0; i < count; i++) {
    const length = r.u16();
    checkLength(length);
    size += 4 + length;
    readRef('tx', length);
  }
  const evidence = inlineEvidence(r);
  size += evidence.length;
  const commit = hasCommit(r) ? { height: r.u64(), round: r.u32(), blockId: r.fixed(HASH_BYTES) } : null;
  const flags: number[] = [];
  if (commit) {
    const slots = r.u32();
    checkCount(count + slots);
    size += COMMIT_PREFIX + slots * ENTRY_PREFIX;
    for (let i = 0; i < slots; i++) {
      const flag = r.u8();
      flags.push(flag);
      if (flag === BLOCK_ID_FLAG.ABSENT) continue;
      if (flag !== BLOCK_ID_FLAG.NIL && flag !== BLOCK_ID_FLAG.COMMIT) throw new DecodeError('invalid compact commit flag');
      size += CONS_SIG_BYTES;
      readRef('vote', VOTE_BYTES);
    }
  }
  r.end();
  checkSize(size);

  const parts: Bytes[] = [];
  for (const { kind, length, digest } of refs) {
    // A transport can reuse its scratch buffer on the next lookup. Hash and retain the same snapshot.
    const value = lookup(Uint8Array.from(digest), kind, length);
    const snapshot = value?.length === length ? Uint8Array.from(value) : undefined;
    const hash = kind === 'tx' ? compactTxId : compactVoteId;
    if (snapshot && equal(hash(snapshot), digest)) parts.push(snapshot);
    else missing?.push(Uint8Array.from(digest));
  }
  if (parts.length !== refs.length) return undefined;

  const out = new Writer().bytes(header).u32(count);
  for (let i = 0; i < count; i++) out.u32(parts[i]!.length).bytes(parts[i]!);
  out.u32(evidence.length / EVIDENCE_BYTES).bytes(evidence).u8(commit ? 1 : 0);
  if (commit) {
    out.u64(commit.height).u32(commit.round).bytes(commit.blockId).u32(flags.length);
    let index = count;
    for (const [i, flag] of flags.entries()) {
      out.u8(flag);
      if (flag === BLOCK_ID_FLAG.ABSENT) {
        out.bytes(new Uint8Array(ENTRY_PREFIX - 1));
        continue;
      }
      const vote = decodeVote(parts[index++]!);
      if (vote.type !== VOTE_TYPE.PRECOMMIT || vote.height !== commit.height || vote.round !== commit.round ||
          vote.validatorIndex !== i || (vote.blockId === null ? flag !== BLOCK_ID_FLAG.NIL :
            flag !== BLOCK_ID_FLAG.COMMIT || !equal(vote.blockId, commit.blockId))) {
        throw new DecodeError('compact precommit does not match slot');
      }
      out.bytes(vote.validatorAddress).u64(vote.timestampMs).bytes(vote.signature);
    }
  }
  return out.finish();
}
