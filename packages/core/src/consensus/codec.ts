import { Reader, Writer, ascii } from '../bytes.ts';
import type { Bytes } from '../bytes.ts';
import { DecodeError } from '../errors.ts';
import type { TxResult } from '../execute.ts';
import { sha256 } from '../hash.ts';
import { merkleRoot } from '../merkle.ts';
import {
  ADDRESS_BYTES,
  APP_HASH_BYTES,
  BLOCK_ID_FLAG,
  CHAIN_ID_BYTES,
  CONS_SIG_BYTES,
  HASH_BYTES,
  PROPOSAL_TAG,
  VOTE_TYPE,
} from './types.ts';
import type { Block, BlockIdFlag, Commit, CommitSig, DuplicateVoteEvidence, Header, Proposal, Vote, VoteType } from './types.ts';

const I32_MAX = 0x7fffffff;

// ---------------------------------------------------------------- small helpers

const checkVoteType = (t: number): VoteType => {
  if (t !== VOTE_TYPE.PREVOTE && t !== VOTE_TYPE.PRECOMMIT) throw new RangeError(`invalid vote type ${t}`);
  return t;
};

const writePolRound = (w: Writer, polRound: number): void => {
  if (!Number.isInteger(polRound) || polRound < -1 || polRound > I32_MAX) throw new RangeError(`invalid polRound ${polRound}`);
  w.u32(polRound >>> 0);
};

const readPolRound = (r: Reader): number => {
  const p = r.u32() | 0;
  if (p < -1) throw new DecodeError(`invalid polRound ${p}`);
  return p;
};

const isZero = (b: Bytes): boolean => b.every((x) => x === 0);

// ---------------------------------------------------------------- header

const writeHeader = (w: Writer, h: Header): void => {
  w.fixed(h.chainId, CHAIN_ID_BYTES)
    .u64(h.height)
    .u64(h.timeMs)
    .fixed(h.lastBlockId, HASH_BYTES)
    .fixed(h.lastCommitHash, HASH_BYTES)
    .fixed(h.dataHash, HASH_BYTES)
    .fixed(h.validatorsHash, HASH_BYTES)
    .fixed(h.nextValidatorsHash, HASH_BYTES)
    .fixed(h.appHash, APP_HASH_BYTES)
    .fixed(h.lastResultsHash, HASH_BYTES)
    .fixed(h.evidenceHash, HASH_BYTES)
    .fixed(h.proposerAddress, ADDRESS_BYTES);
};

const readHeader = (r: Reader): Header => ({
  chainId: r.fixed(CHAIN_ID_BYTES),
  height: r.u64(),
  timeMs: r.u64(),
  lastBlockId: r.fixed(HASH_BYTES),
  lastCommitHash: r.fixed(HASH_BYTES),
  dataHash: r.fixed(HASH_BYTES),
  validatorsHash: r.fixed(HASH_BYTES),
  nextValidatorsHash: r.fixed(HASH_BYTES),
  appHash: r.fixed(APP_HASH_BYTES),
  lastResultsHash: r.fixed(HASH_BYTES),
  evidenceHash: r.fixed(HASH_BYTES),
  proposerAddress: r.fixed(ADDRESS_BYTES),
});

export const encodeHeader = (h: Header): Bytes => {
  const w = new Writer();
  writeHeader(w, h);
  return w.finish();
};

export const decodeHeader = (b: Bytes): Header => {
  const r = new Reader(b);
  const h = readHeader(r);
  r.end();
  return h;
};

/** The block id: SHA-256 of the encoded header. */
export const headerHash = (h: Header): Bytes => sha256(encodeHeader(h));

// ---------------------------------------------------------------- vote

const writeVote = (w: Writer, v: Vote): void => {
  w.u8(checkVoteType(v.type))
    .u64(v.height)
    .u32(v.round)
    .u8(v.blockId === null ? 1 : 0)
    .fixed(v.blockId ?? new Uint8Array(HASH_BYTES), HASH_BYTES)
    .u64(v.timestampMs)
    .fixed(v.validatorAddress, ADDRESS_BYTES)
    .u32(v.validatorIndex)
    .fixed(v.signature, CONS_SIG_BYTES);
};

const readVote = (r: Reader): Vote => {
  const type = r.u8();
  if (type !== VOTE_TYPE.PREVOTE && type !== VOTE_TYPE.PRECOMMIT) throw new DecodeError(`invalid vote type ${type}`);
  const height = r.u64();
  const round = r.u32();
  const nilFlag = r.u8();
  if (nilFlag > 1) throw new DecodeError(`invalid nil flag ${nilFlag}`);
  const id = r.fixed(HASH_BYTES);
  if (nilFlag === 1 && !isZero(id)) throw new DecodeError('nil vote with a block id');
  return {
    type,
    height,
    round,
    blockId: nilFlag === 1 ? null : id,
    timestampMs: r.u64(),
    validatorAddress: r.fixed(ADDRESS_BYTES),
    validatorIndex: r.u32(),
    signature: r.fixed(CONS_SIG_BYTES),
  };
};

export const encodeVote = (v: Vote): Bytes => {
  const w = new Writer();
  writeVote(w, v);
  return w.finish();
};

export const decodeVote = (b: Bytes): Vote => {
  const r = new Reader(b);
  const v = readVote(r);
  r.end();
  return v;
};

// ---------------------------------------------------------------- proposal

export const encodeProposal = (p: Proposal): Bytes => {
  const w = new Writer().u64(p.height).u32(p.round);
  writePolRound(w, p.polRound);
  return w.fixed(p.blockId, HASH_BYTES).u64(p.timestampMs).fixed(p.signature, CONS_SIG_BYTES).finish();
};

export const decodeProposal = (b: Bytes): Proposal => {
  const r = new Reader(b);
  const p: Proposal = {
    height: r.u64(),
    round: r.u32(),
    polRound: readPolRound(r),
    blockId: r.fixed(HASH_BYTES),
    timestampMs: r.u64(),
    signature: r.fixed(CONS_SIG_BYTES),
  };
  r.end();
  return p;
};

// ---------------------------------------------------------------- commit

const writeCommitSig = (w: Writer, s: CommitSig): void => {
  if (s.flag === BLOCK_ID_FLAG.ABSENT) {
    if (!isZero(s.validatorAddress) || s.timestampMs !== 0n || s.signature !== null) {
      throw new RangeError('an ABSENT commit entry must be all zero with no signature');
    }
    w.u8(s.flag).fixed(s.validatorAddress, ADDRESS_BYTES).u64(0n);
    return;
  }
  if (s.flag !== BLOCK_ID_FLAG.COMMIT && s.flag !== BLOCK_ID_FLAG.NIL) throw new RangeError(`invalid commit flag ${String(s.flag)}`);
  if (s.signature === null) throw new RangeError('a COMMIT or NIL entry needs a signature');
  w.u8(s.flag).fixed(s.validatorAddress, ADDRESS_BYTES).u64(s.timestampMs).fixed(s.signature, CONS_SIG_BYTES);
};

const readCommitSig = (r: Reader): CommitSig => {
  const flag = r.u8();
  if (flag < BLOCK_ID_FLAG.ABSENT || flag > BLOCK_ID_FLAG.NIL) throw new DecodeError(`invalid commit flag ${flag}`);
  const validatorAddress = r.fixed(ADDRESS_BYTES);
  const timestampMs = r.u64();
  if (flag === BLOCK_ID_FLAG.ABSENT) {
    if (!isZero(validatorAddress) || timestampMs !== 0n) throw new DecodeError('non-canonical ABSENT commit entry');
    return { flag: flag as BlockIdFlag, validatorAddress, timestampMs, signature: null };
  }
  return { flag: flag as BlockIdFlag, validatorAddress, timestampMs, signature: r.fixed(CONS_SIG_BYTES) };
};

const writeCommit = (w: Writer, c: Commit): void => {
  w.u64(c.height).u32(c.round).fixed(c.blockId, HASH_BYTES).u32(c.signatures.length);
  for (const s of c.signatures) writeCommitSig(w, s);
};

const readCommit = (r: Reader): Commit => {
  const height = r.u64();
  const round = r.u32();
  const blockId = r.fixed(HASH_BYTES);
  const count = r.u32();
  const signatures: CommitSig[] = [];
  // Entries are read one by one: a huge count fails on the short read, it never allocates.
  for (let i = 0; i < count; i++) signatures.push(readCommitSig(r));
  return { height, round, blockId, signatures };
};

export const encodeCommit = (c: Commit): Bytes => {
  const w = new Writer();
  writeCommit(w, c);
  return w.finish();
};

export const decodeCommit = (b: Bytes): Commit => {
  const r = new Reader(b);
  const c = readCommit(r);
  r.end();
  return c;
};

// ---------------------------------------------------------------- evidence

const writeEvidence = (w: Writer, e: DuplicateVoteEvidence): void => {
  writeVote(w, e.voteA);
  writeVote(w, e.voteB);
  w.u64(e.validatorPower).u64(e.totalVotingPower).u64(e.timestampMs);
};

const readEvidence = (r: Reader): DuplicateVoteEvidence => ({
  voteA: readVote(r),
  voteB: readVote(r),
  validatorPower: r.u64(),
  totalVotingPower: r.u64(),
  timestampMs: r.u64(),
});

export const encodeEvidence = (e: DuplicateVoteEvidence): Bytes => {
  const w = new Writer();
  writeEvidence(w, e);
  return w.finish();
};

export const decodeEvidence = (b: Bytes): DuplicateVoteEvidence => {
  const r = new Reader(b);
  const e = readEvidence(r);
  r.end();
  return e;
};

// ---------------------------------------------------------------- block

export const encodeBlock = (blk: Block): Bytes => {
  const w = new Writer();
  writeHeader(w, blk.header);
  w.u32(blk.txs.length);
  for (const tx of blk.txs) w.u32(tx.length).bytes(tx);
  w.u32(blk.evidence.length);
  for (const e of blk.evidence) writeEvidence(w, e);
  if (blk.lastCommit === null) w.u8(0);
  else {
    w.u8(1);
    writeCommit(w, blk.lastCommit);
  }
  return w.finish();
};

export const decodeBlock = (b: Bytes): Block => {
  const r = new Reader(b);
  const header = readHeader(r);
  const txCount = r.u32();
  const txs: Bytes[] = [];
  for (let i = 0; i < txCount; i++) txs.push(r.fixed(r.u32()));
  const evCount = r.u32();
  const evidence: DuplicateVoteEvidence[] = [];
  for (let i = 0; i < evCount; i++) evidence.push(readEvidence(r));
  const has = r.u8();
  if (has > 1) throw new DecodeError(`invalid lastCommit flag ${has}`);
  const lastCommit = has === 1 ? readCommit(r) : null;
  r.end();
  return { header, txs, evidence, lastCommit };
};

// ---------------------------------------------------------------- sign bytes

/** u8 type, chainId, u64 height, u32 round, u8 nilFlag, blockId (zeros when nil), u64 timestamp. The address and index are not signed. */
export const voteSignBytes = (chainId: Bytes, v: Pick<Vote, 'type' | 'height' | 'round' | 'blockId' | 'timestampMs'>): Bytes =>
  new Writer()
    .u8(checkVoteType(v.type))
    .fixed(chainId, CHAIN_ID_BYTES)
    .u64(v.height)
    .u32(v.round)
    .u8(v.blockId === null ? 1 : 0)
    .fixed(v.blockId ?? new Uint8Array(HASH_BYTES), HASH_BYTES)
    .u64(v.timestampMs)
    .finish();

/** 0x20, chainId, u64 height, u32 round, i32 polRound, blockId, u64 timestamp. */
export const proposalSignBytes = (chainId: Bytes, p: Pick<Proposal, 'height' | 'round' | 'polRound' | 'blockId' | 'timestampMs'>): Bytes => {
  const w = new Writer().u8(PROPOSAL_TAG).fixed(chainId, CHAIN_ID_BYTES).u64(p.height).u32(p.round);
  writePolRound(w, p.polRound);
  return w.fixed(p.blockId, HASH_BYTES).u64(p.timestampMs).finish();
};

// ---------------------------------------------------------------- hashes

/** SHA-256 Merkle root over sha256(tx); an empty list gives sha256(). */
export const txRoot = (txs: Bytes[]): Bytes =>
  merkleRoot(
    sha256,
    txs.map((t) => sha256(t)),
  );

/** sha256() for no commit (height 1), else sha256 of the encoded commit. */
export const commitHash = (c: Commit | null): Bytes => (c === null ? sha256() : sha256(encodeCommit(c)));

export const evidenceHash = (evs: DuplicateVoteEvidence[]): Bytes => merkleRoot(sha256, evs.map(encodeEvidence));

const TX_ID_BYTES = 48;

/**
 * Result leaf before Merkle hashing: txId (48) || u8 code length || ASCII code || u128 fee || u64 weight.
 * A transaction that did not decode has an empty txId (execute.ts); it is written as 48 zero bytes.
 */
export const encodeResultLeaf = (r: TxResult): Bytes => {
  const code = ascii(r.code);
  return new Writer()
    .fixed(r.txId.length === 0 ? new Uint8Array(TX_ID_BYTES) : r.txId, TX_ID_BYTES)
    .u8(code.length)
    .bytes(code)
    .u128(r.fee)
    .u64(r.weight)
    .finish();
};

export const resultsHash = (results: TxResult[]): Bytes =>
  merkleRoot(sha256, results.map(encodeResultLeaf));
